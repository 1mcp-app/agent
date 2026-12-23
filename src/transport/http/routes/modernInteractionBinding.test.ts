import { createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import { notifyBackendCapabilityChanges } from '@src/core/capabilities/capabilityPagination.js';
import { bindResourceRouteOwner, createResourceRouteOwner } from '@src/core/capabilities/capabilityVisibility.js';
import {
  acquireRuntimeCapabilityCatalog,
  evictRuntimeCapabilityCatalogSession,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { resolveCapabilityVisibility } from '@src/core/protocol/requestHandlerUtils.js';
import { assertInteractionRoute } from '@src/gateway/interactions/interactionRoute.js';
import type { LegacySdkEvent } from '@src/sdk/contracts/index.js';
import type { AuthInfo } from '@src/transport/http/middlewares/scopeAuthMiddleware.js';

import {
  createModernInteractionBinding,
  isModernInteractionBindingCurrent,
  watchModernInteractionBinding,
  withModernInteractionBinding,
} from './modernInteractionBinding.js';

vi.mock('@src/config/configuredServerTargets.js', () => ({ getConfiguredServerTargets: () => ({}) }));
vi.mock('@src/core/server/serverManager.js', () => ({
  ServerManager: {
    get current() {
      return { getTemplateServerManager: () => undefined };
    },
  },
}));

const auth: AuthInfo = {
  clientId: 'client',
  token: 'verified-grant',
  grantedScopes: ['tag:test'],
  grantedTags: ['test'],
};

function fixture() {
  const tools = [{ name: 'echo', inputSchema: { type: 'object' }, description: 'original' }];
  const connection = createMockOutboundConnection({
    name: 'server',
    tags: ['test'],
    capabilities: { tools: {} },
    adapter: { request: vi.fn(async () => ({ tools })) },
  });
  const connections = new Map([['server', connection]]);
  const manager = { getClients: () => connections };
  const bind = (currentAuth = auth, capabilities: unknown = { elicitation: { form: {} } }) =>
    createModernInteractionBinding(
      manager,
      {},
      'tools/call',
      { name: 'server_1mcp_echo', arguments: {} },
      currentAuth,
      capabilities,
    );
  return { connection, connections, tools, manager, bind };
}

describe('modern interaction route binding', () => {
  it('routes same-grant interactions within logical per-client sessions and context generations', async () => {
    const first = fixture();
    const second = fixture();
    const connections = new Map([
      ['server:proxy-a', first.connection],
      ['server:proxy-b', second.connection],
    ]);
    const manager = { getClients: () => connections };
    const config = { logicalTemplateSessionId: 'proxy-a', logicalTemplateBindingId: 'context-a' };
    const acquire = (current = config) =>
      createModernInteractionBinding(
        manager,
        current,
        'tools/call',
        { name: 'server_1mcp_echo', arguments: {} },
        auth,
        {},
      );
    const a = await acquire();
    const b = await acquire({ logicalTemplateSessionId: 'proxy-b', logicalTemplateBindingId: 'context-b' });
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a?.principal).toBe(b?.principal);
    expect(a?.request).not.toBe(b?.request);
    expect(a?.generation).not.toBe(b?.generation);
    expect((await acquire({ ...config, logicalTemplateBindingId: 'context-new' }))?.request).not.toBe(a?.request);
    await withModernInteractionBinding(a!, async () => {
      expect(() => assertInteractionRoute(first.connection.adapter, 'tools/call', { name: 'echo' })).not.toThrow();
      expect(() => assertInteractionRoute(second.connection.adapter, 'tools/call', { name: 'echo' })).toThrow();
    });
  });

  it('uses the same canonical resource visibility as the bridge before resolving an opaque handle', async () => {
    const owner = createResourceRouteOwner();
    const context = { sessionId: 'private' };
    bindResourceRouteOwner(context, owner);
    const config = { tags: ['test'], tagFilterMode: 'simple-or' as const, enablePagination: false };
    const connection = createMockOutboundConnection({
      name: 'server',
      tags: ['test'],
      capabilities: { resources: {} },
      adapter: { request: vi.fn(async () => ({ resources: [] })) },
    });
    const connections = new Map([['server', connection]]);
    const snapshot = await acquireRuntimeCapabilityCatalog(
      connections,
      resolveCapabilityVisibility(connections, { ...config, context }, context.sessionId, 'resources'),
    );
    const uri = snapshot.projectUnlistedResource('server', 'custom:///hidden%2f');
    const manager = { getClients: () => connections };
    const binding = await createModernInteractionBinding(
      manager,
      config,
      'resources/read',
      { uri },
      auth,
      {},
      undefined,
      owner,
    );
    expect(binding).toBeDefined();
    await withModernInteractionBinding(binding!, async () => {
      expect(() =>
        assertInteractionRoute(connection.adapter, 'resources/read', { uri: 'custom:///hidden%2f' }),
      ).not.toThrow();
    });
    const readsBeforeRejection = vi
      .mocked(connection.adapter.request)
      .mock.calls.filter(([request]) => request.method === 'resources/read').length;
    await expect(
      createModernInteractionBinding(
        manager,
        config,
        'resources/read',
        { uri },
        auth,
        {},
        undefined,
        createResourceRouteOwner(),
      ),
    ).rejects.toThrow('Unknown resource');
    await expect(
      createModernInteractionBinding(
        manager,
        { ...config, tags: ['disabled'] },
        'resources/read',
        { uri },
        auth,
        {},
        undefined,
        owner,
      ),
    ).rejects.toThrow('Unknown resource');
    expect(
      vi.mocked(connection.adapter.request).mock.calls.filter(([request]) => request.method === 'resources/read'),
    ).toHaveLength(readsBeforeRejection);
  });
  it('cancels upstream enumeration when binding acquisition is interrupted', async () => {
    const { manager, connection } = fixture();
    let rejectList!: (reason: unknown) => void;
    vi.mocked(connection.adapter.request).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectList = reject;
        }),
    );
    vi.mocked(connection.adapter.cancel).mockImplementation(async () => {
      rejectList(new Error('list cancelled'));
    });
    const controller = new AbortController();
    const pending = createModernInteractionBinding(
      manager,
      {},
      'tools/call',
      { name: 'server_1mcp_echo' },
      auth,
      {},
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(connection.adapter.cancel).toHaveBeenCalledOnce();
  });

  it('keeps an unchanged exact route stable across fresh catalog acquisitions', async () => {
    const { bind } = fixture();
    const first = await bind();
    expect(first).toBeDefined();
    expect(await bind()).toEqual(first);
    expect(JSON.stringify(first)).not.toContain(auth.token);
  });

  it('invalidates changed schemas, replaced providers, grants, and capabilities', async () => {
    const { bind, tools, connections, connection } = fixture();
    const first = await bind();
    tools[0].description = 'changed';
    await notifyBackendCapabilityChanges(connection, ['tools/list']);
    expect((await bind())?.generation).not.toBe(first?.generation);
    expect((await bind({ ...auth, token: 'different-grant' }))?.principal).not.toBe(first?.principal);
    expect((await bind(auth, {}))?.request).not.toBe(first?.request);
    connections.set(
      'server',
      createMockOutboundConnection({
        name: 'server',
        capabilities: { tools: {} },
        adapter: { request: vi.fn(async () => ({ tools })) },
      }),
    );
    expect((await bind())?.generation).not.toBe(first?.generation);
  });

  it('returns retryable unavailability after one read-only retry under permanent churn', async () => {
    const { bind, connection, tools } = fixture();
    vi.mocked(connection.adapter.request).mockImplementation(async () => {
      await notifyBackendCapabilityChanges(connection, ['tools/list']);
      return { tools };
    });
    await expect(bind()).rejects.toMatchObject({
      code: -32000,
      message: 'schema_evaluation_unavailable',
      data: { 'app.1mcp/failure': { kind: 'protocol', code: 'schema_evaluation_unavailable' } },
    });
    expect(connection.adapter.request).toHaveBeenCalledTimes(2);
    expect(vi.mocked(connection.adapter.request).mock.calls.every(([request]) => request.method === 'tools/list')).toBe(
      true,
    );
  });

  it('keeps a selected provider binding current across sibling churn and unrelated collection changes', async () => {
    const { bind, connection, connections } = fixture();
    const other = createMockOutboundConnection({
      name: 'other',
      capabilities: { tools: {} },
      adapter: { request: vi.fn(async () => ({ tools: [] })) },
    });
    connections.set('other', other);
    const binding = (await bind())!;
    await notifyBackendCapabilityChanges(other, ['tools/list']);
    expect(isModernInteractionBindingCurrent(binding)).toBe(true);
    connections.delete('other');
    expect(isModernInteractionBindingCurrent(binding)).toBe(true);
    await notifyBackendCapabilityChanges(connection, ['prompts/list']);
    expect(isModernInteractionBindingCurrent(binding)).toBe(true);
    await withModernInteractionBinding(binding, async () => {
      expect(() => assertInteractionRoute(connection.adapter, 'tools/call', { name: 'echo' })).not.toThrow();
    });
    await notifyBackendCapabilityChanges(connection, ['tools/list']);
    expect(isModernInteractionBindingCurrent(binding)).toBe(false);
  });

  it('preserves catalog scope eviction in the provider-scoped binding fence', async () => {
    const { connection } = fixture();
    const connections = new Map([['server:proxy-a', connection]]);
    const binding = (await createModernInteractionBinding(
      { getClients: () => connections },
      { logicalTemplateSessionId: 'proxy-a', logicalTemplateBindingId: 'context-a' },
      'tools/call',
      { name: 'server_1mcp_echo', arguments: {} },
      auth,
      {},
    ))!;
    expect(isModernInteractionBindingCurrent(binding)).toBe(true);
    evictRuntimeCapabilityCatalogSession(connections, 'proxy-a');
    expect(isModernInteractionBindingCurrent(binding)).toBe(false);
  });

  it.each(['unchanged', 'outside-grant'] as const)(
    'retries only read-only acquisition after sibling churn, selection=%s',
    async (selection) => {
      const { connection, connections, manager } = fixture();
      let notifyOnce = false;
      const other = createMockOutboundConnection({ name: 'other', tags: ['test'], capabilities: { tools: {} } });
      vi.mocked(other.adapter.request).mockImplementation(async () => {
        if (notifyOnce) {
          notifyOnce = false;
          if (selection === 'outside-grant') connection.tags = ['outside'];
          await notifyBackendCapabilityChanges(other, ['tools/list']);
        }
        return { tools: [] };
      });
      connections.set('other', other);
      const bind = () =>
        createModernInteractionBinding(
          manager,
          { tags: ['test'], tagFilterMode: 'simple-or' },
          'tools/call',
          { name: 'server_1mcp_echo', arguments: {} },
          auth,
          {},
        );
      const initial = (await bind())!;
      await notifyBackendCapabilityChanges(other, ['tools/list']);
      notifyOnce = true;
      const reauthorized = await bind();
      if (selection === 'unchanged') {
        expect(reauthorized).toEqual(initial);
        expect(isModernInteractionBindingCurrent(initial)).toBe(true);
      } else {
        expect(reauthorized).toBeUndefined();
        expect(isModernInteractionBindingCurrent(initial)).toBe(false);
      }
      expect(other.adapter.request).toHaveBeenCalledTimes(3);
      for (const provider of [connection, other])
        expect(
          vi.mocked(provider.adapter.request).mock.calls.every(([request]) => request.method === 'tools/list'),
        ).toBe(true);
    },
  );

  it('does not lend an interaction owner to anonymous or hidden calls', async () => {
    const { manager } = fixture();
    expect(
      await createModernInteractionBinding(manager, {}, 'tools/call', { name: 'server_1mcp_echo' }, undefined, {}),
    ).toBeUndefined();
    expect(
      await createModernInteractionBinding(
        manager,
        { tagFilterMode: 'simple-or', tags: ['other'] },
        'tools/call',
        { name: 'server_1mcp_echo' },
        auth,
        {},
      ),
    ).toBeUndefined();
  });

  it('ignores unrelated provider changes while retaining exact source binding', async () => {
    const { bind, connections } = fixture();
    const first = await bind();
    connections.set(
      'other',
      createMockOutboundConnection({
        name: 'other',
        capabilities: { tools: {} },
        adapter: { request: vi.fn(async () => ({ tools: [] })) },
      }),
    );
    expect(await bind()).toEqual(first);
  });

  it('invalidates a parked flow on its source list change and detaches its listener', async () => {
    const { bind, connection } = fixture();
    let deliver!: (event: LegacySdkEvent) => void;
    vi.mocked(connection.adapter.nextEvent).mockImplementation(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
    const binding = (await bind())!;
    const invalidate = vi.fn();
    const stop = watchModernInteractionBinding(binding, invalidate);
    deliver({ type: 'notification', notification: { method: 'notifications/prompts/list_changed' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(invalidate).not.toHaveBeenCalled();
    deliver({ type: 'notification', notification: { method: 'notifications/tools/list_changed' } });
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledOnce());
    expect((await bind())?.generation).not.toBe(binding.generation);
    stop();
    deliver({ type: 'notification', notification: { method: 'notifications/tools/list_changed' } });
    await new Promise((resolve) => setImmediate(resolve));
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('refuses a provider replacement between binding and actual dispatch before side effects', async () => {
    const { bind, connection, connections } = fixture();
    const binding = (await bind())!;
    const effect = vi.fn();
    const invoke = () =>
      withModernInteractionBinding(binding, async () => {
        assertInteractionRoute(connection.adapter, 'tools/call', { name: 'echo' });
        effect();
      });
    await invoke();
    expect(effect).toHaveBeenCalledOnce();
    connections.delete('server');
    await expect(invoke()).rejects.toMatchObject({ code: 'interaction_lost' });
    expect(effect).toHaveBeenCalledOnce();
  });
});
