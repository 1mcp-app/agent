import { PROTOCOL_VERSION_META_KEY, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { buildCliContext, generateStreamableSessionId } from '@src/commands/shared/cliContext.js';
import { MCP_SERVER_VERSION } from '@src/constants/mcp.js';
import type { TemplateContextProof } from '@src/core/context/templateContextTrust.js';
import {
  classifyProtocolEra,
  createGatewayFailure,
  type GatewayFailure,
  type ProtocolEraPin,
} from '@src/gateway/contracts/index.js';
import logger from '@src/logger/logger.js';
import { injectTraceContext, stripBaggage, withMcpTraceContext } from '@src/observability/tracing/context.js';
import { toProtocolJSONRPCMessage } from '@src/sdk/contracts/index.js';
import { StdioServerTransport } from '@src/sdk/legacy/server/stdio.js';
import { InitializeResultSchema, JSONRPCMessage } from '@src/sdk/legacy/types.js';
import { createSseWireLimitedFetch, registerSseWireLimitOwner } from '@src/transport/sseWireLimit.js';
import type { ClientInfo, ContextData } from '@src/types/context.js';
import { ClientInfoExtractor } from '@src/utils/client/clientInfoExtractor.js';

import { z } from 'zod';

const modernClientInfoSchema = z.object({ name: z.string(), version: z.string(), title: z.unknown().optional() });
const SESSION_TERMINATION_TIMEOUT_MS = 750;
const EOF_DRAIN_TIMEOUT_MS = 600;
const MAX_TRACKED_REQUESTS = 1024;

/**
 * STDIO Proxy Transport Options
 */
export interface StdioProxyTransportOptions {
  serverUrl: string;
  onClosed?: () => Promise<void>;
  bearerToken?: string;
  preset?: string;
  filter?: string;
  tags?: string[];
  timeout?: number;
  context?: ContextData;
  contextProof?: TemplateContextProof;
  createContextProof?: (context: ContextData) => Promise<TemplateContextProof | undefined>;
}

/**
 * Generate a secure mcp-session-id for the proxy with the correct prefix
 */
function generateMcpSessionId(): string {
  return generateStreamableSessionId();
}

/**
 * STDIO Proxy Transport
 *
 * Provides a STDIO interface that proxies all requests to a running 1MCP HTTP server.
 * Acts as a bridge between STDIO-only MCP clients and the centralized HTTP server.
 *
 * This implementation uses pure transport-to-transport forwarding without the Client layer,
 * to avoid conflicts with MCP protocol message handling.
 */
export class StdioProxyTransport {
  private stdioTransport: StdioServerTransport;
  private httpTransport: StreamableHTTPClientTransport;
  private isConnected = false;
  private httpStarted = false;
  private stdioStarted = false;
  private closePromise?: Promise<void>;
  private context: ContextData;
  private clientInfo: ClientInfo | null = null;
  private initializeIntercepted = false;
  private serverUrl: URL;
  private downstreamPin?: ProtocolEraPin;
  private legacyInitializeRequestId?: string | number;
  private legacyInitializeSeen = false;
  private legacyInitializeAmbiguous = false;
  private negotiatedSessionId?: string;
  // Each JSON-RPC peer chooses IDs independently.
  private readonly pendingRequests = {
    fromClient: new Set<string | number>(),
    fromServer: new Set<string | number>(),
    ambiguous: false,
  };
  private forwarding = 0;
  private drainTimer?: ReturnType<typeof setTimeout>;
  private readonly finishInput = () => {
    void this.close().catch(() => logger.error('stdioProxyTransport.error.closing.stdio.proxy.7c69038d'));
  };
  private readonly onStdinEnd = () => {
    // EOF ends input only. Give accepted frames and their replies time to drain.
    if (this.isIdle()) return this.finishInput();
    this.drainTimer = setTimeout(this.finishInput, EOF_DRAIN_TIMEOUT_MS);
  };

  private isIdle(): boolean {
    const { fromClient, fromServer, ambiguous } = this.pendingRequests;
    return !ambiguous && !fromClient.size && !fromServer.size && this.forwarding === 0;
  }

  private finishForwarding(): void {
    this.forwarding--;
    if (this.drainTimer && this.isIdle()) this.finishInput();
  }
  private readonly connectionTimestamp: string;

  constructor(private options: StdioProxyTransportOptions) {
    // Reset any previous state
    ClientInfoExtractor.reset();

    this.context =
      this.options.context ||
      buildCliContext({
        cwd: process.cwd(),
        projectRoot: process.cwd(),
        transportType: 'stdio-proxy',
        version: MCP_SERVER_VERSION,
        sessionId: generateMcpSessionId(),
      });
    this.connectionTimestamp =
      this.context.transport?.connectionTimestamp ?? this.context.timestamp ?? new Date().toISOString();

    logger.info('stdioProxyTransport.detected.proxy.context.2cbf19e3', { sessionId: this.context.sessionId });

    // Create STDIO server transport (for client communication)
    this.stdioTransport = new StdioServerTransport();

    // Prepare the server URL (no query parameters needed - using context headers)
    this.serverUrl = new URL(this.options.serverUrl);

    // Apply priority: preset > filter > tags (only one will be added)
    if (this.options.preset) {
      this.serverUrl.searchParams.set('preset', this.options.preset);
    } else if (this.options.filter) {
      this.serverUrl.searchParams.set('filter', this.options.filter);
    } else if (this.options.tags && this.options.tags.length > 0) {
      this.serverUrl.searchParams.set('tags', this.options.tags.join(','));
    }

    logger.info('stdioProxyTransport.proxy.connecting.with.meta.field.approach.7b806ac5');

    // Create HTTP transport with custom fetch that dynamically injects User-Agent
    // A fresh context ID is not an existing transport session; let initialize establish it.
    const trustedFetch = this.createDynamicHeaderFetch();
    this.httpTransport = new StreamableHTTPClientTransport(this.serverUrl, {
      fetch: createSseWireLimitedFetch(trustedFetch, () => this.httpTransport),
    });
    registerSseWireLimitOwner(this.httpTransport, trustedFetch);
  }

  /**
   * Start the proxy transport
   */
  async start(): Promise<void> {
    try {
      // CRITICAL: Set up message forwarding BEFORE starting transports
      // This ensures handlers are ready when messages start flowing
      this.setupMessageForwarding();

      // Start HTTP transport connection
      this.httpStarted = true;
      await this.httpTransport.start();
      if (this.closePromise) return this.closePromise;

      logger.info('stdioProxyTransport.connected.to.1mcp.http.server.a68b24a9');

      // Start STDIO transport
      this.stdioStarted = true;
      // The legacy stdio SDK handles data and errors but does not close on EOF.
      process.stdin.once('end', this.onStdinEnd);
      await this.stdioTransport.start();
      if (this.closePromise) return this.closePromise;
      this.isConnected = true;

      logger.info('stdioProxyTransport.stdio.proxy.started.successfully.a07d7f6c');
    } catch (error) {
      logger.error('stdioProxyTransport.failed.to.start.stdio.proxy.4f7542ea', { error: error });
      await this.close();
      throw error;
    }
  }

  /**
   * Set up HTTP transport message handlers
   * Extracted to allow re-setup after transport recreation
   */
  private setupHttpTransportMessageHandlers(): void {
    // Forward messages from HTTP server to STDIO client
    this.httpTransport.onmessage = async (message: JSONRPCMessage) =>
      withMcpTraceContext('params' in message ? message.params : undefined, async () => {
        this.forwarding++;
        try {
          this.observeUpstreamFrame(message);
          if ('result' in message) message = { ...message, result: stripBaggage(message.result) };
          // Forward to STDIO client
          await this.stdioTransport.send(
            ('method' in message ? { ...message, params: injectTraceContext(message.params) } : message) as never,
          );
        } catch (error) {
          logger.error('stdioProxyTransport.error.forwarding.http.message.to.stdio.8ee2e23a', { error });
          if (this.isProtocolFailure(error)) await this.failProtocolFrame(message, error);
        } finally {
          this.finishForwarding();
        }
      });

    // Handle errors from HTTP transport
    this.httpTransport.onerror = (_error: Error) => {
      logger.error('stdioProxyTransport.http.transport.error.f0ffb32a');
    };

    // Handle HTTP transport close
    this.httpTransport.onclose = async () => {
      logger.warn('stdioProxyTransport.http.server.connection.closed.18f12143');
      await this.close();
    };
  }

  /**
   * Set up bidirectional message forwarding between STDIO and HTTP
   */
  private setupMessageForwarding(): void {
    // Forward messages from STDIO client to HTTP server
    this.stdioTransport.onmessage = async (message: JSONRPCMessage) =>
      withMcpTraceContext('params' in message ? message.params : undefined, async () => {
        this.forwarding++;
        try {
          this.classifyDownstreamFrame(message);
          this.trackRequest(message, 'fromClient');
          if ('result' in message) message = { ...message, result: stripBaggage(message.result) };
          // Capture client facts once for the logical proxy session.
          if (!this.initializeIntercepted) {
            const clientInfo =
              this.extractModernClientInfo(message) ??
              ClientInfoExtractor.extractFromInitializeRequest(toProtocolJSONRPCMessage(message));
            if (clientInfo) {
              this.clientInfo = clientInfo;
              this.initializeIntercepted = true;

              if ('method' in message && message.method === 'initialize') {
                logger.info('stdioProxyTransport.extracted.client.info.from.initialize.request.3006194b');
              }

              // Client info is now available - custom fetch will dynamically inject
              // the updated User-Agent header for all subsequent HTTP requests
              logger.info(
                'stdioProxyTransport.client.info.extracted.user.agent.will.be.updated.for.all.requests.0f9d91f0',
              );
            }
          }

          // Add context metadata to message _meta field
          const enhancedMessage = await this.addContextMeta(
            'method' in message ? { ...message, params: injectTraceContext(message.params) } : message,
          );

          // Forward to HTTP server
          if (this.closePromise) return;
          await this.httpTransport.send(enhancedMessage as never);
          // An upstream request stays outstanding until HTTP accepts the reply.
          if (!('method' in message) && 'id' in message && message.id != null) {
            this.pendingRequests.fromServer.delete(message.id);
          }
        } catch (error) {
          logger.error('stdioProxyTransport.error.forwarding.stdio.message.to.http.a4e22130', { error });
          if (this.isProtocolFailure(error)) await this.failProtocolFrame(message, error);
        } finally {
          this.finishForwarding();
        }
      });

    // Set up HTTP transport message handlers
    this.setupHttpTransportMessageHandlers();

    // Handle errors from STDIO transport
    this.stdioTransport.onerror = (_error: Error) => {
      logger.error('stdioProxyTransport.stdio.transport.error.c61c2ede');
    };

    // Handle STDIO transport close
    this.stdioTransport.onclose = async () => {
      logger.info('stdioProxyTransport.stdio.transport.closed.6ca9f513');
      await this.close();
    };
  }

  private classifyDownstreamFrame(message: JSONRPCMessage): void {
    if (!('method' in message)) return;
    const params = message.params;
    const record = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : undefined;
    const meta =
      record && typeof record._meta === 'object' && record._meta !== null
        ? (record._meta as Record<string, unknown>)
        : undefined;
    const modernRevision = meta?.[PROTOCOL_VERSION_META_KEY];

    let evidence: { syntax: 'legacy' | 'modern'; revision: unknown };
    if (message.method === 'initialize') {
      evidence = { syntax: 'legacy', revision: record?.protocolVersion };
      // The SDK exposes a mutable session ID, not a request-scoped response header.
      // A second initialize makes ownership uncertain for the rest of this transport.
      if (this.legacyInitializeSeen) {
        this.legacyInitializeAmbiguous = true;
        this.negotiatedSessionId = undefined;
      }
      this.legacyInitializeSeen = true;
      this.legacyInitializeRequestId = 'id' in message ? message.id : undefined;
    } else if (modernRevision !== undefined) {
      evidence = { syntax: 'modern', revision: modernRevision };
    } else if (this.downstreamPin?.era === 'legacy') {
      return;
    } else {
      throw createGatewayFailure({
        kind: 'protocol',
        code: 'proxy_protocol_evidence_missing',
        message: 'The proxy request does not contain valid protocol era evidence',
      });
    }

    const classified = classifyProtocolEra(evidence);
    if (!classified.ok) throw classified.failure;
    if (
      this.downstreamPin &&
      (this.downstreamPin.era !== classified.value.era || this.downstreamPin.revision !== classified.value.revision)
    ) {
      throw createGatewayFailure({
        kind: 'protocol',
        code: 'proxy_protocol_era_conflict',
        message: 'The proxy downstream protocol era is already pinned',
      });
    }
    this.downstreamPin ??= classified.value;
  }

  private extractModernClientInfo(message: JSONRPCMessage): ClientInfo | null {
    if (!('method' in message) || message.method !== 'server/discover') return null;
    const params = message.params;
    if (typeof params !== 'object' || params === null) return null;
    const meta = params._meta;
    if (typeof meta !== 'object' || meta === null) return null;
    const parsed = modernClientInfoSchema.safeParse(meta['io.modelcontextprotocol/clientInfo']);
    if (!parsed.success) return null;
    return {
      name: parsed.data.name,
      version: parsed.data.version,
      title: typeof parsed.data.title === 'string' ? parsed.data.title : undefined,
    };
  }

  private trackRequest(message: JSONRPCMessage, origin: 'fromClient' | 'fromServer'): void {
    if (!('method' in message) || !('id' in message)) return;
    const pending = this.pendingRequests;
    if (pending.ambiguous) return;
    // Ambiguous IDs or excess outstanding work must fall back to server expiry.
    const oversized = typeof message.id === 'string' && message.id.length > 1024;
    const atCapacity = pending.fromClient.size + pending.fromServer.size >= MAX_TRACKED_REQUESTS;
    if (oversized || pending[origin].has(message.id) || atCapacity) {
      pending.ambiguous = true;
      pending.fromClient.clear();
      pending.fromServer.clear();
      return;
    }
    pending[origin].add(message.id);
  }

  private observeUpstreamFrame(message: JSONRPCMessage): void {
    if ('method' in message) return this.trackRequest(message, 'fromServer');
    if (!('id' in message)) return;
    if (typeof message.id !== 'number' && typeof message.id !== 'string') return;
    // HTTP send can resolve when an SSE response starts, before the request completes.
    this.pendingRequests.fromClient.delete(message.id);
    if (this.downstreamPin?.era !== 'legacy' || message.id !== this.legacyInitializeRequestId) return;
    this.legacyInitializeRequestId = undefined;
    if (!('result' in message)) return;
    const result = message.result;
    const revision =
      typeof result === 'object' && result !== null ? (result as Record<string, unknown>).protocolVersion : undefined;
    const classified = classifyProtocolEra({ syntax: 'legacy', revision });
    if (!classified.ok) {
      throw createGatewayFailure({
        kind: 'protocol',
        code: 'proxy_legacy_revision_mismatch',
        message: 'The proxy upstream selected an unsupported legacy protocol revision',
      });
    }
    this.downstreamPin = classified.value;
    this.httpTransport.setProtocolVersion(classified.value.revision);
    // Keep existing forwarding and version handling; only a complete result proves ownership.
    if (!this.legacyInitializeAmbiguous && InitializeResultSchema.safeParse(result).success) {
      this.negotiatedSessionId = this.httpTransport.sessionId;
    }
  }

  private isProtocolFailure(error: unknown): error is GatewayFailure {
    if (typeof error !== 'object' || error === null) return false;
    const candidate = error as Partial<GatewayFailure>;
    return candidate.kind === 'protocol' && typeof candidate.code === 'string';
  }

  private async failProtocolFrame(message: JSONRPCMessage, failure: GatewayFailure): Promise<void> {
    const id =
      'id' in message && (typeof message.id === 'string' || typeof message.id === 'number') ? message.id : null;
    try {
      await this.stdioTransport.send({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32_600,
          message: 'Proxy protocol negotiation failed',
          data: { code: failure.code },
        },
      } as never);
    } finally {
      await this.close();
    }
  }

  /**
   * Build User-Agent string with optional client info
   */
  private buildUserAgent(): string {
    const base = `1MCP-Proxy/${MCP_SERVER_VERSION}`;
    if (this.clientInfo) {
      const { name, version, title } = this.clientInfo;
      const clientString = title ? `${name}/${version} (${title})` : `${name}/${version}`;
      return `${base} ${clientString}`;
    }
    return base;
  }

  /**
   * Create a custom fetch function that dynamically injects User-Agent header
   *
   * This ensures the HTTP server sees updated client info for all requests after
   * the initialize message is processed. The custom fetch wraps the global fetch
   * and merges the current User-Agent (which includes client info if available)
   * with the request headers.
   *
   * Why custom fetch instead of requestInit?
   * - The SDK's StreamableHTTPClientTransport uses _fetch directly for all requests
   * - Updating requestInit after transport creation doesn't affect existing connections
   * - Custom fetch allows dynamic header injection without recreating the transport
   * - Avoids "Transport closed" errors from mid-session transport recreation
   *
   * @returns A fetch function that injects the current User-Agent header
   */
  private createDynamicHeaderFetch(): typeof fetch {
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      // Build current User-Agent (includes client info if available)
      const currentUserAgent = this.buildUserAgent();

      // Merge headers: preserve existing headers, add/update User-Agent
      const headers = new Headers(init?.headers);
      headers.set('User-Agent', currentUserAgent);
      // Modern requests have no initialize handshake to establish the signed logical session.
      if (this.downstreamPin?.era === 'modern' && this.context.sessionId) {
        headers.set('mcp-session-id', this.context.sessionId);
      }
      if (this.options.bearerToken) {
        headers.set('Authorization', `Bearer ${this.options.bearerToken}`);
      }

      // Create new init with updated headers
      const updatedInit: RequestInit = {
        ...init,
        headers,
        redirect: 'error',
      };

      // Call global fetch with updated headers
      return fetch(input, updatedInit);
    };
  }

  /**
   * Type guard to check if a JSON-RPC message is a request
   */
  private isRequest(message: JSONRPCMessage): message is JSONRPCMessage & {
    method: string;
    params?: Record<string, unknown>;
  } {
    return 'method' in message;
  }

  /**
   * Add context metadata to message using _meta field
   */
  private async addContextMeta(message: JSONRPCMessage): Promise<JSONRPCMessage> {
    // Create context with client info if available
    const contextWithClient = {
      ...this.context,
      ...(this.clientInfo && {
        transport: {
          ...this.context.transport,
          type: 'stdio-proxy',
          connectionTimestamp: this.connectionTimestamp,
          client: this.clientInfo,
        },
      }),
    };
    const contextProof = this.options.createContextProof
      ? await this.options.createContextProof(contextWithClient)
      : this.options.contextProof;

    // Only add _meta to messages that are requests (have params)
    if (this.isRequest(message) && message.params !== undefined) {
      const params = message.params as Record<string, unknown>;
      // Return a new message object with _meta field
      return {
        ...message,
        params: {
          ...params,
          _meta: {
            ...((params._meta as Record<string, unknown>) || {}), // Preserve existing _meta
            context: contextWithClient, // Add our context data
            ...(contextProof ? { contextProof } : {}),
          },
        },
      };
    }

    // Return original message for responses or requests without params
    return message;
  }

  private async retireSession(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SESSION_TERMINATION_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.httpTransport.terminateSession(), deadline]);
    } catch {
      // Best effort. Expiry remains the fallback if the server refuses termination.
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (!this.httpStarted && !this.stdioStarted && !this.isConnected) return;

    this.isConnected = false;
    this.closePromise = (async () => {
      process.stdin.off('end', this.onStdinEnd);
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
      this.httpTransport.onmessage = undefined;
      this.httpTransport.onerror = undefined;
      this.httpTransport.onclose = undefined;
      this.stdioTransport.onmessage = undefined;
      this.stdioTransport.onerror = undefined;
      this.stdioTransport.onclose = undefined;

      // This transport starts unseeded. Only retire its own negotiated legacy
      // session, never a logical context ID. Closing HTTP aborts a stalled DELETE.
      const ownsSession = this.negotiatedSessionId && this.httpTransport.sessionId === this.negotiatedSessionId;
      if (ownsSession && this.isIdle()) await this.retireSession();

      const closers: Array<Promise<void>> = [];
      if (this.httpStarted) closers.push(this.httpTransport.close());
      if (this.stdioStarted) closers.push(this.stdioTransport.close());
      this.httpStarted = false;
      this.stdioStarted = false;
      const outcomes = await Promise.allSettled(closers);
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') logger.error('stdioProxyTransport.error.closing.stdio.proxy.7c69038d');
      }
      if (outcomes.every((outcome) => outcome.status === 'fulfilled')) await this.options.onClosed?.();
      logger.info('stdioProxyTransport.stdio.proxy.closed.abcc8556');
    })();
    return this.closePromise;
  }
}
