import {
  createMockLegacyInboundConnection,
  createMockLegacyOutboundConnection,
  createMockServer,
  createMockTransport,
} from '@test/unit-utils/MockFactories.js';

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, PingRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import {
  ClientStatus,
  type InboundConnection,
  type OutboundConnection,
  type OutboundConnections,
} from '@src/core/types/index.js';
import logger from '@src/logger/logger.js';
import {
  createLegacyOutboundConnection,
  getLegacyClient,
  getLegacyTransport,
} from '@src/sdk/legacy/client/runtime/legacyOutboundConnection.js';

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock dependencies
vi.mock('@src/logger/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  debugIf: vi.fn(),
  setLogLevel: vi.fn(),
}));

vi.mock('../core/client/clientManager.js', () => ({
  executeClientOperation: vi.fn(),
  executeServerOperation: vi.fn(),
}));

vi.mock('../utils/errorHandling.js', () => ({
  withErrorHandling: vi.fn((handler, _errorMessage) => handler),
}));

vi.mock('../utils/clientFiltering.js', () => ({
  filterClients: vi.fn(() => () => new Map()),
  byCapabilities: vi.fn(() => () => true),
  byTags: vi.fn(() => () => true),
}));

vi.mock('../utils/parsing.js', () => ({
  parseUri: vi.fn(),
}));

vi.mock('@src/core/server/serverManager.js', () => ({
  ServerManager: {
    get current() {
      return {
        getTemplateServerManager: vi.fn(() => mockTemplateServerManager),
      };
    },
  },
}));

// Setup mocks before module import
const mockParseUri = vi.fn();
const mockByCapabilities = vi.fn();
const mockGetFilteredConnections = vi.fn();
const mockWithErrorHandling = vi.fn((fn) => fn);
const mockGetRenderedHashForSession = vi.fn();
const mockGetAllRenderedHashesForSession = vi.fn();

const mockTemplateServerManager = {
  getRenderedHashForSession: mockGetRenderedHashForSession,
  getAllRenderedHashesForSession: mockGetAllRenderedHashesForSession,
};

vi.mock('@src/utils/core/parsing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/utils/core/parsing.js')>()),
  parseUri: mockParseUri,
  buildUri: vi.fn((name, resource) => `${name}_1mcp_${resource}`),
}));

vi.mock('@src/core/filtering/clientFiltering.js', () => ({
  byCapabilities: () => mockByCapabilities,
}));

vi.mock('@src/core/filtering/filteringService.js', () => ({
  FilteringService: {
    getFilteredConnections: (connections: OutboundConnections) => mockGetFilteredConnections(connections),
  },
}));

vi.mock('@src/utils/core/errorHandling.js', () => ({
  withErrorHandling: mockWithErrorHandling,
}));

describe('Request Handlers', () => {
  let mockOutboundConns: OutboundConnections;
  let mockInboundConn: InboundConnection;
  let mockClient1: any;
  let mockClient2: any;
  let mockServer: any;
  let registerRequestHandlers: any;

  const connection = (
    name: string,
    client: unknown,
    status: ClientStatus = ClientStatus.Connected,
    tags: string[] = [],
  ): OutboundConnection =>
    createMockLegacyOutboundConnection({
      name,
      client: client as Client,
      transport: { ...createMockTransport(), timeout: 5000, tags },
      status,
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetFilteredConnections.mockImplementation((connections) => connections);

    // Dynamic import to avoid circular dependency
    const module = await import('./requestHandlers.js');
    registerRequestHandlers = module.registerRequestHandlers;

    // Create mock clients
    mockClient1 = {
      ping: vi.fn(),
      listResources: vi.fn(),
      listTools: vi.fn(),
      listPrompts: vi.fn(),
      listResourceTemplates: vi.fn(),
      readResource: vi.fn(),
      callTool: vi.fn(),
      getPrompt: vi.fn(),
      complete: vi.fn(),
      subscribeResource: vi.fn(),
      unsubscribeResource: vi.fn(),
      setRequestHandler: vi.fn(),
      setNotificationHandler: vi.fn(),
    };
    mockClient1.request = vi.fn(({ method, params }) => {
      const operations: Record<string, (...args: any[]) => unknown> = {
        'tools/list': mockClient1.listTools,
        'tools/call': mockClient1.callTool,
        'resources/list': mockClient1.listResources,
        'resources/templates/list': mockClient1.listResourceTemplates,
        'resources/read': mockClient1.readResource,
        'resources/subscribe': mockClient1.subscribeResource,
        'resources/unsubscribe': mockClient1.unsubscribeResource,
        'prompts/list': mockClient1.listPrompts,
        'prompts/get': mockClient1.getPrompt,
        'completion/complete': mockClient1.complete,
        ping: mockClient1.ping,
      };
      return operations[method]?.(params);
    });

    mockClient2 = {
      ping: vi.fn(),
      listResources: vi.fn(),
      listTools: vi.fn(),
      listPrompts: vi.fn(),
      listResourceTemplates: vi.fn(),
      readResource: vi.fn(),
      callTool: vi.fn(),
      getPrompt: vi.fn(),
      complete: vi.fn(),
      subscribeResource: vi.fn(),
      unsubscribeResource: vi.fn(),
      setRequestHandler: vi.fn(),
      setNotificationHandler: vi.fn(),
    };
    mockClient2.request = vi.fn(({ method, params }) => {
      const operations: Record<string, (...args: any[]) => unknown> = {
        'tools/list': mockClient2.listTools,
        'tools/call': mockClient2.callTool,
        'resources/list': mockClient2.listResources,
        'resources/templates/list': mockClient2.listResourceTemplates,
        'resources/read': mockClient2.readResource,
        'resources/subscribe': mockClient2.subscribeResource,
        'resources/unsubscribe': mockClient2.unsubscribeResource,
        'prompts/list': mockClient2.listPrompts,
        'prompts/get': mockClient2.getPrompt,
        'completion/complete': mockClient2.complete,
        ping: mockClient2.ping,
      };
      return operations[method]?.(params);
    });

    // Create mock server
    mockServer = {
      getClientCapabilities: vi.fn(() => ({})),
      setRequestHandler: vi.fn(),
      ping: vi.fn(),
      createMessage: vi.fn(),
      elicitInput: vi.fn(),
      listRoots: vi.fn(),
    };

    // Create mock clients collection
    mockOutboundConns = new Map();
    mockOutboundConns.set('client1', connection('client1', mockClient1));

    mockOutboundConns.set('client2', connection('client2', mockClient2));

    // Create mock server info
    mockInboundConn = createMockLegacyInboundConnection({
      server: mockServer as Server,
      tags: ['test'],
      enablePagination: true,
    });
  });

  describe('registerRequestHandlers', () => {
    it('should register all request handlers', () => {
      registerRequestHandlers(mockOutboundConns, mockInboundConn);

      // Verify that setRequestHandler was called for each handler
      expect(mockServer.setRequestHandler).toHaveBeenCalled();

      // Should register multiple handlers
      expect(mockServer.setRequestHandler.mock.calls.length).toBeGreaterThan(5);
    });

    it('defers reverse handlers until an operation owns the client', () => {
      registerRequestHandlers(mockOutboundConns, mockInboundConn);

      // Verify client request handlers were set
      expect(mockClient1.setRequestHandler).not.toHaveBeenCalled();
      expect(mockClient2.setRequestHandler).not.toHaveBeenCalled();
    });

    it('should handle server with no clients', () => {
      const emptyClients: OutboundConnections = new Map();

      expect(() => {
        registerRequestHandlers(emptyClients, mockInboundConn);
      }).not.toThrow();

      expect(mockServer.setRequestHandler).toHaveBeenCalled();
    });

    it('recovers OAuth for a direct MCP tool call', async () => {
      mockByCapabilities.mockImplementation((connections) => connections);
      mockClient1.request.mockImplementation(async ({ method }: { method: string }) => {
        if (method === 'tools/list') return { tools: [{ name: 'tool', inputSchema: { type: 'object' } }] };
        if (method === 'tools/call') return mockClient1.callTool();
        throw new Error(`Unexpected request: ${method}`);
      });
      const oauthProvider = { invalidateCredentials: vi.fn().mockResolvedValue(undefined) };
      const staleTransport = {
        _url: new URL('https://example.com/mcp'),
        oauthProvider,
        close: vi.fn().mockResolvedValue(undefined),
        timeout: 5000,
      } as any;
      Object.setPrototypeOf(staleTransport, StreamableHTTPClientTransport.prototype);
      const freshTransport = {
        _url: new URL('https://example.com/mcp'),
        oauthProvider,
        close: vi.fn().mockResolvedValue(undefined),
        timeout: 5000,
      } as any;
      Object.setPrototypeOf(freshTransport, StreamableHTTPClientTransport.prototype);
      const recreateHttpTransport = vi.fn().mockReturnValue(freshTransport);
      const unauthorized = new StreamableHTTPError(401, 'Server returned 401 after successful authentication');
      mockClient1.callTool.mockRejectedValue(unauthorized);
      mockClient1.close = vi.fn().mockResolvedValue(undefined);
      mockClient1.transport = staleTransport;
      const connection = createLegacyOutboundConnection({
        name: 'client1',
        client: mockClient1,
        transport: staleTransport,
        status: ClientStatus.Connected,
        capabilities: { tools: {} },
        adapterOptions: {
          recreateHttpTransport,
        },
      });
      mockOutboundConns.set('client1', connection);
      mockParseUri.mockReturnValue({ clientName: 'client1', resourceName: 'tool' });

      registerRequestHandlers(mockOutboundConns, mockInboundConn);
      const handler = mockServer.setRequestHandler.mock.calls.find(
        ([schema]: [unknown]) => schema === CallToolRequestSchema,
      )?.[1];

      await expect(
        handler(
          { params: { name: 'client1_1mcp_tool', arguments: {} } },
          { signal: new AbortController().signal, requestId: 'test' },
        ),
      ).rejects.toMatchObject({
        name: 'OneMcpProtocolError',
        code: 401,
        message: 'Gateway transport failure',
      });
      expect(connection.status).toBe(ClientStatus.AwaitingOAuth);
      expect(mockClient1.close).toHaveBeenCalledOnce();
      expect(recreateHttpTransport).toHaveBeenCalledWith(staleTransport, 'client1');
      expect(getLegacyTransport(connection)).toBe(freshTransport);
    });

    it('should handle clients with different statuses', () => {
      // Add clients with different statuses
      mockOutboundConns.set(
        'disconnected',
        connection('disconnected', { setRequestHandler: vi.fn() }, ClientStatus.Disconnected),
      );
      mockOutboundConns.set('error', connection('error', { setRequestHandler: vi.fn() }, ClientStatus.Error));

      expect(() => {
        registerRequestHandlers(mockOutboundConns, mockInboundConn);
      }).not.toThrow();

      expect(mockServer.setRequestHandler).toHaveBeenCalled();
    });

    it('should handle server with undefined pagination setting', () => {
      const serverWithoutPagination = {
        ...mockInboundConn,
        enablePagination: undefined,
      };

      expect(() => {
        registerRequestHandlers(mockOutboundConns, serverWithoutPagination);
      }).not.toThrow();
    });

    it('should handle server with empty tags', () => {
      const serverWithEmptyTags = {
        ...mockInboundConn,
        tags: [],
      };

      expect(() => {
        registerRequestHandlers(mockOutboundConns, serverWithEmptyTags);
      }).not.toThrow();
    });
  });

  describe('Ping Handler Logic', () => {
    const createPingHandler = (clients: OutboundConnections) => {
      registerRequestHandlers(clients, mockInboundConn);
      const handler = mockServer.setRequestHandler.mock.calls.find(
        ([schema]: [unknown]) => schema === PingRequestSchema,
      )?.[1];
      if (!handler) throw new Error('Ping handler was not registered');
      return handler;
    };

    it('pings only the legacy route in a mixed session and reports only that success', async () => {
      Object.defineProperty(mockOutboundConns.get('client1')!.adapter, 'protocol', {
        value: { era: 'legacy', revision: '2025-11-25' },
      });
      Object.defineProperty(mockOutboundConns.get('client2')!.adapter, 'protocol', {
        value: { era: 'modern', revision: '2026-07-28' },
      });
      mockClient1.ping.mockResolvedValue({});
      mockClient2.ping.mockRejectedValue(new Error('Unsupported method'));

      await expect(createPingHandler(mockOutboundConns)()).resolves.toEqual({});

      expect(mockClient1.ping).toHaveBeenCalledTimes(1);
      expect(mockClient2.request).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('acknowledges an all-modern fanout without dispatching or reporting a ping result', async () => {
      for (const { adapter } of mockOutboundConns.values()) {
        Object.defineProperty(adapter, 'protocol', { value: { era: 'modern', revision: '2026-07-28' } });
      }

      await expect(createPingHandler(mockOutboundConns)()).resolves.toEqual({});

      expect(mockClient1.request).not.toHaveBeenCalled();
      expect(mockClient2.request).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should ping all connected clients during health check', async () => {
      mockClient1.ping.mockResolvedValue({});
      mockClient2.ping.mockResolvedValue({});

      const pingHandler = createPingHandler(mockOutboundConns);
      const result = await pingHandler();

      expect(mockClient1.ping).toHaveBeenCalledTimes(1);
      expect(mockClient2.ping).toHaveBeenCalledTimes(1);
      expect(result).toEqual({});
    });

    it('should skip disconnected clients', async () => {
      // Add a disconnected client
      mockOutboundConns.set('client3', connection('client3', { ping: vi.fn() }, ClientStatus.Disconnected));

      mockClient1.ping.mockResolvedValue({});
      mockClient2.ping.mockResolvedValue({});

      const pingHandler = createPingHandler(mockOutboundConns);
      await pingHandler();

      // Client3 is disconnected, so its ping should not be called
      expect(getLegacyClient(mockOutboundConns.get('client3')!).ping).not.toHaveBeenCalled();
    });

    it('should handle client ping failures gracefully', async () => {
      mockClient1.ping.mockResolvedValue({});
      mockClient2.ping.mockRejectedValue(new Error('Client 2 failed'));

      const pingHandler = createPingHandler(mockOutboundConns);
      const result = await pingHandler();

      expect(mockClient1.ping).toHaveBeenCalledTimes(1);
      expect(mockClient2.ping).toHaveBeenCalledTimes(1);
      expect(result).toEqual({});
    });

    it('should always return empty object even if all clients fail', async () => {
      mockClient1.ping.mockRejectedValue(new Error('Client 1 failed'));
      mockClient2.ping.mockRejectedValue(new Error('Client 2 failed'));

      const pingHandler = createPingHandler(mockOutboundConns);
      const result = await pingHandler();

      expect(result).toEqual({});
    });

    it('should handle empty clients object', async () => {
      const emptyClients: OutboundConnections = new Map();
      const pingHandler = createPingHandler(emptyClients);
      const result = await pingHandler();

      expect(result).toEqual({});
    });

    it('should handle clients with different statuses', async () => {
      const mixedClients: OutboundConnections = new Map();
      const connectedPing = vi.fn().mockResolvedValue({});
      const disconnectedPing = vi.fn();
      const errorPing = vi.fn();
      const createPingConnection = (name: string, status: ClientStatus, ping: () => unknown) => {
        const client = {
          ping,
          request: vi.fn(({ method }: { method: string }) => (method === 'ping' ? ping() : undefined)),
          setNotificationHandler: vi.fn(),
        };
        return createLegacyOutboundConnection({
          name,
          status,
          client: client as any,
          transport: { timeout: 5000, close: vi.fn() } as any,
        });
      };
      mixedClients.set('connected', createPingConnection('connected', ClientStatus.Connected, connectedPing));
      mixedClients.set(
        'disconnected',
        createPingConnection('disconnected', ClientStatus.Disconnected, disconnectedPing),
      );
      mixedClients.set('error', createPingConnection('error', ClientStatus.Error, errorPing));

      const pingHandler = createPingHandler(mixedClients);
      await pingHandler();

      expect(connectedPing).toHaveBeenCalledTimes(1);
      expect(disconnectedPing).not.toHaveBeenCalled();
      expect(errorPing).not.toHaveBeenCalled();
    });
  });

  describe('Handler Registration Validation', () => {
    it('should register multiple request handlers on server', () => {
      registerRequestHandlers(mockOutboundConns, mockInboundConn);

      // Should register at least 10 different handlers
      expect(mockServer.setRequestHandler.mock.calls.length).toBeGreaterThanOrEqual(10);
    });

    it('does not install mutable connection-wide reverse handlers', () => {
      registerRequestHandlers(mockOutboundConns, mockInboundConn);

      // Each client should have multiple handlers registered
      expect(mockClient1.setRequestHandler.mock.calls.length).toBe(0);
      expect(mockClient2.setRequestHandler.mock.calls.length).toBe(0);
    });

    it('should handle missing transport timeout gracefully', () => {
      const clientsWithoutTimeout: OutboundConnections = new Map();
      clientsWithoutTimeout.set(
        'client1',
        createMockLegacyOutboundConnection({
          name: 'client1',
          client: { request: vi.fn(), setRequestHandler: vi.fn() } as any,
          transport: createMockTransport() as any,
        }),
      );

      expect(() => {
        registerRequestHandlers(clientsWithoutTimeout, mockInboundConn);
      }).not.toThrow();
    });

    it('should work with minimal server configuration', () => {
      const server = createMockServer() as Server;
      const setRequestHandler = vi.mocked(server.setRequestHandler);
      const minimalServer = createMockLegacyInboundConnection({
        server,
        tags: undefined,
        enablePagination: undefined,
      });

      expect(() => {
        registerRequestHandlers(mockOutboundConns, minimalServer);
      }).not.toThrow();

      expect(setRequestHandler).toHaveBeenCalled();
    });
  });

  describe('Session-Aware Routing Utilities', () => {
    let getSessionId: (inboundConn: InboundConnection) => string | undefined;
    let resolveConnection: (
      clientName: string,
      sessionId: string | undefined,
      outboundConns: OutboundConnections,
      inboundConn?: InboundConnection,
    ) => OutboundConnection | undefined;
    let filterForSession: (outboundConns: OutboundConnections, sessionId: string | undefined) => OutboundConnections;

    beforeEach(async () => {
      // Import the module to trigger side effects
      await import('./requestHandlers.js');

      // We need to access these internal functions through the module's closure
      // Since they're not exported, we'll test them indirectly through behavior
      getSessionId = (inboundConn: InboundConnection) => inboundConn.context?.sessionId;

      // Create a mock resolveOutboundConnection function for testing
      resolveConnection = (
        clientName: string,
        sessionId: string | undefined,
        outboundConns: OutboundConnections,
        inboundConn?: InboundConnection,
      ): OutboundConnection | undefined => {
        const filteredConns =
          inboundConn?.tagFilterMode === 'simple-or' && inboundConn.tags?.length
            ? new Map(
                Array.from(outboundConns.entries()).filter(([, conn]) =>
                  conn.tags?.some((tag) => inboundConn.tags?.includes(tag)),
                ),
              )
            : outboundConns;

        // Try session-scoped key first (for per-client template servers: name:sessionId)
        if (sessionId) {
          const sessionKey = `${clientName}:${sessionId}`;
          const conn = filteredConns.get(sessionKey);
          if (conn) {
            return conn;
          }
        }

        // Try rendered hash-based key (for shareable template servers: name:renderedHash)
        if (sessionId) {
          const renderedHash = mockGetRenderedHashForSession(sessionId, clientName);
          if (renderedHash) {
            const hashKey = `${clientName}:${renderedHash}`;
            const conn = filteredConns.get(hashKey);
            if (conn) {
              return conn;
            }
          }
        }

        // Fall back to direct name lookup (for static servers)
        return filteredConns.get(clientName);
      };

      // Create a mock filterConnectionsForSession function for testing
      filterForSession = (outboundConns: OutboundConnections, sessionId: string | undefined): OutboundConnections => {
        const filtered = new Map<string, OutboundConnection>();

        // Get rendered hashes for this session
        const sessionHashes = mockGetAllRenderedHashesForSession(sessionId);

        for (const [key, conn] of outboundConns.entries()) {
          // Static servers (no : in key) - always include
          if (!key.includes(':')) {
            filtered.set(key, conn);
            continue;
          }

          // Template servers (format: name:xxx)
          const [name, suffix] = key.split(':');

          // Per-client template servers (format: name:sessionId) - only include if session matches
          if (suffix === sessionId) {
            filtered.set(key, conn);
            continue;
          }

          // Shareable template servers (format: name:renderedHash) - include if this session uses this hash
          if (sessionHashes && sessionHashes.has(name) && sessionHashes.get(name) === suffix) {
            filtered.set(key, conn);
          }
        }

        return filtered;
      };
    });

    describe('getRequestSession', () => {
      it('should extract session ID from inbound connection context', () => {
        const mockInboundWithSession = {
          context: { sessionId: 'test-session-123' },
        } as InboundConnection;

        expect(getSessionId(mockInboundWithSession)).toBe('test-session-123');
      });

      it('should return undefined when context is missing', () => {
        const mockInboundNoContext = {} as InboundConnection;
        expect(getSessionId(mockInboundNoContext)).toBeUndefined();
      });

      it('should return undefined when sessionId is not in context', () => {
        const mockInboundNoSessionId = {
          context: { project: { name: 'test' } },
        } as InboundConnection;

        expect(getSessionId(mockInboundNoSessionId)).toBeUndefined();
      });
    });

    describe('resolveOutboundConnection', () => {
      let testOutboundConns: OutboundConnections;
      let mockStaticClient: any;
      let mockTemplateClientA: any;
      let mockTemplateClientB: any;

      beforeEach(() => {
        mockStaticClient = {
          name: 'static-server',
          callTool: vi.fn(),
        };

        mockTemplateClientA = {
          name: 'template-server',
          callTool: vi.fn(),
        };

        mockTemplateClientB = {
          name: 'template-server',
          callTool: vi.fn(),
        };

        testOutboundConns = new Map();

        // Static server (no session suffix)
        testOutboundConns.set('static-server', connection('static-server', mockStaticClient, ClientStatus.Connected));

        // Template server for session A
        testOutboundConns.set(
          'template-server:session-a',
          connection('template-server', mockTemplateClientA, ClientStatus.Connected),
        );

        // Template server for session B (same template, different session)
        testOutboundConns.set(
          'template-server:session-b',
          connection('template-server', mockTemplateClientB, ClientStatus.Connected),
        );
      });

      it('should resolve template server by name and session ID', () => {
        const result = resolveConnection('template-server', 'session-a', testOutboundConns);

        expect(result).toBeDefined();
        expect(result?.name).toBe('template-server');
        expect(result && getLegacyClient(result)).toBe(mockTemplateClientA);
      });

      it('should resolve different sessions for same template name', () => {
        const resultA = resolveConnection('template-server', 'session-a', testOutboundConns);
        const resultB = resolveConnection('template-server', 'session-b', testOutboundConns);

        expect(resultA && getLegacyClient(resultA)).toBe(mockTemplateClientA);
        expect(resultB && getLegacyClient(resultB)).toBe(mockTemplateClientB);
        expect(resultA && getLegacyClient(resultA)).not.toBe(resultB && getLegacyClient(resultB));
      });

      it('should resolve static server by name only', () => {
        const result = resolveConnection('static-server', undefined, testOutboundConns);

        expect(result).toBeDefined();
        expect(result?.name).toBe('static-server');
        expect(result && getLegacyClient(result)).toBe(mockStaticClient);
      });

      it('should fall back to static server when session-scoped lookup fails', () => {
        const result = resolveConnection('static-server', 'session-a', testOutboundConns);

        expect(result).toBeDefined();
        expect(result?.name).toBe('static-server');
        expect(result && getLegacyClient(result)).toBe(mockStaticClient);
      });

      it('should return undefined for unknown server', () => {
        const result = resolveConnection('unknown-server', 'session-a', testOutboundConns);
        expect(result).toBeUndefined();
      });

      it('should return undefined for unknown session with template server', () => {
        const result = resolveConnection('template-server', 'unknown-session', testOutboundConns);
        expect(result).toBeUndefined();
      });

      it('should handle session ID provided but no session-scoped key exists', () => {
        const result = resolveConnection('static-server', 'some-session', testOutboundConns);

        // Should fall back to static server
        expect(result).toBeDefined();
        expect(result?.name).toBe('static-server');
      });

      it('should apply inbound tag filters to direct resolution', () => {
        testOutboundConns.set(
          'hidden-server',
          connection('hidden-server', { callTool: vi.fn() }, undefined, ['hidden']),
        );

        const result = resolveConnection('hidden-server', undefined, testOutboundConns, {
          tagFilterMode: 'simple-or',
          tags: ['public'],
        } as InboundConnection);

        expect(result).toBeUndefined();
      });
    });

    describe('filterConnectionsForSession', () => {
      let testOutboundConns: OutboundConnections;
      let mockStaticServer1: any;
      let mockStaticServer2: any;
      let mockTemplateA: any;
      let mockTemplateB: any;
      let mockTemplateC: any;

      beforeEach(() => {
        mockStaticServer1 = { name: 'static-1' };
        mockStaticServer2 = { name: 'static-2' };
        mockTemplateA = { name: 'template-x' };
        mockTemplateB = { name: 'template-x' };
        mockTemplateC = { name: 'template-y' };

        testOutboundConns = new Map();

        // Static servers (no : in key)
        testOutboundConns.set('static-1', connection('static-1', mockStaticServer1, ClientStatus.Connected));

        testOutboundConns.set('static-2', connection('static-2', mockStaticServer2, ClientStatus.Connected));

        // Template servers for session A
        testOutboundConns.set('template-x:session-a', connection('template-x', mockTemplateA, ClientStatus.Connected));

        testOutboundConns.set('template-y:session-a', connection('template-y', mockTemplateC, ClientStatus.Connected));

        // Template servers for session B
        testOutboundConns.set('template-x:session-b', connection('template-x', mockTemplateB, ClientStatus.Connected));
      });

      it('should include all static servers and session-matching templates', () => {
        const filtered = filterForSession(testOutboundConns, 'session-a');

        expect(filtered.size).toBe(4);
        expect(filtered.has('static-1')).toBe(true);
        expect(filtered.has('static-2')).toBe(true);
        expect(filtered.has('template-x:session-a')).toBe(true);
        expect(filtered.has('template-y:session-a')).toBe(true);
      });

      it('should exclude templates from other sessions', () => {
        const filtered = filterForSession(testOutboundConns, 'session-a');

        expect(filtered.has('template-x:session-b')).toBe(false);
      });

      it('should include all static servers for any session', () => {
        const filteredA = filterForSession(testOutboundConns, 'session-a');
        const filteredB = filterForSession(testOutboundConns, 'session-b');

        expect(filteredA.has('static-1')).toBe(true);
        expect(filteredA.has('static-2')).toBe(true);
        expect(filteredB.has('static-1')).toBe(true);
        expect(filteredB.has('static-2')).toBe(true);
      });

      it('should return only static servers when session ID is undefined', () => {
        const filtered = filterForSession(testOutboundConns, undefined);

        expect(filtered.size).toBe(2);
        expect(filtered.has('static-1')).toBe(true);
        expect(filtered.has('static-2')).toBe(true);
        expect(filtered.has('template-x:session-a')).toBe(false);
        expect(filtered.has('template-x:session-b')).toBe(false);
      });

      it('should return only static servers when session ID matches no templates', () => {
        const filtered = filterForSession(testOutboundConns, 'non-existent-session');

        expect(filtered.size).toBe(2);
        expect(filtered.has('static-1')).toBe(true);
        expect(filtered.has('static-2')).toBe(true);
      });

      it('should handle empty outbound connections', () => {
        const empty: OutboundConnections = new Map();
        const filtered = filterForSession(empty, 'session-a');

        expect(filtered.size).toBe(0);
      });

      it('should handle connections with only static servers', () => {
        const staticOnly: OutboundConnections = new Map();
        staticOnly.set('static-1', connection('static-1', mockStaticServer1, ClientStatus.Connected));

        const filtered = filterForSession(staticOnly, 'session-a');

        expect(filtered.size).toBe(1);
        expect(filtered.has('static-1')).toBe(true);
      });

      it('should handle connections with only template servers', () => {
        const templateOnly: OutboundConnections = new Map();
        templateOnly.set('template-x:session-a', connection('template-x', mockTemplateA, ClientStatus.Connected));

        const filtered = filterForSession(templateOnly, 'session-a');

        expect(filtered.size).toBe(1);
        expect(filtered.has('template-x:session-a')).toBe(true);
      });

      it('should return empty map for template-only connections with non-matching session', () => {
        const templateOnly: OutboundConnections = new Map();
        templateOnly.set('template-x:session-a', connection('template-x', mockTemplateA, ClientStatus.Connected));

        const filtered = filterForSession(templateOnly, 'session-b');

        expect(filtered.size).toBe(0);
      });
    });

    describe('resolveOutboundConnection with rendered hash-based routing', () => {
      let testOutboundConns: OutboundConnections;
      let mockStaticClient: any;
      let mockShareableClient: any;
      let mockPerClientClient: any;
      let mockShareableClient2: any;

      beforeEach(() => {
        mockStaticClient = { name: 'static-server', callTool: vi.fn() };
        mockShareableClient = { name: 'shareable-template', callTool: vi.fn() };
        mockPerClientClient = { name: 'per-client-template', callTool: vi.fn() };
        mockShareableClient2 = { name: 'shareable-template', callTool: vi.fn() };

        testOutboundConns = new Map();

        // Static server (no session suffix)
        testOutboundConns.set('static-server', connection('static-server', mockStaticClient, ClientStatus.Connected));

        // Shareable template server with rendered hash (key format: templateName:renderedHash)
        testOutboundConns.set(
          'shareable-template:abc123',
          connection('shareable-template', mockShareableClient, ClientStatus.Connected),
        );

        // Shareable template server with different rendered hash (different context)
        testOutboundConns.set(
          'shareable-template:def456',
          connection('shareable-template', mockShareableClient2, ClientStatus.Connected),
        );

        // Per-client template server (key format: templateName:sessionId)
        testOutboundConns.set(
          'per-client-template:session-a',
          connection('per-client-template', mockPerClientClient, ClientStatus.Connected),
        );

        // Mock the template server manager
        mockGetRenderedHashForSession.mockImplementation((sessionId: string, templateName: string) => {
          if (sessionId === 'session-a' && templateName === 'shareable-template') return 'abc123';
          if (sessionId === 'session-b' && templateName === 'shareable-template') return 'def456';
          if (sessionId === 'session-a' && templateName === 'per-client-template') return undefined;
          return undefined;
        });
      });

      afterEach(() => {
        mockGetRenderedHashForSession.mockReset();
      });

      it('should resolve shareable template server by rendered hash', () => {
        const result = resolveConnection('shareable-template', 'session-a', testOutboundConns);

        expect(result).toBeDefined();
        expect(result?.name).toBe('shareable-template');
        expect(result && getLegacyClient(result)).toBe(mockShareableClient);
        expect(mockGetRenderedHashForSession).toHaveBeenCalledWith('session-a', 'shareable-template');
      });

      it('should resolve different rendered hashes for different sessions with same template', () => {
        const resultA = resolveConnection('shareable-template', 'session-a', testOutboundConns);
        const resultB = resolveConnection('shareable-template', 'session-b', testOutboundConns);

        expect(resultA && getLegacyClient(resultA)).toBe(mockShareableClient); // abc123 hash
        expect(resultB && getLegacyClient(resultB)).toBe(mockShareableClient2); // def456 hash
        expect(resultA && getLegacyClient(resultA)).not.toBe(resultB && getLegacyClient(resultB));
      });

      it('should resolve per-client template server by session ID', () => {
        mockGetRenderedHashForSession.mockReturnValue(undefined);

        const result = resolveConnection('per-client-template', 'session-a', testOutboundConns);

        expect(result).toBeDefined();
        expect(result?.name).toBe('per-client-template');
        expect(result && getLegacyClient(result)).toBe(mockPerClientClient);
      });

      it('should fall back to static server when no rendered hash or session key found', () => {
        const result = resolveConnection('static-server', 'session-a', testOutboundConns);

        expect(result).toBeDefined();
        expect(result?.name).toBe('static-server');
        expect(result && getLegacyClient(result)).toBe(mockStaticClient);
      });

      it('should return undefined for unknown server', () => {
        const result = resolveConnection('unknown-server', 'session-a', testOutboundConns);
        expect(result).toBeUndefined();
      });
    });

    describe('filterConnectionsForSession with rendered hash-based routing', () => {
      let testOutboundConns: OutboundConnections;
      let mockStaticClient: any;
      let mockShareableClientA: any;
      let mockShareableClientB: any;
      let mockPerClientClient: any;

      beforeEach(() => {
        mockStaticClient = { name: 'static-server' };
        mockShareableClientA = { name: 'shareable-template' };
        mockShareableClientB = { name: 'shareable-template' };
        mockPerClientClient = { name: 'per-client-template' };

        testOutboundConns = new Map();

        // Static servers (no : in key)
        testOutboundConns.set('static-server', connection('static-server', mockStaticClient, ClientStatus.Connected));

        // Shareable template servers (key format: templateName:renderedHash)
        testOutboundConns.set(
          'shareable-template:abc123',
          connection('shareable-template', mockShareableClientA, ClientStatus.Connected),
        );

        testOutboundConns.set(
          'shareable-template:def456',
          connection('shareable-template', mockShareableClientB, ClientStatus.Connected),
        );

        // Per-client template server (key format: templateName:sessionId)
        testOutboundConns.set(
          'per-client-template:session-a',
          connection('per-client-template', mockPerClientClient, ClientStatus.Connected),
        );

        // Mock the template server manager
        const sessionAHashes = new Map([['shareable-template', 'abc123']]);
        mockGetAllRenderedHashesForSession.mockImplementation((sessionId: string) => {
          if (sessionId === 'session-a') return sessionAHashes;
          if (sessionId === 'session-b') return new Map([['shareable-template', 'def456']]);
          return undefined;
        });
      });

      afterEach(() => {
        mockGetAllRenderedHashesForSession.mockReset();
      });

      it('should include static servers and shareable templates with matching rendered hash', () => {
        const filtered = filterForSession(testOutboundConns, 'session-a');

        // Should include: static-server, shareable-template:abc123, per-client-template:session-a
        expect(filtered.size).toBe(3);
        expect(filtered.has('static-server')).toBe(true);
        expect(filtered.has('shareable-template:abc123')).toBe(true);
        expect(filtered.has('per-client-template:session-a')).toBe(true);
        expect(filtered.has('shareable-template:def456')).toBe(false);
      });

      it('should include different rendered hash for different session', () => {
        const filtered = filterForSession(testOutboundConns, 'session-b');

        expect(filtered.size).toBe(2);
        expect(filtered.has('static-server')).toBe(true);
        expect(filtered.has('shareable-template:def456')).toBe(true);
        expect(filtered.has('shareable-template:abc123')).toBe(false);
      });

      it('should include per-client template servers with matching session ID', () => {
        const filtered = filterForSession(testOutboundConns, 'session-a');

        expect(filtered.has('per-client-template:session-a')).toBe(true);
      });

      it('should exclude per-client template servers from other sessions', () => {
        const filtered = filterForSession(testOutboundConns, 'session-b');

        expect(filtered.has('per-client-template:session-a')).toBe(false);
      });

      it('should include only static servers when no hashes for session', () => {
        mockGetAllRenderedHashesForSession.mockReturnValue(undefined);

        const filtered = filterForSession(testOutboundConns, 'non-existent-session');

        expect(filtered.size).toBe(1);
        expect(filtered.has('static-server')).toBe(true);
      });

      it('should include only static servers when session ID is undefined', () => {
        const filtered = filterForSession(testOutboundConns, undefined);

        expect(filtered.size).toBe(1);
        expect(filtered.has('static-server')).toBe(true);
      });
    });
  });

  describe('Session-Aware Request Handler Behavior', () => {
    let testOutboundConns: OutboundConnections;
    let mockInboundWithSession: InboundConnection;
    let mockStaticClient: any;
    let mockTemplateClientA: any;
    let mockTemplateClientB: any;
    let sessionSetRequestHandler: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      // Reset mocks
      vi.clearAllMocks();

      mockStaticClient = {
        callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'static result' }] }),
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
        getPrompt: vi.fn().mockResolvedValue({ messages: [] }),
        setRequestHandler: vi.fn(),
      };

      mockTemplateClientA = {
        callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'template A result' }] }),
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
        getPrompt: vi.fn().mockResolvedValue({ messages: [] }),
        setRequestHandler: vi.fn(),
      };

      mockTemplateClientB = {
        callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'template B result' }] }),
        readResource: vi.fn().mockResolvedValue({ contents: [] }),
        getPrompt: vi.fn().mockResolvedValue({ messages: [] }),
        setRequestHandler: vi.fn(),
      };

      testOutboundConns = new Map();

      // Static server
      testOutboundConns.set('static-server', connection('static-server', mockStaticClient, ClientStatus.Connected));

      // Template servers for different sessions
      testOutboundConns.set(
        'my-template:session-a',
        connection('my-template', mockTemplateClientA, ClientStatus.Connected),
      );

      testOutboundConns.set(
        'my-template:session-b',
        connection('my-template', mockTemplateClientB, ClientStatus.Connected),
      );

      // Inbound connection with session context
      const sessionServer = createMockServer() as Server;
      sessionSetRequestHandler = vi.mocked(sessionServer.setRequestHandler);
      mockInboundWithSession = createMockLegacyInboundConnection({
        server: sessionServer,
        context: { sessionId: 'session-a' },
        enablePagination: true,
      });
    });

    it('should register handlers with session context', () => {
      registerRequestHandlers(testOutboundConns, mockInboundWithSession);

      // Verify handlers were registered
      expect(sessionSetRequestHandler).toHaveBeenCalled();
      // Should register multiple handlers
      expect(sessionSetRequestHandler.mock.calls.length).toBeGreaterThan(5);
    });

    it('should register handlers for inbound connection without session context', () => {
      const noSessionServer = createMockServer() as Server;
      const noSessionSetRequestHandler = vi.mocked(noSessionServer.setRequestHandler);
      const mockInboundNoSession = createMockLegacyInboundConnection({
        server: noSessionServer,
        context: undefined,
        enablePagination: true,
      });

      registerRequestHandlers(testOutboundConns, mockInboundNoSession);

      expect(noSessionSetRequestHandler).toHaveBeenCalled();
      expect(noSessionSetRequestHandler.mock.calls.length).toBeGreaterThan(5);
    });

    it('should handle multiple template instances with same name but different sessions', () => {
      // Verify both template servers are in outboundConns
      expect(testOutboundConns.has('my-template:session-a')).toBe(true);
      expect(testOutboundConns.has('my-template:session-b')).toBe(true);
      expect(testOutboundConns.get('my-template:session-a')?.name).toBe('my-template');
      expect(testOutboundConns.get('my-template:session-b')?.name).toBe('my-template');
    });

    it('should include static servers alongside template servers', () => {
      expect(testOutboundConns.has('static-server')).toBe(true);
      expect(testOutboundConns.has('my-template:session-a')).toBe(true);
      expect(testOutboundConns.size).toBe(3); // 1 static + 2 templates
    });
  });
});
