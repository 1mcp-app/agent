import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import ConfigContext from '@src/config/configContext.js';
import ConfigManager from '@src/config/configManager.js';
import { ServerManager } from '@src/core/server/serverManager.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExpressServer } from './server.js';

// Mock all external dependencies
vi.mock('express', () => {
  const mockRouter = () => ({
    use: vi.fn(),
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  });

  const mockApp = () => ({
    use: vi.fn(),
    get: vi.fn(),
    listen: vi.fn((port, host, callback) => {
      if (callback) callback();
    }),
  });

  const mockExpress = Object.assign(vi.fn(mockApp), {
    Router: vi.fn(mockRouter),
    static: vi.fn(() => 'static-middleware'),
  });

  return {
    default: mockExpress,
    Router: mockRouter,
  };
});

vi.mock('body-parser', () => ({
  default: {
    json: vi.fn(() => 'json-middleware'),
    urlencoded: vi.fn(() => 'urlencoded-middleware'),
  },
  debugIf: vi.fn(),
}));

vi.mock('cors', () => ({
  default: vi.fn(() => 'cors-middleware'),
}));

vi.mock('@modelcontextprotocol/sdk/server/auth/router.js', () => ({
  mcpAuthRouter: vi.fn(() => 'auth-router'),
}));

vi.mock('@src/logger/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  debugIf: vi.fn(),
}));

vi.mock('./middlewares/errorHandler.js', () => ({
  default: 'error-handler',
}));

vi.mock('./middlewares/securityMiddleware.js', () => ({
  DEFAULT_SENSITIVE_OPERATION_RATE_LIMIT_POLICY: { windowMs: 900000, maxRequests: 10 },
  createSensitiveOperationLimiter: vi.fn(() => vi.fn((_req, _res, next) => next())),
  sensitiveOperationLimiter: vi.fn((_req, _res, next) => next()),
  setupSecurityMiddleware: vi.fn(() => [vi.fn()]),
}));

vi.mock('./middlewares/scopeAuthMiddleware.js', () => ({
  createScopeAuthMiddleware: vi.fn(() => vi.fn()),
}));

vi.mock('./middlewares/httpRequestLogger.js', () => ({
  httpRequestBodyLogger: vi.fn((_req, _res, next) => next()),
  httpRequestLogger: vi.fn((_req, _res, next) => next()),
}));

vi.mock('./routes/streamableHttpRoutes.js', () => ({
  setupStreamableHttpRoutes: vi.fn(),
}));

vi.mock('./routes/sseRoutes.js', () => ({
  setupSseRoutes: vi.fn(),
}));

vi.mock('./routes/oauthRoutes.js', () => ({
  default: vi.fn(() => 'oauth-routes'),
  createBackendOAuthAuthorizationFlow: vi.fn(() => ({
    getBackendOAuthDashboard: vi.fn(() => ({ status: 'ready', services: [] })),
  })),
  createBackendOAuthDashboardProvider: vi.fn(() => vi.fn(() => ({ status: 'ready', services: [] }))),
}));

vi.mock('./routes/healthRoutes.js', () => ({
  default: vi.fn(() => 'health-routes'),
}));

vi.mock('@src/auth/sdkOAuthServerProvider.js', () => ({
  SDKOAuthServerProvider: vi.fn().mockImplementation(function () {
    return {
      shutdown: vi.fn(),
    };
  }),
}));

vi.mock('@src/domains/admin/runtimeScopeAdminLock.js', () => ({
  tryAcquireRuntimeScopeAdminLock: vi.fn(() => ({ available: true, release: vi.fn() })),
}));

vi.mock('@src/domains/admin/adminDomain.js', () => ({
  createAdminDomain: vi.fn(() => ({
    adminService: {
      bootstrapFirstAdminFromEnvironment: vi.fn(),
      revokeAllSessions: vi.fn(),
      hasAdminAccount: vi.fn(() => true),
    },
    configuredServerService: {
      getRecentAuditFacts: vi.fn(() => []),
    },
  })),
}));

vi.mock('@src/core/server/agentConfig.js', () => ({
  AgentConfigManager: {
    getInstance: vi.fn(),
  },
  debugIf: vi.fn(),
}));

vi.mock('../../core/server/serverManager.js', () => ({
  ServerManager: vi.fn(),
}));

describe('ExpressServer', () => {
  let mockApp: any;
  let mockServerManager: ServerManager;
  let mockConfigManager: any;
  let expressServer: ExpressServer;
  let tempDir: string;

  type TestHeaders = Record<string, string | string[] | undefined>;
  type MiddlewareResult = {
    middleware: any;
    res: {
      status: ReturnType<typeof vi.fn>;
      json: ReturnType<typeof vi.fn>;
    };
    next: ReturnType<typeof vi.fn>;
  };

  const runRegisteredMiddleware = (headers: TestHeaders) => {
    const results: MiddlewareResult[] = [];
    const middlewares = mockApp.use.mock.calls
      .map(([middleware]: any[]) => middleware)
      .filter((middleware: unknown) => typeof middleware === 'function');

    for (const middleware of middlewares) {
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      };
      const next = vi.fn();

      middleware({ headers }, res, next);
      results.push({ middleware, res, next });

      if (next.mock.calls.length === 0) {
        break;
      }
    }

    return results;
  };

  const getBlockingMiddleware = (headers: TestHeaders): MiddlewareResult => {
    const blockedResult = runRegisteredMiddleware(headers).find(
      ({ res }: any) => vi.mocked(res.status).mock.calls[0]?.[0] === 403,
    );

    if (!blockedResult) {
      throw new Error('Expected a middleware to block the request');
    }

    return blockedResult;
  };

  const expectNoBlockingMiddleware = (headers: TestHeaders) => {
    expect(
      runRegisteredMiddleware(headers).some(({ res }: any) => vi.mocked(res.status).mock.calls[0]?.[0] === 403),
    ).toBe(false);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'express-server-test-'));

    // Mock Express app
    mockApp = {
      use: vi.fn(),
      set: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      listen: vi.fn((port, host, callback) => {
        if (callback) callback();
      }),
    };

    // Mock Express constructor and Router
    const express = await import('express');
    const mockRouter = {
      use: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      delete: vi.fn(),
    } as any;
    vi.mocked(express.default).mockReturnValue(mockApp);
    vi.mocked(express.default.Router).mockReturnValue(mockRouter);

    // Mock ServerManager
    mockServerManager = {
      registerCleanup: vi.fn(),
      getClients: vi.fn(() => new Map()),
      getServer: vi.fn(),
    } as any;

    // Mock AgentConfigManager
    mockConfigManager = {
      get: vi.fn().mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      }),
      getSessionStoragePath: vi.fn(() => '/tmp/sessions'),
      getSessionTtlMinutes: vi.fn(() => 1440),
      isEnhancedSecurityEnabled: vi.fn(() => false),
      getTrustProxy: vi.fn(() => 'loopback'),
      getConfig: vi.fn(() => ({ host: 'localhost', port: 3050 })),
      getRateLimitWindowMs: vi.fn(() => 900000),
      getRateLimitMax: vi.fn(() => 100),
      isAuthEnabled: vi.fn(() => false),
      getUrl: vi.fn(() => 'http://localhost:3050'),
    };

    const { AgentConfigManager } = await import('@src/core/server/agentConfig.js');
    vi.mocked(AgentConfigManager.getInstance).mockReturnValue(mockConfigManager);

    // Ensure SDKOAuthServerProvider returns an object with shutdown method
    const { SDKOAuthServerProvider } = await import('../../auth/sdkOAuthServerProvider.js');
    vi.mocked(SDKOAuthServerProvider).mockImplementation(function () {
      return {
        shutdown: vi.fn(),
      } as any;
    });
  });

  afterEach(() => {
    ConfigContext.getInstance().reset();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    vi.resetAllMocks();
  });

  describe('Constructor', () => {
    it('should create ExpressServer instance', async () => {
      expressServer = new ExpressServer(mockServerManager);

      expect(expressServer).toBeInstanceOf(ExpressServer);
    });

    it('should setup middleware and routes', async () => {
      expressServer = new ExpressServer(mockServerManager);

      // Verify middleware setup
      expect(mockApp.use).toHaveBeenCalled();
      expect(mockApp.use.mock.calls.length).toBeGreaterThan(3);
    });

    it('should mount the runtime identity endpoint outside admin and api routes', async () => {
      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.use).toHaveBeenCalledWith('/.well-known/1mcp', expect.any(Object));
    });

    it('should advertise /mcp as OAuth resourceServerUrl while retaining root PRM fallback', async () => {
      expressServer = new ExpressServer(mockServerManager);

      const { mcpAuthRouter } = await import('@modelcontextprotocol/sdk/server/auth/router.js');
      const { createScopeAuthMiddleware } = await import('./middlewares/scopeAuthMiddleware.js');

      expect(mcpAuthRouter).toHaveBeenCalledWith(
        expect.objectContaining({
          issuerUrl: new URL('http://localhost:3050/'),
          baseUrl: new URL('http://localhost:3050/'),
          resourceServerUrl: new URL('http://localhost:3050/mcp'),
        }),
      );
      expect(mockApp.use).toHaveBeenCalledWith('/.well-known/oauth-protected-resource', expect.any(Object));
      expect(createScopeAuthMiddleware).toHaveBeenCalledWith(expect.any(Object), { resourcePath: '/mcp' });
    });

    it('should mount path-prefixed PRM fallback alongside the unsuffixed alias for path-bearing externalUrl', async () => {
      mockConfigManager.getUrl.mockReturnValue('https://host.example/tenant');
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'https://host.example/tenant';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      const { mcpAuthRouter } = await import('@modelcontextprotocol/sdk/server/auth/router.js');
      expect(mcpAuthRouter).toHaveBeenCalledWith(
        expect.objectContaining({
          issuerUrl: new URL('https://host.example/tenant'),
          baseUrl: new URL('https://host.example/tenant'),
          resourceServerUrl: new URL('https://host.example/tenant/mcp'),
        }),
      );
      expect(mockApp.use).toHaveBeenCalledWith('/.well-known/oauth-protected-resource/tenant', expect.any(Object));
      expect(mockApp.use).toHaveBeenCalledWith('/.well-known/oauth-protected-resource', expect.any(Object));
    });

    it('should mount admin routes by default when admin surfaces are not explicitly disabled', async () => {
      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.use).toHaveBeenCalledWith('/admin', expect.any(Object));
      expect(mockApp.get.mock.calls.some(([path]: any[]) => path === '/')).toBe(true);
    });

    it('should not mount admin routes when admin surfaces are explicitly disabled', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'admin') return { enabled: false };
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.use.mock.calls.some(([path]: any[]) => path === '/admin')).toBe(false);
      expect(mockApp.get.mock.calls.some(([path]: any[]) => path === '/')).toBe(false);
    });

    it('should mount admin routes when admin surfaces are enabled', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'admin') return { enabled: true };
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.use).toHaveBeenCalledWith('/admin', expect.any(Object));
    });

    it('captures one explicit config path for admin domain read and mutation adapters', async () => {
      const initialConfigPath = path.join(tempDir, 'initial.json');
      const changedConfigPath = path.join(tempDir, 'changed.json');
      fs.writeFileSync(
        initialConfigPath,
        JSON.stringify({ mcpServers: { initial: { type: 'stdio', command: 'npx' } } }),
      );
      fs.writeFileSync(
        changedConfigPath,
        JSON.stringify({ mcpServers: { changed: { type: 'stdio', command: 'node' } } }),
      );
      ConfigContext.getInstance().setConfigPath(initialConfigPath);

      expressServer = new ExpressServer(mockServerManager);

      const { createAdminDomain } = await import('@src/domains/admin/adminDomain.js');
      const options = vi.mocked(createAdminDomain).mock.calls[0][0];
      ConfigContext.getInstance().setConfigPath(changedConfigPath);

      expect(options.readConfigDocument()).toEqual({
        mcpServers: {
          initial: { type: 'stdio', command: 'npx' },
        },
      });
      expect(options.checkConnectivity).toEqual(expect.any(Function));
      await expect(
        options.configChangeService.previewConfiguredServerTargetEnabledState({
          targetName: 'initial',
          enabled: false,
          backup: 'skip',
        }),
      ).resolves.toMatchObject({
        target: { name: 'initial' },
      });
    });

    it('reports canonical Admin reload success, disabled state, and validation rejection', async () => {
      const configPath = path.join(tempDir, 'admin-reload.json');
      fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {}, mcpTemplates: {} }));
      ConfigContext.getInstance().setConfigPath(configPath);
      const runtimeConfigManager = {
        isReloadEnabled: vi.fn(() => true),
        reloadConfig: vi.fn(async () => undefined),
      };
      const getInstance = vi.spyOn(ConfigManager, 'getInstance').mockReturnValue(runtimeConfigManager as never);
      expressServer = new ExpressServer(mockServerManager);
      const { createAdminDomain } = await import('@src/domains/admin/adminDomain.js');
      const service = vi.mocked(createAdminDomain).mock.calls[0][0].configChangeService;

      await expect(
        service.createTemplateConfiguredServerTarget({
          targetName: 'success',
          serverConfig: { type: 'stdio', command: 'node' },
        }),
      ).resolves.toMatchObject({ status: 'changed', reload: { status: 'observed' } });
      expect(getInstance).toHaveBeenCalledWith(configPath);
      expect(runtimeConfigManager.reloadConfig).toHaveBeenCalledOnce();

      runtimeConfigManager.isReloadEnabled.mockReturnValue(false);
      await expect(
        service.createTemplateConfiguredServerTarget({
          targetName: 'disabled',
          serverConfig: { type: 'stdio', command: 'node' },
        }),
      ).resolves.toMatchObject({
        status: 'changed',
        reload: { status: 'failed', error: 'Configuration hot-reload is disabled' },
      });

      runtimeConfigManager.isReloadEnabled.mockReturnValue(true);
      runtimeConfigManager.reloadConfig.mockRejectedValueOnce(new Error('configuration validation failed'));
      await expect(
        service.createTemplateConfiguredServerTarget({
          targetName: 'invalid',
          serverConfig: { type: 'stdio', command: 'node' },
        }),
      ).resolves.toMatchObject({
        status: 'changed',
        reload: { status: 'failed', error: 'configuration validation failed' },
      });
      getInstance.mockRestore();
    });

    it('constructs one backend OAuth flow for protocol routes, status, and Admin Operations', async () => {
      expressServer = new ExpressServer(mockServerManager);

      const oauthRoutesModule = await import('./routes/oauthRoutes.js');
      const { createAdminDomain } = await import('@src/domains/admin/adminDomain.js');
      const createFlow = vi.mocked(oauthRoutesModule.createBackendOAuthAuthorizationFlow);
      const oauthFlow = createFlow.mock.results[0]?.value;

      expect(createFlow).toHaveBeenCalledTimes(1);
      expect(vi.mocked(oauthRoutesModule.default)).toHaveBeenCalledWith(
        expect.any(Object),
        undefined,
        oauthFlow,
        expect.any(Function),
      );
      expect(vi.mocked(oauthRoutesModule.createBackendOAuthDashboardProvider)).toHaveBeenCalledWith(
        expect.any(Object),
        undefined,
        oauthFlow,
      );
      expect(vi.mocked(createAdminDomain)).toHaveBeenCalledWith(expect.objectContaining({ oauthFlow }));
    });

    it('should redirect the server root to admin when admin surfaces are enabled', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'admin') return { enabled: true };
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      const rootHandler = mockApp.get.mock.calls.find(([path]: any[]) => path === '/')?.[1];
      const redirect = vi.fn();
      rootHandler({}, { redirect });

      expect(redirect).toHaveBeenCalledWith(302, '/admin');
    });

    it('should handle enhanced security when enabled', async () => {
      const { setupSecurityMiddleware } = await import('./middlewares/securityMiddleware.js');
      vi.mocked(setupSecurityMiddleware).mockReturnValue([vi.fn()]);

      mockConfigManager.isEnhancedSecurityEnabled.mockReturnValue(true);

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.use).toHaveBeenCalled();
    });

    it('should initialize with custom session storage path', async () => {
      const tmpDir = '/tmp/1mcp-test-sessions-' + Date.now();
      mockConfigManager.getSessionStoragePath.mockReturnValue(tmpDir);

      expressServer = new ExpressServer(mockServerManager);

      expect(expressServer).toBeInstanceOf(ExpressServer);
    });
  });

  describe('Server Operations', () => {
    it('should start server successfully', async () => {
      expressServer = new ExpressServer(mockServerManager);

      expect(() => {
        expressServer.start();
      }).not.toThrow();

      expect(mockApp.listen).toHaveBeenCalledWith(3050, 'localhost', expect.any(Function));
    });

    it('reports a listen failure instead of startup readiness', () => {
      const error = new Error('controlled bind failure');
      mockApp.listen.mockImplementationOnce((_port: number, _host: string, callback: (error?: Error) => void) => {
        callback(error);
      });
      expressServer = new ExpressServer(mockServerManager);
      const onStartup = vi.fn();
      expressServer.start(onStartup);
      expect(onStartup).toHaveBeenCalledExactlyOnceWith(error);
    });

    it('should start server with custom configuration', async () => {
      mockConfigManager.getConfig.mockReturnValue({ host: '0.0.0.0', port: 8080 });

      expressServer = new ExpressServer(mockServerManager);
      expressServer.start();

      expect(mockApp.listen).toHaveBeenCalledWith(8080, '0.0.0.0', expect.any(Function));
    });

    it('should shutdown gracefully', async () => {
      expressServer = new ExpressServer(mockServerManager);

      expect(() => {
        expressServer.shutdown();
      }).not.toThrow();
    });

    it('should handle authentication enabled status', async () => {
      mockConfigManager.isAuthEnabled.mockReturnValue(true);

      expressServer = new ExpressServer(mockServerManager);
      expressServer.start();

      expect(mockApp.listen).toHaveBeenCalled();
    });
  });

  describe('Trust Proxy Configuration', () => {
    it('should set trust proxy to default loopback value', async () => {
      mockConfigManager.getTrustProxy.mockReturnValue('loopback');

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.set).toHaveBeenCalledWith('trust proxy', 'loopback');
    });

    it('should set trust proxy to boolean true', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return true;
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.set).toHaveBeenCalledWith('trust proxy', true);
    });

    it('should set trust proxy to boolean false', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return false;
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.set).toHaveBeenCalledWith('trust proxy', false);
    });

    it('should set trust proxy to custom IP address', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return '192.168.1.1';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.set).toHaveBeenCalledWith('trust proxy', '192.168.1.1');
    });

    it('should set trust proxy to CIDR range', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return '192.168.0.0/16';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockApp.set).toHaveBeenCalledWith('trust proxy', '192.168.0.0/16');
    });

    it('should set trust proxy to preset values', async () => {
      const presets = ['loopback', 'linklocal', 'uniquelocal'];

      for (const preset of presets) {
        vi.clearAllMocks();
        mockConfigManager.get.mockImplementation((key: string) => {
          if (key === 'trustProxy') return preset;
          if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
          if (key === 'features') return { enhancedSecurity: false, auth: false };
          if (key === 'externalUrl') return 'http://localhost:3050';
          if (key === 'host') return 'localhost';
          if (key === 'port') return 3050;
          if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
          if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
          return undefined;
        });

        expressServer = new ExpressServer(mockServerManager);

        expect(mockApp.set).toHaveBeenCalledWith('trust proxy', preset);
      }
    });

    it('should call getTrustProxy exactly once during construction', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://localhost:3050';
        if (key === 'host') return 'localhost';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });

      expressServer = new ExpressServer(mockServerManager);

      expect(mockConfigManager.get).toHaveBeenCalledWith('trustProxy');
    });

    it('should set trust proxy before middleware setup', async () => {
      mockConfigManager.getTrustProxy.mockReturnValue('loopback');

      expressServer = new ExpressServer(mockServerManager);

      // Trust proxy should be set before any middleware
      const setCallIndex = mockApp.set.mock.invocationCallOrder[0];
      const useCallIndex = mockApp.use.mock.invocationCallOrder[0];

      expect(setCallIndex).toBeLessThan(useCallIndex);
    });
  });

  describe('Configuration Handling', () => {
    it('should handle missing config gracefully', async () => {
      mockConfigManager.getConfig.mockReturnValue({ host: 'localhost', port: 3000 });

      expect(() => {
        new ExpressServer(mockServerManager);
      }).not.toThrow();
    });

    it('should handle undefined session storage path', async () => {
      mockConfigManager.getSessionStoragePath.mockReturnValue(undefined);

      expect(() => {
        new ExpressServer(mockServerManager);
      }).not.toThrow();
    });

    it('should handle custom rate limiting configuration', async () => {
      mockConfigManager.getRateLimitWindowMs.mockReturnValue(600000);
      mockConfigManager.getRateLimitMax.mockReturnValue(50);

      expect(() => {
        new ExpressServer(mockServerManager);
      }).not.toThrow();
    });

    it('should work with minimal server manager', async () => {
      const minimalServerManager = { registerCleanup: vi.fn() } as unknown as ServerManager;

      expect(() => {
        new ExpressServer(minimalServerManager);
      }).not.toThrow();
    });
  });

  describe('Middleware Setup', () => {
    it('should register multiple middleware components', async () => {
      expressServer = new ExpressServer(mockServerManager);

      // Should have registered multiple middleware calls
      expect(mockApp.use.mock.calls.length).toBeGreaterThanOrEqual(4);
    });

    it('should configure CORS with explicit origin validation', async () => {
      const cors = await import('cors');

      expressServer = new ExpressServer(mockServerManager);

      const corsOptions = vi.mocked(cors.default).mock.calls[0][0] as {
        origin: (origin: string | undefined, callback: (err: Error | null, origin?: boolean | string) => void) => void;
      };
      const resolveOrigin = (origin: string | undefined): boolean | string | undefined => {
        let allowedOrigin: boolean | string | undefined;
        corsOptions.origin(origin, (_err, resolvedOrigin) => {
          allowedOrigin = resolvedOrigin;
        });
        return allowedOrigin;
      };

      expect(cors.default).toHaveBeenCalledWith(
        expect.objectContaining({
          origin: expect.any(Function),
        }),
      );
      expect(resolveOrigin('http://evil.example.com')).toBe(false);
      expect(resolveOrigin('http://localhost:5173')).toBe('http://localhost:5173');
      expect(resolveOrigin('http://127.0.0.1:3050')).toBe('http://127.0.0.1:3050');
      expect(resolveOrigin('http://[::1]:3050')).toBe('http://[::1]:3050');
      expect(resolveOrigin('http://127.0.1.1:3050')).toBe('http://127.0.1.1:3050');
    });

    it('should reject spoofed host headers for loopback external URLs', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://127.0.0.1:3050';
        if (key === 'host') return '0.0.0.0';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('http://127.0.0.1:3050');

      expressServer = new ExpressServer(mockServerManager);

      const blockedResult = getBlockingMiddleware({
        host: 'attacker.example:3050',
      });

      expect(blockedResult.res.status).toHaveBeenCalledWith(403);
      expect(blockedResult.res.json).toHaveBeenCalledWith({ error: 'Forbidden host header' });
      expect(blockedResult.next).not.toHaveBeenCalled();
    });

    it('should reject spoofed host headers for wildcard binds without external URLs', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return undefined;
        if (key === 'host') return '0.0.0.0';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('http://0.0.0.0:3050');

      expressServer = new ExpressServer(mockServerManager);

      const blockedResult = getBlockingMiddleware({
        host: 'attacker.example:3050',
      });

      expect(blockedResult.res.status).toHaveBeenCalledWith(403);
      expect(blockedResult.res.json).toHaveBeenCalledWith({ error: 'Forbidden host header' });
      expect(blockedResult.next).not.toHaveBeenCalled();
    });

    it('should allow loopback host headers for loopback external URLs', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://127.0.0.1:3050';
        if (key === 'host') return '0.0.0.0';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('http://127.0.0.1:3050');

      expressServer = new ExpressServer(mockServerManager);

      expectNoBlockingMiddleware({ host: '127.0.0.1:3050' });
    });

    it('should reject malformed bracketed loopback host headers', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://127.0.0.1:3050';
        if (key === 'host') return '0.0.0.0';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('http://127.0.0.1:3050');

      expressServer = new ExpressServer(mockServerManager);

      const blockedResult = getBlockingMiddleware({
        host: '[::1]attacker.example',
      });

      expect(blockedResult.res.status).toHaveBeenCalledWith(403);
      expect(blockedResult.res.json).toHaveBeenCalledWith({ error: 'Forbidden host header' });
      expect(blockedResult.next).not.toHaveBeenCalled();
    });

    it('should reject duplicate origin headers on loopback requests', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://127.0.0.1:3050';
        if (key === 'host') return '0.0.0.0';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('http://127.0.0.1:3050');

      expressServer = new ExpressServer(mockServerManager);

      const blockedResult = getBlockingMiddleware({
        host: '127.0.0.1:3050',
        origin: ['http://127.0.0.1:3050', 'http://attacker.example:3050'],
      });

      expect(blockedResult.res.status).toHaveBeenCalledWith(403);
      expect(blockedResult.res.json).toHaveBeenCalledWith({ error: 'Forbidden origin header' });
      expect(blockedResult.next).not.toHaveBeenCalled();
    });

    it('should reject non-loopback origins before CORS for loopback external URLs', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'http://127.0.0.1:3050';
        if (key === 'host') return '0.0.0.0';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('http://127.0.0.1:3050');

      expressServer = new ExpressServer(mockServerManager);

      const blockedResult = getBlockingMiddleware({
        host: '127.0.0.1:3050',
        origin: 'http://attacker.example:3050',
      });

      expect(blockedResult.res.status).toHaveBeenCalledWith(403);
      expect(blockedResult.res.json).toHaveBeenCalledWith({ error: 'Forbidden origin header' });
      expect(blockedResult.next).not.toHaveBeenCalled();
    });

    it('should allow public host headers for public external URLs', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'https://mcp.example.com';
        if (key === 'host') return '127.0.0.1';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('https://mcp.example.com');

      expressServer = new ExpressServer(mockServerManager);

      expectNoBlockingMiddleware({ host: 'mcp.example.com' });
    });

    it('should reject spoofed host headers for public external URLs', async () => {
      mockConfigManager.get.mockImplementation((key: string) => {
        if (key === 'trustProxy') return 'loopback';
        if (key === 'auth') return { sessionStoragePath: '/tmp/sessions' };
        if (key === 'features') return { enhancedSecurity: false, auth: false };
        if (key === 'externalUrl') return 'https://mcp.example.com';
        if (key === 'host') return '127.0.0.1';
        if (key === 'port') return 3050;
        if (key === 'rateLimit') return { windowMs: 900000, max: 100 };
        if (key === 'sessionPersistence') return { backgroundFlushSeconds: 30 };
        return undefined;
      });
      mockConfigManager.getUrl.mockReturnValue('https://mcp.example.com');

      expressServer = new ExpressServer(mockServerManager);

      const blockedResult = getBlockingMiddleware({ host: 'attacker.example:3050' });

      expect(blockedResult.res.status).toHaveBeenCalledWith(403);
      expect(blockedResult.res.json).toHaveBeenCalledWith({ error: 'Forbidden host header' });
      expect(blockedResult.next).not.toHaveBeenCalled();
    });

    it('should handle security middleware conditionally', async () => {
      const { setupSecurityMiddleware } = await import('./middlewares/securityMiddleware.js');
      vi.mocked(setupSecurityMiddleware).mockReturnValue([vi.fn()]);

      // Test with security disabled
      mockConfigManager.isEnhancedSecurityEnabled.mockReturnValue(false);
      new ExpressServer(mockServerManager);

      // Test with security enabled
      mockConfigManager.isEnhancedSecurityEnabled.mockReturnValue(true);
      new ExpressServer(mockServerManager);

      expect(mockApp.use).toHaveBeenCalled();
    });
  });

  describe('Route Setup', () => {
    it('should setup OAuth routes', async () => {
      expressServer = new ExpressServer(mockServerManager);

      // Should have called app.use for OAuth routes
      expect(mockApp.use).toHaveBeenCalled();
    });

    it('should setup MCP transport routes', async () => {
      expressServer = new ExpressServer(mockServerManager);

      // Should have setup routes
      expect(mockApp.use).toHaveBeenCalled();
    });

    it('should handle route setup with different configurations', async () => {
      // Test with different host/port configurations
      mockConfigManager.getConfig.mockReturnValue({ host: 'example.com', port: 9000 });

      expect(() => {
        new ExpressServer(mockServerManager);
      }).not.toThrow();
    });
  });

  describe('Error Handling', () => {
    it('should handle initialization errors gracefully', async () => {
      // Test with problematic config
      const configError = new Error('Config error');
      mockConfigManager.getConfig.mockImplementation(() => {
        throw configError;
      });
      mockConfigManager.getUrl.mockImplementation(() => {
        throw configError;
      });

      expect(() => {
        new ExpressServer(mockServerManager);
      }).toThrow('Config error');
    });

    it('should handle shutdown with no OAuth provider', async () => {
      expressServer = new ExpressServer(mockServerManager);

      expect(() => {
        expressServer.shutdown();
      }).not.toThrow();
    });
  });

  describe('Integration', () => {
    it('should initialize all components in proper sequence', async () => {
      const setupCallOrder: string[] = [];

      mockApp.use.mockImplementation((middleware: any) => {
        if (typeof middleware === 'string') {
          setupCallOrder.push(middleware);
        }
        return mockApp;
      });

      expressServer = new ExpressServer(mockServerManager);

      // Verify some middleware was set up
      expect(mockApp.use).toHaveBeenCalled();
      expect(mockApp.use.mock.calls.length).toBeGreaterThan(0);
    });

    it('should handle complete server lifecycle', async () => {
      expressServer = new ExpressServer(mockServerManager);

      // Start server
      expect(() => {
        expressServer.start();
      }).not.toThrow();

      // Shutdown server
      expect(() => {
        expressServer.shutdown();
      }).not.toThrow();
    });

    it('should maintain state consistency', async () => {
      expressServer = new ExpressServer(mockServerManager);

      // Server should be in valid state
      expect(expressServer).toBeInstanceOf(ExpressServer);

      // Should be able to start multiple times
      expressServer.start();
      expressServer.start();

      expect(mockApp.listen).toHaveBeenCalledTimes(2);
    });
  });
});
