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
}
export interface CapturedCapabilitySource {
  pages: CapturedSourcePages[];
  expiresAt: number;
  bytes: number;
  isCurrent(): boolean;
  isDataCurrent(): boolean;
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

/** Share only complete backend inventories, never request visibility or access decisions. */
export async function acquireCapabilitySource(
  connections: OutboundConnections,
  key: string,
  connection: OutboundConnection,
  configuration: string,
  refresh = false,
  signal?: AbortSignal,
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
    if (!refresh && previous.pending && !previous.controller.signal.aborted)
      return joinSource(previous, previous.pending, signal);
    if (!refresh && previous.result && Date.now() < previous.result.expiresAt) {
      cache.entries.delete(key);
      cache.entries.set(key, previous);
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
  // Age is measured from the beginning of collection and never extended by a hit.
  const collectedAt = Date.now();
  const inventoryId = nextInventory++;
  const maxAge = AgentConfigManager.getInstance().get('catalogMaxAgeMs');
  const reliable =
    !hasLostCatalogCoverage(physicalAdapter) &&
    ['tools', 'resources', 'prompts'].every((kind) => {
      const capability = connection.capabilities?.[kind as 'tools' | 'resources' | 'prompts'];
      if (!capability) return true;
      if (typeof capability !== 'object' || Array.isArray(capability) || capability.listChanged !== true) return false;
      if (physicalAdapter.protocol?.era !== 'modern') return true;
      return hasConfirmedCatalogCoverage(physicalAdapter, kind as 'tools' | 'resources' | 'prompts');
    });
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
            const provider: CapturedSourcePages = { kind: kind as CapabilityKind, pages: new Map() };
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
    const retainedBytes = pages.reduce(
      (total, provider) =>
        total +
        [...provider.pages.values()].reduce(
          (bytes, page) =>
            bytes + Buffer.byteLength(JSON.stringify(page.items)) + Buffer.byteLength(page.nextCursor ?? ''),
          0,
        ),
      0,
    );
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
      isDataCurrent: () =>
        pages.every((provider) => {
          const observed = observedInventories.get(connection)?.[provider.kind];
          return !observed || observed.id <= inventoryId || observed.contents === contents.get(provider.kind);
        }),
      pages,
      bytes: retainedBytes,
      expiresAt: reliable ? Infinity : collectedAt + maxAge,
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
