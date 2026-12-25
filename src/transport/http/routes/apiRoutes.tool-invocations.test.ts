import { createLoopbackListeners } from '@test/unit-utils/loopbackListeners.js';
import { createMockLegacySdkAdapter, createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import { once } from 'node:events';

import * as runtimeCatalog from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { CapabilityCursorCapacityError } from '@src/core/capabilities/capabilityPagination.js';
import { SchemaCache } from '@src/core/capabilities/schemaCache.js';
import { ToolRegistry } from '@src/core/capabilities/toolRegistry.js';
import { runtimeAdmission } from '@src/core/server/runtimeDrain.js';
import { ClientStatus, type OutboundConnections } from '@src/core/types/index.js';
import logger from '@src/logger/logger.js';
import { normalizeEvent } from '@src/observability/events/normalize.js';
import { type JsonValue, OneMcpProtocolError, toJsonValue, toProtocolTool } from '@src/sdk/contracts/index.js';

import type { Request, RequestHandler, Response } from 'express';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiRoutes, createToolInvocationsHandler } from './apiRoutes.js';

const mockedLoadDeclaredServerConfigs = vi.hoisted(() => vi.fn());
const mockedLoadConfigWithTemplates = vi.hoisted(() => vi.fn());
const mockedExtractRequestContext = vi.hoisted(() => vi.fn());
const mockedGetTransportConfig = vi.hoisted(() => vi.fn());

vi.mock('@src/config/configManager.js', () => ({
  ConfigManager: {
    getInstance: vi.fn(() => ({
      loadDeclaredServerConfigs: mockedLoadDeclaredServerConfigs,
      loadConfigWithTemplates: mockedLoadConfigWithTemplates,
    })),
  },
}));

vi.mock('@src/config/mcpConfigManager.js', () => ({
  McpConfigManager: {
    getInstance: vi.fn(() => ({
      getTransportConfig: mockedGetTransportConfig,
    })),
  },
}));

vi.mock('@src/transport/http/utils/contextExtractor.js', () => ({
  CONTEXT_HEADERS: {
    SESSION_ID: 'mcp-session-id',
  },
  deriveContextSessionId: vi.fn(() => 'derived-session-id'),
  extractRequestContext: mockedExtractRequestContext,
  extractTemplateContextRequest: vi.fn(() => {
    const context = mockedExtractRequestContext();
    return context ? { context, source: 'meta' } : null;
  }),
}));

vi.mock('@src/transport/http/utils/templateContextAuthority.js', () => ({
  getRequestProjectPreparationAuthority: vi.fn(() => undefined),
  authorizeRequestTemplateContext: vi.fn(({ context }) => ({ status: 'trusted', context })),
}));

vi.mock('@src/logger/logger.js', () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
  debugIf: vi.fn(),
  infoIf: vi.fn(),
  warnIf: vi.fn(),
}));

vi.mock('@src/transport/http/middlewares/tagsExtractor.js', () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const listeners = createLoopbackListeners();

afterEach(async () => {
  await listeners.close();
});

type MockResponse = Response & { body?: unknown };

function createMockResponse(): MockResponse {
  const response = {
    locals: {},
    statusCode: 200,
    setHeader: vi.fn(),
    status(code: number) {
      response.statusCode = code;
      return response as MockResponse;
    },
    json(body: unknown) {
      response.body = body;
      return response as MockResponse;
    },
  } as unknown as MockResponse;

  return response;
}

function createToolCallAdapter(callTool: (params: JsonValue | undefined) => Promise<unknown>, toolName = 'tool') {
  return createMockLegacySdkAdapter({
    request: vi.fn(async ({ method, params }) => {
      if (method === 'tools/list') return { tools: [{ name: toolName, inputSchema: { type: 'object' } }] };
      if (method !== 'tools/call') return {};
      return toJsonValue(await callTool(params));
    }),
  });
}

async function invokeInspectRoute(handler: RequestHandler, req: Partial<Request>, res: Response): Promise<void> {
  await handler(req as Request, res, () => undefined);
}
describe('apiRoutes /api/tool-invocations', () => {
  const scopeAuthMiddleware: RequestHandler = (_req, res, next) => {
    res.locals.validatedTags = [];
    res.locals.tagFilterMode = 'none';
    next();
  };

  beforeEach(() => {
    mockedGetTransportConfig.mockReturnValue({});
    mockedExtractRequestContext.mockReset();
    mockedExtractRequestContext.mockReturnValue(undefined);
  });

  it('rejects browser-origin POST requests before reaching the tool invocation handler', async () => {
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClient: vi.fn(() => undefined),
      getClients: vi.fn(() => new Map()),
    };
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createApiRoutes(serverManager as never, scopeAuthMiddleware));

    const response = await request(await listeners.listen(app))
      .post('/api/v1/tool-invocations')
      .set('Origin', 'http://evil.example.com')
      .send({ tool: 'server/tool' });

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'Cross-origin requests are not allowed for this endpoint' });
    expect(serverManager.getLazyLoadingOrchestrator).not.toHaveBeenCalled();
    expect(serverManager.getClient).not.toHaveBeenCalled();
  });

  it('rate limits tool invocations before authorization', async () => {
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClient: vi.fn(() => undefined),
      getClients: vi.fn(() => new Map()),
    };
    const authorizationAttempts = vi.fn((_req: Request, _res: Response, next: () => void) => next());
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createApiRoutes(serverManager as never, authorizationAttempts, { windowMs: 60_000, max: 1 }));

    const firstResponse = await request(await listeners.listen(app))
      .post('/api/v1/tool-invocations')
      .send({ tool: 'server/tool' });
    const secondResponse = await request(await listeners.listen(app))
      .post('/api/v1/tool-invocations')
      .send({ tool: 'server/tool' });

    expect(firstResponse.status).toBe(503);
    expect(secondResponse.status).toBe(429);
    expect(authorizationAttempts).toHaveBeenCalledTimes(1);
  });

  it('allows tool invocation bursts above the OAuth rate limit by default', async () => {
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClient: vi.fn(() => undefined),
      getClients: vi.fn(() => new Map()),
    };
    const authorizationAttempts = vi.fn((_req: Request, _res: Response, next: () => void) => next());
    const app = express();
    app.use(express.json());
    app.use('/api/v1', createApiRoutes(serverManager as never, authorizationAttempts));

    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const responses = await Promise.all(
        Array.from({ length: 101 }, () =>
          request(server).post('/api/v1/tool-invocations').send({ tool: 'server/tool' }),
        ),
      );

      expect(responses.every((response) => response.status === 503)).toBe(true);
      expect(authorizationAttempts).toHaveBeenCalledTimes(101);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it('returns 400 when tool field is missing', async () => {
    const serverManager = { getLazyLoadingOrchestrator: vi.fn(() => undefined) };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();
    await invokeInspectRoute(scopeAuthMiddleware, { body: {} }, res);
    await invokeInspectRoute(handler, { body: {} }, res);
    expect(res.statusCode).toBe(400);
  });

  it.each([null, [], 'bad', 42])('rejects non-object arguments %j before dispatch', async (args) => {
    const callMetaTool = vi.fn();
    const handler = createToolInvocationsHandler({ getLazyLoadingOrchestrator: () => ({ callMetaTool }) } as never);
    const res = createMockResponse();
    await invokeInspectRoute(handler, { body: { tool: 'server/tool', args } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Tool arguments must be an object' });
    expect(callMetaTool).not.toHaveBeenCalled();
  });

  it.each([
    ['schema_budget_exceeded', 413],
    ['schema_evaluation_timeout', 504],
    ['schema_evaluation_unavailable', 503],
  ])('maps meta-tool failure %s to %i', async (message, status) => {
    const callMetaTool = vi.fn().mockResolvedValue({ error: { type: 'validation', message } });
    const handler = createToolInvocationsHandler({ getLazyLoadingOrchestrator: () => ({ callMetaTool }) } as never);
    const res = createMockResponse();
    await invokeInspectRoute(handler, { body: { tool: 'server/tool' } }, res);
    expect(res.statusCode).toBe(status);
    expect(res.body).toEqual({ error: message });
    expect(callMetaTool).toHaveBeenCalledTimes(1);
  });

  it('returns 400 for invalid tool format (no slash)', async () => {
    const serverManager = { getLazyLoadingOrchestrator: vi.fn(() => undefined) };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();
    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'notavalidref' } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'notavalidref' } }, res);
    expect(res.statusCode).toBe(400);
  });

  it('returns 503 when server is not connected and lazy orchestrator is unavailable', async () => {
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClient: vi.fn(() => undefined),
      getClients: vi.fn(() => new Map()),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();
    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'server/tool' } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'server/tool' } }, res);
    expect(res.statusCode).toBe(503);
  });

  it.each([
    ['disconnected', 503],
    ['hidden', 404],
    ['missing-tool', 404],
  ] as const)('distinguishes unavailable lazy servers from missing targets: %s', async (mode, status) => {
    const upstream = vi.fn(async () => ({ tools: [] }));
    const connection = createMockOutboundConnection({
      name: 'server',
      capabilities: { tools: {} },
      status: mode === 'missing-tool' ? ClientStatus.Connected : ClientStatus.Disconnected,
      adapter: { request: upstream },
    });
    const connections = new Map([[mode === 'hidden' ? 'server:foreign' : 'server', connection]]);
    const handler = createToolInvocationsHandler({
      getClients: () => connections,
      getLazyLoadingOrchestrator: () => ({
        getToolRegistry: vi.fn(),
        getSchemaCache: () => new SchemaCache({ maxEntries: 10 }),
        callMetaTool: vi.fn(),
      }),
    } as never);
    const res = createMockResponse();
    res.locals.tagFilterMode = 'none';
    res.locals.validatedTags = [];
    await invokeInspectRoute(
      handler,
      { headers: { 'mcp-session-id': 'own' }, body: { tool: 'server/tool', args: {} } },
      res,
    );
    expect(res.statusCode, JSON.stringify(res.body)).toBe(status);
    if (mode !== 'missing-tool') expect(upstream).not.toHaveBeenCalled();
  });

  it('returns a safe upstream error message for direct invocation failures', async () => {
    const callTool = vi.fn().mockRejectedValue({ detail: 'SECRET480-DIRECT' });
    const connection = createMockOutboundConnection({
      name: 'server',
      capabilities: { tools: {} },
      adapter: createToolCallAdapter(callTool),
    });
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClients: vi.fn(() => new Map()),
      getClient: vi.fn(() => connection),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'server/tool' } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'server/tool' } }, res);

    expect(res.statusCode).toBe(502);
    const normalizedLogs = vi.mocked(logger.error).mock.calls.map(([event, fields]) => normalizeEvent(event, fields));
    expect(normalizedLogs).toContainEqual(
      expect.objectContaining({ event: 'toolRoutes.direct.tool.invocation.error.ba32e1c5' }),
    );
    expect(JSON.stringify(normalizedLogs)).not.toContain('SECRET480-DIRECT');
    expect(res.body).toMatchObject({
      status: 502,
      error: 'Gateway transport failure',
      type: 'https://docs.1mcp.app/problems/transport',
    });
  });

  it('recovers OAuth for a non-lazy HTTP direct tool invocation', async () => {
    const oauthProvider = { invalidateCredentials: vi.fn().mockResolvedValue(undefined) };
    const transport = { oauthProvider, close: vi.fn().mockResolvedValue(undefined) };
    const unauthorized = new OneMcpProtocolError(401, 'Server returned 401 after successful authentication');
    const client = {
      callTool: vi.fn().mockRejectedValue(unauthorized),
      close: vi.fn().mockResolvedValue(undefined),
      transport,
    };
    let connection: ReturnType<typeof createMockOutboundConnection> & {
      client: typeof client;
      transport: typeof transport;
    };
    const adapter = createToolCallAdapter(async (params) => {
      try {
        return await client.callTool(params);
      } catch (error) {
        connection.status = ClientStatus.AwaitingOAuth;
        await oauthProvider.invalidateCredentials('tokens');
        await client.close();
        connection.transport = { ...transport };
        throw error;
      }
    });
    connection = Object.assign(createMockOutboundConnection({ name: 'server', capabilities: { tools: {} }, adapter }), {
      client,
      transport,
    });
    const connections = new Map([['server', connection]]) as OutboundConnections;
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClients: vi.fn(() => connections),
      getClient: vi.fn(() => connection),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'server/tool' } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'server/tool' } }, res);

    expect(res.statusCode).toBe(502);
    expect(connection.status).toBe(ClientStatus.AwaitingOAuth);
    expect(oauthProvider.invalidateCredentials).toHaveBeenCalledWith('tokens');
    expect(connection.client.close).toHaveBeenCalledOnce();
    expect(connection.transport).not.toBe(transport);
  });

  it('returns 404 for disabled direct invocations and does not call upstream', async () => {
    mockedGetTransportConfig.mockReturnValue({
      server: {
        type: 'stdio',
        command: 'node',
        disabledTools: ['tool'],
      },
    });

    const callTool = vi.fn();
    const adapter = createToolCallAdapter(callTool);
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClients: vi.fn(() => new Map()),
      getClient: vi.fn(() => ({
        adapter,
        client: { callTool },
      })),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'server/tool' } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'server/tool' } }, res);

    expect(res.statusCode).toBe(404);
    expect(callTool).not.toHaveBeenCalled();
    expect(adapter.request).not.toHaveBeenCalled();
  });

  it('does not reveal disabled tool details for filtered-out direct invocation servers', async () => {
    mockedGetTransportConfig.mockReturnValue({
      hidden: {
        type: 'stdio',
        command: 'node',
        disabledTools: ['tool'],
      },
    });

    const hiddenCallTool = vi.fn();
    const hiddenAdapter = createToolCallAdapter(hiddenCallTool);
    const visibleConnections = new Map([
      [
        'visible',
        {
          name: 'visible',
          transport: { tags: ['public'] } as never,
          client: { callTool: vi.fn() } as never,
          status: ClientStatus.Connected,
        },
      ],
    ]);
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClients: vi.fn(() => visibleConnections),
      getClient: vi.fn(() => ({
        adapter: hiddenAdapter,
        client: { callTool: hiddenCallTool },
      })),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    res.locals.tagFilterMode = 'simple-or';
    res.locals.tags = ['public'];
    await invokeInspectRoute(handler, { body: { tool: 'hidden/tool' } }, res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Server not found: hidden' });
    expect(hiddenCallTool).not.toHaveBeenCalled();
    expect(hiddenAdapter.request).not.toHaveBeenCalled();
  });

  it('lists the exact catalog before invoking a visible direct tool once', async () => {
    const callTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      isError: false,
    });
    const connections = new Map([
      [
        'server',
        {
          name: 'server',
          capabilities: { tools: {} },
          adapter: createToolCallAdapter(callTool),
          transport: {} as never,
          client: { callTool } as never,
          status: ClientStatus.Connected,
        },
      ],
    ]) as unknown as OutboundConnections;
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClients: vi.fn(() => connections),
      getClient: vi.fn((name: string) => connections.get(name)),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'server/tool', args: { x: 1 } } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'server/tool', args: { x: 1 } } }, res);

    expect(res.statusCode).toBe(200);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith({
      name: 'tool',
      arguments: { x: 1 },
    });
  });

  it('returns 404 for disabled lazy invocations and does not call meta-tool', async () => {
    mockedGetTransportConfig.mockReturnValue({
      alpha: {
        type: 'stdio',
        command: 'node',
        disabledTools: ['alpha_1mcp_mytool'],
      },
    });

    const callMetaTool = vi.fn();
    const serverManager = { getLazyLoadingOrchestrator: vi.fn(() => ({ callMetaTool })) };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'alpha/mytool', args: { x: 1 } } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'alpha/mytool', args: { x: 1 } } }, res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({
      error: "Tool is disabled: alpha:mytool. Use '1mcp mcp tools enable alpha mytool' to re-enable it.",
    });
    expect(callMetaTool).not.toHaveBeenCalled();
  });

  it('resolves dynamic template connection keys for direct invocation', async () => {
    const callTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      isError: false,
    });
    const filteredConnections = new Map([
      [
        'serena:abc123',
        {
          name: 'serena',
          capabilities: { tools: {} },
          adapter: createToolCallAdapter(callTool, 'list_memories'),
          transport: { tags: ['serena'] } as never,
          client: { callTool } as never,
          status: ClientStatus.Connected,
        },
      ],
    ]);
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => undefined),
      getClients: vi.fn(() => filteredConnections),
      getClient: vi.fn(() => undefined),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'serena/list_memories', args: { limit: 1 } } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'serena/list_memories', args: { limit: 1 } } }, res);

    expect(res.statusCode).toBe(200);
    expect(callTool).toHaveBeenCalledWith({
      name: 'list_memories',
      arguments: { limit: 1 },
    });
    expect(res.body).toEqual({
      result: { content: [{ type: 'text', text: 'done' }], isError: false },
      server: 'serena',
      tool: 'list_memories',
    });
  });

  it('routes lazy template invocations through the request session rendered hash only', async () => {
    const firstCallTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'first' }],
      isError: false,
    });
    const secondCallTool = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'second' }],
      isError: false,
    });
    const connections = new Map([
      [
        'serena:first',
        {
          name: 'serena',
          capabilities: { tools: {} },
          adapter: createToolCallAdapter(firstCallTool, 'list_memories'),
          transport: { tags: ['serena'] } as never,
          client: { callTool: firstCallTool } as never,
          status: ClientStatus.Connected,
        },
      ],
      [
        'serena:second',
        {
          name: 'serena',
          capabilities: { tools: {} },
          adapter: createToolCallAdapter(secondCallTool, 'list_memories'),
          transport: { tags: ['serena'] } as never,
          client: { callTool: secondCallTool } as never,
          status: ClientStatus.Connected,
        },
      ],
    ]) as unknown as OutboundConnections;
    const lazyOrchestrator = {
      getToolRegistry: vi.fn(() =>
        ToolRegistry.fromToolsWithServer(
          Array.from(connections.keys(), (connectionKey) => ({
            server: 'serena',
            connectionKey,
            tool: toProtocolTool({ name: 'list_memories', inputSchema: { type: 'object' } }),
          })),
        ).withConnections(connections),
      ),
      getSchemaCache: vi.fn(() => ({
        getIfCached: () => null,
        getOrLoad: vi.fn(),
      })),
      callMetaTool: vi.fn(),
    };
    const getRenderedHashForSession = vi.fn((sessionId: string, templateName: string) =>
      sessionId === 'rest-session' && templateName === 'serena' ? 'second' : undefined,
    );
    const serverManager = {
      getLazyLoadingOrchestrator: vi.fn(() => lazyOrchestrator),
      getClients: vi.fn(() => connections),
      getTemplateServerManager: vi.fn(() => ({
        getRenderedHashForSession,
        getAllRenderedHashesForSession: vi.fn(() => undefined),
      })),
    };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(
      scopeAuthMiddleware,
      {
        headers: { 'mcp-session-id': 'rest-session' },
        body: { tool: 'serena/list_memories' },
      },
      res,
    );
    await invokeInspectRoute(
      handler,
      {
        headers: { 'mcp-session-id': 'rest-session' },
        body: { tool: 'serena/list_memories' },
      },
      res,
    );

    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(firstCallTool).not.toHaveBeenCalled();
    expect(secondCallTool).toHaveBeenCalledTimes(1);
    expect(secondCallTool).toHaveBeenCalledWith({
      name: 'list_memories',
      arguments: {},
    });
    expect(lazyOrchestrator.callMetaTool).not.toHaveBeenCalled();
    expect(res.body).toEqual({
      result: { content: [{ type: 'text', text: 'second' }], isError: false },
      server: 'serena',
      tool: 'list_memories',
    });
  });

  it.each([
    [new CapabilityCursorCapacityError(), 503],
    [new Error('unexpected acquisition failure'), 500],
  ])('classifies only catalog capacity exhaustion as overload: %s', async (error, status) => {
    const acquire = vi.spyOn(runtimeCatalog, 'acquireRuntimeCapabilityCatalog').mockRejectedValueOnce(error);
    const callMetaTool = vi.fn();
    const handler = createToolInvocationsHandler({
      getClients: () => new Map(),
      getLazyLoadingOrchestrator: () => ({
        getToolRegistry: vi.fn(),
        getSchemaCache: () => new SchemaCache({ maxEntries: 10 }),
        callMetaTool,
      }),
    } as never);
    const res = createMockResponse();
    res.locals.tagFilterMode = 'none';
    res.locals.validatedTags = [];
    try {
      await invokeInspectRoute(handler, { body: { tool: 'server/tool', args: {} } }, res);
      expect(res.statusCode).toBe(status);
      if (status === 503) expect(res.body).toMatchObject({ code: 'gateway_overloaded' });
      expect(callMetaTool).not.toHaveBeenCalled();
    } finally {
      acquire.mockRestore();
    }
  });

  it.each([false, true])(
    'uses only the selected lazy inventory and fails closed on inventory errors (failure=%s)',
    async (failure) => {
      const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'selected' }] }));
      const selected = createMockOutboundConnection({
        name: 'selected',
        capabilities: { tools: {} },
        adapter: createToolCallAdapter(callTool),
      });
      if (failure) selected.adapter.request = vi.fn().mockRejectedValue(new Error('inventory unavailable'));
      const unrelatedRequest = vi.fn();
      const unrelated = createMockOutboundConnection({
        name: 'unrelated',
        capabilities: { tools: {} },
        adapter: { request: unrelatedRequest },
      });
      const connections = new Map([
        ['selected', selected],
        ['unrelated', unrelated],
      ]);
      const getToolRegistry = vi.fn(() => ToolRegistry.fromToolsWithServer([]));
      const orchestrator = {
        getToolRegistry,
        getSchemaCache: () => new SchemaCache({ maxEntries: 10 }),
        callMetaTool: vi.fn(),
      };
      const handler = createToolInvocationsHandler({
        getLazyLoadingOrchestrator: () => orchestrator,
        getClients: () => connections,
        getClient: (name: string) => connections.get(name),
      } as never);
      const res = createMockResponse();
      res.locals.tagFilterMode = 'none';
      res.locals.validatedTags = [];
      await invokeInspectRoute(handler, { body: { tool: 'selected/tool', args: {} } }, res);
      if (failure) {
        expect(res.statusCode).toBe(503);
        expect(callTool).not.toHaveBeenCalled();
        expect(getToolRegistry).not.toHaveBeenCalled();
        expect(unrelatedRequest).not.toHaveBeenCalled();
        return;
      }
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ server: 'selected', tool: 'tool', result: { content: [{ text: 'selected' }] } });
      expect(callTool).toHaveBeenCalledOnce();
      expect(getToolRegistry).not.toHaveBeenCalled();
      expect(unrelatedRequest).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('returns a Tool error for invalid arguments without side effects (lazy=%s)', async (lazy) => {
    const definition = { name: 'tool', inputSchema: { type: 'object' as const, required: ['value'] } };
    const callTool = vi.fn(async () => ({ content: [] }));
    const connection = createMockOutboundConnection({
      name: 'server',
      capabilities: { tools: {} },
      adapter: {
        request: vi.fn(async ({ method }) => (method === 'tools/list' ? { tools: [definition] } : callTool())),
      },
    });
    const connections = new Map([['server', connection]]);
    const registry = ToolRegistry.fromToolsWithServer([
      { server: 'server', connectionKey: 'server', tool: definition },
    ]).withConnections(connections);
    const orchestrator = {
      getToolRegistry: () => registry,
      getSchemaCache: () => new SchemaCache({ maxEntries: 10 }),
      callMetaTool: vi.fn(),
    };
    const manager = {
      getLazyLoadingOrchestrator: () => (lazy ? orchestrator : undefined),
      getClients: () => connections,
      getClient: () => connection,
    };
    const res = createMockResponse();
    res.locals.tagFilterMode = 'none';
    res.locals.validatedTags = [];
    await invokeInspectRoute(
      createToolInvocationsHandler(manager as never),
      { body: { tool: 'server/tool', args: {} } },
      res,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ result: { isError: true } });
    expect(callTool).not.toHaveBeenCalled();
    expect(orchestrator.callMetaTool).not.toHaveBeenCalled();
  });

  it('returns 502 for invalid structured output without a second invocation', async () => {
    const definition = {
      name: 'tool',
      inputSchema: { type: 'object' as const },
      outputSchema: { type: 'object', required: ['value'] },
    };
    const callTool = vi.fn(async () => ({ content: [], structuredContent: {} }));
    const connection = createMockOutboundConnection({
      name: 'server',
      capabilities: { tools: {} },
      adapter: {
        request: vi.fn(async ({ method }) => (method === 'tools/list' ? { tools: [definition] } : callTool())),
      },
    });
    const connections = new Map([['server', connection]]);
    const registry = ToolRegistry.fromToolsWithServer([
      { server: 'server', connectionKey: 'server', tool: definition },
    ]).withConnections(connections);
    const fallback = vi.fn();
    const orchestrator = {
      getToolRegistry: () => registry,
      getSchemaCache: () => new SchemaCache({ maxEntries: 10 }),
      callMetaTool: fallback,
    };
    const res = createMockResponse();
    res.locals.tagFilterMode = 'none';
    res.locals.validatedTags = [];
    await invokeInspectRoute(
      createToolInvocationsHandler({
        getLazyLoadingOrchestrator: () => orchestrator,
        getClients: () => connections,
      } as never),
      { body: { tool: 'server/tool', args: {} } },
      res,
    );
    expect(res.statusCode).toBe(502);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ 'app.1mcp/failure': { code: 'schema_output_invalid' } });
  });

  it('never falls back to a second invocation after the catalog Tool has side effects and fails', async () => {
    let effects = 0;
    const callTool = vi.fn(async () => {
      effects++;
      throw Object.assign(new Error('SECRET480-CATALOG not found after side effects'), {
        diagnostic: 'SECRET480-CATALOG',
      });
    });
    const connection = createMockOutboundConnection({
      name: 'server',
      capabilities: { tools: {} },
      adapter: createToolCallAdapter(callTool),
    });
    const connections = new Map([['server', connection]]);
    const lazyOrchestrator = {
      getToolRegistry: () =>
        ToolRegistry.fromToolsWithServer([
          {
            server: 'server',
            connectionKey: 'server',
            tool: toProtocolTool({ name: 'tool', inputSchema: { type: 'object' } }),
          },
        ]).withConnections(connections),
      getSchemaCache: () => ({ getIfCached: () => null }),
      callMetaTool: vi.fn(async () => {
        effects++;
        return {};
      }),
    };
    const manager = { getLazyLoadingOrchestrator: () => lazyOrchestrator, getClients: () => connections };
    const handler = createToolInvocationsHandler(manager as never);
    const res = createMockResponse();
    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'server/tool' } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'server/tool' } }, res);
    expect(effects).toBe(1);
    expect(lazyOrchestrator.callMetaTool).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain('SECRET480');
    const normalizedLogs = vi.mocked(logger.error).mock.calls.map(([event, fields]) => normalizeEvent(event, fields));
    expect(normalizedLogs).toContainEqual(
      expect.objectContaining({ event: 'capabilityCatalog.tool.invocation.failed.828dabfb' }),
    );
    expect(JSON.stringify(normalizedLogs)).not.toContain('SECRET480');
  });

  it('rechecks a contract replaced between asynchronous validation and direct REST dispatch', async () => {
    let definition = { name: 'tool', inputSchema: { type: 'object' as const, required: [] as string[] } };
    const callTool = vi.fn(async () => ({ content: [] }));
    const connection = createMockOutboundConnection({
      name: 'server',
      capabilities: { tools: {} },
      adapter: {
        request: vi.fn(async ({ method }) => (method === 'tools/list' ? { tools: [definition] } : callTool())),
      },
    });
    const connections = new Map([['server', connection]]);
    const acquire = runtimeCatalog.acquireRuntimeCapabilityCatalog;
    const spy = vi
      .spyOn(runtimeCatalog, 'acquireRuntimeCapabilityCatalog')
      .mockImplementationOnce(async (...parameters) => {
        const snapshot = await acquire(...parameters);
        return {
          ...snapshot,
          async prepareToolCall(...args: Parameters<runtimeCatalog.RuntimeCapabilitySnapshot['prepareToolCall']>) {
            const prepared = await snapshot.prepareToolCall(...args);
            definition = { name: 'tool', inputSchema: { type: 'object', required: ['new'] } };
            await acquire(parameters[0], parameters[1], { ...parameters[2], refresh: true });
            return prepared;
          },
        };
      });
    try {
      const manager = {
        getLazyLoadingOrchestrator: () => undefined,
        getClients: () => connections,
        getClient: () => connection,
      };
      const res = createMockResponse();
      res.locals.tagFilterMode = 'none';
      res.locals.validatedTags = [];
      await invokeInspectRoute(
        createToolInvocationsHandler(manager as never),
        { body: { tool: 'server/tool', args: {} } },
        res,
      );
      expect(res.statusCode).toBe(502);
      expect(res.body).toMatchObject({ 'app.1mcp/failure': { code: 'schema_invalid' } });
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('returns 200 with result on success', async () => {
    const mockResult = {
      result: { content: [{ type: 'text', text: 'done' }], isError: false },
      server: 'alpha',
      tool: 'mytool',
    };
    const callMetaTool = vi.fn().mockResolvedValue(mockResult);
    const serverManager = { getLazyLoadingOrchestrator: vi.fn(() => ({ callMetaTool })) };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();
    await invokeInspectRoute(scopeAuthMiddleware, { body: { tool: 'alpha/mytool', args: { x: 1 } } }, res);
    await invokeInspectRoute(handler, { body: { tool: 'alpha/mytool', args: { x: 1 } } }, res);
    expect(res.statusCode).toBe(200);
    expect(callMetaTool).toHaveBeenCalledWith(
      'tool_invoke',
      { server: 'alpha', toolName: 'mytool', args: { x: 1 } },
      undefined,
      expect.any(AbortSignal),
      undefined,
      expect.any(Function),
    );
    expect(res.body).toEqual(mockResult);
  });

  it('passes request session id to lazy meta-tool invocation routing', async () => {
    const mockResult = {
      result: { content: [{ type: 'text', text: 'done' }], isError: false },
      server: 'alpha',
      tool: 'mytool',
    };
    const callMetaTool = vi.fn().mockResolvedValue(mockResult);
    const serverManager = { getLazyLoadingOrchestrator: vi.fn(() => ({ callMetaTool })) };
    const handler = createToolInvocationsHandler(serverManager as never);
    const res = createMockResponse();

    await invokeInspectRoute(
      scopeAuthMiddleware,
      {
        headers: { 'mcp-session-id': 'rest-session-123' },
        body: { tool: 'alpha/mytool', args: { x: 1 } },
      },
      res,
    );
    await invokeInspectRoute(
      handler,
      {
        headers: { 'mcp-session-id': 'rest-session-123' },
        body: { tool: 'alpha/mytool', args: { x: 1 } },
      },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(callMetaTool).toHaveBeenCalledWith(
      'tool_invoke',
      { server: 'alpha', toolName: 'mytool', args: { x: 1 } },
      expect.objectContaining({ sessionId: 'rest-session-123', serverCandidates: expect.any(Map) }),
      expect.any(AbortSignal),
      undefined,
      expect.any(Function),
    );
  });
});

it('returns a retryable 503 before REST invocation starts while draining', async () => {
  const serverManager = { getLazyLoadingOrchestrator: vi.fn(() => undefined) };
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1',
    createApiRoutes(serverManager as never, (_req, _res, next) => next()),
  );
  runtimeAdmission.close();
  try {
    const response = await request(await listeners.listen(app))
      .post('/api/v1/tool-invocations')
      .send({ tool: 'server/tool' });
    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(response.body.retryable).toBe(true);
    expect(serverManager.getLazyLoadingOrchestrator).not.toHaveBeenCalled();
  } finally {
    runtimeAdmission.resume();
  }
});
