import fs from 'fs';
import path from 'path';

import { SDKOAuthServerProvider } from '@src/auth/sdkOAuthServerProvider.js';
import { FileStorageService } from '@src/auth/storage/fileStorageService.js';
import { getInboundOAuthStoreReadiness } from '@src/auth/storage/inboundOAuthStorage.js';
import { getUpstreamOAuthStoreReadiness } from '@src/auth/storage/upstreamOAuthStorage.js';
import { resolveUpstreamOAuthStorageBaseDir } from '@src/auth/storage/upstreamOAuthStoragePath.js';
import { getAllServerTargets, resolveServerTarget } from '@src/commands/shared/baseConfigUtils.js';
import ConfigContext from '@src/config/configContext.js';
import ConfigManager from '@src/config/configManager.js';
import { McpConfigManager } from '@src/config/mcpConfigManager.js';
import {
  getGlobalConfigDir,
  HTTP_REQUEST_BODY_LIMIT,
  MCP_SERVER_VERSION,
  RATE_LIMIT_CONFIG,
  STORAGE_SUBDIRS,
  STREAMABLE_HTTP_ENDPOINT,
} from '@src/constants.js';
import { AsyncLoadingOrchestrator } from '@src/core/capabilities/asyncLoadingOrchestrator.js';
import type { TrustedTemplateContext } from '@src/core/context/templateContextTrust.js';
import { McpLoadingManager } from '@src/core/loading/mcpLoadingManager.js';
import { RuntimeIdentityService } from '@src/core/runtime/runtimeIdentityService.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import type { ConfiguredServerConfigDocument } from '@src/domains/admin/adminConfiguredServerService.js';
import { createAdminConnectivityChecker } from '@src/domains/admin/adminConnectivityChecker.js';
import { createAdminDomain } from '@src/domains/admin/adminDomain.js';
import { createAdminInstructionPreviewRuntime } from '@src/domains/admin/adminInstructionPreviewRuntime.js';
import { RuntimeConfiguredToolInspectionService } from '@src/domains/admin/runtimeConfiguredToolInspectionService.js';
import {
  type AdminMutationAvailability,
  type RuntimeScopeAdminLockHandle,
  tryAcquireRuntimeScopeAdminLock,
} from '@src/domains/admin/runtimeScopeAdminLock.js';
import { RuntimeServerManagerBackendRestartService } from '@src/domains/admin/runtimeServerManagerBackendRestartService.js';
import { getBackendLogBroker } from '@src/domains/backend-logs/backendLogRuntime.js';
import { createConfigChangeService } from '@src/domains/config-change/configChange.js';
import { PresetManager } from '@src/domains/preset/manager/presetManager.js';
import logger from '@src/logger/logger.js';
import { parseByteSize } from '@src/logger/loggingConfig.js';
import { mcpAuthRouter } from '@src/sdk/legacy/server/auth/router.js';
import { createModernInboundLegacyBridge } from '@src/sdk/legacy/transport/http/modernInboundLegacyBridge.js';
import errorHandler from '@src/transport/http/middlewares/errorHandler.js';
import { httpRequestBodyLogger, httpRequestLogger } from '@src/transport/http/middlewares/httpRequestLogger.js';
import { createMcpAvailabilityMiddleware } from '@src/transport/http/middlewares/mcpAvailabilityMiddleware.js';
import { createScopeAuthMiddleware } from '@src/transport/http/middlewares/scopeAuthMiddleware.js';
import {
  createSensitiveOperationLimiter,
  setupSecurityMiddleware,
} from '@src/transport/http/middlewares/securityMiddleware.js';
import tagsExtractor from '@src/transport/http/middlewares/tagsExtractor.js';
import { createAdminRoutes } from '@src/transport/http/routes/adminRoutes.js';
import {
  createApiRoutes,
  createCliTokenRoute,
  rejectBrowserOriginRequests,
} from '@src/transport/http/routes/apiRoutes.js';
import createHealthRoutes from '@src/transport/http/routes/healthRoutes.js';
import { setupModernHttpRoutes } from '@src/transport/http/routes/modernHttpRoutes.js';
import createOAuthRoutes, {
  createBackendOAuthAuthorizationFlow,
  createBackendOAuthDashboardProvider,
} from '@src/transport/http/routes/oauthRoutes.js';
import {
  createOperatorConsentGuard,
  createOperatorConsentRoutes,
} from '@src/transport/http/routes/operatorConsentRoutes.js';
import { createRuntimeIdentityRoutes } from '@src/transport/http/routes/runtimeIdentityRoutes.js';
import { setupSseRoutes } from '@src/transport/http/routes/sseRoutes.js';
import { setupStreamableHttpRoutes } from '@src/transport/http/routes/streamableHttpRoutes.js';
import { StreamableSessionRepository } from '@src/transport/http/storage/streamableSessionRepository.js';

import bodyParser from 'body-parser';
import cors from 'cors';
import express from 'express';
import { z } from 'zod';

// Interface compatible with both v7 and v8 of express-rate-limit
interface CompatibleRateLimitOptions {
  windowMs?: number;
  max?: number;
  message?: string | { error: string };
  standardHeaders?: boolean;
  legacyHeaders?: boolean;
  handler?: (req: express.Request, res: express.Response) => void;
}

const RequestHeaderSchema = z
  .object({
    host: z.union([z.string(), z.array(z.string())]).optional(),
    origin: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .passthrough();

function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return false;
  }

  try {
    const { hostname, protocol } = new URL(origin);
    const normalizedHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    const hostParts = normalizedHost.split('.');
    const isIPv4Loopback =
      hostParts.length === 4 &&
      hostParts[0] === '127' &&
      hostParts.every((part) => /^\d+$/.test(part) && Number(part) <= 255);

    return (
      (protocol === 'http:' || protocol === 'https:') &&
      (normalizedHost === 'localhost' || normalizedHost === '::1' || isIPv4Loopback)
    );
  } catch {
    return false;
  }
}

function readConfiguredServerConfigDocument(getConfigPath: () => string): ConfiguredServerConfigDocument | null {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8')) as ConfiguredServerConfigDocument;
}

function normalizeHostHeader(host: string | string[] | undefined): string | undefined {
  if (!host) {
    return undefined;
  }

  if (Array.isArray(host)) {
    return undefined;
  }

  const normalizedHost = host.toLowerCase();

  if (normalizedHost.startsWith('[')) {
    const end = normalizedHost.indexOf(']');
    if (end <= 0) {
      return undefined;
    }

    const remainder = normalizedHost.slice(end + 1);
    if (remainder && !/^:\d+$/.test(remainder)) {
      return undefined;
    }

    return normalizedHost.slice(1, end);
  }

  const colonCount = (normalizedHost.match(/:/g) || []).length;
  if (colonCount === 0) {
    return normalizedHost;
  }
  if (colonCount === 1) {
    return normalizedHost.split(':')[0];
  }

  return normalizedHost;
}

function isLoopbackHostname(hostname: string | undefined): boolean {
  if (!hostname) {
    return false;
  }

  const normalizedHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const hostParts = normalizedHost.split('.');
  const isIPv4Loopback =
    hostParts.length === 4 &&
    hostParts[0] === '127' &&
    hostParts.every((part) => /^\d+$/.test(part) && Number(part) <= 255);

  return normalizedHost === 'localhost' || normalizedHost === '::1' || isIPv4Loopback;
}

function isWildcardHostname(hostname: string | undefined): boolean {
  return hostname === '0.0.0.0' || hostname === '::';
}

function getUrlHostname(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }

  try {
    return normalizeHostHeader(new URL(url).hostname);
  } catch {
    return undefined;
  }
}

function getUrlOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function isHostAllowed(
  requestHost: string | undefined,
  externalHostname: string | undefined,
  boundHostname: string | undefined,
): boolean {
  if (externalHostname && requestHost === externalHostname) {
    return true;
  }

  if (
    isLoopbackHostname(requestHost) &&
    (isLoopbackHostname(externalHostname) || isLoopbackHostname(boundHostname) || isWildcardHostname(boundHostname))
  ) {
    return true;
  }

  return !externalHostname && Boolean(boundHostname) && requestHost === boundHostname;
}

function createLoopbackRequestGuard(configManager: AgentConfigManager): express.RequestHandler {
  return (req, res, next) => {
    const headers = RequestHeaderSchema.safeParse(req.headers);
    if (!headers.success) {
      res.status(403).json({ error: 'Forbidden host header' });
      return;
    }

    const externalHostname = getUrlHostname(configManager.get('externalUrl'));
    const boundHostname = normalizeHostHeader(configManager.get('host'));
    const requestHost = normalizeHostHeader(headers.data.host);

    if (!isHostAllowed(requestHost, externalHostname, boundHostname)) {
      res.status(403).json({ error: 'Forbidden host header' });
      return;
    }

    const origin = headers.data.origin;
    if (isLoopbackHostname(requestHost) && origin && (Array.isArray(origin) || !isLoopbackOrigin(origin))) {
      res.status(403).json({ error: 'Forbidden origin header' });
      return;
    }

    next();
  };
}

export function createModernHttpRequestPolicy(configManager: AgentConfigManager) {
  return {
    allowsHost: (host: string | undefined) => {
      const externalHostname = getUrlHostname(configManager.get('externalUrl'));
      const boundHostname = normalizeHostHeader(configManager.get('host'));
      return isHostAllowed(normalizeHostHeader(host), externalHostname, boundHostname);
    },
    allowsOrigin: (origin: string | undefined, host: string | undefined) => {
      if (!origin) return true;
      const requestHost = normalizeHostHeader(host);
      if (isLoopbackHostname(requestHost)) return isLoopbackOrigin(origin);
      const externalOrigin = getUrlOrigin(configManager.get('externalUrl'));
      if (externalOrigin) return getUrlOrigin(origin) === externalOrigin;
      const externalHostname = getUrlHostname(configManager.get('externalUrl'));
      const boundHostname = normalizeHostHeader(configManager.get('host'));
      const originHostname = getUrlHostname(origin);
      return originHostname === (externalHostname ?? boundHostname);
    },
  };
}

/**
 * ExpressServer orchestrates the HTTP/SSE transport layer for the MCP server.
 *
 * This class manages the Express application, authentication, and route setup.
 * It provides both HTTP and SSE transport options with optional OAuth 2.1 authentication.
 *
 * @example
 * ```typescript
 * const serverManager = await setupServer();
 * const expressServer = new ExpressServer(serverManager);
 * expressServer.start(3050, 'localhost');
 * ```
 */
/**
 * Body parsers for the inbound HTTP transport.
 *
 * `body-parser` defaults to a 100 KB limit, which rejects large JSON-RPC payloads such as
 * base64-encoded images or oversized tool arguments. The limit comes from configuration so a
 * deployment can raise it without patching the package.
 */
export function createBodyParserMiddlewares(limit: number | string): express.RequestHandler[] {
  const byteLimit = parseByteSize(limit);
  if (byteLimit === undefined || !Number.isFinite(byteLimit)) {
    throw new Error(
      `Invalid httpBodyLimit '${String(limit)}': expected a byte count or a size string like "100kb" or "25mb"`,
    );
  }
  return [bodyParser.json({ limit: byteLimit }), bodyParser.urlencoded({ extended: true, limit: byteLimit })];
}

export class ExpressServer {
  private app: express.Application;
  private serverManager: ServerManager;
  private loadingManager?: McpLoadingManager;
  private asyncOrchestrator?: AsyncLoadingOrchestrator;
  private oauthProvider: SDKOAuthServerProvider;
  private configManager: AgentConfigManager;
  private customTemplate?: string;
  private streamableSessionRepository: StreamableSessionRepository;
  private runtimeIdentityService: RuntimeIdentityService;
  private adminLock?: RuntimeScopeAdminLockHandle;

  /**
   * Creates a new ExpressServer instance.
   *
   * Initializes the Express application, sets up middleware, authentication,
   * and configures all routes for MCP transport and OAuth endpoints.
   *
   * @param serverManager - The server manager instance for handling MCP operations
   * @param loadingManager - Optional loading manager for async MCP server initialization
   * @param asyncOrchestrator - Optional async loading orchestrator for listChanged notifications
   * @param customTemplate - Optional custom template for instructions
   */
  constructor(
    serverManager: ServerManager,
    loadingManager?: McpLoadingManager,
    asyncOrchestrator?: AsyncLoadingOrchestrator,
    customTemplate?: string,
  ) {
    this.app = express();

    this.serverManager = serverManager;
    this.loadingManager = loadingManager;
    this.asyncOrchestrator = asyncOrchestrator;
    this.customTemplate = customTemplate;
    this.configManager = AgentConfigManager.getInstance();
    this.runtimeIdentityService = new RuntimeIdentityService({
      storageDir:
        this.configManager.get('runtimeScopeStoragePath') ?? this.configManager.get('auth').sessionStoragePath,
    });

    // Configure trust proxy setting before any middleware
    this.app.set('trust proxy', this.configManager.get('trustProxy'));

    // Initialize OAuth provider with custom session storage path if configured
    const sessionStoragePath = this.configManager.get('auth').sessionStoragePath;
    this.oauthProvider = new SDKOAuthServerProvider(
      sessionStoragePath,
      this.runtimeIdentityService.getRuntimeScopeId(),
    );

    // Initialize streamable session repository with 'transport' subdirectory
    const fileStorageService = new FileStorageService(sessionStoragePath, STORAGE_SUBDIRS.TRANSPORT);
    this.streamableSessionRepository = new StreamableSessionRepository(fileStorageService);

    this.setupMiddleware();
    try {
      this.setupRoutes();
    } catch (error) {
      this.adminLock?.release();
      this.adminLock = undefined;
      throw error;
    }
  }

  /**
   * Sets up Express middleware including CORS, body parsing, and error handling.
   *
   * Configures the basic middleware stack required for the MCP server:
   * - Enhanced security middleware (conditional based on feature flag)
   * - HTTP request logging for all requests
   * - Context extraction middleware for template processing
   * - CORS for cross-origin requests
   * - JSON body parsing
   * - Global error handling
   */
  private setupMiddleware(): void {
    // Conditionally apply enhanced security middleware (must be first if enabled)
    if (this.configManager.get('features').enhancedSecurity) {
      this.app.use(...setupSecurityMiddleware());
    }

    // Add HTTP request logging middleware (early in the stack for complete coverage)
    this.app.use(httpRequestLogger);
    this.app.use(createLoopbackRequestGuard(this.configManager));

    this.app.use(
      cors({
        origin: (origin, callback) => {
          callback(null, isLoopbackOrigin(origin) ? origin : false);
        },
      }),
    );
    this.app.use(...createBodyParserMiddlewares(this.configManager.get('httpBodyLimit') ?? HTTP_REQUEST_BODY_LIMIT));
    this.app.use(httpRequestBodyLogger);

    // Add error handling middleware
    this.app.use(errorHandler);
  }

  /**
   * Sets up all application routes including OAuth and MCP transport endpoints.
   *
   * Configures the following route groups:
   * - OAuth 2.1 endpoints (always available, auth can be disabled)
   * - Streamable HTTP transport routes with authentication middleware
   * - SSE transport routes with authentication middleware
   *
   * Logs the authentication status for debugging purposes.
   */
  private setupRoutes(): void {
    const getRuntimeIdentity = () =>
      this.runtimeIdentityService.getRuntimeIdentity({
        externalUrl: this.configManager.getUrl(),
        runtimeVersion: MCP_SERVER_VERSION,
      });

    this.app.use(
      '/.well-known/1mcp',
      createRuntimeIdentityRoutes({
        getRuntimeIdentity,
      }),
    );

    // Setup OAuth routes using SDK's mcpAuthRouter
    const issuerUrl = new URL(this.configManager.getUrl());
    const mcpResourceUrl = new URL(issuerUrl.href);
    mcpResourceUrl.pathname = `${issuerUrl.pathname.replace(/\/+$/, '')}${STREAMABLE_HTTP_ENDPOINT}`;

    const rateLimitConfig: CompatibleRateLimitOptions = {
      windowMs: this.configManager.get('rateLimit').windowMs,
      max: this.configManager.get('rateLimit').max,
      message: RATE_LIMIT_CONFIG.OAUTH.MESSAGE,
      standardHeaders: true,
      legacyHeaders: false,
    };

    // Get available scopes from MCP config
    const mcpConfigManager = McpConfigManager.getInstance();
    const availableTags = mcpConfigManager.getAvailableTags();

    // Convert tags to supported scopes
    const scopesSupported = availableTags.map((tag: string) => `tag:${tag}`);

    const resourceName = '1MCP Agent - Universal MCP Server Proxy';

    const authRouter = mcpAuthRouter({
      provider: this.oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl: mcpResourceUrl,
      scopesSupported,
      resourceName,
      authorizationOptions: {
        rateLimit: rateLimitConfig,
      },
      tokenOptions: {
        rateLimit: rateLimitConfig,
      },
      revocationOptions: {
        rateLimit: rateLimitConfig,
      },
      clientRegistrationOptions: {
        rateLimit: rateLimitConfig,
      },
    });
    // Retain root-level Protected Resource Metadata for /sse, /api/v1, and legacy clients
    // while authRouter serves RFC 9728 path-specific metadata at /.well-known/oauth-protected-resource/mcp.
    const rootProtectedResourceMetadata = {
      resource: issuerUrl.href,
      authorization_servers: [issuerUrl.href],
      scopes_supported: scopesSupported,
      resource_name: resourceName,
    };
    const rootProtectedResourceRouter = express.Router();
    rootProtectedResourceRouter.use((req, res, next) => {
      if (req.path !== '/') {
        next();
        return;
      }
      cors()(req, res, next);
    });
    rootProtectedResourceRouter.get('/', (_req, res) => {
      res.status(200).json(rootProtectedResourceMetadata);
    });
    // Protocol callbacks remain public; human consent is mounted after Admin identity exists.
    const oauthFlow = createBackendOAuthAuthorizationFlow(this.oauthProvider, this.loadingManager);
    const getOAuthDashboard = createBackendOAuthDashboardProvider(this.oauthProvider, this.loadingManager, oauthFlow);

    // Setup health check routes (no auth required for monitoring)
    const credentialMode = this.configManager.get('auth').credentialStore ?? 'file';
    const sessionStoragePath = this.configManager.get('auth').sessionStoragePath;
    const runtimeScope = this.configManager.get('runtimeScopeStoragePath') ?? sessionStoragePath;
    this.app.use(
      '/health',
      createHealthRoutes(this.loadingManager, this.configManager.get('health')?.rateLimit, () => ({
        inbound: getInboundOAuthStoreReadiness({ baseDir: sessionStoragePath, mode: credentialMode, runtimeScope }),
        upstream: getUpstreamOAuthStoreReadiness({
          baseDir: resolveUpstreamOAuthStorageBaseDir(sessionStoragePath),
          mode: credentialMode,
          runtimeScope,
        }),
      })),
    );

    const adminStorageDir =
      this.configManager.get('runtimeScopeStoragePath') ??
      this.configManager.get('auth').sessionStoragePath ??
      getGlobalConfigDir();
    const runtimeIdentity = getRuntimeIdentity();
    const adminConfig = this.configManager.get('admin');
    const adminEnabled = adminConfig?.enabled ?? true;
    const adminMutationAvailability = this.acquireAdminMutationAvailability(
      adminEnabled,
      runtimeIdentity.runtimeScopeId,
      adminStorageDir,
    );
    const adminConfigPath = ConfigContext.getInstance().getResolvedConfigPath();
    const getConfigPath = () => adminConfigPath;
    const configuredToolInspectionService = new RuntimeConfiguredToolInspectionService(this.serverManager);
    const adminDomain = createAdminDomain({
      runtimeScopeId: runtimeIdentity.runtimeScopeId,
      storageDir: adminStorageDir,
      sessionTtlMs: this.configManager.get('auth').sessionTtlMinutes * 60 * 1000,
      auditRetentionMs: adminConfig?.audit?.retentionMs,
      mutationAvailability: adminMutationAvailability,
      configChangeService: createConfigChangeService({
        getConfigPath,
        reloadConfig: async () => {
          const runtimeConfigManager = ConfigManager.getInstance(adminConfigPath);
          if (!runtimeConfigManager.isReloadEnabled()) {
            throw new Error('Configuration hot-reload is disabled');
          }
          await runtimeConfigManager.reloadConfig();
        },
      }),
      getConfigPath,
      readConfigDocument: () => readConfiguredServerConfigDocument(getConfigPath),
      readToolInventory: (input) => configuredToolInspectionService.read(input),
      refreshToolInventory: (input) => configuredToolInspectionService.refresh(input),
      getBackendSleep: (serverName) => this.serverManager.getClients().get(serverName)?.sleep,
      getTemplateActiveInstanceCount: (templateName) =>
        this.serverManager.getTemplateServerManager().getTemplateActiveInstanceCount(templateName),
      getTemplateActiveInstanceIdentities: (templateName) =>
        this.serverManager.getTemplateServerManager().getTemplateActiveInstanceIdentities(templateName),
      observeTemplateDefinitionRetirement: (templateName, instanceIdentities) =>
        this.serverManager
          .getTemplateServerManager()
          .observeTemplateDefinitionRetirement(templateName, instanceIdentities),
      checkConnectivity: createAdminConnectivityChecker(),
      presetManager: PresetManager.getInstance(path.dirname(adminConfigPath)),
      previewInstructions: createAdminInstructionPreviewRuntime(
        this.serverManager,
        PresetManager.getInstance(path.dirname(adminConfigPath)),
        (context) => {
          const trustMode = this.configManager.get('templateContext')?.trust ?? 'verified';
          if (trustMode === 'disabled') return undefined;
          // Authenticated Admin Console operators are authoritative for preview-only context.
          return context as TrustedTemplateContext;
        },
      ),
      getLegacyInitialization: () => this.customTemplate,
      getInstructionRenderFailures: () => this.serverManager.getInstructionAggregator()?.getRenderFailures() ?? {},
      readServerTargets: getAllServerTargets,
      runtimeBackendRestartService: new RuntimeServerManagerBackendRestartService({
        serverManager: this.serverManager,
        resolveTarget: resolveServerTarget,
      }),
      oauthFlow,
    });
    const consentGuard = createOperatorConsentGuard(adminDomain.adminService, adminEnabled);
    const oauthRoutes = createOAuthRoutes(this.oauthProvider, this.loadingManager, oauthFlow, consentGuard);
    this.app.use(createOperatorConsentRoutes(authRouter, oauthRoutes, consentGuard));
    this.app.use(authRouter);
    const issuerResourcePath = issuerUrl.pathname.replace(/\/+$/, '');
    if (issuerResourcePath) {
      this.app.use(`/.well-known/oauth-protected-resource${issuerResourcePath}`, rootProtectedResourceRouter);
    }
    this.app.use('/.well-known/oauth-protected-resource', rootProtectedResourceRouter);
    this.app.use('/oauth', oauthRoutes);
    const adminRoutes = createAdminRoutes({
      adminEnabled,
      adminService: adminDomain.adminService,
      configuredServerService: adminDomain.configuredServerService,
      instructionTemplateService: adminDomain.instructionTemplateService,
      presetService: adminDomain.presetService,
      backendRestartService: adminDomain.backendRestartService,
      oauthService: adminDomain.oauthService,
      adminMutationAvailability,
      getRuntimeIdentity,
      getOAuthDashboard,
      getBackendLogBroker,
      rateLimit: adminConfig?.rateLimit,
    });
    if (adminRoutes) {
      this.app.use('/admin', adminRoutes);
      this.app.get('/', (_req, res) => {
        res.redirect(302, '/admin');
      });
    }

    // CLI token endpoint (localhost-only, no auth middleware).
    // Reject browser-origin requests so a web page cannot silently obtain a full-scope token.
    this.app.post(
      '/api/auth/cli-token',
      rejectBrowserOriginRequests,
      createSensitiveOperationLimiter(),
      createCliTokenRoute(this.oauthProvider),
    );

    // Setup API routes (CLI-oriented fast endpoints, auth via scopeAuthMiddleware)
    const scopeAuthMiddleware = createScopeAuthMiddleware(this.oauthProvider);
    const mcpScopeAuthMiddleware = createScopeAuthMiddleware(this.oauthProvider, {
      resourcePath: STREAMABLE_HTTP_ENDPOINT,
    });
    const apiRouter = createApiRoutes(this.serverManager, scopeAuthMiddleware);
    this.app.use('/api/v1', apiRouter);

    // Setup MCP transport routes (auth is handled per-route via scopeAuthMiddleware)
    const router = express.Router();

    const availabilityMiddleware = createMcpAvailabilityMiddleware(this.loadingManager, {
      allowPartialAvailability: true,
      includeOAuthServers: false,
    });

    setupModernHttpRoutes(
      router,
      this.serverManager,
      [tagsExtractor, mcpScopeAuthMiddleware, availabilityMiddleware],
      createModernInboundLegacyBridge,
      createModernHttpRequestPolicy(this.configManager),
      undefined,
      this.configManager.get('inboundHttpEra'),
    );

    setupStreamableHttpRoutes(
      router,
      this.serverManager,
      this.streamableSessionRepository,
      mcpScopeAuthMiddleware,
      availabilityMiddleware,
      this.asyncOrchestrator,
      this.customTemplate,
    );
    setupSseRoutes(
      router,
      this.serverManager,
      scopeAuthMiddleware,
      availabilityMiddleware,
      this.asyncOrchestrator,
      this.customTemplate,
    );
    this.app.use(router);

    // Log authentication status
    if (this.configManager.get('features').auth) {
      logger.info('server.authentication.enabled.oauth.2.1.endpoints.available.via.sdk.2d8726c6');
    } else {
      logger.info('server.authentication.disabled.all.endpoints.accessible.without.auth.1dd4346d');
    }
  }

  /**
   * Starts the Express server on the specified port and host.
   *
   * Binds the Express application to the network interface and logs
   * the server status including authentication configuration.
   *
   * @param port - The port number to listen on
   * @param host - The host address to bind to
   */
  public start(onListening?: (error?: Error) => void): void {
    const { port, host } = this.configManager.getConfig();
    this.app.listen(port, host, (error?: Error) => {
      if (error) {
        onListening?.(error);
        return;
      }
      logger.info('server.server.is.running.on.port.with.http.sse.and.streamable.http.transport.b730b0c1');
      logger.info('server.oauth.management.dashboard.oauth.4eaf12e9');
      onListening?.();
    });
  }

  /**
   * Performs graceful shutdown of the Express server.
   *
   * Cleans up resources including:
   * - Authentication manager shutdown
   * - Session cleanup
   * - Timer cleanup
   * - Streamable session repository flush
   */
  public shutdown(): void {
    this.adminLock?.release();
    this.adminLock = undefined;
    this.oauthProvider.shutdown();
    this.streamableSessionRepository.stopPeriodicFlush();
  }

  private acquireAdminMutationAvailability(
    adminEnabled: boolean,
    runtimeScopeId: string,
    storageDir: string,
  ): AdminMutationAvailability {
    if (!adminEnabled) {
      return {
        available: false,
        reason: 'mutation_service_unavailable',
      };
    }

    const lock = tryAcquireRuntimeScopeAdminLock({ runtimeScopeId, storageDir });
    if (!lock.available) {
      return lock;
    }

    this.adminLock = lock;
    return { available: true };
  }
}
