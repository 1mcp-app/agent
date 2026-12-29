import { createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getProjectLifecycle } from '@src/application/projectLifecycle.js';
import { getConfiguredServerTargets } from '@src/config/configuredServerTargets.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import type { InboundConnection, OutboundConnection } from '@src/core/types/index.js';
import { ServerStatus } from '@src/core/types/index.js';
import logger from '@src/logger/logger.js';
import { Server } from '@src/sdk/legacy/server/index.js';
import { createModernInboundLegacyBridge } from '@src/sdk/legacy/transport/http/modernInboundLegacyBridge.js';
import { buildPublicResourceUri } from '@src/utils/core/resourceUris.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupClientToServerNotifications } from './notificationHandlers.js';
import {
  bindOwnedCatalogRefresh,
  bindOwnedNotificationAuthorization,
  catchUpRestoredCatalog,
  cleanupOwnedResources,
  deliverOwnedResourceUpdate,
  enqueueOwnedCatalogNotification,
  enqueueOwnedNotification,
  loseOwnedResourceCoverage,
  registerOwnedCatalogConnection,
  requireOwnedNotificationAuthorization,
  subscribeOwnedResource,
  unsubscribeOwnedResource,
} from './resourceSubscriptions.js';

const mocks = vi.hoisted(() => ({
  request: vi.fn().mockResolvedValue({}),
  route: vi.fn(),
  acquire: vi.fn().mockResolvedValue({}),
  notification: vi.fn(),
  visibility: vi.fn(),
  openModern: vi.fn(),
  coverage: vi.fn(),
}));
vi.mock('@src/config/configuredServerTargets.js', () => ({ getConfiguredServerTargets: vi.fn(() => ({})) }));
vi.mock('@src/core/capabilities/runtimeCapabilityCatalog.js', () => ({
  acquireRuntimeCapabilityCatalog: mocks.acquire,
}));
vi.mock('@src/core/protocol/requestHandlerUtils.js', () => ({
  filterConnectionsForSession: (connections: unknown) => connections,
  getRequestSession: () => 'session',
  resolveCapabilityVisibility: mocks.visibility,
}));
vi.mock('@src/sdk/legacy/client/runtime/modernSubscriptions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@src/sdk/legacy/client/runtime/modernSubscriptions.js')>()),
  openModernSubscription: mocks.openModern,
  ensureModernSubscriptionCoverage: mocks.coverage,
}));
vi.mock('@src/sdk/legacy/shared/resourceTemplateRouting.js', () => ({ resolveResourceRoute: mocks.route }));
vi.mock('@src/sdk/legacy/client/runtime/legacyOutboundConnection.js', () => ({
  requestLegacyOutbound: mocks.request,
  setOutboundNotificationHandler: mocks.notification,
}));
vi.mock('@src/logger/logger.js', () => ({ default: { warn: vi.fn() }, debugIf: vi.fn() }));

const inbounds: InboundConnection[] = [];
function fixture() {
  const inbound = {
    status: ServerStatus.Connected,
    adapter: { notify: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) },
  } as unknown as InboundConnection;
  inbounds.push(inbound);
  return inbound;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const update = (uri = 'file:///a', sequence = 0) => ({
  method: 'notifications/resources/updated',
  params: { uri, sequence },
});

describe('owned legacy resource subscriptions', () => {
  let upstream: OutboundConnection;
  let connections: Map<string, OutboundConnection>;
  beforeEach(() => {
    vi.mocked(getConfiguredServerTargets).mockReset().mockReturnValue({});
    mocks.request.mockReset().mockResolvedValue({});
    mocks.acquire.mockReset().mockResolvedValue({ hasFailedSources: () => false });
    mocks.notification.mockClear();
    mocks.visibility.mockReset().mockReturnValue({ serverCandidates: new Map([['backend', 'backend']]) });
    mocks.coverage.mockReset();
    vi.mocked(logger.warn).mockClear();
    mocks.openModern.mockReset().mockImplementation(async (_connection, filter) => ({
      honoredFilter: filter,
      close: vi.fn().mockResolvedValue(undefined),
    }));
    upstream = { name: 'backend', adapter: { nextEvent: () => new Promise(() => undefined) } } as OutboundConnection;
    connections = new Map([['backend', upstream]]);
    mocks.route.mockReset().mockImplementation((_snapshot, uri: string) => ({
      connection: upstream,
      upstreamIdentity: uri.replace('public:', ''),
      entry: {},
    }));
  });
  afterEach(async () => {
    await Promise.all(inbounds.splice(0).map(cleanupOwnedResources));
    vi.useRealTimers();
  });

  describe('checkout subscription lifecycle', () => {
    let directory: string;
    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-lifecycle-'));
      const manager = AgentConfigManager.getInstance();
      const get = manager.get.bind(manager);
      vi.spyOn(manager, 'get').mockImplementation((key) => (key === 'runtimeScopeStoragePath' ? directory : get(key)));
    });
    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    function checkoutOwner() {
      const inbound = fixture();
      Object.assign(inbound, { context: { project: { path: directory }, user: {}, environment: {} } });
      return inbound;
    }
    it('allows checkout completion after rejected subscription setup while the inbound stays open', async () => {
      const inbound = checkoutOwner();
      await expect(subscribeOwnedResource(connections, inbound, 'x'.repeat(8193))).rejects.toThrow('URI exceeds limit');
      expect(getProjectLifecycle()!.status(directory).complete).toBe(true);
      expect(inbound.status).toBe(ServerStatus.Connected);
    });
    it('clears failed route setup but retains an unconfirmed upstream teardown', async () => {
      const inbound = checkoutOwner();
      mocks.route.mockImplementationOnce(() => {
        throw new Error('Missing resource');
      });
      await expect(subscribeOwnedResource(connections, inbound, 'public:file:///missing')).rejects.toThrow(
        'Missing resource',
      );
      expect(getProjectLifecycle()!.status(directory).complete).toBe(true);
      await subscribeOwnedResource(connections, inbound, 'public:file:///a');
      mocks.request.mockRejectedValueOnce(new Error('Unsubscribe failed'));
      await expect(unsubscribeOwnedResource(inbound, 'public:file:///a')).rejects.toThrow('Unsubscribe failed');
      expect(getProjectLifecycle()!.status(directory).complete).toBe(false);
      await cleanupOwnedResources(inbound);
      expect(getProjectLifecycle()!.status(directory).complete).toBe(false);
      Object.assign(upstream.adapter, { state: 'stopped' });
      await vi.waitFor(() => expect(getProjectLifecycle()!.status(directory).complete).toBe(true), { timeout: 2000 });
    });
    it.each(['legacy', 'modern'])(
      'releases a disconnected %s owner only after its original adapter stops',
      async (era) => {
        vi.useFakeTimers();
        const inbound = checkoutOwner();
        const adapter = upstream.adapter;
        Object.assign(adapter, { state: 'ready', protocol: { era } });
        const close = vi.fn().mockRejectedValue(new Error('Unsubscribe failed'));
        mocks.openModern.mockResolvedValue({ honoredFilter: { resourceSubscriptions: ['file:///a'] }, close });
        await subscribeOwnedResource(connections, inbound, 'public:file:///a');
        mocks.request.mockRejectedValueOnce(new Error('Unsubscribe failed'));
        await expect(cleanupOwnedResources(inbound)).rejects.toThrow('cleanup incomplete');
        const lifecycle = getProjectLifecycle()!;
        lifecycle.drain(directory);
        // A replacement connection stopping says nothing about the subscribed generation.
        Object.assign(upstream, { adapter: { state: 'stopped' } });
        await vi.advanceTimersByTimeAsync(1000);
        expect(lifecycle.status(directory).complete).toBe(false);
        Object.assign(adapter, { state: 'stopped' });
        await vi.advanceTimersByTimeAsync(1000);
        expect(lifecycle.status(directory).complete).toBe(true);
      },
    );

    it('retains queued delivery after the final unsubscribe until the delivery finishes', async () => {
      const inbound = checkoutOwner();
      await subscribeOwnedResource(connections, inbound, 'public:file:///a');
      const delivery = deferred();
      vi.mocked(inbound.adapter.notify).mockReturnValueOnce(delivery.promise);
      deliverOwnedResourceUpdate(upstream, update());
      await vi.waitFor(() => expect(inbound.adapter.notify).toHaveBeenCalledOnce());
      await unsubscribeOwnedResource(inbound, 'public:file:///a');
      const lifecycle = getProjectLifecycle()!;
      lifecycle.drain(directory);
      expect(lifecycle.status(directory).complete).toBe(false);
      delivery.resolve();
      await vi.waitFor(() => expect(lifecycle.status(directory).complete).toBe(true));
    });
    it('keeps teardown blocking drain until final unsubscribe confirms completion', async () => {
      const inbound = checkoutOwner();
      await subscribeOwnedResource(connections, inbound, 'public:file:///a');
      const lifecycle = getProjectLifecycle()!;
      lifecycle.drain(directory);
      expect(lifecycle.status(directory).complete).toBe(false);
      const teardown = deferred();
      mocks.request.mockReturnValueOnce(teardown.promise);
      const unsubscribing = unsubscribeOwnedResource(inbound, 'public:file:///a');
      expect(lifecycle.status(directory).complete).toBe(false);
      teardown.resolve();
      await unsubscribing;
      expect(lifecycle.status(directory).complete).toBe(true);
      expect(inbound.status).toBe(ServerStatus.Connected);
    });
  });

  it('round-trips generated resource identities through the actual catalog resolver and subscription updates', async () => {
    const { acquireRuntimeCapabilityCatalog } = await vi.importActual<
      typeof import('@src/core/capabilities/runtimeCapabilityCatalog.js')
    >('@src/core/capabilities/runtimeCapabilityCatalog.js');
    const { resolveResourceRoute } = await vi.importActual<
      typeof import('@src/sdk/legacy/shared/resourceTemplateRouting.js')
    >('@src/sdk/legacy/shared/resourceTemplateRouting.js');
    const upstreamUri = 'file:///a%2fb?q=one#part';
    upstream = createMockOutboundConnection({
      name: 'backend',
      capabilities: { resources: { subscribe: true } },
      adapter: {
        request: vi.fn(
          async ({ method }) =>
            (method === 'resources/list'
              ? { resources: [{ name: 'a', uri: upstreamUri }] }
              : { resourceTemplates: [] }) as never,
        ),
      },
    });
    connections = new Map([['backend', upstream]]);
    const catalog = await acquireRuntimeCapabilityCatalog(connections);
    mocks.acquire.mockResolvedValue(catalog);
    mocks.route.mockImplementation(resolveResourceRoute);
    const publicUri = buildPublicResourceUri('backend', upstreamUri);
    const owner = fixture();
    await subscribeOwnedResource(connections, owner, publicUri);
    expect(mocks.request).toHaveBeenCalledWith(upstream, 'resources/subscribe', { uri: upstreamUri });
    deliverOwnedResourceUpdate(upstream, update(upstreamUri));
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledTimes(1));
    expect(owner.adapter.notify).toHaveBeenCalledWith({
      method: 'notifications/resources/updated',
      params: { uri: publicUri, sequence: 0, server: 'backend' },
    });
    await unsubscribeOwnedResource(owner, publicUri);
    expect(mocks.request).toHaveBeenCalledWith(upstream, 'resources/unsubscribe', { uri: upstreamUri });
  });

  it('keeps a peer watch alive and forwards only exact subscribed URI bytes', async () => {
    const first = fixture();
    const second = fixture();
    const unrelated = fixture();
    await Promise.all([
      subscribeOwnedResource(connections, first, 'public:file:///a'),
      subscribeOwnedResource(connections, second, 'public:file:///a'),
      subscribeOwnedResource(connections, unrelated, 'public:file:///a%2F'),
    ]);
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/subscribe')).toHaveLength(2);
    await unsubscribeOwnedResource(first, 'public:file:///a');
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')).toHaveLength(0);
    deliverOwnedResourceUpdate(upstream, update());
    await vi.waitFor(() => expect(second.adapter.notify).toHaveBeenCalledTimes(1));
    expect(first.adapter.notify).not.toHaveBeenCalled();
    expect(unrelated.adapter.notify).not.toHaveBeenCalled();
    expect(second.adapter.notify).toHaveBeenCalledWith({
      method: 'notifications/resources/updated',
      params: { uri: 'public:file:///a', sequence: 0, server: 'backend' },
    });
    await unsubscribeOwnedResource(second, 'public:file:///a');
    expect(mocks.request).toHaveBeenCalledWith(upstream, 'resources/unsubscribe', { uri: 'file:///a' });
  });

  it('preserves per-owner ordering without awaiting a slow owner', async () => {
    const slow = fixture();
    const fast = fixture();
    const blocked = deferred();
    vi.mocked(slow.adapter.notify).mockReturnValueOnce(blocked.promise);
    await Promise.all([slow, fast].map((owner) => subscribeOwnedResource(connections, owner, 'public:file:///a')));
    deliverOwnedResourceUpdate(upstream, update('file:///a', 1));
    deliverOwnedResourceUpdate(upstream, update('file:///a', 2));
    await vi.waitFor(() => expect(fast.adapter.notify).toHaveBeenCalledTimes(2));
    expect(slow.adapter.notify).toHaveBeenCalledTimes(1);
    blocked.resolve();
    await vi.waitFor(() => expect(slow.adapter.notify).toHaveBeenCalledTimes(2));
    expect(vi.mocked(slow.adapter.notify).mock.calls.map(([value]) => value.params)).toEqual([
      { uri: 'public:file:///a', sequence: 1, server: 'backend' },
      { uri: 'public:file:///a', sequence: 2, server: 'backend' },
    ]);
  });

  it('terminates overflow only for the slow owner and preserves the peer watch', async () => {
    const slow = fixture();
    const fast = fixture();
    const blocked = deferred();
    vi.mocked(slow.adapter.notify).mockReturnValueOnce(blocked.promise);
    await Promise.all([slow, fast].map((owner) => subscribeOwnedResource(connections, owner, 'public:file:///a')));
    for (let sequence = 0; sequence < 65; sequence++) {
      deliverOwnedResourceUpdate(upstream, update('file:///a', sequence));
      await vi.waitFor(() => expect(fast.adapter.notify).toHaveBeenCalledTimes(sequence + 1));
    }
    expect(slow.adapter.close).toHaveBeenCalledTimes(1);
    expect(fast.adapter.close).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')).toHaveLength(0);
    blocked.resolve();
  });

  it('retires lost resource coverage before sending and only removes affected watches', async () => {
    const first = fixture();
    const second = fixture();
    await subscribeOwnedResource(connections, first, 'public:file:///a');
    await subscribeOwnedResource(connections, second, 'public:file:///b');
    loseOwnedResourceCoverage(upstream, 'file:///a');
    expect(first.adapter.close).not.toHaveBeenCalled();
    expect(second.adapter.close).not.toHaveBeenCalled();
    deliverOwnedResourceUpdate(upstream, update());
    expect(first.adapter.notify).not.toHaveBeenCalled();
    mocks.route.mockImplementation(() => {
      throw new Error('No longer visible');
    });
    deliverOwnedResourceUpdate(upstream, update('file:///b'));
    await vi.waitFor(() =>
      expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')).toHaveLength(2),
    );
    expect(second.adapter.close).not.toHaveBeenCalled();
    expect(second.adapter.notify).not.toHaveBeenCalled();
  });

  it('does not attach a cancelled first setup and lets its peer establish coverage', async () => {
    const first = fixture();
    const second = fixture();
    const blocked = deferred();
    mocks.acquire.mockReturnValueOnce(blocked.promise);
    const controller = new AbortController();
    const operation = subscribeOwnedResource(connections, first, 'public:file:///a', controller.signal);
    const rejected = expect(operation).rejects.toThrow('cancelled');
    controller.abort();
    await subscribeOwnedResource(connections, second, 'public:file:///a');
    blocked.resolve();
    await rejected;
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/subscribe')).toHaveLength(1);
    deliverOwnedResourceUpdate(upstream, update());
    await vi.waitFor(() => expect(second.adapter.notify).toHaveBeenCalledTimes(1));
    expect(first.adapter.notify).not.toHaveBeenCalled();
  });

  it('bounds setup admission before unresolved catalog requests finish', async () => {
    const owner = fixture();
    const blocked = deferred();
    mocks.acquire.mockReturnValue(blocked.promise);
    const pending = Array.from({ length: 64 }, (_, index) =>
      subscribeOwnedResource(connections, owner, `public:file:///${index}`),
    );
    await expect(subscribeOwnedResource(connections, owner, 'public:file:///overflow')).rejects.toThrow('admission');
    const settled = Promise.allSettled(pending);
    await cleanupOwnedResources(owner);
    blocked.resolve();
    expect((await settled).every((result) => result.status === 'rejected')).toBe(true);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('terminates idle coverage loss on a bounded periodic check', async () => {
    vi.useFakeTimers();
    const owner = Object.assign(fixture(), { subscriptionListKinds: [] });
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    mocks.route.mockImplementation(() => {
      throw new Error('Route removed');
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(owner.adapter.close).toHaveBeenCalledOnce();
    expect(owner.adapter.notify).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('acquires one current catalog for all watches in each monitor tick', async () => {
    vi.useFakeTimers();
    const owner = fixture();
    for (const uri of ['a', 'b', 'c']) await subscribeOwnedResource(connections, owner, `public:file:///${uri}`);
    mocks.acquire.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.acquire).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.acquire).toHaveBeenCalledTimes(2);
  });

  it('keeps an unaffected legacy watch when another URI disappears from the current catalog', async () => {
    vi.useFakeTimers();
    const owner = fixture();
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    await subscribeOwnedResource(connections, owner, 'public:file:///b');
    mocks.route.mockImplementation((_snapshot, uri: string) => {
      if (uri === 'public:file:///a') throw new Error('Route removed');
      return { connection: upstream, upstreamIdentity: 'file:///b', entry: {} };
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(owner.adapter.close).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')).toEqual([
      [expect.anything(), 'resources/unsubscribe', { uri: 'file:///a' }],
    ]);
    deliverOwnedResourceUpdate(upstream, update('file:///b'));
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
  });

  it('reports failed cleanup and reestablishes uncertain upstream coverage for a new owner', async () => {
    const first = fixture();
    await subscribeOwnedResource(connections, first, 'public:file:///a');
    mocks.request.mockRejectedValueOnce(new Error('Private provider error'));
    await expect(cleanupOwnedResources(first)).rejects.toThrow('Resource subscription cleanup incomplete');
    expect(logger.warn).toHaveBeenCalledWith(
      'resourceSubscriptions.resource.subscription.cleanup.incomplete.0640deca',
      { error: expect.objectContaining({ message: 'Private provider error' }) },
    );
    const second = fixture();
    await subscribeOwnedResource(connections, second, 'public:file:///a');
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/subscribe')).toHaveLength(2);
    await cleanupOwnedResources(second);
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')).toHaveLength(2);
  });

  it('retains failed teardown when a new owner cannot reestablish the same URI', async () => {
    const first = fixture();
    await subscribeOwnedResource(connections, first, 'public:file:///a');
    mocks.request.mockRejectedValueOnce(new Error('Unsubscribe failed'));
    await expect(cleanupOwnedResources(first)).rejects.toThrow('cleanup incomplete');
    mocks.request.mockRejectedValueOnce(new Error('Subscribe failed'));
    await expect(subscribeOwnedResource(connections, fixture(), 'public:file:///a')).rejects.toThrow(
      'Subscribe failed',
    );
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')).toHaveLength(2);
  });

  it('reports failed teardown after setup authorization is lost', async () => {
    const owner = fixture();
    mocks.request.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Private teardown error'));
    const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(subscribeOwnedResource(connections, owner, 'public:file:///a', undefined, authorize)).rejects.toThrow(
      'authorization lost',
    );
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      'resourceSubscriptions.resource.subscription.cleanup.incomplete.0640deca',
      { error: expect.objectContaining({ message: 'Private teardown error' }) },
    );
    await subscribeOwnedResource(connections, fixture(), 'public:file:///a');
  });

  it('reports failed teardown during cancellation of an admitted setup', async () => {
    const blocked = deferred();
    mocks.request.mockReturnValueOnce(blocked.promise).mockRejectedValueOnce(new Error('Private teardown error'));
    const controller = new AbortController();
    const opening = subscribeOwnedResource(connections, fixture(), 'public:file:///a', controller.signal);
    const rejected = expect(opening).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
    controller.abort();
    blocked.resolve();
    await rejected;
    await vi.waitFor(() =>
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        'resourceSubscriptions.resource.subscription.cleanup.incomplete.0640deca',
        { error: expect.objectContaining({ message: 'Private teardown error' }) },
      ),
    );
    await subscribeOwnedResource(connections, fixture(), 'public:file:///a');
  });

  it('counts uncertain watches across providers and releases capacity after their adapter closes', async () => {
    Object.assign(upstream.adapter, { state: 'running' });
    mocks.request.mockImplementation(async (_connection, method) => {
      if (method === 'resources/unsubscribe') throw new Error('Teardown rejected');
      return {};
    });
    for (let index = 0; index < 1024; index++) {
      const owner = fixture();
      await subscribeOwnedResource(connections, owner, `public:file:///${index}`);
      await expect(cleanupOwnedResources(owner)).rejects.toThrow('cleanup incomplete');
    }
    const previous = upstream;
    upstream = { name: 'other', adapter: { state: 'running' } } as OutboundConnection;
    connections = new Map([['backend', upstream]]);
    await expect(subscribeOwnedResource(connections, fixture(), 'public:file:///blocked')).rejects.toThrow(
      'Resource subscription admission limit exceeded',
    );
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    await expect(subscribeOwnedResource(connections, fixture(), 'public:file:///modern-blocked')).rejects.toThrow(
      'Resource subscription admission limit exceeded',
    );
    Object.assign(previous.adapter, { state: 'stopped' });
    mocks.request.mockResolvedValue({});
    await subscribeOwnedResource(connections, fixture(), 'public:file:///recovered');
  });

  it('fails closed when the subscription grant is revoked', async () => {
    const owner = fixture();
    const authorize = vi.fn().mockResolvedValue(true);
    await subscribeOwnedResource(connections, owner, 'public:file:///a', undefined, authorize);
    authorize.mockResolvedValue(false);
    deliverOwnedResourceUpdate(upstream, update());
    await vi.waitFor(() => expect(owner.adapter.close).toHaveBeenCalledOnce());
    expect(owner.adapter.notify).not.toHaveBeenCalled();
  });

  it('bounds catalog notification delivery without blocking a peer', async () => {
    const slow = fixture();
    const fast = fixture();
    const blocked = deferred();
    vi.mocked(slow.adapter.notify).mockReturnValueOnce(blocked.promise);
    const notification = { method: 'notifications/resources/list_changed', params: {} };
    enqueueOwnedNotification(connections, slow, notification);
    await vi.waitFor(() => expect(slow.adapter.notify).toHaveBeenCalledOnce());
    enqueueOwnedNotification(connections, fast, notification);
    await vi.waitFor(() => expect(fast.adapter.notify).toHaveBeenCalledOnce());
    for (let i = 0; i < 64; i++) enqueueOwnedNotification(connections, slow, notification);
    expect(slow.adapter.close).toHaveBeenCalledOnce();
    expect(fast.adapter.close).not.toHaveBeenCalled();
    blocked.resolve();
  });

  it('enforces process admission across independent owners', async () => {
    const subscribers = Array.from({ length: 16 }, fixture);
    await Promise.all(
      subscribers.flatMap((owner) =>
        Array.from({ length: 64 }, (_, index) => subscribeOwnedResource(connections, owner, `public:file:///${index}`)),
      ),
    );
    await expect(subscribeOwnedResource(connections, fixture(), 'public:file:///overflow')).rejects.toThrow(
      'admission',
    );
  });

  it('owns independent modern upstream handles for two watchers of the same URI', async () => {
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    const first = fixture();
    const second = fixture();
    await subscribeOwnedResource(connections, first, 'public:file:///a');
    await subscribeOwnedResource(connections, second, 'public:file:///a');
    expect(mocks.openModern).toHaveBeenCalledTimes(2);
    expect(mocks.request).not.toHaveBeenCalled();
    const firstHandle = await mocks.openModern.mock.results[0].value;
    const secondHandle = await mocks.openModern.mock.results[1].value;
    await unsubscribeOwnedResource(first, 'public:file:///a');
    expect(firstHandle.close).toHaveBeenCalledOnce();
    expect(secondHandle.close).not.toHaveBeenCalled();
    mocks.openModern.mock.calls[1][2]({
      method: 'notifications/resources/updated',
      params: { uri: 'file:///a', _meta: { 'io.modelcontextprotocol/subscriptionId': 1, retained: true } },
    });
    await vi.waitFor(() => expect(second.adapter.notify).toHaveBeenCalledOnce());
    expect(second.adapter.notify).toHaveBeenCalledWith({
      method: 'notifications/resources/updated',
      params: { uri: 'public:file:///a', server: 'backend', _meta: { retained: true } },
    });
    expect(first.adapter.notify).not.toHaveBeenCalled();
  });

  it('keeps another legacy watch when only one modern upstream listen ends', async () => {
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    const owner = fixture();
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    await subscribeOwnedResource(connections, owner, 'public:file:///b');
    const secondHandle = await mocks.openModern.mock.results[1].value;
    mocks.openModern.mock.calls[0][3]();
    expect(secondHandle.close).not.toHaveBeenCalled();
    expect(owner.adapter.close).not.toHaveBeenCalled();
    mocks.openModern.mock.calls[1][2](update('file:///b'));
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
  });

  it('ends a modern composite listener when an acknowledged resource loses coverage', async () => {
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    const owner = Object.assign(fixture(), { subscriptionListKinds: [] });
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    await subscribeOwnedResource(connections, owner, 'public:file:///b');
    const secondHandle = await mocks.openModern.mock.results[1].value;
    mocks.openModern.mock.calls[0][3]();
    expect(secondHandle.close).toHaveBeenCalledOnce();
    expect(owner.adapter.close).toHaveBeenCalledOnce();
  });

  it('isolates an unavailable preparation recipe from native catalog subscriptions', () => {
    const owner = fixture();
    Object.assign(upstream, { status: 'connected' });
    vi.mocked(getConfiguredServerTargets).mockReturnValue({
      backend: {
        command: 'fixture',
        preparation: {
          adapter: 'configured-command',
          definition: { id: 'missing-recipe' },
          allowedActions: ['initialize'],
        },
      },
    });
    expect(() => registerOwnedCatalogConnection(connections, owner, upstream, 'tools')).not.toThrow();
    expect(mocks.notification).not.toHaveBeenCalled();
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } } });
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    expect(mocks.notification).toHaveBeenCalled();
    expect(owner.adapter.close).not.toHaveBeenCalled();
  });

  it('closes only the explicit catalog listener when a resource-only bridge shares its backend', async () => {
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    const catalog = Object.assign(fixture(), { subscriptionListKinds: ['tools'] as const });
    const resource = Object.assign(fixture(), { subscriptionListKinds: [] });
    registerOwnedCatalogConnection(connections, catalog, upstream, 'tools');
    registerOwnedCatalogConnection(connections, resource, upstream, 'tools');
    await subscribeOwnedResource(connections, resource, 'public:file:///a');
    loseCatalog();
    expect(catalog.adapter.close).toHaveBeenCalledOnce();
    expect(resource.adapter.close).not.toHaveBeenCalled();
  });

  function loseCatalog() {
    const handler = mocks.notification.mock.calls.find(
      ([, schema]) => schema.shape.method.value === 'notifications/1mcp/subscription_lost',
    )![2];
    handler({ method: 'notifications/1mcp/subscription_lost', params: { catalog: true } });
  }

  function watchCatalog(...clients: InboundConnection[]) {
    vi.useFakeTimers();
    const capabilities = { tools: { listChanged: true }, resources: { listChanged: true, subscribe: true } };
    Object.assign(upstream, { capabilities, status: 'connected' });
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    for (const client of clients) {
      registerOwnedCatalogConnection(connections, client, upstream, 'tools');
      registerOwnedCatalogConnection(connections, client, upstream, 'resources');
    }
  }

  it('shares recovery across ordinary owners and catches up only acknowledged kinds', async () => {
    const clients = [fixture(), fixture()];
    watchCatalog(...clients);
    enqueueOwnedCatalogNotification(connections, clients[0], upstream, { method: 'notifications/tools/list_changed' });
    mocks.coverage.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ toolsListChanged: true });
    loseCatalog();
    await vi.advanceTimersByTimeAsync(2999);
    expect(mocks.coverage).toHaveBeenCalledOnce();
    for (const client of clients) expect(client.adapter.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(upstream.capabilities?.resources).toEqual({ listChanged: false, subscribe: true });
    for (const client of clients) {
      expect(client.adapter.close).not.toHaveBeenCalled();
      expect(client.adapter.notify).toHaveBeenCalledExactlyOnceWith({
        method: 'notifications/tools/list_changed',
        params: { server: 'backend' },
      });
    }
  });

  it('recovers when the first stream closes before setup registers its sources', async () => {
    watchCatalog();
    upstream.capabilities = { tools: { listChanged: true } };
    const client = fixture();
    mocks.coverage
      .mockImplementationOnce(async () => {
        loseCatalog();
        throw new Error('Catalog subscription coverage changed');
      })
      .mockResolvedValue({ toolsListChanged: true });
    await setupClientToServerNotifications(connections, client);
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.coverage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(client.adapter.notify).toHaveBeenCalledExactlyOnceWith({
      method: 'notifications/tools/list_changed',
      params: { server: 'backend' },
    });
    expect(client.adapter.close).not.toHaveBeenCalled();
  });

  it('restores only previously declared changes on a later stream with the same adapter', async () => {
    const clients = [fixture(), fixture()];
    watchCatalog(...clients);
    upstream.capabilities = { ...upstream.capabilities, prompts: { listChanged: false } };
    mocks.coverage.mockResolvedValueOnce({ toolsListChanged: true }).mockResolvedValue({
      toolsListChanged: true,
      resourcesListChanged: true,
      promptsListChanged: true,
    });
    loseCatalog();
    await vi.advanceTimersByTimeAsync(2000);
    expect(upstream.capabilities?.resources).toEqual({ listChanged: false, subscribe: true });
    for (const client of clients) {
      enqueueOwnedCatalogNotification(connections, client, upstream, {
        method: 'notifications/resources/list_changed',
      });
    }
    await vi.advanceTimersByTimeAsync(1000);
    for (const client of clients) expect(client.adapter.notify).toHaveBeenCalledOnce();
    loseCatalog();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(upstream.capabilities?.resources).toEqual({ listChanged: true, subscribe: true });
    expect(upstream.capabilities?.prompts).toEqual({ listChanged: false });
    for (const client of clients) {
      expect(client.adapter.notify).toHaveBeenCalledTimes(3);
      expect(client.adapter.notify).toHaveBeenCalledWith({
        method: 'notifications/resources/list_changed',
        params: { server: 'backend' },
      });
    }
  });

  it('refreshes a declined list for ordinary owners when the stream reopens', async () => {
    watchCatalog();
    upstream.capabilities = { tools: { listChanged: true } };
    mocks.coverage.mockResolvedValueOnce({}).mockResolvedValue({ toolsListChanged: true });
    const first = fixture();
    await setupClientToServerNotifications(connections, first);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.coverage).toHaveBeenCalledOnce();
    const gate = deferred();
    mocks.acquire.mockReturnValueOnce(gate.promise.then(() => ({ hasFailedSources: () => false })));
    loseCatalog();
    const next = fixture();
    await setupClientToServerNotifications(connections, next);
    expect(mocks.coverage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(first.adapter.notify).not.toHaveBeenCalled();
    expect(next.adapter.notify).not.toHaveBeenCalled();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.adapter.notify).toHaveBeenCalledExactlyOnceWith({
      method: 'notifications/tools/list_changed',
      params: { server: 'backend' },
    });
    expect(next.adapter.notify).toHaveBeenCalledOnce();
  });

  it.each(['missing', 'revoked'])('does not refresh a restored list under a %s grant', async (grant) => {
    const client = fixture();
    watchCatalog(client);
    requireOwnedNotificationAuthorization(connections, client);
    if (grant === 'revoked') bindOwnedNotificationAuthorization(connections, client, async () => false);
    catchUpRestoredCatalog(upstream, ['tools']);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(client.adapter.notify).not.toHaveBeenCalled();
    expect(client.adapter.close).toHaveBeenCalledTimes(grant === 'revoked' ? 1 : 0);
  });

  it('lets an authorized peer refresh while an earlier owner is still waiting for its grant', async () => {
    const first = fixture();
    const peer = fixture();
    watchCatalog(first);
    const grant = deferred();
    bindOwnedNotificationAuthorization(connections, first, async () => {
      await grant.promise;
      return true;
    });
    const other = new Map(connections);
    registerOwnedCatalogConnection(other, peer, upstream, 'tools');
    bindOwnedNotificationAuthorization(other, peer, async () => true);
    catchUpRestoredCatalog(upstream, ['tools']);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(mocks.acquire.mock.calls[0][0]).toBe(other);
    expect(first.adapter.notify).not.toHaveBeenCalled();
    expect(peer.adapter.notify).toHaveBeenCalledOnce();
    grant.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.adapter.notify).toHaveBeenCalledOnce();
    expect(mocks.acquire).toHaveBeenCalledOnce();
  });

  it('refreshes before notifying a peer that joined while the previous owner was authorizing', async () => {
    const first = fixture();
    const peer = fixture();
    watchCatalog(first);
    const pending = deferred();
    const authorize = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockReturnValue(pending.promise.then(() => true));
    bindOwnedNotificationAuthorization(connections, first, authorize);
    mocks.coverage.mockResolvedValue({ toolsListChanged: true });
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(mocks.acquire).not.toHaveBeenCalled();
    const gate = deferred();
    mocks.acquire.mockReturnValueOnce(gate.promise.then(() => ({ hasFailedSources: () => false })));
    const other = new Map(connections);
    registerOwnedCatalogConnection(other, peer, upstream, 'tools');
    await cleanupOwnedResources(first);
    pending.resolve();
    await vi.advanceTimersByTimeAsync(2000);
    expect(peer.adapter.notify).not.toHaveBeenCalled();
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(mocks.acquire.mock.calls[0][0]).toBe(other);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.adapter.notify).not.toHaveBeenCalled();
    expect(peer.adapter.notify).toHaveBeenCalledOnce();
  });

  it('keeps live tool changes flowing while a restored resource list retries its refresh', async () => {
    const client = fixture();
    watchCatalog(client);
    mocks.acquire.mockResolvedValueOnce({ hasFailedSources: (kind: string) => kind === 'resources' });
    catchUpRestoredCatalog(upstream, ['resources']);
    await vi.advanceTimersByTimeAsync(0);
    const update = { method: 'notifications/tools/list_changed' } as const;
    enqueueOwnedCatalogNotification(connections, client, upstream, update);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.adapter.notify).toHaveBeenCalledOnce();
    expect(client.adapter.notify).toHaveBeenCalledWith(expect.objectContaining(update));
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.coverage).not.toHaveBeenCalled();
    expect(client.adapter.notify).toHaveBeenCalledTimes(2);
    expect(client.adapter.notify).toHaveBeenLastCalledWith({
      method: 'notifications/resources/list_changed',
      params: { server: 'backend' },
    });
  });

  it('keeps queued tools delivery when a resource change overtakes only the resource refresh', async () => {
    const client = fixture();
    watchCatalog(client);
    const gate = deferred();
    mocks.acquire.mockReturnValueOnce(gate.promise.then(() => ({ hasFailedSources: () => false })));
    catchUpRestoredCatalog(upstream, ['resources']);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    const tools = { method: 'notifications/tools/list_changed' } as const;
    enqueueOwnedCatalogNotification(connections, client, upstream, tools);
    enqueueOwnedCatalogNotification(connections, client, upstream, { method: 'notifications/resources/list_changed' });
    gate.resolve();
    await vi.advanceTimersByTimeAsync(999);
    expect(client.adapter.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(tools));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.acquire).toHaveBeenCalledTimes(2);
    expect(client.adapter.notify).toHaveBeenCalledTimes(2);
    expect(client.adapter.notify).toHaveBeenLastCalledWith({
      method: 'notifications/resources/list_changed',
      params: { server: 'backend' },
    });
  });

  it('drops an obsolete grant wait on loss without terminating the client', async () => {
    const client = fixture();
    watchCatalog(client);
    const grant = deferred();
    bindOwnedNotificationAuthorization(connections, client, async () => {
      await grant.promise;
      return true;
    });
    const before = vi.getTimerCount();
    catchUpRestoredCatalog(upstream, ['tools']);
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    loseCatalog();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(before);
    expect(client.adapter.close).not.toHaveBeenCalled();
    grant.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.acquire).not.toHaveBeenCalled();
  });

  it('retains a resource-only ordinary owner through a tools-only acknowledgement', async () => {
    watchCatalog();
    const resources = fixture();
    const tools = fixture();
    registerOwnedCatalogConnection(connections, resources, upstream, 'resources');
    registerOwnedCatalogConnection(connections, tools, upstream, 'tools');
    mocks.coverage
      .mockResolvedValueOnce({ toolsListChanged: true })
      .mockResolvedValue({ toolsListChanged: true, resourcesListChanged: true });
    loseCatalog();
    await vi.advanceTimersByTimeAsync(3000);
    expect(resources.adapter.notify).not.toHaveBeenCalled();
    expect(tools.adapter.notify).toHaveBeenCalledOnce();
    loseCatalog();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(tools.adapter.notify).toHaveBeenCalledTimes(2);
    expect(resources.adapter.notify).toHaveBeenCalledExactlyOnceWith({
      method: 'notifications/resources/list_changed',
      params: { server: 'backend' },
    });
  });

  it('retries an interrupted setup even when the only declared list was previously declined', async () => {
    watchCatalog();
    upstream.capabilities = { tools: { listChanged: true } };
    mocks.coverage
      .mockResolvedValueOnce({})
      .mockImplementationOnce(async () => {
        loseCatalog();
        throw new Error('Catalog subscription coverage changed');
      })
      .mockResolvedValue({ toolsListChanged: true });
    const first = fixture();
    await setupClientToServerNotifications(connections, first);
    await cleanupOwnedResources(first);
    const client = fixture();
    await setupClientToServerNotifications(connections, client);
    await vi.advanceTimersByTimeAsync(999);
    expect(upstream.capabilities.tools).toEqual({ listChanged: false });
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.coverage).toHaveBeenCalledTimes(3);
    expect(client.adapter.notify).toHaveBeenCalledExactlyOnceWith({
      method: 'notifications/tools/list_changed',
      params: { server: 'backend' },
    });
    expect(first.adapter.notify).not.toHaveBeenCalled();
  });

  it('shares retries when reopening a declined list fails before acknowledgement', async () => {
    watchCatalog();
    upstream.capabilities = { tools: { listChanged: true } };
    mocks.coverage
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('listen rejected'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValue({ toolsListChanged: true });
    const previous = fixture();
    await setupClientToServerNotifications(connections, previous);
    await cleanupOwnedResources(previous);
    loseCatalog();

    const clients = [fixture(), fixture()];
    for (const client of clients) await setupClientToServerNotifications(connections, client);
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.coverage).toHaveBeenCalledTimes(3);
    expect(upstream.capabilities.tools).toEqual({ listChanged: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.coverage).toHaveBeenCalledTimes(4);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(previous.adapter.notify).not.toHaveBeenCalled();
    for (const client of clients) {
      expect(client.adapter.close).not.toHaveBeenCalled();
      expect(client.adapter.notify).toHaveBeenCalledExactlyOnceWith({
        method: 'notifications/tools/list_changed',
        params: { server: 'backend' },
      });
    }
  });

  it('renegotiates a declined list for the next ordinary client after the last owner leaves', async () => {
    watchCatalog();
    upstream.capabilities = { tools: { listChanged: true } };
    mocks.coverage.mockResolvedValueOnce({}).mockResolvedValue({ toolsListChanged: true });
    const first = fixture();
    await setupClientToServerNotifications(connections, first);
    expect(upstream.capabilities.tools).toEqual({ listChanged: false });
    await cleanupOwnedResources(first);
    loseCatalog();
    const next = fixture();
    await setupClientToServerNotifications(connections, next);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(upstream.capabilities.tools).toEqual({ listChanged: true });
    enqueueOwnedCatalogNotification(connections, next, upstream, { method: 'notifications/tools/list_changed' });
    await vi.advanceTimersByTimeAsync(1);
    expect(next.adapter.notify).toHaveBeenCalledOnce();
    expect(first.adapter.notify).not.toHaveBeenCalled();
  });

  it('does not carry a declined kind to an explicit listener or a replacement adapter', async () => {
    const ordinary = fixture();
    watchCatalog(ordinary);
    mocks.coverage.mockResolvedValueOnce({ toolsListChanged: true }).mockResolvedValue({
      toolsListChanged: true,
      resourcesListChanged: true,
    });
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    const explicit = Object.assign(fixture(), { subscriptionListKinds: ['resources'] as const });
    registerOwnedCatalogConnection(connections, explicit, upstream, 'resources');
    loseCatalog();
    expect(explicit.adapter.close).not.toHaveBeenCalled();
    mocks.notification.mockClear();
    Object.assign(upstream, { adapter: { ...upstream.adapter } });
    await vi.advanceTimersByTimeAsync(1000);
    registerOwnedCatalogConnection(connections, ordinary, upstream, 'tools');
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(upstream.capabilities?.resources).toEqual({ listChanged: false, subscribe: true });
  });

  it('keeps a connecting peer out of catch-up delivery', async () => {
    const connected = fixture();
    const starting = Object.assign(fixture(), { status: ServerStatus.Connecting });
    watchCatalog(connected, starting);
    mocks.coverage.mockResolvedValue({ toolsListChanged: true });
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    expect(connected.adapter.notify).toHaveBeenCalledOnce();
    expect(starting.adapter.notify).not.toHaveBeenCalled();
    expect(starting.adapter.close).not.toHaveBeenCalled();
  });

  it('retries an incomplete refresh and drops a stale refresh on repeated loss', async () => {
    const client = fixture();
    watchCatalog(client);
    const gate = deferred();
    mocks.coverage.mockResolvedValue({ resourcesListChanged: true });
    mocks.acquire
      .mockResolvedValueOnce({ hasFailedSources: (kind: string) => kind === 'resourceTemplates' })
      .mockReturnValueOnce(gate.promise.then(() => ({ hasFailedSources: () => false })));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(3000);
    expect(mocks.acquire).toHaveBeenCalledTimes(2);
    expect(client.adapter.notify).not.toHaveBeenCalled();
    loseCatalog();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(3999);
    expect(client.adapter.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.adapter.notify).toHaveBeenCalledOnce();
    expect(client.adapter.close).not.toHaveBeenCalled();
  });

  it('abandons an in-flight recovery when the adapter is replaced', async () => {
    const client = fixture();
    watchCatalog(client);
    const gate = deferred();
    mocks.coverage.mockReturnValue(gate.promise.then(() => ({ toolsListChanged: true })));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    const signal = mocks.coverage.mock.calls[0][2] as AbortSignal;
    Object.assign(upstream, { adapter: { ...upstream.adapter } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal.aborted).toBe(true);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(client.adapter.notify).not.toHaveBeenCalled();
    expect(client.adapter.close).not.toHaveBeenCalled();
  });

  it('does not commit a refresh overtaken by another list change', async () => {
    const client = fixture();
    watchCatalog(client);
    const gate = deferred();
    mocks.coverage.mockResolvedValue({ toolsListChanged: true });
    mocks.acquire.mockReturnValueOnce(gate.promise.then(() => ({ hasFailedSources: () => false })));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    enqueueOwnedCatalogNotification(connections, client, upstream, { method: 'notifications/tools/list_changed' });
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1999);
    expect(client.adapter.notify).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.acquire).toHaveBeenCalledTimes(2);
    expect(client.adapter.notify).toHaveBeenCalledOnce();
  });

  it('retries an overtaken tool refresh even when client notifications are disabled', async () => {
    const client = fixture();
    watchCatalog(client);
    const manager = AgentConfigManager.getInstance();
    const get = manager.get.bind(manager);
    const feature = vi.spyOn(manager, 'get');
    try {
      feature.mockImplementation((key) =>
        key === 'features' ? ({ ...get('features'), clientNotifications: false } as never) : get(key),
      );
      const gate = deferred();
      mocks.coverage.mockResolvedValue({ toolsListChanged: true });
      mocks.acquire.mockReturnValueOnce(gate.promise.then(() => ({ hasFailedSources: () => false })));
      loseCatalog();
      await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.acquire).toHaveBeenCalledOnce();
      enqueueOwnedCatalogNotification(connections, client, upstream, { method: 'notifications/tools/list_changed' });
      gate.resolve();
      await vi.advanceTimersByTimeAsync(1999);
      expect(mocks.acquire).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.acquire).toHaveBeenCalledTimes(2);
      expect(client.adapter.notify).not.toHaveBeenCalled();
      expect(client.adapter.close).not.toHaveBeenCalled();
    } finally {
      feature.mockRestore();
    }
  });

  it('bounds catalog retries without disconnecting ordinary clients', async () => {
    const client = fixture();
    watchCatalog(client);
    mocks.coverage.mockRejectedValue(new Error('offline'));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.coverage).toHaveBeenCalledTimes(4);
    expect(client.adapter.close).not.toHaveBeenCalled();
  });

  async function requestCatalog(
    subscriptionSignal?: AbortSignal,
    subscriptionListKinds: InboundConnection['subscriptionListKinds'] = ['tools', 'resources'],
  ) {
    const server = new Server({ name: 'bridge', version: '1' });
    const manager = {
      getClients: () => connections,
      connectTransport: server.connect.bind(server),
      disconnectTransport: () => server.close(),
    };
    const bridge = await createModernInboundLegacyBridge(
      manager as never,
      {},
      {
        subscriptionListKinds,
        subscriptionNotification: vi.fn(),
        subscriptionSignal,
      },
    );
    try {
      return await bridge.prepareSubscriptions({});
    } finally {
      await bridge.close();
    }
  }

  it('accepts tools without retrying an unrelated resource refresh during backoff or exhaustion', async () => {
    const client = fixture();
    watchCatalog(client);
    mocks.coverage.mockResolvedValue({ toolsListChanged: true });
    mocks.acquire.mockResolvedValue({ hasFailedSources: (kind: string) => kind === 'resources' });
    catchUpRestoredCatalog(upstream, ['resources']);
    await vi.advanceTimersByTimeAsync(0);
    expect(await requestCatalog(undefined, ['resources'])).toEqual({});
    expect(await requestCatalog(undefined, ['tools'])).toEqual({ toolsListChanged: true });
    expect(mocks.acquire).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await requestCatalog(undefined, ['tools'])).toEqual({ toolsListChanged: true });
    expect(mocks.acquire).toHaveBeenCalledTimes(5);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
  });

  it('lets a fresh explicit request recover exhausted coverage without draining ordinary clients', async () => {
    const client = fixture();
    watchCatalog(client);
    mocks.coverage.mockRejectedValue(new Error('offline'));
    loseCatalog();
    expect(await requestCatalog()).toEqual({});
    expect(mocks.coverage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.coverage).toHaveBeenCalledTimes(4);
    expect(await requestCatalog()).toEqual({});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.coverage).toHaveBeenCalledTimes(5);
    mocks.coverage.mockResolvedValue({ toolsListChanged: true });
    const accepted = await Promise.all([requestCatalog(), requestCatalog()]);
    expect(accepted).toEqual([{ toolsListChanged: true }, { toolsListChanged: true }]);
    expect(mocks.acquire).toHaveBeenCalledOnce();
    expect(client.adapter.notify).toHaveBeenCalledExactlyOnceWith({
      method: 'notifications/tools/list_changed',
      params: { server: 'backend' },
    });
    expect(client.adapter.close).not.toHaveBeenCalled();
  });

  it('releases a cancelled bridge setup while its peer still waits for recovery', async () => {
    const client = fixture();
    watchCatalog(client);
    mocks.coverage.mockRejectedValue(new Error('offline'));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(60_000);
    const gate = deferred();
    mocks.coverage.mockImplementation(() => gate.promise.then(() => ({ toolsListChanged: true })));
    const controller = new AbortController();
    const cancelled = requestCatalog(controller.signal).catch((error: unknown) => error);
    const peer = requestCatalog();
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    const beforeRefresh = await Promise.race([cancelled, Promise.resolve('still waiting')]);
    expect(mocks.coverage).toHaveBeenCalledTimes(5);
    gate.resolve();
    expect(await peer).toEqual({ toolsListChanged: true });
    expect(beforeRefresh).toBe(controller.signal.reason);
    expect(client.adapter.notify).toHaveBeenCalledOnce();
  });

  it('cancels a pending retry only when the last owner leaves', async () => {
    const a = fixture();
    const b = fixture();
    watchCatalog(a, b);
    const gate = deferred();
    mocks.coverage.mockReturnValue(gate.promise.then(() => ({ toolsListChanged: true })));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    const signal = mocks.coverage.mock.calls[0][2] as AbortSignal;
    await cleanupOwnedResources(a);
    expect(signal.aborted).toBe(false);
    await cleanupOwnedResources(b);
    expect(signal.aborted).toBe(true);
    gate.resolve();
  });

  it('releases a never-resolving delivery on its deadline', async () => {
    vi.useFakeTimers();
    const owner = fixture();
    vi.mocked(owner.adapter.notify).mockImplementation(() => new Promise(() => {}));
    enqueueOwnedNotification(connections, owner, { method: 'notifications/tools/list_changed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(owner.adapter.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not send HTTP notifications until initialization binds the original grant', async () => {
    const owner = fixture();
    requireOwnedNotificationAuthorization(connections, owner);
    enqueueOwnedNotification(connections, owner, { method: 'notifications/tools/list_changed' });
    await Promise.resolve();
    expect(owner.adapter.notify).not.toHaveBeenCalled();
    const authorize = vi.fn().mockResolvedValue(true);
    bindOwnedNotificationAuthorization(connections, owner, authorize);
    enqueueOwnedNotification(connections, owner, { method: 'notifications/tools/list_changed' });
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
    authorize.mockResolvedValue(false);
    enqueueOwnedNotification(connections, owner, { method: 'notifications/tools/list_changed' });
    await vi.waitFor(() => expect(owner.adapter.close).toHaveBeenCalledOnce());
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
  });

  it('resolves visibility once per ordinary owner and capability kind during a stable monitor tick', async () => {
    vi.useFakeTimers();
    const alice = fixture();
    const bob = fixture();
    const capabilities = { tools: { listChanged: true }, prompts: { listChanged: true } };
    Object.assign(upstream, { capabilities, status: 'connected' });
    const peer = { ...upstream, name: 'peer', adapter: { ...upstream.adapter } };
    connections.set('peer', peer);
    mocks.visibility.mockImplementation((_connections, inbound, _session, kind) => {
      const serverCandidates = new Map([['backend', 'backend']]);
      if (inbound === alice && kind === 'tools') serverCandidates.set('peer', 'peer');
      return { serverCandidates };
    });
    for (const inbound of [alice, bob]) {
      for (const backend of connections.values()) {
        registerOwnedCatalogConnection(connections, inbound, backend, 'tools');
        registerOwnedCatalogConnection(connections, inbound, backend, 'prompts');
      }
    }
    mocks.visibility.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.visibility).toHaveBeenCalledTimes(4);
    for (const inbound of [alice, bob]) {
      for (const kind of ['tools', 'prompts']) {
        expect(mocks.visibility).toHaveBeenCalledWith(connections, inbound, 'session', kind);
        enqueueOwnedCatalogNotification(connections, inbound, peer, {
          method: 'notifications/' + kind + '/list_changed',
        });
      }
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(alice.adapter.notify).toHaveBeenCalledOnce();
    expect(bob.adapter.notify).not.toHaveBeenCalled();
  });

  it('rechecks later sources and new candidates when detaching a feed synchronously changes visibility', async () => {
    vi.useFakeTimers();
    const owner = fixture();
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    const peer = (name: string) => ({ ...upstream, name, adapter: { ...upstream.adapter } });
    connections.set('later', peer('later'));
    const candidate = peer('candidate');
    Object.assign(upstream.adapter, { protocol: { era: 'modern' } });
    const beforeAbort = new Map([['later', 'later']]);
    mocks.visibility.mockReturnValue({ serverCandidates: new Map(beforeAbort).set('backend', 'backend') });
    for (const connection of connections.values()) {
      registerOwnedCatalogConnection(connections, owner, connection, 'tools');
    }

    const gate = deferred();
    mocks.coverage.mockReturnValue(gate.promise.then(() => ({ toolsListChanged: true })));
    loseCatalog();
    await vi.advanceTimersByTimeAsync(1000);
    const signal: AbortSignal = mocks.coverage.mock.calls[0][2];

    // Checking the last source on the recovering feed primes the cache, then detaching it aborts recovery.
    const afterAbort = new Map([['candidate', 'candidate']]);
    const checked = vi.spyOn(afterAbort, 'has');
    signal.addEventListener('abort', () => {
      mocks.visibility.mockReturnValue({ serverCandidates: afterAbort });
      gate.resolve();
    });
    mocks.visibility.mockReturnValue({ serverCandidates: beforeAbort });
    connections.set('candidate', candidate);
    let scan: string[] = [];
    bindOwnedCatalogRefresh(connections, owner, async () => {
      // Snapshot before rebinding can independently resolve visibility again.
      scan = checked.mock.calls.map(([key]) => key);
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal.aborted).toBe(true);
    expect(scan[0]).toBe('later');
    expect(scan).toContain('candidate');
    expect(owner.adapter.close).not.toHaveBeenCalled();
  });

  it('drops stale visibility on the next tick and rechecks permissions after an awaited refresh', async () => {
    vi.useFakeTimers();
    const owner = fixture();
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    let allowed = true;
    mocks.visibility.mockImplementation(() => ({
      serverCandidates: allowed ? new Map([['backend', 'backend']]) : new Map(),
    }));
    const refresh = vi.fn().mockResolvedValue(undefined);
    bindOwnedCatalogRefresh(connections, owner, refresh);
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).not.toHaveBeenCalled();
    allowed = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledOnce();
    allowed = true;
    refresh.mockImplementationOnce(async () => {
      await Promise.resolve();
      allowed = false;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    const change = { method: 'notifications/tools/list_changed' };
    enqueueOwnedCatalogNotification(connections, owner, upstream, change);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.adapter.notify).not.toHaveBeenCalled();
    allowed = true;
    await vi.advanceTimersByTimeAsync(1000);
    enqueueOwnedCatalogNotification(connections, owner, upstream, change);
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.adapter.notify).toHaveBeenCalledOnce();

    // Queue while covered, then revoke before the delivery task runs.
    refresh.mockClear();
    enqueueOwnedCatalogNotification(connections, owner, upstream, change);
    allowed = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
  });

  it('keeps an ordinary inbound alive across backend loss and rapid adapter replacement', async () => {
    vi.useFakeTimers();
    const owner = fixture();
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    Object.assign(upstream, { status: 'disconnected' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(owner.adapter.close).not.toHaveBeenCalled();
    Object.assign(upstream, { status: 'connected', adapter: { ...upstream.adapter } });
    await vi.advanceTimersByTimeAsync(1000);
    enqueueOwnedCatalogNotification(connections, owner, upstream, { method: 'notifications/tools/list_changed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
    Object.assign(upstream, { adapter: { ...upstream.adapter } });
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    expect(owner.adapter.close).not.toHaveBeenCalled();
  });

  it('still terminates an explicit catalog filter on backend loss', async () => {
    vi.useFakeTimers();
    const owner = Object.assign(fixture(), { subscriptionListKinds: ['tools'] as const });
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    Object.assign(upstream, { status: 'disconnected' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(owner.adapter.close).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'runtime-preparation'] as const)(
    'respects catalog delivery eligibility for origin %s',
    async (origin) => {
      const manager = AgentConfigManager.getInstance();
      const get = manager.get.bind(manager);
      const feature = vi.spyOn(manager, 'get');
      try {
        for (const blockedBy of ['disabled', 'request-only', 'kind-filter']) {
          const owner = fixture();
          Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
          registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
          feature.mockImplementation((key) =>
            key === 'features'
              ? ({ ...get('features'), clientNotifications: blockedBy !== 'disabled' } as never)
              : get(key),
          );
          if (blockedBy === 'request-only') Object.assign(owner, { requestOnly: true });
          if (blockedBy === 'kind-filter') Object.assign(owner, { subscriptionListKinds: ['resources'] });
          enqueueOwnedCatalogNotification(
            connections,
            owner,
            upstream,
            { method: 'notifications/tools/list_changed' },
            origin,
          );
          await new Promise((resolve) => setTimeout(resolve, 30));
          expect(owner.adapter.notify).not.toHaveBeenCalled();
        }
      } finally {
        feature.mockRestore();
      }
    },
  );

  it('does not deliver a queued retired catalog event after rapid replacement', async () => {
    const owner = fixture();
    const blocked = deferred();
    vi.mocked(owner.adapter.notify).mockReturnValueOnce(blocked.promise);
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    enqueueOwnedNotification(connections, owner, { method: 'notifications/tools/list_changed' });
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
    enqueueOwnedCatalogNotification(connections, owner, upstream, {
      method: 'notifications/tools/list_changed',
      params: { retired: true },
    });
    Object.assign(upstream, { adapter: { ...upstream.adapter } });
    blocked.resolve();
    await vi.waitFor(() => expect(mocks.notification).toHaveBeenCalledTimes(2));
    expect(owner.adapter.close).not.toHaveBeenCalled();
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
    enqueueOwnedCatalogNotification(connections, owner, upstream, { method: 'notifications/tools/list_changed' });
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledTimes(2));
  });

  it('rejects a catalog event from a source the recipient does not own', async () => {
    const owner = fixture();
    const hidden = {
      ...upstream,
      name: 'hidden',
      adapter: { ...upstream.adapter },
      capabilities: { tools: { listChanged: true } },
      status: 'connected',
    } as OutboundConnection;
    Object.assign(upstream, { capabilities: { tools: { listChanged: true } }, status: 'connected' });
    connections.set('hidden', hidden);
    registerOwnedCatalogConnection(connections, owner, upstream, 'tools');
    registerOwnedCatalogConnection(connections, owner, hidden, 'tools');
    enqueueOwnedCatalogNotification(connections, owner, hidden, { method: 'notifications/tools/list_changed' });
    await Promise.resolve();
    expect(owner.adapter.notify).not.toHaveBeenCalled();
    enqueueOwnedCatalogNotification(connections, owner, upstream, { method: 'notifications/tools/list_changed' });
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
  });

  it('snapshots queued notification payloads before a caller can mutate them', async () => {
    const owner = fixture();
    const blocked = deferred();
    vi.mocked(owner.adapter.notify).mockReturnValueOnce(blocked.promise);
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    deliverOwnedResourceUpdate(upstream, update('file:///a', 1));
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
    const queued = update('file:///a', 2);
    deliverOwnedResourceUpdate(upstream, queued);
    queued.params.sequence = 999;
    blocked.resolve();
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledTimes(2));
    expect(vi.mocked(owner.adapter.notify).mock.calls[1][0].params).toMatchObject({ sequence: 2 });
  });

  it('pins subscribe and cleanup to the adapter generation even when the connection object is reused', async () => {
    const first = fixture();
    const second = fixture();
    const previousAdapter = upstream.adapter;
    await subscribeOwnedResource(connections, first, 'public:file:///a');
    const oldHandler = mocks.notification.mock.calls.find(
      ([, schema]) => schema.shape.method.value === 'notifications/resources/updated',
    )![2];
    const currentAdapter = { ...previousAdapter };
    Object.assign(upstream, { adapter: currentAdapter });
    await subscribeOwnedResource(connections, second, 'public:file:///a');
    const subscribeCalls = mocks.request.mock.calls.filter(([, method]) => method === 'resources/subscribe');
    expect(subscribeCalls).toHaveLength(2);
    expect(subscribeCalls[0][0].adapter).toBe(previousAdapter);
    expect(subscribeCalls[1][0].adapter).toBe(currentAdapter);
    await unsubscribeOwnedResource(first, 'public:file:///a');
    const unsubscribeCalls = mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe');
    expect(unsubscribeCalls).toHaveLength(1);
    expect(unsubscribeCalls[0][0].adapter).toBe(previousAdapter);
    oldHandler(update());
    await Promise.resolve();
    expect(second.adapter.notify).not.toHaveBeenCalled();
    deliverOwnedResourceUpdate(upstream, update());
    await vi.waitFor(() => expect(second.adapter.notify).toHaveBeenCalledOnce());
    await unsubscribeOwnedResource(second, 'public:file:///a');
    expect(mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe')[1][0].adapter).toBe(
      currentAdapter,
    );
  });

  it('explicitly subscribes a replacement generation before the owner monitor runs', async () => {
    const owner = fixture();
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    const retired = upstream.adapter;
    Object.assign(upstream, { adapter: { ...retired } });
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    const subscribes = mocks.request.mock.calls.filter(([, method]) => method === 'resources/subscribe');
    expect(subscribes).toHaveLength(2);
    expect(subscribes[1][0].adapter).toBe(upstream.adapter);
    const unsubscribes = mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe');
    expect(unsubscribes).toHaveLength(1);
    expect(unsubscribes[0][0].adapter).toBe(retired);
    deliverOwnedResourceUpdate(upstream, update());
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
  });

  it('shares one fresh watch across concurrent resubscriptions after rapid replacement', async () => {
    const owner = fixture();
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    Object.assign(upstream, { adapter: { ...upstream.adapter } });
    await Promise.all([
      subscribeOwnedResource(connections, owner, 'public:file:///a'),
      subscribeOwnedResource(connections, owner, 'public:file:///a'),
    ]);
    deliverOwnedResourceUpdate(upstream, update());
    await vi.waitFor(() => expect(owner.adapter.notify).toHaveBeenCalledOnce());
    await unsubscribeOwnedResource(owner, 'public:file:///a');
    const unsubscribes = mocks.request.mock.calls.filter(([, method]) => method === 'resources/unsubscribe');
    expect(unsubscribes).toHaveLength(2);
    deliverOwnedResourceUpdate(upstream, update());
    await new Promise((done) => setTimeout(done, 10));
    expect(owner.adapter.notify).toHaveBeenCalledOnce();
  });

  it('rejects oversized URI and terminates oversized delivery', async () => {
    const owner = fixture();
    await expect(subscribeOwnedResource(connections, owner, 'a'.repeat(8193))).rejects.toThrow('URI exceeds');
    await subscribeOwnedResource(connections, owner, 'public:file:///a');
    deliverOwnedResourceUpdate(upstream, {
      ...update(),
      params: { uri: 'file:///a', payload: 'a'.repeat(1024 * 1024) },
    });
    expect(owner.adapter.close).toHaveBeenCalledOnce();
    expect(owner.adapter.notify).not.toHaveBeenCalled();
  });
});
