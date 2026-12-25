import { createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { BackendSleep } from '@src/core/server/backendSleep.js';
import { BackendSleepAdapter } from '@src/core/server/backendSleepAdapter.js';
import type { OutboundConnection } from '@src/core/types/client.js';
import { schemaBoundary, SchemaBoundaryError } from '@src/core/validation/schemaBoundary.js';
import {
  reportCatalogCoverageLoss,
  reportCatalogCoverageRestored,
  reportCatalogSubscriptionCoverage,
} from '@src/sdk/contracts/catalogCoverageInvalidation.js';

import { CapabilityCatalog } from './capabilityCatalog.js';
import { createCapabilityVisibility, createResourceRouteOwner } from './capabilityVisibility.js';
import { isConfiguredToolSnapshotComplete, readConfiguredToolSnapshot } from './configuredToolSnapshot.js';
import {
  acquireRuntimeCapabilityCatalog,
  evictRuntimeCapabilityCatalogSession,
  RuntimeCatalogBackendChangedError,
} from './runtimeCapabilityCatalog.js';
import { SchemaCache } from './schemaCache.js';
import { ToolRegistry } from './toolRegistry.js';

type Event = Awaited<ReturnType<OutboundConnection['adapter']['nextEvent']>>;
const tool = (name: string) => ({ name, inputSchema: { type: 'object' as const } });
const reuse = { reuse: true };
function fixture(reliable = true) {
  let deliver: ((event: Event) => void) | undefined;
  let tools = [tool('echo'), tool('other')];
  const request = vi.fn(async ({ method }: { method: string }): Promise<unknown> =>
    method === 'tools/list' ? { tools } : { content: [{ type: 'text', text: 'ok' }] },
  );
  const connection = createMockOutboundConnection({
    name: 'backend',
    capabilities: { tools: { listChanged: reliable } },
    adapter: {
      request: request as never,
      nextEvent: vi.fn(
        () =>
          new Promise<Event>((resolve) => {
            deliver = resolve;
          }),
      ),
    },
  });
  const connections = new Map([['backend', connection]]);
  return {
    connection,
    connections,
    request,
    replaceTools(next: typeof tools) {
      tools = next;
    },
    async changed() {
      deliver!({ type: 'notification', notification: { method: 'notifications/tools/list_changed' } });
      await Promise.resolve();
    },
    listings: () => request.mock.calls.filter(([request]) => request.method === 'tools/list').length,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('runtime catalog reuse', () => {
  it('allows a supervised wake across independent coverage revisions but fences subsequent loss', async () => {
    const original = fixture();
    const replacement = fixture();
    const lifecycle = new BackendSleep({ release: async () => {}, wake: async () => {}, isCurrent: () => true });
    const physical = original.connection.adapter;
    reportCatalogSubscriptionCoverage(physical, ['tools']);
    const adapter = new BackendSleepAdapter(physical, lifecycle);
    original.connections.set('backend', { ...original.connection, adapter });
    lifecycle.ready();
    try {
      const snapshot = await acquireRuntimeCapabilityCatalog(original.connections, undefined, reuse);
      const prepared = await snapshot.prepareToolCall('backend_1mcp_echo', {});
      adapter.current = replacement.connection.adapter;
      expect(() => prepared.assertCurrent()).not.toThrow();
      const refreshed = await acquireRuntimeCapabilityCatalog(original.connections, undefined, reuse);
      expect(refreshed.generation).not.toBe(snapshot.generation);
      expect(replacement.listings()).toBe(1);
      reportCatalogCoverageLoss(adapter.current);
      expect(() => prepared.assertCurrent()).toThrow(RuntimeCatalogBackendChangedError);
      expect(refreshed.isCurrent()).toBe(false);
    } finally {
      lifecycle.stop();
    }
  });

  it('performs zero listing, admission, cloning and catalog projection work on warm direct and nested calls', async () => {
    const f = fixture();
    const admission = vi.spyOn(schemaBoundary, 'admit');
    const catalog = new CapabilityCatalog({
      outboundConnections: f.connections,
      getServerConfigs: () => ({}),
      schemaCache: new SchemaCache({ maxEntries: 10 }),
      getToolRegistry: () => ToolRegistry.empty(),
    });
    const invoke = async () => {
      const snapshot = await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
      (await snapshot.prepareToolCall('backend_1mcp_echo', {})).assertCurrent();
      const registry = ToolRegistry.fromCapabilitySnapshot(snapshot);
      expect(
        (
          await catalog.invokeVisibleTool({ server: 'backend', toolName: 'echo', args: {} }, undefined, {
            toolRegistry: registry,
          })
        ).error,
      ).toBeUndefined();
      return { snapshot, registry };
    };
    const cold = await invoke();
    const admitted = admission.mock.calls.length;
    const clone = vi.spyOn(globalThis, 'structuredClone');
    for (let index = 0; index < 3; index++) {
      const warm = await invoke();
      expect(warm.snapshot.generation).toBe(cold.snapshot.generation);
      expect(warm.registry).toBe(cold.registry);
      expect(warm.snapshot.getToolDefinition('backend_1mcp_echo')?.tool).toBe(
        cold.snapshot.getToolDefinition('backend_1mcp_echo')?.tool,
      );
    }
    expect(f.listings()).toBe(1);
    expect(admission).toHaveBeenCalledTimes(admitted);
    expect(clone).not.toHaveBeenCalled();
  });

  it('shares A/B/A discovery and admission while binding each caller resource authority', async () => {
    const f = fixture();
    const admission = vi.spyOn(schemaBoundary, 'admit');
    const a = createCapabilityVisibility([['backend', 'backend']], 'A', undefined, createResourceRouteOwner());
    const b = createCapabilityVisibility([['backend', 'backend']], 'B', undefined, createResourceRouteOwner());
    const first = await acquireRuntimeCapabilityCatalog(f.connections, a, reuse);
    const uri = first.projectUnlistedResource('backend', 'file:///private');
    const count = admission.mock.calls.length;
    const second = await acquireRuntimeCapabilityCatalog(f.connections, b, reuse);
    expect(second.resolve('resources', uri)).toBeUndefined();
    expect(second.projectUnlistedResource('backend', 'file:///private')).not.toBe(uri);
    const third = await acquireRuntimeCapabilityCatalog(f.connections, a, reuse);
    expect(third.resolve('resources', uri)).toBeDefined();
    expect(f.listings()).toBe(1);
    expect(admission).toHaveBeenCalledTimes(count);
    const hidden = await acquireRuntimeCapabilityCatalog(f.connections, createCapabilityVisibility([], 'B'), reuse);
    expect(hidden.resolve('tools', 'backend_1mcp_echo')).toBeUndefined();
    const disabled = await acquireRuntimeCapabilityCatalog(f.connections, b, {
      ...reuse,
      serverConfigs: { backend: { command: 'backend', disabledTools: ['echo'] } },
    });
    expect(disabled.resolve('tools', 'backend_1mcp_echo')).toBeUndefined();
  });

  it('fences list changes, synchronous coverage loss, and recovery before another dispatch', async () => {
    const f = fixture();
    const first = await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    const call = await first.prepareToolCall('backend_1mcp_echo', {});
    f.replaceTools([tool('replacement')]);
    await f.changed();
    expect(first.isCurrent()).toBe(false);
    expect(() => call.assertCurrent()).toThrow();
    const changed = await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(changed.resolve('tools', 'backend_1mcp_echo')).toBeUndefined();
    reportCatalogCoverageLoss(f.connection.adapter);
    expect(changed.isCurrent()).toBe(false);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    const count = f.listings();
    reportCatalogCoverageRestored(f.connection.adapter);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(f.listings()).toBe(count + 1);
  });

  it.each([false, true])('bounds unannounced change age, including lost advertised coverage=%s', async (lost) => {
    const f = fixture(lost);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    if (lost) reportCatalogCoverageLoss(f.connection.adapter);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    now.mockReturnValue(30999);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(f.listings()).toBe(1);
    now.mockReturnValue(31000);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(f.listings()).toBe(2);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, { ...reuse, refresh: true });
    expect(f.listings()).toBe(3);
  });

  it.each(['notification', 'coverage'] as const)('rejects %s changes during acquisition', async (change) => {
    const f = fixture();
    f.request.mockImplementationOnce(async () => {
      if (change === 'notification') await f.changed();
      else reportCatalogCoverageLoss(f.connection.adapter);
      return { tools: [tool('obsolete')] };
    });
    await expect(acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse)).rejects.toBeInstanceOf(
      RuntimeCatalogBackendChangedError,
    );
    const fresh = await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(fresh.resolve('tools', 'backend_1mcp_obsolete')).toBeUndefined();
    expect(f.listings()).toBe(2);
  });

  it('shares concurrent discovery and isolates cancellation of one waiter', async () => {
    const f = fixture();
    let finish!: (value: unknown) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    const first = acquireRuntimeCapabilityCatalog(f.connections, undefined, { ...reuse, signal: controller.signal });
    const second = acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    await vi.waitFor(() => expect(f.listings()).toBe(1));
    controller.abort(new Error('first canceled'));
    await expect(first).rejects.toThrow('first canceled');
    finish({ tools: [tool('echo')] });
    await expect(second).resolves.toBeDefined();
    expect(f.listings()).toBe(1);
  });

  it('cancels the upstream request when the final waiter cancels', async () => {
    const f = fixture();
    f.request.mockImplementationOnce(() => new Promise(() => {}));
    const canceled = vi.spyOn(f.connection.adapter, 'cancel');
    const controller = new AbortController();
    const pending = acquireRuntimeCapabilityCatalog(f.connections, undefined, { ...reuse, signal: controller.signal });
    await vi.waitFor(() => expect(f.listings()).toBe(1));
    controller.abort(new Error('last canceled'));
    await expect(pending).rejects.toThrow('last canceled');
    await vi.waitFor(() => expect(canceled).toHaveBeenCalled());
  });

  it('retries incomplete discovery and admission without promoting them to complete cache hits', async () => {
    const f = fixture();
    f.request.mockRejectedValueOnce(new Error('temporary listing failure'));
    expect(
      (await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse)).capabilityMeta?.tools,
    ).toBeDefined();
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(f.listings()).toBe(2);
    const admission = vi
      .spyOn(schemaBoundary, 'admit')
      .mockRejectedValueOnce(new SchemaBoundaryError('schema_evaluation_timeout', true));
    const partial = await acquireRuntimeCapabilityCatalog(f.connections, undefined, { ...reuse, refresh: true });
    expect(partial.capabilityMeta?.tools).toBeDefined();
    admission.mockRestore();
    expect((await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse)).capabilityMeta).toBeUndefined();
  });

  it('evicts pending template-session work without reviving its route', async () => {
    const f = fixture();
    f.request.mockImplementationOnce(() => new Promise(() => {}));
    const connections = new Map([['backend:instance', f.connection]]);
    const visibility = createCapabilityVisibility([['backend:instance', 'backend']], 'closed');
    const pending = acquireRuntimeCapabilityCatalog(connections, visibility, reuse);
    await vi.waitFor(() => expect(f.listings()).toBe(1));
    evictRuntimeCapabilityCatalogSession(connections, 'closed');
    await expect(pending).rejects.toThrow();
  });

  it('disables unreliable reuse at zero maximum age', async () => {
    const manager = AgentConfigManager.getInstance();
    const original = manager.get('catalogMaxAgeMs');
    manager.updateConfig({ catalogMaxAgeMs: 0 });
    try {
      const f = fixture(false);
      await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
      await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
      expect(f.listings()).toBe(2);
    } finally {
      manager.updateConfig({ catalogMaxAgeMs: original });
    }
  });

  it('invalidates another visibility scope after explicit refresh observes a changed schema', async () => {
    const f = fixture();
    const a = createCapabilityVisibility([['backend', 'backend']], 'A', { filter: 'a' });
    const b = createCapabilityVisibility([['backend', 'backend']], 'B', { filter: 'b' });
    const first = await acquireRuntimeCapabilityCatalog(f.connections, a, reuse);
    const prepared = await first.prepareToolCall('backend_1mcp_echo', {});
    f.replaceTools([tool('replacement')]);
    await acquireRuntimeCapabilityCatalog(f.connections, b, { ...reuse, refresh: true });
    expect(first.isCurrent()).toBe(false);
    expect(() => prepared.assertCurrent()).toThrow('schema_invalid');
    const current = await acquireRuntimeCapabilityCatalog(f.connections, a, reuse);
    expect(current.resolve('tools', 'backend_1mcp_echo')).toBeUndefined();
    expect(f.listings()).toBe(2);
  });

  it('never returns or publishes an older invocation acquisition after a newer refresh', async () => {
    const f = fixture();
    let finish!: (value: unknown) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const older = acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    const rejected = expect(older).rejects.toBeInstanceOf(RuntimeCatalogBackendChangedError);
    await vi.waitFor(() => expect(f.listings()).toBe(1));
    f.replaceTools([tool('replacement')]);
    const newer = await acquireRuntimeCapabilityCatalog(f.connections, undefined, { ...reuse, refresh: true });
    finish({ tools: [tool('obsolete')] });
    await rejected;
    const cached = await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(cached.generation).toBe(newer.generation);
    expect(cached.resolve('tools', 'backend_1mcp_obsolete')).toBeUndefined();
  });

  it('keeps a valid inventory larger than the retained-source limit usable', async () => {
    const fixtures = Array.from({ length: 257 }, () => fixture());
    for (const f of fixtures) f.replaceTools([]);
    const connections = new Map(fixtures.map((f, index) => [`backend-${index}`, f.connection]));
    const first = await acquireRuntimeCapabilityCatalog(connections, undefined, reuse);
    expect(first.connections.size).toBe(257);
    expect(first.isCurrent()).toBe(true);
    expect((await acquireRuntimeCapabilityCatalog(connections, undefined, reuse)).generation).toBe(first.generation);
    expect(fixtures.every((f) => f.listings() === 1)).toBe(true);
  });

  it.each([false, true])(
    'retains a bounded partial catalog and cancels excess source work, shared=%s',
    async (shared) => {
      const f = fixture();
      let finish!: (value: unknown) => void;
      f.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const resources = Array.from({ length: 60000 }, (_, index) => ({
        name: String(index),
        uri: `urn:item:${index}`,
      }));
      const large = (name: string) =>
        createMockOutboundConnection({
          name,
          capabilities: { resources: {} },
          adapter: {
            request: vi.fn(async ({ method }): Promise<import('@src/sdk/contracts/index.js').JsonValue> =>
              method === 'resources/list' ? { resources } : { resourceTemplates: [] },
            ),
          },
        });
      const connections = new Map([
        ['a', large('a')],
        ['b', large('b')],
        ['pending', f.connection],
      ]);
      const other = shared
        ? acquireRuntimeCapabilityCatalog(
            connections,
            createCapabilityVisibility([['pending', 'backend']], 'other'),
            reuse,
          )
        : undefined;
      const partial = await acquireRuntimeCapabilityCatalog(connections, undefined, reuse);
      expect(partial.capabilityMeta?.resources).toBeDefined();
      expect(partial.generation.entries.filter((entry) => entry.route.kind === 'resources')).toHaveLength(60000);
      expect(f.connection.adapter.cancel).toHaveBeenCalledTimes(shared ? 0 : 1);
      if (other) {
        finish({ tools: [tool('echo')] });
        await expect(other).resolves.toBeDefined();
      }
    },
  );

  it.each(['changed', 'removed'] as const)(
    'fences a successfully %s tool across scopes despite prompt-list failure',
    async (change) => {
      const f = fixture();
      f.connection.capabilities = { tools: { listChanged: true }, prompts: { listChanged: true } };
      let tools: unknown[] = [tool('echo')];
      let failPrompts = false;
      f.request.mockImplementation(async ({ method }) => {
        if (method === 'tools/list') return { tools };
        if (failPrompts) throw new Error('prompts unavailable');
        return { prompts: [] };
      });
      const a = createCapabilityVisibility([['backend', 'backend']], 'A', { filter: 'a' });
      const b = createCapabilityVisibility([['backend', 'backend']], 'B', { filter: 'b' });
      const first = await acquireRuntimeCapabilityCatalog(f.connections, a, reuse);
      const prepared = await first.prepareToolCall('backend_1mcp_echo', {});
      tools = change === 'removed' ? [] : [{ name: 'echo', inputSchema: { type: 'object', required: ['changed'] } }];
      failPrompts = true;
      const partial = await acquireRuntimeCapabilityCatalog(f.connections, b, { ...reuse, refresh: true });
      expect(partial.capabilityMeta?.prompts).toBeDefined();
      expect(first.isCurrent()).toBe(false);
      expect(() => prepared.assertCurrent()).toThrow('schema_invalid');
      const listings = f.listings();
      await acquireRuntimeCapabilityCatalog(f.connections, b, reuse);
      expect(f.listings()).toBe(listings + 1);
    },
  );

  it('does not infer tool removal from a failed tools listing in another scope', async () => {
    const f = fixture();
    f.connection.capabilities = { tools: {}, prompts: {} };
    let failTools = false;
    f.request.mockImplementation(async ({ method }) => {
      if (method !== 'tools/list') return { prompts: [] };
      if (failTools) throw new Error('tools unavailable');
      return { tools: [tool('echo')] };
    });
    const first = await acquireRuntimeCapabilityCatalog(
      f.connections,
      createCapabilityVisibility([['backend', 'backend']], 'A', { filter: 'a' }),
      reuse,
    );
    const prepared = await first.prepareToolCall('backend_1mcp_echo', {});
    failTools = true;
    const partial = await acquireRuntimeCapabilityCatalog(
      f.connections,
      createCapabilityVisibility([['backend', 'backend']], 'B', { filter: 'b' }),
      { ...reuse, refresh: true },
    );
    expect(partial.capabilityMeta?.tools).toBeDefined();
    expect(first.isCurrent()).toBe(true);
    expect(() => prepared.assertCurrent()).not.toThrow();
  });

  it.each([false, true])(
    'requires confirmed modern coverage before granting event-only reuse, honored=%s',
    async (honored) => {
      const f = fixture();
      Object.defineProperty(f.connection.adapter, 'protocol', { value: { era: 'modern', revision: '2026-07-28' } });
      reportCatalogSubscriptionCoverage(f.connection.adapter, honored ? ['tools'] : []);
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
      now.mockReturnValue(31000);
      await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
      expect(f.listings()).toBe(honored ? 1 : 2);
    },
  );

  it('does not reject an unrelated cold invocation because other aggregates have 256 source refreshes', async () => {
    const requests = vi.fn(() => new Promise<never>(() => {}));
    const controllers = Array.from({ length: 8 }, () => new AbortController());
    const work = controllers.map((controller) => {
      const connections = new Map(
        Array.from({ length: 32 }, (_, index) => [
          String(index),
          createMockOutboundConnection({
            name: String(index),
            capabilities: { tools: {} },
            adapter: { request: requests },
          }),
        ]),
      );
      return acquireRuntimeCapabilityCatalog(connections, undefined, { ...reuse, signal: controller.signal });
    });
    try {
      await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(256));
      const healthy = fixture();
      await expect(acquireRuntimeCapabilityCatalog(healthy.connections, undefined, reuse)).resolves.toBeDefined();
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(work);
    }
  });

  it.each([0, 1000])('does not join expired aggregate or source discovery with maxAge=%s', async (maxAge) => {
    const config = AgentConfigManager.getInstance();
    const previous = config.get('catalogMaxAgeMs');
    config.updateConfig({ catalogMaxAgeMs: maxAge });
    try {
      for (const separateScope of [false, true]) {
        const f = fixture(false);
        f.connection.capabilities = { tools: {}, prompts: {} };
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        let release!: (value: unknown) => void;
        let reads = 0;
        f.request.mockImplementation(async ({ method }) => {
          if (method === 'tools/list') return { tools: [tool(++reads === 1 ? 'old' : 'current')] };
          if (reads === 1)
            return new Promise((resolve) => {
              release = resolve;
            });
          return { prompts: [] };
        });
        const a = createCapabilityVisibility([['backend', 'backend']], 'A', { filter: 'a' });
        const b = separateScope ? createCapabilityVisibility([['backend', 'backend']], 'B', { filter: 'b' }) : a;
        const first = acquireRuntimeCapabilityCatalog(f.connections, a, reuse);
        const firstDone = first.catch(() => undefined);
        await vi.waitFor(() => expect(release).toBeDefined());
        now.mockReturnValue(1000 + maxAge);
        const second = await acquireRuntimeCapabilityCatalog(f.connections, b, reuse);
        expect(second.resolve('tools', 'backend_1mcp_current')).toBeDefined();
        expect(second.resolve('tools', 'backend_1mcp_old')).toBeUndefined();
        expect(reads).toBe(2);
        release({ prompts: [] });
        await firstDone;
        now.mockRestore();
      }
    } finally {
      config.updateConfig({ catalogMaxAgeMs: previous });
    }
  });

  it('recollects a data-stale source shared by separate live connection maps', async () => {
    const f = fixture();
    const other = new Map(f.connections);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    f.replaceTools([tool('replacement')]);
    await acquireRuntimeCapabilityCatalog(other, undefined, { ...reuse, refresh: true });
    const refreshed = await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(refreshed.resolve('tools', 'backend_1mcp_replacement')).toBeDefined();
    expect(f.listings()).toBe(3);
    await acquireRuntimeCapabilityCatalog(f.connections, undefined, reuse);
    expect(f.listings()).toBe(3);
  });

  it('retains a healthy tool when aggregate cursor bytes exceed the capture budget', async () => {
    const healthy = fixture();
    const pending = fixture();
    pending.request.mockImplementation(() => new Promise(() => {}));
    const large = (name: string) =>
      createMockOutboundConnection({
        name,
        capabilities: { resources: {} },
        adapter: {
          request: vi.fn(async ({ method, params }): Promise<import('@src/sdk/contracts/index.js').JsonValue> => {
            if (method !== 'resources/list') return { resourceTemplates: [] };
            await new Promise<void>((resolve) => setImmediate(resolve));
            const page = Number((params as { cursor?: string } | undefined)?.cursor?.slice(0, 6) ?? 0);
            return page < 500
              ? { resources: [], nextCursor: String(page + 1).padStart(6, '0') + 'x'.repeat(65530) }
              : { resources: [] };
          }),
        },
      });
    const connections = new Map([
      ['healthy', healthy.connection],
      ['large-a', large('a')],
      ['large-b', large('b')],
      ['pending', pending.connection],
    ]);
    const snapshot = await acquireRuntimeCapabilityCatalog(connections, undefined, reuse);
    expect(snapshot.capabilityMeta?.resources).toBeDefined();
    expect(snapshot.getToolDefinition('backend_1mcp_echo')).toBeDefined();
    expect(pending.connection.adapter.cancel).toHaveBeenCalledOnce();
    expect(snapshot.generation.entries.filter((entry) => entry.route.kind === 'tools')).toHaveLength(2);
  });

  it.each(['cached', 'pending'] as const)(
    'uses the actual expiry of an earlier %s source for aggregate joins',
    async (mode) => {
      const config = AgentConfigManager.getInstance();
      const previous = config.get('catalogMaxAgeMs');
      config.updateConfig({ catalogMaxAgeMs: 1000 });
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      let releaseX: ((value: unknown) => void) | undefined;
      let releaseY: ((value: unknown) => void) | undefined;
      const work: Array<Promise<unknown>> = [];
      try {
        const x = fixture(false);
        const y = fixture(false);
        if (mode === 'pending') x.connection.capabilities = { tools: {}, prompts: {} };
        let reads = 0;
        x.request.mockImplementation(async ({ method }) => {
          if (method === 'tools/list') return { tools: [tool(++reads === 1 ? 'old' : 'current')] };
          if (reads === 1)
            return new Promise((resolve) => {
              releaseX = resolve;
            });
          return { prompts: [] };
        });
        y.request.mockImplementation(
          () =>
            new Promise((resolve) => {
              releaseY = resolve;
            }),
        );
        const connections = new Map([
          ['x', x.connection],
          ['y', y.connection],
        ]);
        const initial = acquireRuntimeCapabilityCatalog(
          connections,
          createCapabilityVisibility([['x', 'backend']], 'initial'),
          reuse,
        );
        work.push(initial.catch(() => undefined));
        if (mode === 'cached') await initial;
        else await vi.waitFor(() => expect(releaseX).toBeDefined());
        now.mockReturnValue(1900);
        const visibility = createCapabilityVisibility(
          [
            ['x', 'backend'],
            ['y', 'slow'],
          ],
          'aggregate',
        );
        const first = acquireRuntimeCapabilityCatalog(connections, visibility, reuse);
        work.push(first.catch(() => undefined));
        await vi.waitFor(() => expect(releaseY).toBeDefined());
        now.mockReturnValue(2100);
        const second = acquireRuntimeCapabilityCatalog(connections, visibility, reuse);
        work.push(second.catch(() => undefined));
        await vi.waitFor(() => expect(reads).toBe(2));
        expect(x.connection.adapter.cancel).not.toHaveBeenCalled();
        releaseY!({ tools: [] });
        expect((await second).resolve('tools', 'backend_1mcp_current')).toBeDefined();
        releaseX?.({ prompts: [] });
        await Promise.all(work);
      } finally {
        releaseX?.({ prompts: [] });
        releaseY?.({ tools: [] });
        await Promise.all(work);
        now.mockRestore();
        config.updateConfig({ catalogMaxAgeMs: previous });
      }
    },
  );

  it.each(['success', 'timeout'] as const)(
    'does not overwrite a newer configured inventory with a stale %s build',
    async (admission) => {
      const x = fixture();
      x.replaceTools([tool('old')]);
      const y = fixture();
      let release!: (value: unknown) => void;
      y.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const connections = new Map([
        ['x', x.connection],
        ['y', y.connection],
      ]);
      const visibleX = createCapabilityVisibility([['x', 'backend']], 'x');
      await acquireRuntimeCapabilityCatalog(connections, visibleX, reuse);
      const stale = acquireRuntimeCapabilityCatalog(
        connections,
        createCapabilityVisibility(
          [
            ['x', 'backend'],
            ['y', 'slow'],
          ],
          'all',
        ),
        reuse,
      );
      const refused = expect(stale).rejects.toBeInstanceOf(RuntimeCatalogBackendChangedError);
      await vi.waitFor(() => expect(release).toBeDefined());
      x.replaceTools([tool('current')]);
      await acquireRuntimeCapabilityCatalog(connections, visibleX, { ...reuse, refresh: true });
      const published = readConfiguredToolSnapshot(x.connection);
      expect(published?.map((tool) => tool.name)).toEqual(['current']);
      const spy =
        admission === 'timeout'
          ? vi
              .spyOn(schemaBoundary, 'admit')
              .mockRejectedValueOnce(new SchemaBoundaryError('schema_evaluation_timeout', true))
          : undefined;
      try {
        release({ tools: [] });
        await refused;
        expect(readConfiguredToolSnapshot(x.connection)).toBe(published);
        expect(isConfiguredToolSnapshotComplete(x.connection)).toBe(true);
      } finally {
        spy?.mockRestore();
      }
    },
  );
});
