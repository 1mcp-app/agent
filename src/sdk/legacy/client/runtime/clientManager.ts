import { EventEmitter } from 'node:events';

import { sanitizeRuntimeScopeError } from '@src/config/runtimeScopeEnv.js';
import { MCP_SERVER_NAME } from '@src/constants.js';
import { DEFAULT_MAX_CONCURRENT_LOADS } from '@src/constants/mcp.js';
import {
  notifyBackendCapabilityChanges,
  registerCapabilityPaginationNotifications,
} from '@src/core/capabilities/capabilityPagination.js';
import { InstructionAggregator } from '@src/core/instructions/instructionAggregator.js';
import { ParallelExecutor } from '@src/core/loading/parallelExecutor.js';
import { BackendReleaseError, BackendSleep } from '@src/core/server/backendSleep.js';
import { BackendSleepAdapter } from '@src/core/server/backendSleepAdapter.js';
import { BackendStdioSupervisor, type BackendSupervisionSnapshot } from '@src/core/server/backendStdioSupervisor.js';
import { parseTemplateConnectionKey } from '@src/core/server/templateIdentity.js';
import { ClientStatus, OperationOptions, OutboundConnections, ServerCapability } from '@src/core/types/index.js';
import { writeLocalDiagnostic } from '@src/logger/localDiagnostics.js';
import logger, { debugIf } from '@src/logger/logger.js';
import type { Client } from '@src/sdk/legacy/client/index.js';
import { CapabilityError, ClientConnectionError, ClientNotFoundError } from '@src/utils/core/errorTypes.js';
import { executeOperation } from '@src/utils/core/operationExecution.js';
import { getConnectionTimeout } from '@src/utils/core/timeoutUtils.js';

import { ClientFactory } from './clientFactory.js';
import type { ConnectedClient } from './connectedClient.js';
import { ConnectionHandler } from './connectionHandler.js';
import {
  createLegacyOutboundConnection,
  getLegacyClient,
  getLegacyTransport,
  type LegacyOutboundConnection,
  type LegacyOutboundConnections,
  snapshotSupervision,
} from './legacyOutboundConnection.js';
import { type AuthProviderTransport, createTransportRegistry } from './legacyTransport.js';
import { closeModernSubscriptions } from './modernSubscriptions.js';
import { OAuthFlowHandler } from './oauthFlowHandler.js';
import type { OutboundSdkClient } from './sdkClient.js';
import { TransportRecreator } from './transportRecreator.js';
import { OAuthRequiredError } from './types.js';

export { OAuthRequiredError };

export const enum ClientManagerEvent {
  BackendSupervisionStateChanged = 'backend-supervision-state-changed',
}

// Matches the message shapes downstream servers are observed to send back
// when a Streamable HTTP / SSE session ID they issued no longer exists on
// their side (e.g. the backend process restarted and its in-memory session
// store was wiped, the entry was reaped while the connection sat idle, or the
// request was routed to an instance that never issued it): the MCP spec's own
// "Session not found" wording, the free-form "Could not find session ID '...'"
// text some server SDKs use, and the "Not Found: Unknown Mcp-Session-Id
// header" body a Streamable HTTP backend returns for a session ID it does not
// recognise. That last wording is not standardised -- backends that
// re-implement the transport each phrase a refused session differently, and
// the reference SDKs say "Session not found" / "No valid session ID provided"
// instead -- so this is a whitelist of observed shapes rather than a closed
// set. A wording missing from it is silently fatal: the client keeps replaying
// the dead session ID and never reconnects.
//
// The second alternative spells out "session id" (rather than a bare
// "session") so we don't also match unrelated "could not find session <noun>"
// wording that isn't the specific session-loss shape this recovery path
// handles. The third keys off "unknown" so a *missing* or *required* session
// header -- a different failure, where the request never carried one and
// reconnecting cannot help -- is not swept in.
const SESSION_LOST_PATTERN = /session (?:id )?not found|could not find session id|unknown mcp-session-id/i;

function isSessionLostError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return SESSION_LOST_PATTERN.test(error.message);
}

type StdioSupervisionMetadata = NonNullable<AuthProviderTransport['stdioSupervision']>;

function diagnosticServerName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const identity = parseTemplateConnectionKey(name);
  return identity.kind === 'invalid' ? undefined : identity.templateName;
}

export class ClientManager extends EventEmitter {
  private static instance: ClientManager;
  private outboundConns: LegacyOutboundConnections = new Map();
  private transports: Record<string, AuthProviderTransport> = createTransportRegistry();
  private readonly oauthInitiations = new Map<string, Promise<void>>();
  private connectionSemaphore: Map<string, Promise<void>> = new Map();
  private bulkConnectionOperations = new Set<Promise<unknown>>();
  // Backends currently running a session-loss recovery (see recoverFromSessionLoss).
  // Guards against the same dead client's onerror firing more than once — e.g.
  // several in-flight requests all failing around the same time — from each
  // kicking off its own redundant recreateForSessionLoss + createSingleClient.
  private sessionLossRecoveries = new Set<string>();
  private instructionAggregator?: InstructionAggregator;
  private clientFactory: ClientFactory;
  private connectionHandler: ConnectionHandler;
  private oauthFlowHandler: OAuthFlowHandler;
  private transportRecreator: TransportRecreator;
  private backendSleeps = new Map<string, BackendSleep>();
  private backendSleepInitialization = new Map<string, Promise<void>>();
  private backendSupervisors = new Map<string, BackendStdioSupervisor>();
  private backendAvailabilityHandler?: (name: string, snapshot?: BackendSupervisionSnapshot) => void | Promise<void>;
  private isShuttingDown = false;
  private shutdownPromise?: Promise<void>;

  private constructor() {
    super();
    this.clientFactory = new ClientFactory();
    this.connectionHandler = new ConnectionHandler();
    this.oauthFlowHandler = new OAuthFlowHandler();
    this.transportRecreator = new TransportRecreator();
  }

  public static getOrCreateInstance(): ClientManager {
    if (!ClientManager.instance) {
      ClientManager.instance = new ClientManager();
    }
    return ClientManager.instance;
  }

  public static get current(): ClientManager {
    return ClientManager.instance;
  }

  public static resetInstance(): void {
    ClientManager.instance = undefined as unknown as ClientManager;
  }

  public static async shutdownCurrent(): Promise<void> {
    await ClientManager.instance?.shutdown();
  }

  public setInstructionAggregator(aggregator: InstructionAggregator): void {
    this.instructionAggregator = aggregator;
  }

  public setBackendAvailabilityHandler(
    handler: (name: string, snapshot?: BackendSupervisionSnapshot) => void | Promise<void>,
  ): void {
    this.backendAvailabilityHandler = handler;
  }

  private extractAndCacheInstructions(name: string, client: OutboundSdkClient): void {
    try {
      const instructions = client.getInstructions();
      const connectionInfo = this.outboundConns.get(name);
      if (connectionInfo) {
        connectionInfo.instructions = instructions;
      }

      // Use clean name from connection object for instruction aggregation
      // Template servers use hash-based keys (e.g., "serena:6fa053f1...") but we want
      // to display the clean name (e.g., "serena") in instructions
      const cleanName = connectionInfo?.name || name;

      if (this.instructionAggregator) {
        this.instructionAggregator.setInstructions({ source: 'mcpServers', name: cleanName }, instructions, name);
      }

      if (instructions?.trim()) {
        debugIf(() => ({ message: 'clientManager.cached.instructions.for.characters.60751cf8' }));
      } else {
        debugIf(() => ({ message: 'clientManager.no.instructions.available.for.ee166e39' }));
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn('clientManager.failed.to.extract.instructions.from.05217e1a', { error: errorMessage });
      writeLocalDiagnostic('warn', 'backend.instructions.extraction.failed', () => ({
        serverName: diagnosticServerName(name),
        error,
      }));
    }
  }

  private setupConnectionHandlers(name: string, client: OutboundSdkClient): void {
    client.onclose = () => {
      if (this.isShuttingDown) {
        return;
      }

      const clientInfo = this.outboundConns.get(name);
      if (!clientInfo || getLegacyClient(clientInfo) !== client) {
        return;
      }

      const transport = getLegacyTransport(clientInfo);
      writeLocalDiagnostic('info', 'backend.connection.disconnected', () => ({
        serverName: diagnosticServerName(name),
        transportType: transport.constructor.name,
        supervised: !!transport.stdioSupervision,
      }));
      const supervision = transport.stdioSupervision;
      if (supervision) {
        this.getOrCreateBackendSupervisor(name, supervision).handleUnexpectedExit(
          supervision.getLastExit() ?? {
            code: null,
            signal: null,
            pid: this.getTransportPid(getLegacyTransport(clientInfo)),
            at: new Date(),
          },
        );
        return;
      }

      if (clientInfo) {
        clientInfo.status = ClientStatus.Disconnected;
      }
      // Use cleanName for removal to match the key used during caching
      const cleanName = clientInfo?.name || name;
      this.instructionAggregator?.removeServer({ source: 'mcpServers', name: cleanName }, name);
      logger.info('clientManager.client.disconnected.827fca0a');
      this.publishBackendAvailability(name);
    };

    client.onerror = (error) => {
      if (isUnknownMessageIdError(error)) {
        logger.error('clientManager.client.received.a.response.for.an.unknown.message.id.a605b144');
        writeLocalDiagnostic('error', 'backend.client.response.unknown', () => ({
          serverName: diagnosticServerName(name),
          error,
        }));
        return;
      }
      const safeError = sanitizeRuntimeScopeError(error);
      logger.error('clientManager.client.error.775bd985');
      writeLocalDiagnostic('error', 'backend.client.error', () => ({ serverName: diagnosticServerName(name), error }));

      if (isSessionLostError(safeError)) {
        this.recoverFromSessionLoss(name, client);
      }
    };

    const connection = this.outboundConns.get(name);
    if (connection && getLegacyClient(connection) === client) {
      registerCapabilityPaginationNotifications(this.outboundConns, connection);
    }
  }

  /**
   * Reconnects a backend whose Streamable HTTP / SSE session was invalidated
   * server-side (typically because the backend process restarted and lost its
   * in-memory session store). Without this, the client keeps reusing the dead
   * session ID on every subsequent request and the backend never recovers
   * until the whole 1MCP process is restarted.
   */
  private recoverFromSessionLoss(name: string, erroredClient: OutboundSdkClient): void {
    if (this.isShuttingDown) {
      return;
    }

    // The client that errored may already have been superseded by a newer
    // connection attempt (e.g. a concurrent recovery, or the server coming
    // back mid-retry) — only recover if it's still the one on record.
    const clientInfo = this.outboundConns.get(name);
    if (!clientInfo || getLegacyClient(clientInfo) !== erroredClient) {
      return;
    }

    // A recovery for this exact dead client is already in flight — e.g. several
    // requests in flight against the same lost session can each independently
    // fire onerror around the same time. Let the one already running finish
    // rather than building a second, redundant replacement transport.
    if (this.sessionLossRecoveries.has(name)) {
      return;
    }
    this.sessionLossRecoveries.add(name);

    logger.warn('clientManager.session.for.was.lost.backend.likely.restarted.reconnecting.with.a.fresh.ses.11164b75');

    const staleTransport = this.transports[name] ?? getLegacyTransport(clientInfo);
    writeLocalDiagnostic('warn', 'backend.session.recovery.started', () => ({
      serverName: diagnosticServerName(name),
      transportType: staleTransport.constructor.name,
      reason: 'session-lost',
    }));
    let freshTransport: AuthProviderTransport;
    try {
      freshTransport = this.transportRecreator.recreateForSessionLoss(staleTransport, name);
    } catch (_error) {
      // recreateForSessionLoss only supports HTTP/SSE transports; a session-loss-shaped
      // error message from some other transport kind must not escape client.onerror.
      logger.error('clientManager.cannot.recover.from.session.loss.9b3fa9e8', { error: _error });
      writeLocalDiagnostic('error', 'backend.session.recovery.failed', () => ({
        serverName: diagnosticServerName(name),
        transportType: staleTransport.constructor.name,
        phase: 'transport-recreation',
        error: _error,
      }));
      this.sessionLossRecoveries.delete(name);
      return;
    }

    void this.createSingleClient(name, freshTransport)
      .then(() => {
        const recovered = this.outboundConns.get(name);
        if (recovered?.status === ClientStatus.Connected) {
          writeLocalDiagnostic('info', 'backend.session.recovery.connected', () => ({
            serverName: diagnosticServerName(name),
            transportType: freshTransport.constructor.name,
          }));
          return;
        }
        if (recovered?.status === ClientStatus.AwaitingOAuth) {
          writeLocalDiagnostic('info', 'oauth.session.recovery.pending', () => ({
            serverName: diagnosticServerName(name),
            transportType: freshTransport.constructor.name,
            status: recovered.status,
          }));
          return;
        }
        writeLocalDiagnostic('warn', 'backend.session.recovery.failed', () => ({
          serverName: diagnosticServerName(name),
          transportType: freshTransport.constructor.name,
          phase: 'published-status',
          status: recovered?.status ?? 'removed',
          error: recovered?.lastError,
        }));
      })
      .catch((_error) => {
        logger.error('clientManager.failed.to.recover.after.session.loss.501b50bc');
        writeLocalDiagnostic('error', 'backend.session.recovery.failed', () => ({
          serverName: diagnosticServerName(name),
          transportType: freshTransport.constructor.name,
          phase: 'connection',
          error: _error,
        }));
      })
      .finally(() => {
        this.sessionLossRecoveries.delete(name);
        // Whether recovery succeeded or failed, this dead client/transport is no
        // longer on record for `name` (createSingleClient always replaces it,
        // even with an error-status placeholder) — close it so its underlying
        // connection and any pending SSE reconnection timers don't linger.
        void this.disposeConnectedClient(name, { client: erroredClient, transport: staleTransport });
      });
  }

  /**
   * Create multiple MCP clients in parallel with controlled concurrency
   *
   * @remarks Uses ParallelExecutor to create clients concurrently with a maximum
   * of DEFAULT_MAX_CONCURRENT_LOADS (5) simultaneous connections. Individual
   * client creation failures are captured in the OutboundConnections map with
   * appropriate error status, allowing other clients to continue loading.
   *
   * Error handling details:
   * - OAuthRequiredError: Client status set to AwaitingOAuth
   * - Other errors: Client status set to Error with lastError populated
   *
   * @param transports - Map of server names to their transport configurations
   * @returns Map of all attempted connections (successful, failed, and awaiting OAuth)
   */
  public async createClients(transports: Record<string, AuthProviderTransport>): Promise<OutboundConnections> {
    this.assertActive();
    const previousNames = [...this.outboundConns.keys()];
    const nextNames = new Set(Object.keys(transports));

    const executor = new ParallelExecutor<[string, AuthProviderTransport], void>();
    const serverEntries = Object.entries(transports);

    const bulkOperation = executor.execute(
      serverEntries,
      async ([name, transport]) => this.createClient(name, transport, true),
      {
        maxConcurrent: DEFAULT_MAX_CONCURRENT_LOADS,
      },
    );
    this.bulkConnectionOperations.add(bulkOperation);
    try {
      await bulkOperation;
    } finally {
      this.bulkConnectionOperations.delete(bulkOperation);
      for (const name of previousNames) {
        if (nextNames.has(name)) continue;
        const connection = this.outboundConns.get(name);
        // Revoke publication before closing: session recovery may have replaced
        // the original snapshot, or still be connecting when this name is removed.
        this.outboundConns.delete(name);
        delete this.transports[name];
        this.instructionAggregator?.removeServer({ source: 'mcpServers', name: connection?.name || name }, name);
        await this.disposeSupersededConnection(name, connection);
      }
    }

    // Check for failures and log summary
    let failedClientCount = 0;
    for (const conn of this.outboundConns.values()) {
      if (conn.status === ClientStatus.Error) {
        failedClientCount++;
      }
    }

    if (failedClientCount > 0) {
      logger.error('clientManager.some.clients.failed.to.initialize.cc2bd21d');
      writeLocalDiagnostic('error', 'backend.initialization.failed', () => ({
        failedCount: failedClientCount,
        totalCount: this.outboundConns.size,
      }));
    }

    let oauthClientCount = 0;
    for (const conn of this.outboundConns.values()) {
      if (conn.status === ClientStatus.AwaitingOAuth) {
        oauthClientCount++;
      }
    }

    if (oauthClientCount > 0) {
      logger.info('clientManager.clients.awaiting.oauth.authorization.cb150b25');
      writeLocalDiagnostic('info', 'oauth.authorization.pending', () => ({ pendingCount: oauthClientCount }));
    }

    return this.outboundConns;
  }

  private async createClient(
    name: string,
    transport: AuthProviderTransport,
    preserveHealthyConnection = false,
  ): Promise<void> {
    logger.info('clientManager.creating.client.for.744dd700');
    writeLocalDiagnostic('info', 'backend.client.creating', () => ({
      serverName: diagnosticServerName(name),
      transportType: transport.constructor.name,
      connectionTimeoutMs: getConnectionTimeout(transport),
      requestTimeoutMs: transport.requestTimeout,
    }));
    if (this.isShuttingDown) {
      return;
    }
    const existing = this.outboundConns.get(name);
    const preserveExisting = preserveHealthyConnection && existing?.status === ClientStatus.Connected;
    const previousSleep = this.backendSleeps.get(name);
    // Keep a healthy fallback callable and prevent idle release while its replacement connects.
    const releaseFallback = preserveExisting ? previousSleep?.reserve() : undefined;
    if (!preserveExisting) await previousSleep?.retire();
    if (!preserveExisting) this.transports[name] = transport;
    try {
      const client = this.clientFactory.createClient(transport);
      const connected = await this.connectionHandler.connectWithRetry(
        client,
        transport,
        name,
        undefined,
        (t) => this.transportRecreator.recreateForRetry(t, name, { preserveSessionId: false }),
        (t) => this.clientFactory.createClient(t),
      );
      if (this.isShuttingDown) {
        await this.disposeConnectedClient(name, connected);
        return;
      }
      if (preserveExisting) await previousSleep?.retire();
      const superseded = this.outboundConns.get(name);
      this.recordConnectedClient(name, connected);
      await this.disposeSupersededConnection(name, superseded, connected.client);
    } catch (error) {
      if (this.isShuttingDown) {
        return;
      }
      if (preserveExisting) {
        if (error instanceof OAuthRequiredError) {
          error.client.onclose = undefined;
          error.client.onerror = undefined;
          await Promise.allSettled([error.client.close(), (error.transport ?? transport).close()]);
        }
        if (!(error instanceof OAuthRequiredError) || (error.transport && error.transport !== transport)) {
          await transport.close().catch(() => undefined);
        }

        logger.warn('clientManager.keeping.healthy.client.after.replacement.failed.fe11642b', { error: error });
        writeLocalDiagnostic('warn', 'backend.replacement.failed', () => ({
          serverName: diagnosticServerName(name),
          transportType: transport.constructor.name,
          outcome: 'healthy-connection-retained',
          error,
        }));
        return;
      }
      this.handleClientCreationError(name, transport, sanitizeRuntimeScopeError(error));
    } finally {
      releaseFallback?.();
    }
  }

  private handleClientCreationError(name: string, transport: AuthProviderTransport, error: unknown): void {
    if (error instanceof OAuthRequiredError) {
      const activeTransport = error.transport ?? transport;
      logger.info('clientManager.oauth.authorization.required.for.c0a14ccd');
      writeLocalDiagnostic('info', 'oauth.authorization.required', () => ({
        serverName: diagnosticServerName(name),
        transportType: activeTransport.constructor.name,
      }));
      const authorizationUrl = this.oauthFlowHandler.extractAuthorizationUrl(activeTransport, name);
      this.outboundConns.set(
        name,
        createLegacyOutboundConnection({
          name,
          transport: activeTransport,
          client: error.client,
          status: ClientStatus.AwaitingOAuth,
          authorizationUrl,
          oauthStartTime: new Date(),
        }),
      );
    } else {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('clientManager.failed.to.create.client.for.a61aad6b', { error: errorMessage });
      writeLocalDiagnostic('error', 'backend.client.creation.failed', () => ({
        serverName: diagnosticServerName(name),
        transportType: transport.constructor.name,
        error,
      }));
      this.outboundConns.set(
        name,
        createLegacyOutboundConnection({
          name,
          transport,
          client: this.clientFactory.createClient(transport),
          status: ClientStatus.Error,
          lastError: error,
        }),
      );
    }
  }

  public getClient(clientName: string): LegacyOutboundConnection {
    const client = this.outboundConns.get(clientName);
    if (!client) {
      throw new ClientNotFoundError(clientName);
    }
    return client;
  }

  public getClients(): OutboundConnections {
    return this.outboundConns;
  }

  public async createSingleClient(
    name: string,
    transport: AuthProviderTransport,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    this.assertActive();
    const existingPromise = this.connectionSemaphore.get(name);
    if (existingPromise) {
      await existingPromise;
      return;
    }

    if (abortSignal?.aborted) {
      throw new Error(`Operation aborted: ${abortSignal.reason || 'Request cancelled'}`);
    }

    const connectionPromise = this.createSingleClientInternal(name, transport, abortSignal);
    this.connectionSemaphore.set(name, connectionPromise);

    try {
      await connectionPromise;
    } finally {
      this.connectionSemaphore.delete(name);
    }
  }

  private async createSingleClientInternal(
    name: string,
    transport: AuthProviderTransport,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    logger.info('clientManager.creating.client.for.744dd700');
    writeLocalDiagnostic('info', 'backend.client.creating', () => ({
      serverName: diagnosticServerName(name),
      transportType: transport.constructor.name,
      connectionTimeoutMs: getConnectionTimeout(transport),
      requestTimeoutMs: transport.requestTimeout,
    }));
    await this.backendSleeps.get(name)?.retire();
    const attemptTransport = this.prepareTransportForAttempt(name, transport);
    this.transports[name] = attemptTransport;

    try {
      if (abortSignal?.aborted) {
        throw new Error(`Operation aborted: ${abortSignal.reason || 'Request cancelled'}`);
      }

      const client = this.clientFactory.createClient(attemptTransport);
      const connected = await this.connectionHandler.connectWithRetry(
        client,
        attemptTransport,
        name,
        abortSignal,
        (t) => this.transportRecreator.recreateForRetry(t, name, { preserveSessionId: false }),
        (t) => this.clientFactory.createClient(t),
      );
      if (this.isShuttingDown || this.transports[name] !== attemptTransport) {
        await this.disposeConnectedClient(name, connected);
        throw new Error(
          this.isShuttingDown ? 'ClientManager is shutting down' : `Client ${name} was removed or replaced`,
        );
      }
      const superseded = this.outboundConns.get(name);
      this.recordConnectedClient(name, connected);
      await this.disposeSupersededConnection(name, superseded, connected.client);
    } catch (error) {
      if (this.isShuttingDown || this.transports[name] !== attemptTransport) {
        if (error instanceof OAuthRequiredError) {
          await this.disposeConnectedClient(name, {
            client: error.client,
            transport: error.transport ?? attemptTransport,
          });
        }
        throw sanitizeRuntimeScopeError(error);
      }
      const safeError = sanitizeRuntimeScopeError(error);
      this.handleSingleClientError(name, attemptTransport, safeError);
      throw safeError;
    }
  }

  private prepareTransportForAttempt(name: string, requestedTransport: AuthProviderTransport): AuthProviderTransport {
    const previousConnection = this.outboundConns.get(name);
    if (previousConnection?.status !== ClientStatus.Error) {
      return requestedTransport;
    }

    return this.transportRecreator.recreateForRetry(requestedTransport, name, { preserveSessionId: false });
  }

  private recordConnectedClient(name: string, connected: ConnectedClient): void {
    const supervision = this.backendSupervisors.get(name)?.snapshot();
    this.transports[name] = connected.transport;
    this.outboundConns.set(
      name,
      createLegacyOutboundConnection({
        name,
        transport: connected.transport,
        client: connected.client,
        status: ClientStatus.Connected,
        lastConnected: new Date(),
        capabilities: connected.client.getServerCapabilities?.(),
        supervision,
      }),
    );
    logger.info('clientManager.client.created.for.44950b76');
    writeLocalDiagnostic('info', 'backend.client.created', () => ({
      serverName: diagnosticServerName(name),
      transportType: connected.transport.constructor.name,
    }));
    this.extractAndCacheInstructions(name, connected.client);
    this.configureBackendSleep(name, connected.transport);
    this.setupConnectionHandlers(name, connected.client);

    const metadata = connected.transport.stdioSupervision;
    if (metadata) {
      const supervisor = this.getOrCreateBackendSupervisor(name, metadata);
      this.applyBackendSupervisionState(name, supervisor.snapshot());
    }
  }

  private configureBackendSleep(name: string, transport: AuthProviderTransport): void {
    this.backendSleeps.get(name)?.stop();
    this.backendSleeps.delete(name);
    const metadata = transport.backendSleep;
    if (!metadata || parseTemplateConnectionKey(name).kind !== 'static') return;
    const connection = this.outboundConns.get(name)!;
    const isCurrent = () =>
      !this.isShuttingDown &&
      this.outboundConns.get(name) === connection &&
      this.backendSleeps.get(name) === lifecycle &&
      lifecycle.snapshot().state !== 'stopped';
    let lastSleepState: string | undefined;
    const lifecycle = new BackendSleep({
      idleTimeoutMs: metadata.idleTimeoutMs,
      isCurrent,
      ownershipBlocker: () => {
        const ownership = getLegacyTransport(connection).backendSleep;
        return ownership ? ownership.ownershipBlocker() : 'ownership-unverified';
      },
      onChange: (snapshot) => {
        connection.sleep = snapshot;
        const supervisor = this.backendSupervisors.get(name);
        if (supervisor && (snapshot.state === 'sleeping' || snapshot.state === 'awake')) {
          supervisor.recordIntentionalProcessChange(
            snapshot.state === 'sleeping' ? null : this.getTransportPid(getLegacyTransport(connection)),
          );
          connection.supervision = snapshotSupervision(supervisor.snapshot());
        }
        if (lastSleepState !== snapshot.state) {
          lastSleepState = snapshot.state;
          logger.info('backend.sleep.state.changed', {
            server: name,
            state: snapshot.state,
            idleTimeoutMs: snapshot.idleTimeoutMs,
            blockerCount: snapshot.blockers.length,
            error: snapshot.failure ? new Error(snapshot.failure) : undefined,
          });
        }
        if (snapshot.state === 'awake') connection.status = ClientStatus.Connected;
        else if (snapshot.state !== 'stopped' && snapshot.state !== 'initializing')
          connection.status = ClientStatus.Sleeping;
      },
      release: async () => {
        getLegacyClient(connection).onclose = undefined;
        const release = getLegacyTransport(connection).backendSleep?.release;
        if (!release) throw new Error('Backend release ownership unavailable');
        // Intentional sleep retains catalog coverage; do not report process teardown as remote loss.
        closeModernSubscriptions(connection.adapter);
        await release();
      },
      wake: async () => {
        const previousTransport = getLegacyTransport(connection);
        const nextTransport = (previousTransport.backendSleep ?? metadata).recreate();
        nextTransport.backendSleepTracker = lifecycle;
        const client = this.clientFactory.createClient(nextTransport);
        let candidate: LegacyOutboundConnection | undefined;
        try {
          const timeout = getConnectionTimeout(nextTransport) ?? 60_000;
          const deadline = Date.now() + timeout;
          await client.connect(nextTransport, timeout ? { timeout } : undefined);
          if (!isCurrent()) throw new Error('Backend removed or replaced during wake');
          const version = await client.getServerVersion();
          if (version?.name === MCP_SERVER_NAME) throw new Error('Aborted to prevent circular dependency');
          candidate = createLegacyOutboundConnection({
            name,
            client,
            transport: nextTransport,
            status: ClientStatus.Connected,
            capabilities: client.getServerCapabilities(),
            lastConnected: new Date(),
          });
          const prior = adapter.current;
          adapter.current = candidate.adapter;
          try {
            const changed = await adapter.refresh(candidate.capabilities ?? {}, deadline);
            await notifyBackendCapabilityChanges(connection, changed);
            if (!isCurrent()) throw new Error('Backend removed or replaced during capability refresh');
          } catch (error) {
            adapter.current = prior;
            throw error;
          }
          connection.capabilities = candidate.capabilities;
          connection.lastConnected = candidate.lastConnected;
          this.transports[name] = nextTransport;
          this.extractAndCacheInstructions(name, client);
          this.setupConnectionHandlers(name, client);
        } catch (error) {
          client.onclose = undefined;
          try {
            if (!nextTransport.backendSleep) throw new Error('Replacement process ownership unavailable');
            await nextTransport.backendSleep.release();
            lifecycle.sessionReleased();
            await client.close();
          } catch {
            throw new BackendReleaseError('Failed wake could not verify replacement process release');
          }
          throw sanitizeRuntimeScopeError(error);
        }
      },
    });
    const adapter = new BackendSleepAdapter(connection.adapter, lifecycle);
    Object.assign(connection, { adapter });
    transport.backendSleepTracker = lifecycle;
    this.backendSleeps.set(name, lifecycle);
    const initialization = adapter.refresh(connection.capabilities ?? {}).then(
      () => {
        if (!isCurrent()) return;
        if (connection.status !== ClientStatus.Connected) {
          lifecycle.stop();
          return;
        }
        lifecycle.ready();
      },
      (error: unknown) => {
        // Incomplete metadata cannot support sleep, but the original session is still usable.
        if (!isCurrent()) return;
        if (connection.status !== ClientStatus.Connected) {
          lifecycle.stop();
          return;
        }
        lifecycle.keepAwakeAfterDiscoveryFailure(error);
      },
    );
    adapter.initialization = initialization;
    this.backendSleepInitialization.set(name, initialization);
    void initialization
      .catch(() => undefined)
      .finally(() => {
        if (this.backendSleepInitialization.get(name) === initialization) this.backendSleepInitialization.delete(name);
      });
  }

  public async ensureBackendAwake(name: string, signal?: AbortSignal): Promise<void> {
    await this.backendSleepInitialization.get(name);
    await this.backendSleeps.get(name)?.ensureAwake(signal);
  }

  private async disposeSupersededConnection(
    name: string,
    superseded: LegacyOutboundConnection | undefined,
    publishedClient?: OutboundSdkClient,
  ): Promise<void> {
    if (!superseded || (publishedClient && getLegacyClient(superseded) === publishedClient)) return;
    getLegacyClient(superseded).onclose = undefined;
    try {
      await superseded.adapter.close();
    } catch (_error) {
      logger.warn('clientManager.could.not.close.superseded.client.3029a8f0', { error: _error });
      writeLocalDiagnostic('warn', 'backend.replacement.cleanup.failed', () => ({
        serverName: diagnosticServerName(name),
        error: _error,
      }));
    }
    await this.shutdownUnusedOAuthProvider(name, getLegacyTransport(superseded));
  }

  private async shutdownUnusedOAuthProvider(name: string, transport: AuthProviderTransport): Promise<void> {
    const provider = transport.oauthProvider;
    if (!provider) return;
    const current = this.outboundConns.get(name);
    if (current && getLegacyTransport(current).oauthProvider === provider) return;
    await provider.shutdown?.();
  }

  private handleSingleClientError(name: string, transport: AuthProviderTransport, error: unknown): void {
    if (error instanceof OAuthRequiredError) {
      const activeTransport = error.transport ?? transport;
      logger.info('clientManager.oauth.authorization.required.for.c0a14ccd');
      writeLocalDiagnostic('info', 'oauth.authorization.required', () => ({
        serverName: diagnosticServerName(name),
        transportType: activeTransport.constructor.name,
      }));
      const authorizationUrl = this.oauthFlowHandler.extractAuthorizationUrl(activeTransport, name);
      this.outboundConns.set(
        name,
        createLegacyOutboundConnection({
          name,
          transport: activeTransport,
          client: error.client,
          status: ClientStatus.AwaitingOAuth,
          authorizationUrl,
          oauthStartTime: new Date(),
        }),
      );
    } else {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('clientManager.failed.to.create.client.for.a61aad6b', { error: errorMessage });
      writeLocalDiagnostic('error', 'backend.client.creation.failed', () => ({
        serverName: diagnosticServerName(name),
        transportType: transport.constructor.name,
        error,
      }));
      this.outboundConns.set(
        name,
        createLegacyOutboundConnection({
          name,
          transport,
          client: this.clientFactory.createClient(transport),
          status: ClientStatus.Error,
          lastError: error,
        }),
      );
    }
  }

  public initializeClientsAsync(transports: Record<string, AuthProviderTransport>): OutboundConnections {
    this.assertActive();
    this.transports =
      Object.getPrototypeOf(transports) === null ? transports : Object.assign(createTransportRegistry(), transports);
    this.outboundConns.clear();
    logger.info('clientManager.initialized.client.storage.for.transports.6bd3aa3d');
    writeLocalDiagnostic('info', 'backend.initialization.started', () => ({
      totalCount: Object.keys(transports).length,
    }));
    return this.outboundConns;
  }

  public getTransport(name: string): AuthProviderTransport | undefined {
    return Object.hasOwn(this.transports, name) ? this.transports[name] : undefined;
  }

  public getTransportNames(): string[] {
    return Object.keys(this.transports);
  }

  public async bindOAuthReturn(serverName: string, state: string, origin: string): Promise<void> {
    const provider = getLegacyTransport(this.getClient(serverName)).oauthProvider;
    if (!provider) throw new Error('OAuth authorization provider is unavailable');
    await provider.bindAdminReturn(state, origin);
  }

  public getOAuthReturn(serverName: string, state: string): string | undefined {
    return getLegacyTransport(this.getClient(serverName)).oauthProvider?.getAdminReturn(state);
  }

  public async completeOAuthAndReconnect(
    serverName: string,
    authorizationCode: string | URLSearchParams,
  ): Promise<void> {
    this.assertActive();
    const clientInfo = this.outboundConns.get(serverName);
    if (!clientInfo) {
      throw new ClientNotFoundError(serverName);
    }

    const oldTransport = getLegacyTransport(clientInfo);
    const newTransport = this.transportRecreator.recreateHttpTransport(oldTransport, serverName, {
      preserveSessionId: false,
    });

    const updatedInfo = await this.oauthFlowHandler.completeOAuthAndReconnect(
      serverName,
      oldTransport,
      newTransport,
      authorizationCode,
      clientInfo,
    );

    if (this.isShuttingDown) {
      getLegacyClient(updatedInfo).onclose = undefined;
      await updatedInfo.adapter.close().catch(() =>
        getLegacyTransport(updatedInfo)
          .close()
          .catch(() => undefined),
      );
      throw new Error('ClientManager is shutting down');
    }

    this.outboundConns.set(serverName, updatedInfo);
    this.transports[serverName] = getLegacyTransport(updatedInfo);

    this.extractAndCacheInstructions(serverName, getLegacyClient(updatedInfo));
    this.setupConnectionHandlers(serverName, getLegacyClient(updatedInfo));
  }

  public async executeClientOperation<T>(
    clientName: string,
    operation: (clientInfo: LegacyOutboundConnection) => Promise<T>,
    options: OperationOptions = {},
    requiredCapability?: ServerCapability,
  ): Promise<T> {
    await this.backendSleepInitialization.get(clientName);
    const lifecycle = this.backendSleeps.get(clientName);
    const release = lifecycle?.reserve();
    try {
      await lifecycle?.ensureAwake();
      const outboundConn = this.getClient(clientName);

      if (outboundConn.status !== ClientStatus.Connected) {
        throw new ClientConnectionError(clientName, new Error('Client not connected'));
      }

      if (requiredCapability && !outboundConn.capabilities?.[requiredCapability]) {
        throw new CapabilityError(clientName, String(requiredCapability));
      }

      return await executeOperation(() => operation(outboundConn), `client ${clientName}`, options);
    } finally {
      release?.();
    }
  }

  public createClientInstance(): Client {
    return this.clientFactory.createClientInstance();
  }

  public async initiateOAuth(serverName: string, options?: { restart?: boolean }): Promise<void> {
    this.assertActive();
    const connection = this.getClient(serverName);
    const initiate = () => this.initiateConnectionOAuth(serverName, connection, options);
    const previous = this.oauthInitiations.get(serverName);
    const current = previous ? previous.then(initiate, initiate) : initiate();
    this.oauthInitiations.set(serverName, current);
    try {
      await current;
    } finally {
      if (this.oauthInitiations.get(serverName) === current) this.oauthInitiations.delete(serverName);
    }
  }

  private async initiateConnectionOAuth(
    serverName: string,
    connection: LegacyOutboundConnection,
    options?: { restart?: boolean },
  ): Promise<void> {
    this.assertActive();
    if (this.outboundConns.get(serverName) !== connection) {
      throw new Error(`Client ${serverName} was removed or replaced during OAuth initiation`);
    }
    const pendingAuthorization = getLegacyTransport(connection).oauthProvider?.getPendingAuthorizationUrl?.();
    // A challenge may already have created a scope step-up attempt. Preserve its
    // state, verifier and scope union; completing it must never replay the Tool.
    if (pendingAuthorization && !options?.restart) {
      connection.authorizationUrl = pendingAuthorization;
      connection.oauthStartTime = new Date().toISOString();
      connection.status = ClientStatus.AwaitingOAuth;
      return;
    }
    // An explicit new authorization abandons prior attempts/refresh work and
    // releases old DNS approvals while retaining compatible client registration.
    await getLegacyTransport(connection).oauthProvider?.invalidateCredentials?.('tokens');
    const superseded = { ...connection };
    const transport = this.transportRecreator.recreateHttpTransport(getLegacyTransport(connection), serverName, {
      preserveSessionId: false,
    });
    const client = this.clientFactory.createClient(transport);
    let authorizationUrl: string | undefined;
    try {
      await client.connect(transport as never);
      // Some upstreams allow anonymous initialization and only challenge individual tools.
      await transport.startAuthorization?.();
      authorizationUrl = transport.oauthProvider?.getPendingAuthorizationUrl();
    } catch (error) {
      authorizationUrl = this.oauthFlowHandler.extractAuthorizationUrl(transport, serverName);
      if (!authorizationUrl) {
        await this.disposeConnectedClient(serverName, { client, transport });
        throw error;
      }
    }

    if (this.isShuttingDown || this.outboundConns.get(serverName) !== connection) {
      await this.disposeConnectedClient(serverName, { client, transport });
      throw new Error(`Client ${serverName} was removed or replaced during OAuth initiation`);
    }

    // The authorization flow retains this snapshot while initiating OAuth.
    // Keep its identity, but bind the candidate used to generate the callback state.
    Object.assign(
      connection,
      createLegacyOutboundConnection({
        name: serverName,
        client,
        transport,
        status: authorizationUrl ? ClientStatus.AwaitingOAuth : ClientStatus.Connected,
        authorizationUrl,
        oauthStartTime: authorizationUrl ? new Date() : undefined,
        capabilities: authorizationUrl ? undefined : client.getServerCapabilities(),
        lastConnected: authorizationUrl ? undefined : new Date(),
      }),
    );
    this.transports[serverName] = transport;
    if (!authorizationUrl) {
      connection.authorizationUrl = undefined;
      connection.oauthStartTime = undefined;
      this.extractAndCacheInstructions(serverName, client);
      this.setupConnectionHandlers(serverName, client);
    }
    await this.disposeSupersededConnection(serverName, superseded, client);
  }

  public createPooledClientInstance(): Client {
    return this.clientFactory.createPooledClientInstance();
  }

  public async removeClient(name: string): Promise<void> {
    await this.backendSleeps.get(name)?.retire();
    this.backendSleeps.delete(name);
    const clientInfo = this.outboundConns.get(name);
    if (!clientInfo) {
      return;
    }

    logger.info('clientManager.removing.client.833781e6');
    writeLocalDiagnostic('info', 'backend.client.removing', () => ({ serverName: diagnosticServerName(name) }));

    try {
      const supervisor = this.backendSupervisors.get(name);
      if (supervisor) {
        await supervisor.stop();
        this.backendSupervisors.delete(name);
      }
      getLegacyClient(clientInfo).onclose = undefined;
      const transport = getLegacyTransport(clientInfo);
      if (transport) {
        try {
          await transport.close();
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.warn('clientManager.error.closing.transport.for.76ac70c0', { error: errorMessage });
          writeLocalDiagnostic('warn', 'backend.transport.close.failed', () => ({
            serverName: diagnosticServerName(name),
            transportType: transport.constructor.name,
            error,
          }));
        }
      }

      this.outboundConns.delete(name);
      delete this.transports[name];
      this.instructionAggregator?.removeServer({ source: 'mcpServers', name: clientInfo.name || name }, name);

      logger.info('clientManager.client.removed.successfully.0f36fffb');
      writeLocalDiagnostic('info', 'backend.client.removed', () => ({ serverName: diagnosticServerName(name) }));
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('clientManager.error.removing.client.df5d67cc', { error: errorMessage });
      writeLocalDiagnostic('error', 'backend.client.removal.failed', () => ({
        serverName: diagnosticServerName(name),
        error,
      }));
      throw error;
    }
  }

  public async restartBackend(name: string): Promise<BackendSupervisionSnapshot> {
    this.assertActive();
    const connection = this.getClient(name);
    const metadata = getLegacyTransport(connection).stdioSupervision;
    if (!metadata) {
      throw new ClientConnectionError(name, new Error('Backend stdio supervision is not enabled'));
    }

    const supervisor = this.getOrCreateBackendSupervisor(name, metadata);
    await supervisor.restartNow();
    return supervisor.snapshot();
  }

  public getBackendSupervision(name: string): BackendSupervisionSnapshot | undefined {
    return this.backendSupervisors.get(name)?.snapshot();
  }

  public publishBackendSupervisionState(name: string, snapshot: BackendSupervisionSnapshot): void {
    this.applyBackendSupervisionState(name, snapshot);
  }

  public async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.isShuttingDown = true;
    for (const lifecycle of this.backendSleeps.values()) lifecycle.stop();
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    await Promise.allSettled(Array.from(this.backendSleeps.values(), (lifecycle) => lifecycle.retire()));
    this.backendSleeps.clear();
    const supervisors = Array.from(this.backendSupervisors.values());
    await Promise.allSettled(supervisors.map((supervisor) => supervisor.stop()));
    this.backendSupervisors.clear();

    // Initial connections are not supervisor-owned. Wait for both loading paths
    // to observe the shutdown gate and dispose their just-connected clients
    // before clearing the shared maps.
    await Promise.allSettled([
      ...this.oauthInitiations.values(),
      ...Array.from(this.connectionSemaphore.values()),
      ...Array.from(this.bulkConnectionOperations),
      ...Array.from(this.backendSleepInitialization.values()),
    ]);

    const connections = Array.from(this.outboundConns.entries());
    for (const [, connection] of connections) {
      getLegacyClient(connection).onclose = undefined;
    }

    await Promise.allSettled(
      connections.map(async ([name, connection]) => {
        try {
          await connection.adapter.close();
        } catch (_error) {
          logger.warn('clientManager.error.closing.client.during.shutdown.for.2f1b1528', { error: _error });
          writeLocalDiagnostic('warn', 'backend.shutdown.cleanup.failed', () => ({
            serverName: diagnosticServerName(name),
            error: _error,
          }));
          await getLegacyTransport(connection)
            .close()
            .catch(() => undefined);
        }
        await getLegacyTransport(connection).oauthProvider?.shutdown?.();
        this.instructionAggregator?.removeServer({ source: 'mcpServers', name: connection.name }, name);
      }),
    );

    this.outboundConns.clear();
    this.transports = createTransportRegistry();
    this.connectionSemaphore.clear();
    this.bulkConnectionOperations.clear();
    this.backendAvailabilityHandler = undefined;
    logger.info('clientManager.clientmanager.shutdown.complete.30a0c3d8');
    writeLocalDiagnostic('info', 'backend.shutdown.completed', () => ({ totalCount: connections.length }));
  }

  private getOrCreateBackendSupervisor(name: string, metadata: StdioSupervisionMetadata): BackendStdioSupervisor {
    this.assertActive();
    const existing = this.backendSupervisors.get(name);
    if (existing) {
      return existing;
    }

    const supervisor = new BackendStdioSupervisor({
      backendId: `static:${name}`,
      policy: metadata.policy,
      initialPid: this.outboundConns.has(name)
        ? ((getLegacyTransport(this.outboundConns.get(name)!) as AuthProviderTransport & { pid?: number }).pid ?? null)
        : null,
      recover: (signal) => this.recoverSupervisedBackend(name, metadata, signal),
      onStateChange: (snapshot) => this.applyBackendSupervisionState(name, snapshot),
    });
    this.backendSupervisors.set(name, supervisor);
    return supervisor;
  }

  private async recoverSupervisedBackend(
    name: string,
    metadata: StdioSupervisionMetadata,
    signal: AbortSignal,
  ): Promise<{ pid: number | null; activate: () => void; dispose: () => Promise<void> }> {
    const current = this.outboundConns.get(name);
    if (current) {
      getLegacyClient(current).onclose = undefined;
      try {
        await current.adapter.close();
      } catch (_error) {
        debugIf(() => ({ message: 'clientManager.could.not.close.previous.supervised.client.b79e7fcc' }));
        writeLocalDiagnostic('debug', 'backend.supervision.cleanup.failed', () => ({
          serverName: diagnosticServerName(name),
          error: _error,
        }));
      }
    }

    if (signal.aborted) {
      throw new Error(`Backend recovery cancelled for ${name}`);
    }

    let transport: AuthProviderTransport | undefined;
    let client: OutboundSdkClient | undefined;
    const dispose = async (): Promise<void> => {
      if (!client) {
        await transport?.close().catch(() => undefined);
        return;
      }
      client.onclose = undefined;
      try {
        await client.close();
      } catch {
        await transport?.close().catch(() => undefined);
      }
    };

    try {
      transport = metadata.recreate() as AuthProviderTransport;
      client = this.clientFactory.createClient(transport);
      const timeout = getConnectionTimeout(transport);
      writeLocalDiagnostic('info', 'backend.supervision.recovery.connecting', () => ({
        serverName: diagnosticServerName(name),
        transportType: transport?.constructor.name,
        connectionTimeoutMs: timeout,
      }));
      await client.connect(transport, timeout ? { timeout } : undefined);
      const serverVersion = await client.getServerVersion();
      if (serverVersion?.name === MCP_SERVER_NAME) {
        throw new ClientConnectionError(name, new Error('Aborted to prevent circular dependency'));
      }
      if (signal.aborted) {
        throw new Error(`Backend recovery cancelled for ${name}`);
      }
      const recoveredClient = client;
      const recoveredTransport = transport;

      return {
        pid: this.getTransportPid(recoveredTransport),
        activate: () => {
          this.recordConnectedClient(name, { client: recoveredClient, transport: recoveredTransport });
          writeLocalDiagnostic('info', 'backend.supervision.recovery.connected', () => ({
            serverName: diagnosticServerName(name),
            transportType: recoveredTransport.constructor.name,
            serverVersion: serverVersion?.version,
            serverImplementation: serverVersion?.name,
          }));
        },
        dispose,
      };
    } catch (error) {
      writeLocalDiagnostic('error', 'backend.supervision.recovery.failed', () => ({
        serverName: diagnosticServerName(name),
        error,
      }));
      await dispose();
      throw sanitizeRuntimeScopeError(error);
    }
  }

  private applyBackendSupervisionState(name: string, snapshot: BackendSupervisionSnapshot): void {
    const connection = this.outboundConns.get(name);
    if (connection) {
      connection.supervision = snapshotSupervision(snapshot);
      writeLocalDiagnostic('info', 'backend.supervision.state.changed', () => ({
        serverName: diagnosticServerName(name),
        supervisionStatus: snapshot.state,
        attempt: snapshot.attempt,
        maxAttempts: snapshot.limit,
        nextRetryAt: snapshot.nextRetryAt?.toISOString(),
        exitCode: snapshot.lastExit?.code,
        exitSignal: snapshot.lastExit?.signal,
      }));
      if (snapshot.lastError) {
        writeLocalDiagnostic('warn', 'backend.supervision.recovery.error', () => ({
          serverName: diagnosticServerName(name),
          supervisionStatus: snapshot.state,
          attempt: snapshot.attempt,
          error: snapshot.lastError,
        }));
      }
      logger.info('clientManager.backend.stdio.supervision.state.changed.for.3a724099', {
        attempt: snapshot.attempt,
        error: snapshot.lastError,
      });
      if (snapshot.state === 'restarting') {
        connection.status = ClientStatus.Restarting;
        connection.capabilities = undefined;
        connection.instructions = undefined;
        if (snapshot.backendId.startsWith('static:')) {
          this.instructionAggregator?.removeServer({ source: 'mcpServers', name: connection.name }, name);
        }
      } else if (snapshot.state === 'crash-loop') {
        connection.status = ClientStatus.CrashLoop;
        connection.capabilities = undefined;
        connection.instructions = undefined;
        if (snapshot.backendId.startsWith('static:')) {
          this.instructionAggregator?.removeServer({ source: 'mcpServers', name: connection.name }, name);
        }
      } else if (snapshot.state === 'connected') {
        connection.status = ClientStatus.Connected;
      }
    }
    this.emit(ClientManagerEvent.BackendSupervisionStateChanged, name, snapshot);
    this.publishBackendAvailability(name, snapshot);
  }

  private publishBackendAvailability(name: string, snapshot?: BackendSupervisionSnapshot): void {
    try {
      void Promise.resolve(this.backendAvailabilityHandler?.(name, snapshot)).catch((_error) => {
        logger.warn('clientManager.failed.to.publish.backend.availability.for.9f2d28de');
        writeLocalDiagnostic('warn', 'backend.availability.publish.failed', () => ({
          serverName: diagnosticServerName(name),
          error: _error,
        }));
      });
    } catch (_error) {
      logger.warn('clientManager.failed.to.publish.backend.availability.for.9f2d28de', { error: _error });
      writeLocalDiagnostic('warn', 'backend.availability.publish.failed', () => ({
        serverName: diagnosticServerName(name),
        error: _error,
      }));
    }
  }

  private getTransportPid(transport: AuthProviderTransport): number | null {
    return (transport as AuthProviderTransport & { pid?: number | null }).pid ?? null;
  }

  private assertActive(): void {
    if (this.isShuttingDown) {
      throw new Error('ClientManager is shutting down');
    }
  }

  private async disposeConnectedClient(name: string, connected: ConnectedClient): Promise<void> {
    connected.client.onclose = undefined;
    try {
      await connected.client.close();
    } catch {
      await connected.transport.close().catch(() => undefined);
    }
    await this.shutdownUnusedOAuthProvider(name, connected.transport);
  }
}

function isUnknownMessageIdError(error: Error): boolean {
  return error.message.startsWith('Received a response for an unknown message ID:');
}

export default ClientManager;
