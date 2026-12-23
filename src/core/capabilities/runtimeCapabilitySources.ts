import { createHash } from 'node:crypto';

import { requestLegacyAdapter } from '@src/core/client/legacyAdapterRequest.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { unwrapBackendSleepAdapter } from '@src/core/server/backendSleepAdapter.js';
import { isBackendDiscoverable, type OutboundConnection, type OutboundConnections } from '@src/core/types/client.js';
import {
  getCatalogCoverageRevision,
  hasConfirmedCatalogCoverage,
  hasLostCatalogCoverage,
} from '@src/sdk/contracts/catalogCoverageInvalidation.js';
import { ErrorCode, OneMcpProtocolError } from '@src/sdk/contracts/index.js';

import {
  type CapabilityPage,
  getCapabilityPaginationGeneration,
  registerCapabilityPaginationNotifications,
  unregisterCapabilityPaginationConnections,
} from './capabilityPagination.js';
import type { CapabilityKind } from './catalogGeneration.js';

export interface CapturedSourcePages {
  kind: CapabilityKind;
  pages: Map<string | undefined, CapabilityPage<unknown>>;
  error?: unknown;
  pageBytes: Map<string | undefined, number>;
}
export interface CapturedCapabilitySource {
  pages: CapturedSourcePages[];
  expiresAt: number;
  bytes: number;
  isCurrent(): boolean;
  isDataCurrent(kind?: CapabilityKind): boolean;
  observe(): void;
}
interface RetainedSource {
  connection: OutboundConnection;
  observation: OutboundConnections;
  configuration: string;
  isCurrent(): boolean;
  result?: CapturedCapabilitySource;
  pending?: Promise<CapturedCapabilitySource>;
  controller: AbortController;
  waiters: number;
  expiresAt: number;
}
interface SourceCache {
  entries: Map<string, RetainedSource>;
}
let nextInventory = 1;
const observedInventories = new WeakMap<
  OutboundConnection,
  Partial<Record<CapabilityKind, { id: number; contents: string }>>
>();
const caches = new WeakMap<OutboundConnections, SourceCache>();
const MAX_SOURCES = 256;
const MAX_BYTES = 32 * 1024 * 1024;
const METHODS = {
  tools: 'tools/list',
  resources: 'resources/list',
  resourceTemplates: 'resources/templates/list',
  prompts: 'prompts/list',
} as const;

/** A canceled waiter does not cancel another caller's shared discovery. */
export async function waitForCatalogWork<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function sourceStamp(observation: OutboundConnections, connection: OutboundConnection): string {
  return JSON.stringify([
    Object.keys(METHODS).map((kind) => getCapabilityPaginationGeneration(observation, kind as CapabilityKind)),
    getCatalogCoverageRevision(unwrapBackendSleepAdapter(connection.adapter)),
    connection.capabilities,
    connection.tags,
  ]);
}

function dispose(cache: SourceCache, key: string, entry: RetainedSource): void {
  if (cache.entries.get(key) !== entry) return;
  cache.entries.delete(key);
  unregisterCapabilityPaginationConnections(entry.observation);
}

async function joinSource(entry: RetainedSource, pending: Promise<CapturedCapabilitySource>, signal?: AbortSignal) {
  entry.waiters++;
  let released = false;
  const leave = () => {
    if (released) return;
    released = true;
    entry.waiters--;
    if (!entry.waiters && entry.pending) entry.controller.abort(new Error('Capability source acquisition canceled'));
  };
  signal?.addEventListener('abort', leave, { once: true });
  if (signal?.aborted) leave();
  try {
    return await waitForCatalogWork(pending, signal);
  } finally {
    signal?.removeEventListener('abort', leave);
    leave();
  }
}

/** Drop observation ownership when the final request scope is evicted. */
export function releaseCapabilitySources(connections: OutboundConnections): void {
  const cache = caches.get(connections);
  if (!cache) return;
  for (const [key, entry] of cache.entries) {
    entry.controller.abort(new Error('Capability source scope evicted'));
    dispose(cache, key, entry);
  }
  caches.delete(connections);
}

/** The freshness window starts before collection, including time spent awaiting other kinds. */
export function capabilitySourceExpiresAt(connection: OutboundConnection, collectedAt: number): number {
  const adapter = unwrapBackendSleepAdapter(connection.adapter);
  const reliable =
    !hasLostCatalogCoverage(adapter) &&
    (['tools', 'resources', 'prompts'] as const).every((kind) => {
      const capability = connection.capabilities?.[kind];
      if (!capability) return true;
      if (typeof capability !== 'object' || Array.isArray(capability) || capability.listChanged !== true) return false;
      return adapter.protocol?.era !== 'modern' || hasConfirmedCatalogCoverage(adapter, kind);
    });
  return reliable ? Infinity : collectedAt + AgentConfigManager.getInstance().get('catalogMaxAgeMs');
}

// Keep only fingerprints in a retained snapshot fence, not the raw pages of an
// over-budget source that the aggregate intentionally withheld.
function sourceDataFence(
  connection: OutboundConnection,
  inventoryId: number,
  contents: ReadonlyMap<CapabilityKind, string>,
) {
  return (kind?: CapabilityKind) =>
    [...contents].every(([observedKind, fingerprint]) => {
      if (kind && kind !== observedKind) return true;
      const observed = observedInventories.get(connection)?.[observedKind];
      return !observed || observed.id <= inventoryId || observed.contents === fingerprint;
    });
}

/** Share only complete backend inventories, never request visibility or access decisions. */
export async function acquireCapabilitySource(
  connections: OutboundConnections,
  key: string,
  connection: OutboundConnection,
  configuration: string,
  refresh = false,
  signal?: AbortSignal,
  onCapture?: (expiresAt: number) => void,
): Promise<CapturedCapabilitySource> {
  signal?.throwIfAborted();
  let cache = caches.get(connections);
  if (!cache) {
    cache = { entries: new Map() };
    caches.set(connections, cache);
  }
  const previous = cache.entries.get(key);
  if (previous?.configuration === configuration && previous.isCurrent()) {
    // Explicit refresh also supersedes pending work; ordinary callers share it.
    if (!refresh && previous.pending && !previous.controller.signal.aborted && Date.now() < previous.expiresAt) {
      onCapture?.(previous.expiresAt);
      return joinSource(previous, previous.pending, signal);
    }
    if (!refresh && previous.result && previous.result.isDataCurrent() && Date.now() < previous.result.expiresAt) {
      cache.entries.delete(key);
      cache.entries.set(key, previous);
      onCapture?.(previous.result.expiresAt);
      return previous.result;
    }
  }
  if (previous) dispose(cache, key, previous);
  while (cache.entries.size >= MAX_SOURCES) {
    const oldest = cache.entries.entries().next().value!;
    dispose(cache, oldest[0], oldest[1]);
  }
  const observation = new Map([[key, connection]]);
  registerCapabilityPaginationNotifications(observation, connection);
  const adapter = connection.adapter;
  const physicalAdapter = unwrapBackendSleepAdapter(adapter);
  const stamp = sourceStamp(observation, connection);
  const entry: RetainedSource = {
    controller: new AbortController(),
    waiters: 0,
    expiresAt: capabilitySourceExpiresAt(connection, Date.now()),
    connection,
    configuration,
    observation,
    isCurrent: () =>
      connections.get(key) === connection &&
      connection.adapter === adapter &&
      unwrapBackendSleepAdapter(adapter) === physicalAdapter &&
      isBackendDiscoverable(connection) &&
      stamp === sourceStamp(observation, connection),
  };
  cache.entries.set(key, entry);
  const inventoryId = nextInventory++;
  onCapture?.(entry.expiresAt);
  entry.pending = (async () => {
    let count = 0;
    let bytes = 0;
    const pages = await Promise.all(
      Object.entries(METHODS).flatMap(([kind, method]) => {
        if (
          !connection.capabilities?.[
            kind === 'resourceTemplates' ? 'resources' : (kind as 'tools' | 'resources' | 'prompts')
          ]
        )
          return [];
        return [
          (async (): Promise<CapturedSourcePages> => {
            const provider: CapturedSourcePages = {
              kind: kind as CapabilityKind,
              pages: new Map(),
              pageBytes: new Map(),
            };
            let cursor: string | undefined;
            const seen = new Set<string>();
            try {
              do {
                const result = await requestLegacyAdapter<Record<string, unknown>>(
                  adapter,
                  method,
                  cursor === undefined ? undefined : { cursor },
                  { timeoutMs: connection.requestTimeoutMs, signal: entry.controller.signal },
                );
                if (!Array.isArray(result[kind])) throw new Error(`Invalid ${kind} list result`);
                const items = result[kind] as unknown[];
                count += items.length;
                bytes += Buffer.byteLength(JSON.stringify(items));
                if (count > 100000 || bytes > MAX_BYTES) throw new Error('Capability snapshot capacity exceeded');
                if (result.nextCursor !== undefined && typeof result.nextCursor !== 'string')
                  throw new Error('Invalid capability continuation cursor');
                const nextCursor = result.nextCursor;
                if (nextCursor !== undefined) {
                  const cursorBytes = Buffer.byteLength(nextCursor);
                  bytes += cursorBytes;
                  if (cursorBytes > 64 * 1024 || bytes > MAX_BYTES)
                    throw new Error('Upstream cursor capacity exceeded');
                }
                provider.pages.set(cursor, { items, nextCursor });
                cursor = nextCursor;
                if (cursor !== undefined && (seen.has(cursor) || provider.pages.size >= 1000))
                  throw new Error('Upstream pagination did not terminate');
                if (cursor !== undefined) seen.add(cursor);
              } while (cursor !== undefined);
            } catch (error) {
              entry.controller.signal.throwIfAborted();
              if (
                provider.pages.size === 0 &&
                kind === 'resourceTemplates' &&
                error instanceof OneMcpProtocolError &&
                error.code === ErrorCode.MethodNotFound
              ) {
                provider.pages.set(undefined, { items: [] });
              } else {
                provider.error = error;
                const last = [...provider.pages.values()].at(-1);
                if (last) last.nextCursor = undefined;
              }
            }
            return provider;
          })(),
        ];
      }),
    );
    const contents = new Map(
      pages.map((provider) => [
        provider.kind,
        createHash('sha256')
          .update(JSON.stringify([...provider.pages]))
          .digest('hex'),
      ]),
    );
    let retainedBytes = 0;
    for (const provider of pages) {
      for (const [cursor, page] of provider.pages) {
        const cost = Buffer.byteLength(JSON.stringify(page.items)) + Buffer.byteLength(page.nextCursor ?? '');
        provider.pageBytes.set(cursor, cost);
        retainedBytes += cost;
      }
    }
    const result: CapturedCapabilitySource = {
      observe() {
        let observed = observedInventories.get(connection);
        if (!observed) {
          observed = {};
          observedInventories.set(connection, observed);
        }
        for (const provider of pages) {
          // Failure does not prove removal, but successful kinds still fence
          // older callers even when a sibling capability collection failed.
          if (provider.error) continue;
          const previous = observed[provider.kind];
          if (!previous || previous.id < inventoryId)
            observed[provider.kind] = { id: inventoryId, contents: contents.get(provider.kind)! };
        }
      },
      isDataCurrent: sourceDataFence(connection, inventoryId, contents),
      pages,
      bytes: retainedBytes,
      expiresAt: entry.expiresAt,
      isCurrent: entry.isCurrent,
    };
    if (cache.entries.get(key) === entry && entry.isCurrent() && !pages.some((page) => page.error)) {
      entry.result = result;
      // Bound retained raw inventories across every backend, rather than per backend only.
      let retainedBytes = [...cache.entries.values()].reduce((total, item) => total + (item.result?.bytes ?? 0), 0);
      for (const [name, retained] of cache.entries) {
        if (retainedBytes <= MAX_BYTES) break;
        retainedBytes -= retained.result?.bytes ?? 0;
        dispose(cache, name, retained);
      }
    }
    return result;
  })().finally(() => {
    entry.pending = undefined;
  });
  return joinSource(entry, entry.pending, signal);
}
