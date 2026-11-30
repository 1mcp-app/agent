import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';

import {
  authoritySlot,
  type BoundClientSession,
  matchesAuthorityContext,
  OAUTH_ATTEMPT_TTL_MS,
  type OAuthAuthority,
  type OAuthAuthorityContext,
  oauthAuthorityError,
  OAuthAuthorizationDeniedError,
  oauthDigest,
  sameAuthority,
} from '@src/auth/oauthAuthority.js';
import { oauthDiagnosticMessage, readOAuthDiagnostic } from '@src/auth/oauthDiagnostics.js';
import { createOAuthEndpointFetch, validateOAuthEndpoint } from '@src/auth/oauthEndpointFetch.js';
import { ClientSessionRepository } from '@src/auth/storage/clientSessionRepository.js';
import { createUpstreamOAuthStorage, type UpstreamOAuthStorage } from '@src/auth/storage/upstreamOAuthStorage.js';
import { AUTH_CONFIG } from '@src/constants.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { buildDiscoveryUrls, type OAuthClientProvider, type OAuthDiscoveryState } from '@src/sdk/legacy/client/auth.js';
import {
  type OAuthClientInformationFull,
  OAuthClientInformationFullSchema,
  type OAuthClientMetadata,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  type OAuthTokens,
  OAuthTokensSchema,
  OpenIdProviderDiscoveryMetadataSchema,
} from '@src/sdk/legacy/shared/auth.js';

// The SDK adds issuer after validating a response. Only wire fields identify its response ticket.
const tokenResponseSchema = OAuthTokensSchema.omit({ issuer: true });
const registrationResponseSchema = OAuthClientInformationFullSchema.omit({ issuer: true });

export interface OAuthClientConfig {
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  redirectUrl: string;
  issuer?: string;
  allowRootIssuerSlash?: boolean;
  insecureAllowIncompleteMetadata?: boolean;
  privateNetworkOrigins?: string[];
  clientMetadataUrl?: string;
  autoRegister?: boolean;
  credentialAuthority?: string;
  authority?: OAuthAuthorityContext;
  legacy?: boolean;
}

interface OAuthResponseTicket {
  generation: string;
  revision: number;
  requestVersion: number;
  ambiguous?: boolean;
}

interface AuthorizationOutcome {
  result: 'AUTHORIZED' | 'REDIRECT';
  generation: string;
  authorizationAttempt?: { url: string; key: string };
}
interface AuthorizationIntent {
  scope?: string;
  forceReauthorization?: boolean;
}
interface AuthorizationFlight {
  promise: Promise<AuthorizationOutcome>;
  intent: AuthorizationIntent;
}
const authorizations = new Map<string, AuthorizationFlight>();
const authorizationLanes = new Map<string, Promise<void>>();
const pendingRedirects = new Map<string, AuthorizationOutcome>();

/** Shared by the released modern and legacy SDK adapters. SDK cache objects are never authority. */
export class SDKOAuthClientProvider implements OAuthClientProvider {
  private readonly sessionRepository: ClientSessionRepository;
  private readonly fileStorage: UpstreamOAuthStorage;
  private readonly context?: OAuthAuthorityContext;
  private readonly slot?: string;
  private record?: BoundClientSession;
  private readonly verifiers = new Map<string, string>();
  private readonly callbacks = new AsyncLocalStorage<{ verifier: string; generation: string }>();
  private authorizationAttempt?: { url: string; key: string };
  private callbackTail: Promise<unknown> = Promise.resolve();
  private readonly operations = new AsyncLocalStorage<{
    failed: boolean;
    managed?: boolean;
    credential?: { generation: string; revision: number };
    discoveryIssuer?: string;
    diagnostic?: string;
    requestVersion?: number;
    responses: Record<'token' | 'registration' | 'discovery', Map<string, OAuthResponseTicket>>;
  }>();
  private sseEndpoint?: string;
  private readonly tokenRequests = new WeakMap<
    RequestInit,
    OAuthResponseTicket & { kind: 'token' | 'registration' | 'discovery'; discoveryIssuer?: string }
  >();
  private readonly tokenResponses = new Map<string, OAuthResponseTicket>();
  private readonly registrationResponses = new Map<string, OAuthResponseTicket>();
  private readonly discoveryResponses = new Map<string, OAuthResponseTicket>();
  // These tickets are process-local; a random key protects secret-bearing response correlation.
  private readonly responseKey = randomBytes(32);
  private readonly migration: Promise<void>;
  private readonly shutdownSignal = new AbortController();
  private claim?: string;
  readonly fetch: typeof fetch;

  constructor(
    private readonly serverName: string,
    private readonly config: OAuthClientConfig,
    sessionStoragePath?: string,
  ) {
    const runtimeScope = AgentConfigManager.getInstance().get('runtimeScopeStoragePath');
    this.fileStorage = createUpstreamOAuthStorage({
      baseDir: sessionStoragePath,
      runtimeScope: typeof runtimeScope === 'string' ? runtimeScope : undefined,
      mode: AgentConfigManager.getInstance().get('auth').credentialStore ?? 'file',
    });
    this.sessionRepository = new ClientSessionRepository(this.fileStorage);
    this.context = config.authority;
    this.slot = this.context ? authoritySlot(this.context) : undefined;
    const restore = () => {
      if (!this.slot || !this.context) return null;
      const generation = this.sessionRepository.getClaim(this.slot)?.generation ?? null;
      const stored = this.sessionRepository.getBound(this.slot);
      if (stored && stored.generation === generation && matchesAuthorityContext(stored.authority, this.context)) {
        if (!config.issuer || this.discoveryIssuersMatch(config.issuer, stored.authority.issuer)) this.record = stored;
      }
      return generation;
    };
    const alreadyReady = this.fileStorage.isReady();
    const observed = alreadyReady ? restore() : null;
    this.migration = this.fileStorage.ready().then(async () => {
      const observedGeneration = alreadyReady ? observed : restore();
      // Quarantine preserves unbound ownership: moving secrets never grants an authority.
      await this.sessionRepository.quarantine(serverName);
      if (this.slot && this.context)
        this.claim = await this.sessionRepository.claimContext(
          this.slot,
          this.context,
          observedGeneration,
          this.shutdownSignal.signal,
        );
    });
    void this.migration.catch(() => undefined);
    const endpointFetch = createOAuthEndpointFetch({
      resource: this.context?.route.url ?? 'https://invalid.invalid/',
      issuer: this.config.issuer,
      privateNetworkOrigins: this.config.privateNetworkOrigins,
      isResource: (url) => url.href === this.context?.route.url || url.href === this.sseEndpoint,
      acceptSseEndpoint:
        this.context?.route.kind === 'sse'
          ? (endpoint) => {
              const configured = new URL(this.context!.route.url);
              const target = new URL(endpoint, configured);
              if (target.origin !== configured.origin || target.username || target.password || target.hash)
                throw oauthAuthorityError();
              this.sseEndpoint = target.href;
            }
          : undefined,
      beforeRequest: (url, init) => this.prepareFetch(url, init),
      pinDestination: async (host, addresses, init) => {
        await this.migration;
        if (!this.slot || !this.claim) throw oauthAuthorityError();
        await this.sessionRepository.pinDestination(
          this.slot,
          this.tokenRequests.get(init)?.generation ?? this.claim,
          host,
          addresses,
        );
      },
      onFailure: (resourceRequest) => {
        const operation = this.operations.getStore();
        if (!resourceRequest && operation) operation.failed = true;
      },
      onDiagnostic: (resourceRequest, message) => {
        const operation = this.operations.getStore();
        if (readOAuthDiagnostic(message)?.httpStatus === 404) return;
        if (!resourceRequest && operation) operation.diagnostic ??= message;
      },
      validateResponseStatus: (status, init) => {
        if (status < 500) return;
        // Modern discovery treats a gateway 502 as an optional endpoint miss.
        if (status === 502 && !this.config.legacy) return;
        const ticket = this.tokenRequests.get(init);
        if (ticket?.kind !== 'discovery' || !ticket.discoveryIssuer) return;
        // Terminal AS failures otherwise escape before the SDK saves discovery state.
        throw new Error(oauthDiagnosticMessage('metadata_http_error', status));
      },
      response: (value, _url, init) => {
        const ticket = this.tokenRequests.get(init);
        if (!ticket) return;
        if (ticket.kind === 'token') {
          const tokens = { ...value };
          if (tokens.refresh_token === undefined)
            tokens.refresh_token = new URLSearchParams(String(init.body ?? '')).get('refresh_token') ?? undefined;
          const key = this.responseDigest(tokenResponseSchema.parse(tokens));
          this.recordResponse(this.responseMap('token'), key, ticket);
        } else if (ticket.kind === 'registration') {
          const key = this.responseDigest(registrationResponseSchema.parse({ ...this.clientMetadata, ...value }));
          this.recordResponse(this.responseMap('registration'), key, ticket);
        }
      },
      metadata: (value, url, init) => {
        const ticket = this.tokenRequests.get(init);
        if (!ticket || ticket.kind !== 'discovery') throw oauthAuthorityError();
        const validated = this.validateMetadata(value, url, ticket.discoveryIssuer);
        if (ticket.discoveryIssuer)
          this.recordResponse(this.responseMap('discovery'), this.discoveryKey(validated), ticket);
        return validated;
      },
    });
    this.fetch = async (input, init) => {
      const response = await endpointFetch(input, init);
      if (new URLSearchParams(String(init?.body ?? '')).get('grant_type') !== 'refresh_token' || response.ok)
        return response;
      const error = (await response.clone().json()) as { error?: string };
      const rejectionStatus = response.status === 400 || response.status === 401 || response.status === 403;
      if (rejectionStatus && ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(error.error ?? ''))
        return response;
      const operation = this.operations.getStore();
      if (operation) operation.failed = true;
      throw new Error(oauthDiagnosticMessage('network_failure'));
    };
  }

  /** The transport adapter owns the whole SDK call, including its internal retry. */
  async authorize(
    operation: () => Promise<'AUTHORIZED' | 'REDIRECT'>,
    callback = false,
    intent: AuthorizationIntent = {},
  ): Promise<'AUTHORIZED' | 'REDIRECT'> {
    await this.migration;
    this.shutdownSignal.signal.throwIfAborted();
    const run = () =>
      this.operations.run(
        {
          failed: false,
          managed: true,
          responses: { token: new Map(), registration: new Map(), discovery: new Map() },
        },
        async () => {
          const result = await operation();
          this.assertOperation();
          return { result, generation: this.claim!, authorizationAttempt: this.authorizationAttempt };
        },
      );
    if (callback) return (await this.untilShutdown(this.serializeAuthorization(run))).result;
    const key = this.authorizationKey();
    const cached = pendingRedirects.get(key);
    if (cached) {
      try {
        this.acceptAuthorizationOutcome(cached);
      } catch {
        pendingRedirects.delete(key);
      }
      if (this.getPendingAuthorizationUrl() && this.authorizationSatisfies(cached, intent)) return 'REDIRECT';
      pendingRedirects.delete(key);
      if (!this.getPendingAuthorizationUrl()) this.authorizationAttempt = undefined;
    }
    let flight = authorizations.get(key);
    const joined = flight !== undefined;
    if (!flight) {
      flight = { promise: this.untilShutdown(this.serializeAuthorization(run)), intent };
      authorizations.set(key, flight);
      const owned = flight;
      void flight.promise
        .finally(() => {
          if (authorizations.get(key) === owned) authorizations.delete(key);
        })
        .catch(() => undefined);
    }
    const outcome = await this.untilShutdown(flight.promise);
    this.acceptAuthorizationOutcome(outcome);
    if (joined && !this.authorizationSatisfies(outcome, intent, flight.intent))
      return this.authorize(operation, false, intent);
    if (outcome.result === 'REDIRECT') {
      if (pendingRedirects.size >= 128) pendingRedirects.delete(pendingRedirects.keys().next().value!);
      pendingRedirects.set(key, outcome);
    }
    return outcome.result;
  }

  private authorizationKey(): string {
    return JSON.stringify([this.fileStorage.getActivationKey(), this.slot, this.context]);
  }

  /** Serialization covers credential writers; only ordinary auth callers share results. */
  private async serializeAuthorization<T>(operation: () => Promise<T>): Promise<T> {
    const key = this.authorizationKey();
    const generation = this.claim;
    const previous = authorizationLanes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const owned = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => owned);
    authorizationLanes.set(key, tail);
    void tail.then(() => {
      if (authorizationLanes.get(key) === tail) authorizationLanes.delete(key);
    });
    try {
      await this.untilShutdown(previous);
      this.shutdownSignal.signal.throwIfAborted();
      if (
        !this.slot ||
        this.claim !== generation ||
        this.sessionRepository.getClaim(this.slot)?.generation !== generation
      )
        throw oauthAuthorityError();
      this.current();
      return await operation();
    } finally {
      release();
    }
  }

  private authorizationSatisfies(
    outcome: AuthorizationOutcome,
    intent: AuthorizationIntent,
    owner?: AuthorizationIntent,
  ): boolean {
    const includes = (scope?: string) => !intent.scope?.split(' ').some((item) => !scope?.split(' ').includes(item));
    if (outcome.result === 'REDIRECT') {
      const scope = outcome.authorizationAttempt
        ? (new URL(outcome.authorizationAttempt.url).searchParams.get('scope') ?? undefined)
        : undefined;
      return includes(scope);
    }
    if (!intent.forceReauthorization) return true;
    if (owner?.forceReauthorization && includes(owner.scope)) return true;
    return includes(this.tokens()?.scope);
  }

  private acceptAuthorizationOutcome(outcome: AuthorizationOutcome): void {
    this.shutdownSignal.signal.throwIfAborted();
    const current = this.slot ? this.sessionRepository.getBound(this.slot) : null;
    if (
      !current ||
      !this.context ||
      this.sessionRepository.getClaim(this.slot!)?.generation !== outcome.generation ||
      current.generation !== outcome.generation ||
      !matchesAuthorityContext(current.authority, this.context)
    )
      throw oauthAuthorityError();
    if (this.config.issuer && !this.discoveryIssuersMatch(current.authority.issuer, this.config.issuer))
      throw oauthAuthorityError();
    if (outcome.result === 'AUTHORIZED' && !current.tokens) throw oauthAuthorityError();
    this.record = current;
    this.claim = current.generation;
    this.authorizationAttempt = outcome.authorizationAttempt;
  }

  private async untilShutdown<T>(operation: Promise<T>): Promise<T> {
    const signal = this.shutdownSignal.signal;
    signal.throwIfAborted();
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(oauthAuthorityError());
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([operation, stopped]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  get redirectUrl(): string {
    return this.config.redirectUrl || '';
  }
  get clientMetadataUrl(): string | undefined {
    return this.config.clientMetadataUrl;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `1MCP Agent - ${this.serverName}`,
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.config.clientSecret ? 'client_secret_post' : 'none',
      scope: this.config.scopes?.join(' ') ?? AUTH_CONFIG.CLIENT.OAUTH.DEFAULT_SCOPES.join(' '),
    };
  }

  clientInformation(ctx?: { issuer: string }): (OAuthClientInformationFull & { issuer?: string }) | undefined {
    this.checkIssuer(ctx);
    if (this.record) this.requireCurrent();
    if (this.config.clientId) {
      return {
        ...this.clientMetadata,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        ...(this.record ? { issuer: this.record.authority.issuer } : {}),
      };
    }
    const record = this.current();
    if (!record?.clientInfo) return undefined;
    try {
      return {
        ...OAuthClientInformationFullSchema.parse(JSON.parse(record.clientInfo)),
        issuer: record.authority.issuer,
      };
    } catch {
      throw oauthAuthorityError();
    }
  }

  async saveClientInformation(clientInfo: OAuthClientInformationFull, ctx?: { issuer: string }): Promise<void> {
    this.assertOperation();
    this.checkIssuer(ctx);
    const record = this.requireCurrent();
    this.checkCredentialIssuer(clientInfo.issuer, record.authority.issuer);
    if (this.config.clientId) return;
    const parsed = registrationResponseSchema.parse({ ...this.clientMetadata, ...clientInfo });
    const key = this.responseDigest(parsed);
    const ticket = this.responseMap('registration').get(key);
    this.responseMap('registration').delete(key);
    if (!ticket && parsed.client_id !== this.config.clientMetadataUrl) throw oauthAuthorityError();
    if (ticket && (ticket.ambiguous || ticket.generation !== record.generation)) throw oauthAuthorityError();
    this.record = await this.sessionRepository.updateBound(
      this.slot!,
      record.generation,
      (current) => {
        this.shutdownSignal.signal.throwIfAborted();
        if (ticket && current.revision !== ticket.revision) throw oauthAuthorityError();
        current.clientInfo = JSON.stringify(parsed);
        current.revision++;
      },
      ticket?.requestVersion ?? this.operations.getStore()?.requestVersion,
    );
    this.advanceOperation();
  }

  tokens(ctx?: { issuer: string }): OAuthTokens | undefined {
    this.checkIssuer(ctx);
    const record = this.current();
    if (!record?.tokens) return undefined;
    const operation = this.operations.getStore();
    if (operation) operation.credential = { generation: record.generation, revision: record.revision };
    try {
      return { ...OAuthTokensSchema.parse(JSON.parse(record.tokens)), issuer: record.authority.issuer } as OAuthTokens;
    } catch {
      throw oauthAuthorityError();
    }
  }

  async saveTokens(tokens: OAuthTokens, ctx?: { issuer: string }): Promise<void> {
    try {
      await this.saveValidatedTokens(tokens, ctx);
    } catch (error) {
      const operation = this.operations.getStore();
      if (operation) operation.failed = true;
      throw error;
    }
  }

  private async saveValidatedTokens(tokens: OAuthTokens, ctx?: { issuer: string }): Promise<void> {
    this.assertOperation();
    this.checkIssuer(ctx);
    const record = this.requireCurrent();
    this.checkCredentialIssuer(tokens.issuer, record.authority.issuer);
    const parsed = tokenResponseSchema.parse(tokens);
    if (this.config.scopes && parsed.scope?.split(' ').some((scope) => !this.config.scopes!.includes(scope)))
      throw oauthAuthorityError();
    const responseKey = this.responseDigest(parsed);
    const ticket = this.responseMap('token').get(responseKey);
    this.responseMap('token').delete(responseKey);
    if (!ticket || ticket.ambiguous || ticket.generation !== record.generation) this.rejectOperation();
    const expectedRevision = ticket.revision;
    this.record = await this.sessionRepository.updateBound(
      this.slot!,
      record.generation,
      (current) => {
        this.shutdownSignal.signal.throwIfAborted();
        if (current.revision !== expectedRevision) throw oauthAuthorityError();
        current.tokens = JSON.stringify(parsed);
        current.revision++;
      },
      ticket.requestVersion,
    );
    this.authorizationAttempt = undefined;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    this.shutdownSignal.signal.throwIfAborted();
    const record = this.current();
    const expected = this.operations.getStore()?.credential;
    this.authorizationAttempt = undefined;
    this.verifiers.clear();
    if (!record) return;
    this.record = await this.sessionRepository.updateBound(this.slot!, record.generation, (current) => {
      this.shutdownSignal.signal.throwIfAborted();
      if (expected && (current.generation !== expected.generation || current.revision !== expected.revision))
        throw oauthAuthorityError();
      current.generation = randomUUID();
      current.revision++;
      current.attempts = {};
      if (scope !== 'verifier') current.tokens = undefined;
      if (scope === 'all' || scope === 'client' || scope === 'discovery') current.clientInfo = undefined;
      if (scope === 'all' || scope === 'discovery') current.discovery = '';
    });
    this.claim = this.record.generation;
    const operation = this.operations.getStore();
    if (operation) operation.credential = { generation: this.record.generation, revision: this.record.revision };
    // In-flight work retains its old revision and cannot publish into this generation.
  }

  credentialSnapshot(): { generation: string; revision: number } | undefined {
    const record = this.current();
    return record ? { generation: record.generation, revision: record.revision } : undefined;
  }

  async invalidateRejectedTokens(expected: { generation: string; revision: number } | undefined): Promise<boolean> {
    await this.migration;
    if (!expected || !this.slot) return false;
    return this.serializeAuthorization(() =>
      this.sessionRepository.invalidateBoundTokens(this.slot!, expected, this.shutdownSignal.signal),
    );
  }

  state(): string {
    return randomUUID();
  }
  saveCodeVerifier(verifier: string): void {
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || this.verifiers.size >= 32) throw oauthAuthorityError();
    this.verifiers.set(createHash('sha256').update(verifier).digest('base64url'), verifier);
  }
  codeVerifier(): string {
    const callback = this.callbacks.getStore();
    if (!callback || callback.generation !== this.requireCurrent().generation) throw oauthAuthorityError();
    return callback.verifier;
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    this.assertOperation();
    const record = this.requireCurrent();
    const target = new URL(url);
    const state = target.searchParams.get('state');
    const challenge = target.searchParams.get('code_challenge');
    const verifier = challenge ? this.verifiers.get(challenge) : undefined;
    target.search = '';
    const endpoint = new URL(record.authority.authorizationEndpoint);
    endpoint.search = '';
    if (
      target.href !== endpoint.href ||
      !state ||
      !verifier ||
      url.searchParams.get('redirect_uri') !== this.redirectUrl ||
      url.searchParams.get('resource') !== record.authority.resource
    )
      throw oauthAuthorityError();
    this.assertScopes(url.searchParams.get('scope'));
    await this.sessionRepository.addAttempt(this.slot!, record.generation, state, {
      authority: record.authority,
      generation: record.generation,
      redirect: this.redirectUrl,
      verifier,
      createdAt: Date.now(),
      expires: Date.now() + OAUTH_ATTEMPT_TTL_MS,
      consumed: false,
    });
    this.verifiers.delete(challenge!);
    this.authorizationAttempt = { url: url.toString(), key: oauthDigest(state) };
  }
  getAuthorizationUrl(): string | undefined {
    return this.authorizationAttempt?.url;
  }
  /** Only a live, unconsumed attempt owned by this provider can be resumed. */
  getPendingAuthorizationUrl(): string | undefined {
    const authorization = this.authorizationAttempt;
    if (!authorization) return undefined;
    const record = this.current();
    if (!record) return undefined;
    // The durable key was bound to this URL at creation, before it was exposed
    // through transport/provider APIs. Resumption never reinterprets a URL.
    const attempt = record.attempts[authorization.key];
    if (!attempt || attempt.consumed || attempt.expires <= Date.now()) return undefined;
    if (attempt.generation !== record.generation || !sameAuthority(attempt.authority, record.authority))
      return undefined;
    if (attempt.redirect !== this.redirectUrl) return undefined;
    return this.authorizationAttempt?.url;
  }
  clearAuthorizationUrl(): void {
    this.authorizationAttempt = undefined;
  }

  /** Validation and durable consumption happen before the SDK can see a code, for both eras. */
  async withAuthorizationCallback<T>(response: URLSearchParams, operation: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      await this.migration;
      const record = this.requireCurrent();
      for (const key of ['state', 'code', 'iss', 'error', 'redirect_uri']) {
        if (response.getAll(key).length > 1) throw oauthAuthorityError();
      }
      const state = response.get('state');
      if (!state) throw oauthAuthorityError();
      const attempt = await this.sessionRepository.consumeAttempt(this.slot!, record.generation, state, (candidate) => {
        if (
          !sameAuthority(candidate.authority, record.authority) ||
          candidate.generation !== record.generation ||
          candidate.redirect !== this.redirectUrl
        )
          throw oauthAuthorityError();
        const redirect = response.get('redirect_uri');
        if (redirect && redirect !== candidate.redirect) throw oauthAuthorityError();
        const issuer = response.get('iss');
        if (candidate.authority.requireIssuer && !issuer) throw oauthAuthorityError();
        if (issuer !== null && issuer !== candidate.authority.issuer) throw oauthAuthorityError();
        if (!response.get('code') && !response.get('error')) throw oauthAuthorityError();
      });
      if (response.has('error'))
        throw new OAuthAuthorizationDeniedError(
          response.get('error') === 'access_denied' ? 'access_denied' : 'provider_error',
        );
      return this.callbacks.run({ verifier: attempt.verifier, generation: attempt.generation }, operation);
    };
    const pending = this.callbackTail.then(run, run);
    this.callbackTail = pending.catch(() => undefined);
    return pending;
  }

  async bindAdminReturn(state: string, origin: string): Promise<void> {
    const record = this.requireCurrent();
    await this.sessionRepository.updateBound(this.slot!, record.generation, (current) => {
      const attempt = current.attempts[oauthDigest(state)];
      if (!attempt || attempt.consumed || attempt.expires <= Date.now()) throw oauthAuthorityError();
      attempt.adminReturnOrigin = origin;
    });
  }
  getAdminReturn(state: string): string | undefined {
    const attempt = this.current()?.attempts[oauthDigest(state)];
    return attempt && attempt.consumed && attempt.expires > Date.now() ? attempt.adminReturnOrigin : undefined;
  }

  async validateResourceURL(serverUrl: string | URL, resource?: string): Promise<URL> {
    return this.selectResourceURL(serverUrl, resource);
  }

  private selectResourceURL(serverUrl: string | URL, resource?: string): URL {
    try {
      const configured = new URL(this.context?.route.url ?? serverUrl);
      configured.hash = '';
      const requested = new URL(serverUrl);
      requested.hash = '';
      if (requested.href !== configured.href) throw oauthAuthorityError();
      if (resource === undefined) return configured;
      const advertised = new URL(resource);
      if (advertised.username || advertised.password || resource.includes('#')) throw oauthAuthorityError();
      if (advertised.origin !== configured.origin || advertised.search !== configured.search)
        throw oauthAuthorityError();
      // Resource Indicators may describe a parent resource; the transport route remains exact.
      const resourcePath = advertised.pathname.endsWith('/') ? advertised.pathname : advertised.pathname + '/';
      const routePath = configured.pathname.endsWith('/') ? configured.pathname : configured.pathname + '/';
      if (configured.pathname.length < advertised.pathname.length || !routePath.startsWith(resourcePath))
        throw oauthAuthorityError();
      return advertised;
    } catch {
      throw oauthAuthorityError();
    }
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    // A new SDK auth operation may retry transient transport failures. The failed
    // operation itself remains blocked from inferred fallback or credential writes.
    if (!this.operations.getStore()?.managed)
      this.operations.enterWith({
        failed: false,
        responses: { token: new Map(), registration: new Map(), discovery: new Map() },
      });
    const current = this.current();
    // Refresh/new authorization re-discovers current destinations. Only a validated
    // callback resumes the exact discovery snapshot captured by its durable attempt.
    if (!this.callbacks.getStore() || !current?.discovery) return undefined;
    try {
      const state = JSON.parse(current.discovery) as OAuthDiscoveryState;
      this.operations.getStore()!.discoveryIssuer = state.authorizationServerUrl;
      return state;
    } catch {
      throw oauthAuthorityError();
    }
  }
  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    try {
      await this.saveValidatedDiscoveryState(state);
      const operation = this.operations.getStore();
      if (operation) operation.diagnostic = undefined;
    } catch (error) {
      const diagnostic = this.operations.getStore()?.diagnostic;
      if (diagnostic) throw new Error(diagnostic);
      throw error;
    }
  }

  private async saveValidatedDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.migration;
    this.assertOperation();
    if (!this.context || !this.slot) throw oauthAuthorityError();
    const metadata = state.authorizationServerMetadata;
    let requestVersion = this.operations.getStore()?.requestVersion;
    if (metadata) {
      const key = this.discoveryKey(metadata as unknown as Record<string, unknown>);
      const ticket = this.responseMap('discovery').get(key);
      this.responseMap('discovery').delete(key);
      if (ticket && (ticket.ambiguous || ticket.generation !== this.claim)) throw oauthAuthorityError();
      if (ticket) requestVersion = ticket.requestVersion;
    }
    const discoveryIssuer = state.authorizationServerUrl;
    const issuer = metadata?.issuer ?? discoveryIssuer;
    if (this.config.issuer && !this.discoveryIssuersMatch(this.config.issuer, issuer)) throw oauthAuthorityError();
    if (!this.discoveryIssuersMatch(discoveryIssuer, issuer)) throw oauthAuthorityError();
    const advertised = state.resourceMetadata?.authorization_servers;
    if (advertised?.length) {
      if (!this.discoveryIssuersMatch(this.selectDiscoveryIssuer(advertised), issuer)) throw oauthAuthorityError();
    } else if (!this.config.legacy && !this.config.issuer) {
      if (this.config.insecureAllowIncompleteMetadata !== true) throw oauthAuthorityError();
      if (!metadata) throw oauthAuthorityError();
      if (new URL(issuer).origin !== new URL(this.context.route.url).origin) throw oauthAuthorityError();
    }
    const issuerUrl = validateOAuthEndpoint(
      issuer,
      this.context.route.url,
      undefined,
      this.config.issuer,
      this.config.privateNetworkOrigins,
    );
    if (issuerUrl.search || issuerUrl.hash) throw oauthAuthorityError();
    const fallback = this.config.legacy && issuerUrl.origin === new URL(this.context.route.url).origin;
    if (!metadata && !fallback) throw oauthAuthorityError();
    const resource = await this.validateResourceURL(this.context.route.url, state.resourceMetadata?.resource);
    const endpoint = (value: string | undefined, pathname: string): string => {
      if (!value && !fallback) throw oauthAuthorityError();
      return validateOAuthEndpoint(
        value ?? new URL(pathname, issuerUrl).href,
        this.context!.route.url,
        value ? undefined : issuerUrl.origin,
        this.config.issuer,
        this.config.privateNetworkOrigins,
      ).href;
    };
    let registrationEndpoint: string | undefined;
    if (metadata?.registration_endpoint) registrationEndpoint = endpoint(metadata.registration_endpoint, '/register');
    else if (!metadata && fallback) registrationEndpoint = endpoint(undefined, '/register');
    const authority: OAuthAuthority = {
      ...this.context,
      version: 1,
      issuer,
      resource: resource.href,
      authorizationEndpoint: endpoint(metadata?.authorization_endpoint, '/authorize'),
      tokenEndpoint: endpoint(metadata?.token_endpoint, '/token'),
      registrationEndpoint,
      requireIssuer:
        (metadata as { authorization_response_iss_parameter_supported?: boolean } | undefined)
          ?.authorization_response_iss_parameter_supported === true,
    };
    this.record = await this.sessionRepository.activate(
      this.slot,
      authority,
      JSON.stringify({ ...state, authorizationServerUrl: issuer }),
      this.claim!,
      requestVersion,
      this.shutdownSignal.signal,
    );
    this.claim = this.record.generation;
    this.advanceOperation();
  }

  private current(): BoundClientSession | undefined {
    if (!this.record || !this.slot || !this.context) return undefined;
    const current = this.sessionRepository.getBound(this.slot);
    if (this.sessionRepository.getClaim(this.slot)?.generation !== this.record.generation) throw oauthAuthorityError();
    if (
      !current ||
      current.generation !== this.record.generation ||
      !sameAuthority(current.authority, this.record.authority) ||
      !matchesAuthorityContext(current.authority, this.context)
    )
      throw oauthAuthorityError();
    return current;
  }
  private requireCurrent(): BoundClientSession {
    const current = this.current();
    if (!current) throw oauthAuthorityError();
    return current;
  }

  private selectDiscoveryIssuer(issuers: string[]): string {
    const approved = this.config.issuer ?? this.record?.authority.issuer;
    if (approved && issuers.includes(approved)) return approved;
    if (issuers.length !== 1) throw oauthAuthorityError();
    const [selected] = issuers;
    if (this.config.issuer && !this.discoveryIssuersMatch(selected, this.config.issuer)) throw oauthAuthorityError();
    return selected;
  }

  private discoveryIssuersMatch(left: string, right: string): boolean {
    if (left === right) return true;
    if (!this.config.allowRootIssuerSlash) return false;
    const bare = left.endsWith('/') ? right : left;
    const slashed = left.endsWith('/') ? left : right;
    return isBareHttpsAuthority(bare) && slashed === bare + '/';
  }

  private checkCredentialIssuer(stamp: string | undefined, issuer: string): void {
    if (stamp === undefined || stamp === issuer) return;
    // Legacy auth stamps the selected discovery URL, even when the published issuer uses
    // the other root-slash spelling. Only that operation's validated discovery may match.
    if (this.config.legacy && stamp === this.operations.getStore()?.discoveryIssuer) {
      if (this.discoveryIssuersMatch(stamp, issuer)) return;
    }
    throw oauthAuthorityError();
  }

  private checkIssuer(ctx?: { issuer: string }): void {
    if (!ctx) return;
    const issuer = this.record?.authority.issuer ?? this.config.issuer;
    if (!issuer || ctx.issuer !== issuer) throw oauthAuthorityError();
  }
  private assertScopes(scope: string | null): void {
    if (this.config.scopes && scope?.split(' ').some((item) => !this.config.scopes!.includes(item)))
      throw oauthAuthorityError();
  }

  private validateMetadata(
    value: Record<string, unknown>,
    url: URL,
    discoveryIssuer?: string,
  ): Record<string, unknown> {
    if (!this.context) throw oauthAuthorityError();
    if (!discoveryIssuer) {
      OAuthProtectedResourceMetadataSchema.parse(value);
      if (!Array.isArray(value.authorization_servers)) throw oauthAuthorityError();
      const issuers: unknown[] = value.authorization_servers;
      if (!issuers.length || issuers.length > 16) throw oauthAuthorityError();
      if (!issuers.every((issuer) => typeof issuer === 'string')) throw oauthAuthorityError();
      for (const issuer of issuers)
        validateOAuthEndpoint(
          issuer,
          this.context.route.url,
          undefined,
          this.config.issuer,
          this.config.privateNetworkOrigins,
        );
      const selected = this.selectDiscoveryIssuer(issuers);
      if (typeof value.resource !== 'string') throw oauthAuthorityError();
      this.selectResourceURL(this.context.route.url, value.resource);
      const operation = this.operations.getStore();
      if (operation) operation.discoveryIssuer = selected;
      return {
        ...value,
        // The modern SDK accepts either published spelling when its discovery URL ends in a slash.
        // Retain the advertised spelling in the operation for our own metadata validation.
        authorization_servers: [
          !this.config.legacy && this.config.allowRootIssuerSlash && isBareHttpsAuthority(selected)
            ? selected + '/'
            : selected,
        ],
        ...(this.config.scopes ? { scopes_supported: this.config.scopes } : {}),
      };
    }
    const discoveryType = buildDiscoveryUrls(discoveryIssuer).find(
      (candidate) => candidate.url.href === url.href,
    )?.type;
    if (this.config.insecureAllowIncompleteMetadata) {
      value = { ...value };
      if (value.issuer === undefined) value.issuer = discoveryIssuer;
      for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'jwks_uri']) {
        const endpoint = value[key];
        if (typeof endpoint !== 'string' || !endpoint) continue;
        if (URL.canParse(endpoint)) continue;
        const resolved = new URL(endpoint, discoveryIssuer);
        if (resolved.origin !== new URL(discoveryIssuer).origin) throw oauthAuthorityError();
        value[key] = resolved.href;
      }
    }
    if (discoveryType === 'oidc') OpenIdProviderDiscoveryMetadataSchema.parse(value);
    else OAuthMetadataSchema.parse(value);
    if (typeof value.issuer !== 'string' || !this.discoveryIssuersMatch(value.issuer, discoveryIssuer))
      throw oauthAuthorityError();
    const issuer = validateOAuthEndpoint(
      discoveryIssuer,
      this.context.route.url,
      undefined,
      this.config.issuer,
      this.config.privateNetworkOrigins,
    );
    if (
      issuer.origin !== url.origin ||
      (this.config.issuer && !this.discoveryIssuersMatch(discoveryIssuer, this.config.issuer))
    )
      throw oauthAuthorityError();
    for (const key of ['authorization_endpoint', 'token_endpoint']) {
      if (typeof value[key] !== 'string') throw oauthAuthorityError();
      validateOAuthEndpoint(
        value[key],
        this.context.route.url,
        undefined,
        this.config.issuer,
        this.config.privateNetworkOrigins,
      );
    }
    for (const key of ['registration_endpoint', 'jwks_uri']) {
      if (value[key] === undefined) continue;
      if (typeof value[key] !== 'string') throw oauthAuthorityError();
      validateOAuthEndpoint(
        value[key],
        this.context.route.url,
        undefined,
        this.config.issuer,
        this.config.privateNetworkOrigins,
      );
    }
    return value;
  }

  private async prepareFetch(url: URL, init: RequestInit): Promise<RequestInit> {
    await this.migration;
    this.shutdownSignal.signal.throwIfAborted();
    if (!this.context) throw oauthAuthorityError();
    init = {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, this.shutdownSignal.signal]) : this.shutdownSignal.signal,
    };
    const resource = new URL(this.context.route.url);
    const headers = new Headers(init.headers);
    const isDiscovery = (init.method ?? 'GET') === 'GET' && url.href !== resource.href && url.href !== this.sseEndpoint;
    if (isDiscovery) {
      this.assertOperation();
      const requestVersion = await this.reserveRequest();
      const operation = this.operations.getStore();
      const issuer = operation?.discoveryIssuer;
      const discoveryIssuer =
        issuer && buildDiscoveryUrls(issuer).some((candidate) => candidate.url.href === url.href) ? issuer : undefined;
      if (operation && !issuer) operation.discoveryIssuer = new URL('/', resource).href;
      const request: RequestInit = { ...init, headers: { accept: 'application/json' }, redirect: 'error' };
      this.tokenRequests.set(request, {
        generation: this.claim!,
        revision: this.record?.revision ?? 0,
        kind: 'discovery',
        discoveryIssuer,
        requestVersion,
      });
      return request;
    }
    // Resource requests need the generation check in pinDestination, not credential loading.
    if (url.href === resource.href || url.href === this.sseEndpoint) return { ...init, redirect: 'error' };
    const record = this.current();
    const isToken = record?.authority.tokenEndpoint === url.href;
    const isRegistration = record?.authority.registrationEndpoint === url.href;
    if (isToken || isRegistration) {
      this.assertOperation();
      const operation = this.operations.getStore();
      const requestVersion = await this.reserveRequest();
      if ((init.method ?? 'GET') !== 'POST') throw oauthAuthorityError();
      const safeHeaders = new Headers();
      safeHeaders.set('content-type', isToken ? 'application/x-www-form-urlencoded' : 'application/json');
      if (isToken) {
        const params = new URLSearchParams(String(init.body ?? ''));
        if (params.get('grant_type') === 'refresh_token') {
          const expected = operation?.credential;
          if (expected && (expected.generation !== record!.generation || expected.revision !== record!.revision))
            throw oauthAuthorityError();
          const stored = record!.tokens ? OAuthTokensSchema.parse(JSON.parse(record!.tokens)) : undefined;
          if (!stored?.refresh_token || params.get('refresh_token') !== stored.refresh_token)
            throw oauthAuthorityError();
        }
        if (operation) operation.credential = { generation: record!.generation, revision: record!.revision };
        if (params.get('resource') !== record!.authority.resource) throw oauthAuthorityError();
        this.assertScopes(params.get('scope'));
        if (params.get('grant_type') === 'authorization_code') {
          if (this.callbacks.getStore()?.generation !== record!.generation) throw oauthAuthorityError();
        }
        const client = this.clientInformation();
        const authorization = headers.get('authorization');
        if (authorization?.startsWith('Basic ') && client?.client_secret) {
          const expected = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;
          if (authorization !== expected) throw oauthAuthorityError();
          safeHeaders.set('authorization', authorization);
        }
        if (params.has('client_id') && params.get('client_id') !== client?.client_id) throw oauthAuthorityError();
        if (params.has('client_secret') && params.get('client_secret') !== client?.client_secret)
          throw oauthAuthorityError();
      } else {
        if (operation) operation.credential = { generation: record!.generation, revision: record!.revision };
        const registration = JSON.parse(String(init.body ?? '{}')) as { scope?: string };
        this.assertScopes(registration.scope ?? null);
        if (this.config.clientId || this.config.autoRegister === false) throw oauthAuthorityError();
      }
      const request: RequestInit = { ...init, headers: safeHeaders, redirect: 'error' };
      this.tokenRequests.set(request, {
        generation: record!.generation,
        revision: record!.revision,
        kind: isToken ? 'token' : 'registration',
        requestVersion,
      });
      return request;
    }
    throw oauthAuthorityError();
  }

  private responseMap(kind: 'token' | 'registration' | 'discovery'): Map<string, OAuthResponseTicket> {
    const operation = this.operations.getStore();
    if (operation) return operation.responses[kind];
    if (kind === 'token') return this.tokenResponses;
    if (kind === 'registration') return this.registrationResponses;
    return this.discoveryResponses;
  }

  private advanceOperation(): void {
    const operation = this.operations.getStore();
    if (operation && this.slot) operation.requestVersion = this.sessionRepository.getClaim(this.slot)?.requestVersion;
  }

  private rejectOperation(): never {
    const operation = this.operations.getStore();
    if (operation) operation.failed = true;
    throw new Error(operation?.diagnostic ?? oauthAuthorityError().message);
  }

  private assertOperation(): void {
    this.shutdownSignal.signal.throwIfAborted();
    const operation = this.operations.getStore();
    if (operation?.failed) throw new Error(operation.diagnostic ?? oauthAuthorityError().message);
  }

  private async reserveRequest(): Promise<number> {
    const requestVersion = await this.sessionRepository.reserveRequest(this.slot!, this.claim!);
    const operation = this.operations.getStore();
    if (operation) operation.requestVersion = requestVersion;
    return requestVersion;
  }

  private responseDigest(value: unknown): string {
    return createHmac('sha256', this.responseKey).update(JSON.stringify(value)).digest('hex');
  }

  private discoveryKey(metadata: Record<string, unknown>): string {
    return this.responseDigest([
      metadata.issuer,
      metadata.authorization_endpoint,
      metadata.token_endpoint,
      metadata.registration_endpoint,
    ]);
  }

  private recordResponse(target: Map<string, OAuthResponseTicket>, key: string, ticket: OAuthResponseTicket): void {
    if (target.size >= 32 && !target.has(key)) throw oauthAuthorityError();
    const previous = target.get(key);
    if (previous) {
      previous.ambiguous = true;
      return;
    }
    target.set(key, ticket);
  }

  async shutdown(): Promise<void> {
    this.shutdownSignal.abort();
    this.fileStorage.shutdown();
    await this.migration.catch(() => undefined);
  }
}

function isBareHttpsAuthority(value: string): boolean {
  return /^https:\/\/[^/?#@\\\s]+$/iu.test(value);
}
