import { getProjectLifecycle, projectPaths } from '@src/application/projectLifecycle.js';
import { getConfiguredServerTargets } from '@src/config/configuredServerTargets.js';
import { registerCapabilityPaginationNotifications } from '@src/core/capabilities/capabilityPagination.js';
import {
  acquireRuntimeCapabilityCatalog,
  type RuntimeCapabilitySnapshot,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import {
  getProjectPreparationAuthorityIdentity,
  validateProjectPreparationAuthority,
} from '@src/core/context/projectPreparationAuthority.js';
import { getRequestSession, resolveCapabilityVisibility } from '@src/core/protocol/requestHandlerUtils.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import {
  BackendSleepAdapter,
  prepareBackendOperation,
  unwrapBackendSleepAdapter,
} from '@src/core/server/backendSleepAdapter.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import { releaseSubscriptionOwner, reserveSubscriptionOwner } from '@src/core/server/sessionAdmission.js';
import { ClientStatus, type InboundConnection, ServerStatus } from '@src/core/types/index.js';
import {
  PreparationConfigurationError,
  validatePreparationConfig,
} from '@src/domains/backend-preparation/integrationDefinitions.js';
import { getProjectBinding, withProjectBinding } from '@src/domains/project-selection/projectBindingScope.js';
import logger from '@src/logger/logger.js';
import { reportCatalogCoverageLoss } from '@src/sdk/contracts/catalogCoverageInvalidation.js';
import { toJsonValue } from '@src/sdk/contracts/index.js';
import {
  type LegacyOutboundConnection,
  type LegacyOutboundConnections,
  requestLegacyOutbound,
  setOutboundNotificationHandler,
} from '@src/sdk/legacy/client/runtime/legacyOutboundConnection.js';
import {
  applyModernCatalogCoverage,
  declinedCatalogChanges,
  ensureModernSubscriptionCoverage,
  type ModernSubscriptionFilter,
  type ModernSubscriptionHandle,
  openModernSubscription,
} from '@src/sdk/legacy/client/runtime/modernSubscriptions.js';
import { resolveResourceRoute } from '@src/sdk/legacy/shared/resourceTemplateRouting.js';
import { ResourceUpdatedNotificationSchema } from '@src/sdk/legacy/types.js';
import type { ContextData } from '@src/types/context.js';

import { z } from 'zod';

// Limits include setup reservations and in-flight delivery, not just buffered work.
const MAX_PROCESS_WATCHES = 1024;
const MAX_OWNER_WATCHES = 64;
const MAX_URI_BYTES = 8192;
const MAX_PENDING_UPDATES = 64;
const MAX_PENDING_BYTES = 1024 * 1024;
let watchCount = 0;
let setupCount = 0;
let pendingUpdates = 0;
let pendingBytes = 0;

interface Update {
  method: string;
  params?: Record<string, unknown>;
}
interface Watch {
  readonly owner: Owner;
  readonly uri: string;
  readonly abort: AbortController;
  modern?: ModernSubscriptionHandle;
  connection?: LegacyOutboundConnection;
  adapter?: LegacyOutboundConnection['adapter'];
  upstream?: UpstreamWatch;
  upstreamUri?: string;
  active: boolean;
  ready: Promise<void>;
  teardown?: Promise<void>;
  cleanupFailed?: boolean;
  authorize?: () => Promise<boolean>;
}
interface CatalogSource {
  owner: Owner;
  feed?: CatalogFeed;
  connection: LegacyOutboundConnection;
  adapter: LegacyOutboundConnection['adapter'];
  connectionKey: string;
  kind: 'tools' | 'resources' | 'prompts';
  preparationIdentity?: string;
}
interface Owner {
  releaseProjectSubscription?: () => void;
  readonly binding?: ReturnType<typeof getProjectBinding>;
  readonly bindingId?: string;
  readonly inbound: InboundConnection;
  readonly connections: LegacyOutboundConnections;
  readonly watches: Map<string, Watch>;
  readonly teardowns: Set<Watch>;
  readonly catalogs: Map<string, CatalogSource>;
  readonly catalogKinds: Set<'tools' | 'resources' | 'prompts'>;
  refreshCatalog?: () => Promise<void>;
  readonly abort: AbortController;
  closed: boolean;
  setups: number;
  pending: number;
  bytes: number;
  delivery: Promise<void>;
  monitor?: ReturnType<typeof setInterval>;
  checking: boolean;
  authorize?: () => Promise<boolean>;
  requiresAuthorization?: boolean;
}
interface UpstreamWatch {
  readonly connection: LegacyOutboundConnection;
  readonly registry: Map<string, UpstreamWatch>;
  readonly uri: string;
  readonly owners: Set<Watch>;
  operation: Promise<void>;
  subscribed: boolean;
  cleanupFailed: boolean;
}
interface CatalogFeed {
  sources: Set<CatalogSource>;
  restoring?: Set<CatalogSource['kind']>;
  generation: number;
  refreshRevision: number;
  attempts: number;
  retryAt?: number | 'exhausted';
  explicitRetry?: Promise<void>;
  opening?: AbortController;
  restoredAt?: number;
}
const CATALOG_RETRY_DELAYS = [1000, 2000, 4000, 8000];
const catalogFeeds = new WeakMap<object, CatalogFeed>();
const owners = new WeakMap<InboundConnection, Map<string, Owner>>();
const upstreamWatches = new WeakMap<LegacyOutboundConnection, Map<string, UpstreamWatch>>();
// Unconfirmed teardown retains process capacity even after its local owner is gone.
const upstreamReservations = new Set<UpstreamWatch>();
const installed = new WeakMap<LegacyOutboundConnection, LegacyOutboundConnection['adapter']>();

function releaseClosedUpstreamReservations(): void {
  for (const upstream of upstreamReservations) {
    if (upstream.connection.adapter.state !== 'stopped') continue;
    removeUpstreamRecord(upstream);
    upstream.subscribed = false;
    upstream.cleanupFailed = false;
  }
}

function removeUpstreamRecord(upstream: UpstreamWatch): void {
  upstreamReservations.delete(upstream);
  if (upstream.registry.get(upstream.uri) === upstream) upstream.registry.delete(upstream.uri);
}

function countUnconfirmedUpstreamWatches(): number {
  let count = 0;
  for (const upstream of upstreamReservations) {
    if (upstream.owners.size) continue;
    if (!upstream.subscribed) continue;
    count++;
  }
  return count;
}

async function acquireOwnerCatalog(
  owner: Owner,
  signal: AbortSignal = owner.abort.signal,
): Promise<RuntimeCapabilitySnapshot> {
  const visibility = ownerVisibility(owner, 'resources');
  return acquireRuntimeCapabilityCatalog(owner.connections, visibility, { signal });
}

function ownerVisibility(owner: Owner, kind: 'tools' | 'resources' | 'prompts') {
  const resolve = () => resolveCapabilityVisibility(owner.connections, owner.inbound, owner.bindingId, kind);
  return owner.binding ? withProjectBinding(owner.binding.bindingId, owner.binding.context, resolve) : resolve();
}

async function resolve(owner: Owner, uri: string, snapshot?: RuntimeCapabilitySnapshot, signal?: AbortSignal) {
  snapshot ??= await acquireOwnerCatalog(owner, signal);
  return resolveResourceRoute(snapshot, uri);
}

/** One recovery budget per physical backend, shared across request sessions. */
export function catalogFeed(connection: LegacyOutboundConnection): CatalogFeed {
  const adapter = unwrapBackendSleepAdapter(connection.adapter);
  let feed = catalogFeeds.get(adapter);
  if (!feed) {
    feed = { sources: new Set(), generation: 0, refreshRevision: 0, attempts: 0 };
    catalogFeeds.set(adapter, feed);
  }
  return feed;
}

function detachCatalog(source: CatalogSource): void {
  const feed = source.feed;
  if (!feed) return;
  feed.sources.delete(source);
  if (feed.sources.size) return;
  feed.opening?.abort();
  feed.opening = undefined;
  feed.explicitRetry = undefined;
  feed.retryAt = undefined;
  feed.restoring = undefined;
  feed.attempts = 0;
}

function attached(source: CatalogSource): boolean {
  if (source.owner.closed || source.connection.status !== ClientStatus.Connected) return false;
  if (source.owner.connections.get(source.connectionKey) !== source.connection) return false;
  if (source.connection.adapter !== source.adapter) return false;
  return !source.feed || catalogFeed(source.connection) === source.feed;
}

export function isCatalogKindRecovering(feed: CatalogFeed, kind: CatalogSource['kind']): boolean {
  return feed.retryAt !== undefined && (!feed.restoring || feed.restoring.has(kind));
}

export function scheduleCatalogRetry(feed: CatalogFeed): void {
  const delay = CATALOG_RETRY_DELAYS[feed.attempts];
  feed.retryAt = delay === undefined ? 'exhausted' : Date.now() + delay;
}

/** Share one client-initiated attempt without refilling the automatic retry budget. */
export function retryExhaustedCatalog(
  connection: LegacyOutboundConnection,
  kind: CatalogSource['kind'],
): Promise<void> | undefined {
  const feed = catalogFeed(connection);
  if (!isCatalogKindRecovering(feed, kind)) return;
  if (feed.explicitRetry) return feed.explicitRetry;
  if (feed.retryAt !== 'exhausted' || feed.opening) return;
  if (!supportsListChanged(connection, kind) && !declinedCatalogChanges(connection, kind)) return;
  const source = Array.from(feed.sources).find((entry) => hasCatalogInterest(entry));
  if (!source) return;
  const retry = recoverCatalog(source, feed).finally(() => {
    if (feed.explicitRetry === retry) feed.explicitRetry = undefined;
  });
  feed.explicitRetry = retry;
  return retry;
}

function loseCatalog(connection: LegacyOutboundConnection): void {
  const feed = catalogFeed(connection);
  feed.restoring = undefined;
  feed.generation++;
  // A stream closing immediately after acknowledgement must not reset the budget.
  if (feed.restoredAt !== undefined && Date.now() - feed.restoredAt >= 30_000) feed.attempts = 0;
  feed.restoredAt = undefined;
  scheduleCatalogRetry(feed);
  feed.opening?.abort();
  feed.opening = undefined;
  feed.explicitRetry = undefined;
  if (!feed.sources.size) feed.retryAt = undefined;
  for (const source of Array.from(feed.sources)) {
    if (!attached(source)) continue;
    if (source.owner.inbound.subscriptionListKinds !== undefined) terminate(source.owner);
  }
}

function canRefresh(source: CatalogSource): boolean {
  const { owner, feed } = source;
  return (
    !!feed?.sources.has(source) &&
    owner.inbound.status === ServerStatus.Connected &&
    isCatalogSourceCurrent(owner, source)
  );
}

// One grant check per owner. A slow grant must not hold up an authorized peer.
async function selectRefreshSource(sources: CatalogSource[], signal: AbortSignal): Promise<CatalogSource> {
  const selected = new AbortController();
  const waiting = AbortSignal.any([signal, selected.signal]);
  const grants = new Map<Owner, Promise<void>>();
  try {
    return await Promise.any(
      sources.map(async (source) => {
        const { owner } = source;
        if (!attached(source) || owner.inbound.status !== ServerStatus.Connected) throw new Error('Catalog owner left');
        const authorize = owner.authorize;
        if (owner.requiresAuthorization && !authorize) throw new Error('Catalog grant not bound');
        if (authorize) {
          let grant = grants.get(owner);
          if (!grant) {
            grant = deliverBounded(
              owner,
              async () => {
                if (!(await authorize())) throw new Error('Subscription authorization lost');
              },
              waiting,
            ).catch((error) => {
              if (!waiting.aborted) terminate(owner);
              throw error;
            });
            grants.set(owner, grant);
          }
          await grant;
        }
        if (!canRefresh(source)) throw new Error('Catalog subscription coverage changed');
        return source;
      }),
    );
  } finally {
    selected.abort();
  }
}

/** Capture changes missed during the gap once, without polling the other backends. */
async function refreshRecoveredCatalog(sources: CatalogSource[], signal: AbortSignal): Promise<void> {
  if (!sources.length) return;
  const source = await selectRefreshSource(sources, signal);
  signal.throwIfAborted();
  if (!canRefresh(source)) throw new Error('Catalog subscription coverage changed');
  const { owner, connectionKey, kind } = source;
  const visibility = ownerVisibility(owner, kind);
  const server = visibility.serverCandidates.get(connectionKey);
  if (server === undefined) throw new Error('Catalog subscription coverage changed');
  const refresh = () =>
    acquireRuntimeCapabilityCatalog(
      owner.connections,
      { ...visibility, serverCandidates: new Map([[connectionKey, server]]) },
      { signal },
    );
  const snapshot = owner.binding
    ? await withProjectBinding(owner.binding.bindingId, owner.binding.context, refresh)
    : await refresh();
  for (const entry of sources) {
    if (snapshot.hasFailedSources(entry.kind)) throw new Error('Incomplete catalog refresh');
    if (entry.kind === 'resources' && snapshot.hasFailedSources('resourceTemplates'))
      throw new Error('Incomplete resource template refresh');
  }
}

// A new setup can restore coverage for older clients without a retry from the monitor.
export function catchUpRestoredCatalog(connection: LegacyOutboundConnection, restored: CatalogSource['kind'][]): void {
  const feed = catalogFeed(connection);
  if (feed.opening || feed.retryAt !== undefined) return;
  const previous = Array.from(feed.sources).filter(
    (entry) =>
      entry.connection === connection &&
      entry.owner.inbound.subscriptionListKinds === undefined &&
      entry.owner.inbound.status === ServerStatus.Connected &&
      restored.includes(entry.kind) &&
      attached(entry),
  );
  if (!previous.length) return;
  feed.restoring = new Set(restored);
  reportCatalogCoverageLoss(connection.adapter);
  void recoverCatalog(previous[0], feed, previous);
}

async function recoverCatalog(source: CatalogSource, feed: CatalogFeed, restored?: CatalogSource[]): Promise<void> {
  const adapter = unwrapBackendSleepAdapter(source.adapter);
  const stopped = () => adapter.state === 'stopped' || adapter.state === 'stopping';
  if (stopped()) return;
  const opening = new AbortController();
  feed.opening = opening;
  try {
    let accepted: ModernSubscriptionFilter | undefined;
    const isAccepted = (entry: CatalogSource) => !accepted || accepted[`${entry.kind}ListChanged` as const] === true;
    let acknowledged = restored;
    if (feed.restoring) {
      // This stream is already live. Retry just the missing refresh, without
      // interrupting delivery for other lists or reopening the subscription.
      if (!acknowledged) {
        feed.attempts++;
        const kinds = feed.restoring;
        acknowledged = Array.from(feed.sources).filter((entry) => kinds.has(entry.kind) && attached(entry));
      }
      feed.retryAt = Date.now();
    } else {
      feed.attempts++;
      const filter = { toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true };
      accepted = await ensureModernSubscriptionCoverage(adapter, filter, opening.signal);
      if (feed.opening !== opening) return;
      const current = Array.from(feed.sources).filter(attached);
      if (stopped() || !current.length) {
        opening.abort();
        return;
      }
      for (const connection of new Set(current.map((entry) => entry.connection))) {
        applyModernCatalogCoverage(connection, connection.adapter, filter, accepted);
        reportCatalogCoverageLoss(connection.adapter);
      }
      acknowledged = current.filter(isAccepted);
    }
    const revision = feed.refreshRevision;
    await refreshRecoveredCatalog(acknowledged, opening.signal);
    if (feed.opening !== opening) return;
    if (stopped() || !Array.from(feed.sources).some(attached)) {
      opening.abort();
      return;
    }
    if (revision !== feed.refreshRevision) throw new Error('Catalog changed during refresh');
    const recipients = feed.restoring ? acknowledged : feed.sources;
    feed.retryAt = undefined;
    feed.restoring = undefined;
    feed.restoredAt = Date.now();
    if (!acknowledged.length) return;
    for (const entry of recipients) {
      if (entry.owner.inbound.status !== ServerStatus.Connected) continue;
      if (!attached(entry) || !isAccepted(entry)) continue;
      enqueueCatalogSource(entry, {
        method: `notifications/${entry.kind}/list_changed`,
        params: { server: entry.connection.name },
      });
    }
  } catch {
    if (feed.opening !== opening) return;
    opening.abort();
    if (!feed.restoring) reportCatalogCoverageLoss(source.adapter);
    scheduleCatalogRetry(feed);
  } finally {
    if (feed.opening === opening) feed.opening = undefined;
  }
}

export function setupOwnedResourceNotifications(connection: LegacyOutboundConnection): void {
  const adapter = unwrapBackendSleepAdapter(connection.adapter);
  if (installed.get(connection) === adapter) return;
  installed.set(connection, adapter);
  setOutboundNotificationHandler(connection, ResourceUpdatedNotificationSchema, (notification) => {
    if (unwrapBackendSleepAdapter(connection.adapter) === adapter) deliverOwnedResourceUpdate(connection, notification);
  });
  if (connection.adapter.protocol?.era === 'modern') {
    setOutboundNotificationHandler(
      connection,
      z.object({
        method: z.literal('notifications/1mcp/subscription_lost'),
        params: z.object({ uri: z.string().optional(), catalog: z.boolean().optional() }),
      }),
      (notification) => {
        if (unwrapBackendSleepAdapter(connection.adapter) !== adapter) return;
        if (notification.params?.catalog === true) {
          if (adapter !== connection.adapter) reportCatalogCoverageLoss(connection.adapter);
          loseCatalog(connection);
        }
        if (typeof notification.params?.uri === 'string') {
          loseOwnedResourceCoverage(connection, notification.params.uri);
        }
      },
    );
  }
}

function removeReservation(watch: Watch): void {
  if (!watch.active) return;
  watch.active = false;
  watchCount--;
  if (watch.owner.watches.get(watch.uri) === watch) watch.owner.watches.delete(watch.uri);
  if (!watch.owner.watches.size && !watch.owner.authorize && !watch.owner.catalogKinds.size) {
    clearInterval(watch.owner.monitor);
    watch.owner.monitor = undefined;
  }
}

async function detach(watch: Watch): Promise<void> {
  if (watch.teardown) return watch.teardown;
  watch.owner.teardowns.add(watch);
  removeReservation(watch);
  watch.abort.abort();
  watch.teardown = (async () => {
    try {
      await closeUpstreamWatch(watch);
      watch.owner.teardowns.delete(watch);
      releaseIdleProjectSubscription(watch.owner);
    } catch (error) {
      watch.cleanupFailed = true;
      monitorOwner(watch.owner);
      logger.warn('resourceSubscriptions.resource.subscription.cleanup.incomplete.0640deca', { error: error });
      throw error;
    }
  })();
  return watch.teardown;
}

async function closeUpstreamWatch(watch: Watch): Promise<void> {
  if (watch.modern) {
    await watch.modern.close();
    return;
  }
  const { connection, upstreamUri } = watch;
  if (!connection || upstreamUri === undefined) return;
  const upstream = watch.upstream;
  if (!upstream || !upstream.owners.delete(watch)) return;
  const operation = upstream.operation
    .catch(() => {})
    .then(async () => {
      if (upstream.owners.size) return;
      if (!upstream.subscribed) return;
      try {
        await requestLegacyOutbound(upstream.connection, 'resources/unsubscribe', { uri: upstreamUri });
        upstream.subscribed = false;
        upstream.cleanupFailed = false;
      } catch (error) {
        upstream.cleanupFailed = true;
        throw error;
      }
    });
  upstream.operation = operation;
  try {
    await operation;
  } finally {
    // A later attachment may have queued behind this unsubscribe.
    releaseUpstreamWatch(upstream, operation);
  }
}

function releaseUpstreamWatch(upstream: UpstreamWatch, operation: Promise<void>): void {
  if (upstream.owners.size) return;
  if (upstream.operation !== operation) return;
  if (upstream.subscribed) return;
  removeUpstreamRecord(upstream);
}

export async function cleanupOwnedResources(inbound: InboundConnection): Promise<void> {
  const all = owners.get(inbound);
  owners.delete(inbound);
  const results = await Promise.allSettled(Array.from(all?.values() ?? [], cleanupOwner));
  if (results.some((result) => result.status === 'rejected'))
    throw new Error('Resource subscription cleanup incomplete');
}

async function cleanupOwner(owner: Owner): Promise<void> {
  if (!owner || owner.closed) return;
  owner.closed = true;
  releaseSubscriptionOwner();
  owner.abort.abort();
  clearInterval(owner.monitor);
  owner.monitor = undefined;
  for (const source of owner.catalogs.values()) detachCatalog(source);
  owner.catalogs.clear();
  const results = await Promise.allSettled(Array.from(owner.watches.values(), detach));
  const failedWatches = results.filter((result) => result.status === 'rejected').length;
  if (owner.teardowns.size) monitorOwner(owner);
  if (failedWatches) {
    throw new Error('Resource subscription cleanup incomplete');
  }
  releaseIdleProjectSubscription(owner);
}

function terminate(owner: Owner): void {
  if (owner.closed) return;
  // Revoke ownership synchronously, without waiting for an upstream or a slow recipient.
  void cleanupOwnedResources(owner.inbound).catch(() => undefined);
  void (owner.inbound.adapter.closeWhenIdle?.() ?? owner.inbound.adapter.close()).catch(() => {});
}

/** Retained legacy URI watches are independent; a modern listen owns its complete acknowledged filter. */
function loseWatchCoverage(watch: Watch): void {
  if (!watch.active || watch.owner.closed) return;
  if (watch.owner.inbound.subscriptionListKinds !== undefined) {
    terminate(watch.owner);
    return;
  }
  void detach(watch).catch(() => undefined);
}

function getOwner(connections: LegacyOutboundConnections, inbound: InboundConnection): Owner {
  const bindingId = getRequestSession(inbound);
  let byBinding = owners.get(inbound);
  if (!byBinding) owners.set(inbound, (byBinding = new Map<string, Owner>()));
  let owner = byBinding.get(bindingId ?? '');
  if (!owner) {
    const existingOwner = byBinding.values().next().value as Owner | undefined;
    reserveSubscriptionOwner();
    owner = {
      inbound,
      bindingId,
      binding: getProjectBinding() ?? (bindingId ? { bindingId } : undefined),
      connections,
      watches: new Map(),
      teardowns: new Set(),
      catalogs: new Map(),
      catalogKinds: new Set(),
      abort: new AbortController(),
      closed: false,
      setups: 0,
      pending: 0,
      bytes: 0,
      delivery: Promise.resolve(),
      checking: false,
      requiresAuthorization: existingOwner?.requiresAuthorization,
      authorize: existingOwner?.authorize,
    };

    byBinding.set(bindingId ?? '', owner);
  }
  return owner;
}

function retainProjectSubscription(owner: Owner): void {
  owner.releaseProjectSubscription ??= getProjectLifecycle()?.block(
    projectPaths(owner.binding?.context ?? (owner.inbound.context as ContextData | undefined)),
    'subscription',
    owner.bindingId ?? 'legacy',
  );
}

function releaseIdleProjectSubscription(owner: Owner): void {
  if (owner.watches.size || owner.catalogs.size || owner.setups || owner.pending || owner.teardowns.size) return;
  owner.releaseProjectSubscription?.();
  owner.releaseProjectSubscription = undefined;
}

async function assertWatchCurrent(watch: Watch, snapshot?: RuntimeCapabilitySnapshot): Promise<void> {
  if (!watch.active || watch.owner.closed) return;
  if (watch.owner.inbound.status !== ServerStatus.Connected) throw new Error('Resource subscription disconnected');
  if (watch.authorize && !(await watch.authorize())) throw new Error('Resource subscription authorization lost');
  const route = await resolve(watch.owner, watch.uri, snapshot);
  if (!watch.active || watch.owner.closed) return;
  if (
    route.connection !== watch.connection ||
    route.connection.adapter !== watch.adapter ||
    route.upstreamIdentity !== watch.upstreamUri
  ) {
    throw new Error('Resource subscription coverage changed');
  }
}

function supportsListChanged(connection: LegacyOutboundConnection, kind: 'tools' | 'resources' | 'prompts'): boolean {
  const capability = connection.capabilities?.[kind];
  if (!capability || typeof capability !== 'object' || Array.isArray(capability)) return false;
  return capability.listChanged === true;
}

/** Runtime-generated preparation changes require a current verified binding and configured adapter. */
function preparationCatalogIdentity(connection: LegacyOutboundConnection, bindingId?: string): string | undefined {
  if (!bindingId) return undefined;
  const definition = getConfiguredServerTargets()[connection.name];
  let preparation;
  try {
    preparation = definition?.preparation ? validatePreparationConfig(definition.preparation) : undefined;
  } catch (error) {
    if (error instanceof PreparationConfigurationError) return undefined;
    throw error;
  }
  if (
    definition?.disabled ||
    preparation?.adapter !== 'configured-command' ||
    !preparation.integration ||
    !preparation.allowedActions.length
  )
    return undefined;
  const manager = ServerManager.current.getTemplateServerManager();
  const context = manager.getBindingContext?.(bindingId);
  const authority = manager.getBindingAuthority?.(bindingId);
  if (
    !context?.sessionId ||
    !authority ||
    !validateProjectPreparationAuthority(authority, { bindingId, context, ownerSessionId: context.sessionId })
  )
    return undefined;
  return JSON.stringify({
    definition,
    effectiveRevision: preparation.effectiveRevision,
    authority: getProjectPreparationAuthorityIdentity(authority, context),
  });
}

async function assertCatalogCurrent(owner: Owner): Promise<void> {
  if (owner.inbound.subscriptionListKinds === undefined) {
    await refreshOrdinaryCatalog(owner);
    return;
  }
  for (const source of owner.catalogs.values()) {
    if (!isCatalogSourceCurrent(owner, source)) throw new Error('Catalog subscription coverage changed');
  }
}

function isCatalogSourceCurrent(owner: Owner, source: CatalogSource, visibilityFor = ownerVisibility): boolean {
  if (!attached(source)) return false;
  const current = source.connection;
  if (source.preparationIdentity) {
    if (preparationCatalogIdentity(current, owner.bindingId) !== source.preparationIdentity) return false;
  } else if (!supportsListChanged(current, source.kind)) return false;
  const visibility = visibilityFor(owner, source.kind);
  return visibility.serverCandidates.has(source.connectionKey);
}

// Keep declined lists in the same bounded owner map. They can drive recovery
// after a loss, but isCatalogSourceCurrent still requires actual coverage.
function hasCatalogInterest(source: CatalogSource, visibilityFor = ownerVisibility): boolean {
  const { owner, connection, kind } = source;
  if (!source.feed || !declinedCatalogChanges(connection, kind))
    return isCatalogSourceCurrent(owner, source, visibilityFor);
  if (owner.inbound.subscriptionListKinds !== undefined || !attached(source)) return false;
  // Yield to the local preparation binding when it can still supply tool changes.
  if (kind === 'tools' && preparationCatalogIdentity(connection, owner.bindingId)) return false;
  return visibilityFor(owner, kind).serverCandidates.has(source.connectionKey);
}

/** Both passes scan the same owner synchronously. Never retain visibility for async rebinding or delivery. */
function scanOrdinaryCatalog(owner: Owner): boolean {
  const byKind = new Map<CatalogSource['kind'], ReturnType<typeof ownerVisibility>>();
  const visibilityFor: typeof ownerVisibility = (target, kind) => {
    if (target !== owner) return ownerVisibility(target, kind);
    const existing = byKind.get(kind);
    if (existing) return existing;
    const visibility = ownerVisibility(owner, kind);
    byKind.set(kind, visibility);
    return visibility;
  };
  let changed = false;
  for (const [key, source] of owner.catalogs) {
    if (hasCatalogInterest(source, visibilityFor)) continue;
    owner.catalogs.delete(key);
    detachCatalog(source);
    // Detaching a feed can synchronously run abort listeners.
    if (source.feed) byKind.clear();
    changed = true;
  }
  for (const [key, connection] of owner.connections) {
    if (connection.status !== ClientStatus.Connected) continue;
    for (const kind of owner.catalogKinds) {
      if (
        !supportsListChanged(connection, kind) &&
        !declinedCatalogChanges(connection, kind) &&
        !(kind === 'tools' && preparationCatalogIdentity(connection, owner.bindingId))
      )
        continue;
      const visibility = visibilityFor(owner, kind);
      if (!visibility.serverCandidates.has(key)) continue;
      if (!owner.catalogs.has(`${key}\0${kind}`)) changed = true;
    }
  }
  return changed;
}

/** Ordinary clients follow the current catalog; an explicit modern filter pins its sources. */
async function refreshOrdinaryCatalog(owner: Owner): Promise<void> {
  if (!scanOrdinaryCatalog(owner)) return;
  const bind = async () => {
    if (owner.refreshCatalog) await owner.refreshCatalog();
    for (const kind of owner.catalogKinds) bindOwnedCatalogConnections(owner.connections, owner.inbound, kind);
  };
  if (owner.binding) await withProjectBinding(owner.binding.bindingId, owner.binding.context, bind);
  else await bind();
}

/** Install generation-aware forwarding again after ordinary catalog ownership changes. */
export function bindOwnedCatalogRefresh(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  refresh: () => Promise<void>,
): void {
  if (inbound.requestOnly || inbound.subscriptionListKinds !== undefined) return;
  const owner = getOwner(connections, inbound);
  owner.refreshCatalog = refresh;
  for (const kind of ['tools', 'resources', 'prompts'] as const) owner.catalogKinds.add(kind);
  monitorOwner(owner);
}

function monitorOwner(owner: Owner): void {
  if (owner.monitor) return;
  owner.monitor = setInterval(() => {
    // Failed cleanup remains owned even after the inbound connection is gone.
    for (const watch of owner.teardowns) {
      if (!watch.cleanupFailed || watch.adapter?.state !== 'stopped') continue;
      owner.teardowns.delete(watch);
    }
    releaseClosedUpstreamReservations();
    releaseIdleProjectSubscription(owner);
    if (
      !owner.teardowns.size &&
      (owner.closed || (!owner.watches.size && !owner.authorize && !owner.catalogKinds.size))
    ) {
      clearInterval(owner.monitor);
      owner.monitor = undefined;
      return;
    }
    if (owner.closed || owner.checking) return;
    owner.checking = true;
    void deliverBounded(owner, async () => {
      if (owner.inbound.status === ServerStatus.Connecting) return;
      if (owner.inbound.status !== ServerStatus.Connected) throw new Error('Subscription owner disconnected');
      if (owner.requiresAuthorization && !owner.authorize) return;
      if (owner.authorize && !(await owner.authorize())) throw new Error('Subscription authorization lost');
      await assertCatalogCurrent(owner);
      if (owner.closed) return;
      for (const source of owner.catalogs.values()) {
        const feed = source.feed;
        if (typeof feed?.retryAt !== 'number' || feed.opening || Date.now() < feed.retryAt) continue;
        if (hasCatalogInterest(source)) void recoverCatalog(source, feed);
      }
      const watches = Array.from(owner.watches.values()).filter((watch) => watch.active && watch.connection);
      if (!watches.length) return;
      const snapshot = await acquireOwnerCatalog(owner);
      for (const watch of watches) {
        if (owner.closed) return;
        try {
          await assertWatchCurrent(watch, snapshot);
        } catch {
          loseWatchCoverage(watch);
        }
      }
    })
      .catch(() => terminate(owner))
      .finally(() => {
        owner.checking = false;
      });
  }, 1000);
  owner.monitor.unref();
}

async function deliverBounded(owner: Owner, delivery: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (owner.closed) return;
  const lifetime = signal ? AbortSignal.any([owner.abort.signal, signal]) : owner.abort.signal;
  lifetime.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('Subscription delivery stopped'));
    lifetime.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => reject(new Error('Subscription delivery deadline exceeded')), 30_000);
    timer.unref();
  });
  try {
    await Promise.race([delivery(), stopped]);
  } finally {
    clearTimeout(timer);
    lifetime.removeEventListener('abort', abort);
  }
}

function enqueue(owner: Owner, bytes: number, delivery: () => Promise<void>): void {
  if (owner.closed) return;
  if (owner.requiresAuthorization && !owner.authorize) return;
  if (
    owner.pending >= MAX_PENDING_UPDATES ||
    owner.bytes + bytes > MAX_PENDING_BYTES ||
    pendingUpdates >= 4096 ||
    pendingBytes + bytes > 16 * MAX_PENDING_BYTES
  ) {
    terminate(owner);
    return;
  }
  retainProjectSubscription(owner);
  owner.pending++;
  pendingUpdates++;
  pendingBytes += bytes;
  owner.bytes += bytes;
  owner.delivery = owner.delivery
    .then(async () => {
      if (owner.closed) return;
      await deliverBounded(owner, async () => {
        if (owner.inbound.status !== ServerStatus.Connected) throw new Error('Subscription owner disconnected');
        if (owner.authorize && !(await owner.authorize())) throw new Error('Subscription authorization lost');
        await assertCatalogCurrent(owner);
        if (owner.closed) return;
        if (owner.inbound.status !== ServerStatus.Connected) throw new Error('Subscription owner disconnected');
        // Authorization may await a provider while this binding or preparation grant is revoked.
        await assertCatalogCurrent(owner);
        await delivery();
      });
    })
    .catch(() => terminate(owner))
    .finally(() => {
      owner.pending--;
      pendingUpdates--;
      pendingBytes -= bytes;
      owner.bytes -= bytes;
      releaseIdleProjectSubscription(owner);
    });
}

/** Legacy inbound connections implicitly receive supported catalog changes; private modern bridges pin their filters. */
export function registerOwnedCatalogConnection(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  connection: LegacyOutboundConnection,
  kind: 'tools' | 'resources' | 'prompts',
): void {
  if (inbound.requestOnly) return;
  const selected = inbound.subscriptionListKinds;
  if (connection.status !== ClientStatus.Connected) return;
  if (selected && !selected.includes(kind)) return;
  const nativeChanges = supportsListChanged(connection, kind);
  const preparationIdentity =
    kind === 'tools' && !nativeChanges ? preparationCatalogIdentity(connection, getRequestSession(inbound)) : undefined;
  const declined = selected === undefined && declinedCatalogChanges(connection, kind);
  if (!nativeChanges && !preparationIdentity && !declined) return;
  const key = Array.from(connections).find(([, candidate]) => candidate === connection)?.[0];
  if (key === undefined) return;
  const visibility = resolveCapabilityVisibility(connections, inbound, getRequestSession(inbound), kind);
  if (!visibility.serverCandidates.has(key)) return;
  const feed =
    !preparationIdentity && connection.adapter.protocol?.era === 'modern' ? catalogFeed(connection) : undefined;
  if (selected !== undefined && feed && isCatalogKindRecovering(feed, kind))
    throw new Error('Catalog subscription coverage changed');
  const owner = getOwner(connections, inbound);
  owner.catalogKinds.add(kind);
  const coverageKey = `${key}\0${kind}`;
  const existing = owner.catalogs.get(coverageKey);
  if (existing) {
    if (existing.connection === connection && existing.adapter === connection.adapter && existing.feed === feed) return;
    if (selected !== undefined) {
      terminate(owner);
      return;
    }
    owner.catalogs.delete(coverageKey);
    detachCatalog(existing);
  }
  if (owner.catalogs.size >= 128) {
    terminate(owner);
    throw new Error('Catalog subscription source limit exceeded');
  }
  retainProjectSubscription(owner);
  const source: CatalogSource = {
    owner,
    feed,
    connection,
    adapter: connection.adapter,
    connectionKey: key,
    kind,
    ...(preparationIdentity ? { preparationIdentity } : {}),
  };
  owner.catalogs.set(coverageKey, source);
  feed?.sources.add(source);
  registerCapabilityPaginationNotifications(
    connections,
    connection,
    inbound,
    async (notification) => {
      enqueueOwnedCatalogNotification(
        connections,
        inbound,
        connection,
        {
          method: notification.method,
          params: { ...notification.params, server: connection.name },
        },
        notification.origin,
      );
    },
    // A native-only initial forwarder cannot tag synthetic changes for this source.
    preparationIdentity ? undefined : { preserveExisting: true },
  );
  setupOwnedResourceNotifications(connection);
  monitorOwner(owner);
}

export function bindOwnedCatalogConnections(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  kind: 'tools' | 'resources' | 'prompts',
): void {
  for (const connection of connections.values()) registerOwnedCatalogConnection(connections, inbound, connection, kind);
}

/** HTTP sessions cannot send unsolicited data before their initializing request binds its grant. */
export function requireOwnedNotificationAuthorization(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
): void {
  getOwner(connections, inbound).requiresAuthorization = true;
}

/** Bind the admitted request grant before allowing unsolicited catalog delivery. */
export function bindOwnedNotificationAuthorization(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  authorize: () => Promise<boolean>,
): void {
  if (inbound.requestOnly) return;
  const owner = getOwner(connections, inbound);
  owner.authorize ??= authorize;
  monitorOwner(owner);
}

/** Only the exact source/kind whose coverage belongs to this owner may enqueue a catalog event. */
export function enqueueOwnedCatalogNotification(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  connection: LegacyOutboundConnection,
  notification: Update,
  origin?: 'runtime-preparation',
): void {
  const kind = notification.method.split('/')[1];
  for (const owner of owners.get(inbound)?.values() ?? []) {
    if (owner.closed) continue;
    const covered = Array.from(owner.catalogs.values()).find(
      (source) =>
        source.connection === connection &&
        source.adapter === connection.adapter &&
        source.kind === kind &&
        (!source.preparationIdentity || origin === 'runtime-preparation'),
    );
    if (covered) enqueueCatalogSource(covered, notification);
  }
}

function enqueueCatalogSource(source: CatalogSource, notification: Update): void {
  const { owner, feed } = source;
  if (feed && !supportsListChanged(source.connection, source.kind)) return;
  if (feed && isCatalogKindRecovering(feed, source.kind)) {
    // Invalidate the snapshot, not queued events for lists that stayed live.
    if (feed.opening) feed.refreshRevision++;
    return;
  }
  const generation = feed?.generation;
  enqueueOwnerNotification(owner, notification, () => {
    if (feed?.generation !== generation) return false;
    if (owner.catalogs.get(`${source.connectionKey}\0${source.kind}`) !== source) return false;
    return isCatalogSourceCurrent(owner, source);
  });
}

/** Catalog invalidation remains synchronous upstream; recipient delivery never blocks its peers. */
export function enqueueOwnedNotification(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  notification: Update,
  isCurrent?: () => boolean,
): void {
  if (!allowsOwnedNotification(inbound, notification)) return;
  const owner = getOwner(connections, inbound);
  enqueueOwnerNotification(owner, notification, isCurrent);
}

function allowsOwnedNotification(inbound: InboundConnection, notification: Update): boolean {
  if (inbound.requestOnly) return false;
  const kinds = {
    'notifications/tools/list_changed': 'tools',
    'notifications/resources/list_changed': 'resources',
    'notifications/prompts/list_changed': 'prompts',
  } as const;
  const kind = kinds[notification.method as keyof typeof kinds];
  if (kind && !AgentConfigManager.getInstance().get('features').clientNotifications) return false;
  if (kind && inbound.subscriptionListKinds && !inbound.subscriptionListKinds.includes(kind)) return false;
  return true;
}

function enqueueOwnerNotification(owner: Owner, notification: Update, isCurrent?: () => boolean): void {
  if (!allowsOwnedNotification(owner.inbound, notification)) return;
  const encoded = JSON.stringify(notification);
  const snapshot = structuredClone(notification);
  enqueue(owner, Buffer.byteLength(encoded), async () => {
    if (isCurrent && !isCurrent()) return;
    await owner.inbound.adapter.notify({ method: snapshot.method, params: toJsonValue(snapshot.params ?? {}) });
  });
}

export async function subscribeOwnedResource(
  connections: LegacyOutboundConnections,
  inbound: InboundConnection,
  uri: string,
  signal?: AbortSignal,
  authorize?: () => Promise<boolean>,
): Promise<void> {
  if (signal?.aborted) throw new Error('Resource subscription cancelled');
  const owner = getOwner(connections, inbound);
  if (owner.closed) throw new Error('Resource subscription owner is closed');
  if (authorize) owner.authorize ??= authorize;
  // Recheck ownership after each await: another request or the monitor may retire
  // the observed watch. The fresh reservation below is made without an await.
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = owner.watches.get(uri);
    if (!existing) break;
    await existing.ready;
    if (owner.closed) throw new Error('Resource subscription owner is closed');
    if (owner.watches.get(uri) !== existing || !existing.active) continue;
    try {
      await assertWatchCurrent(existing);
      if (owner.watches.get(uri) !== existing || !existing.active) continue;
      return;
    } catch (error) {
      if (owner.inbound.subscriptionListKinds !== undefined) {
        terminate(owner);
        throw error;
      }
      if (owner.inbound.status !== ServerStatus.Connected) {
        terminate(owner);
        throw error;
      }
      if (existing.authorize && !(await existing.authorize())) {
        terminate(owner);
        throw error;
      }
      await detach(existing).catch(() => undefined);
    }
  }
  if (owner.closed) throw new Error('Resource subscription owner is closed');
  if (owner.watches.has(uri)) throw new Error('Resource subscription coverage changed during setup');
  if (Buffer.byteLength(uri) > MAX_URI_BYTES) throw new Error('Resource subscription URI exceeds limit');
  releaseClosedUpstreamReservations();
  if (
    owner.watches.size >= MAX_OWNER_WATCHES ||
    owner.setups >= MAX_OWNER_WATCHES ||
    watchCount + countUnconfirmedUpstreamWatches() >= MAX_PROCESS_WATCHES ||
    setupCount >= MAX_PROCESS_WATCHES
  ) {
    throw new Error('Resource subscription admission limit exceeded');
  }
  getProjectLifecycle()?.assertAdmission(
    projectPaths(owner.binding?.context ?? (inbound.context as ContextData | undefined)),
  );
  retainProjectSubscription(owner);
  const watch: Watch = { owner, uri, abort: new AbortController(), active: true, ready: Promise.resolve(), authorize };
  owner.watches.set(uri, watch);
  watchCount++;
  setupCount++;
  owner.setups++;
  const cancel = () => {
    void detach(watch).catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const setupSignal = AbortSignal.any([owner.abort.signal, watch.abort.signal]);
  watch.ready = (async () => {
    let releaseWake: (() => void) | undefined;
    try {
      if (authorize && !(await authorize())) throw new Error('Resource subscription authorization lost');
      const route = await resolve(owner, uri, undefined, setupSignal);
      releaseWake = await prepareBackendOperation(route.connection.adapter, setupSignal);
      const assertWakeRouteCurrent = async () => {
        if (!(route.connection.adapter instanceof BackendSleepAdapter)) return;
        if (authorize && !(await authorize())) throw new Error('Resource subscription authorization lost');
        const current = await resolve(owner, uri, undefined, setupSignal);
        if (
          current.connection !== route.connection ||
          current.upstreamIdentity !== route.upstreamIdentity ||
          current.entry.route.kind !== route.entry.route.kind ||
          JSON.stringify(current.entry.sourceObject) !== JSON.stringify(route.entry.sourceObject)
        )
          throw new Error('Resource subscription contract changed after wake');
      };
      await assertWakeRouteCurrent();
      if (!watch.active || owner.closed) throw new Error('Resource subscription cancelled');
      watch.connection = route.connection;
      watch.adapter = route.connection.adapter;
      watch.upstreamUri = route.upstreamIdentity;
      setupOwnedResourceNotifications(route.connection);
      if (route.connection.adapter.protocol?.era === 'modern') {
        const handle = await openModernSubscription(
          route.connection.adapter,
          { resourceSubscriptions: [route.upstreamIdentity] },
          (notification) => deliverWatch(watch, notification),
          () => loseWatchCoverage(watch),
          AbortSignal.any([owner.abort.signal, watch.abort.signal]),
        );
        watch.modern = handle;
        if (!handle.honoredFilter.resourceSubscriptions?.includes(route.upstreamIdentity)) {
          await handle.close();
          throw new Error('Upstream did not accept resource subscription');
        }
        if (!watch.active || owner.closed) throw new Error('Resource subscription cancelled');
        await assertWatchCurrent(watch);
        monitorOwner(owner);
        return;
      }

      let watches = upstreamWatches.get(route.connection);
      if (!watches) {
        watches = new Map();
        upstreamWatches.set(route.connection, watches);
      }
      let upstream = watches.get(route.upstreamIdentity);
      if (!upstream || upstream.connection.adapter !== watch.adapter) {
        releaseClosedUpstreamReservations();
        if (upstreamReservations.size >= MAX_PROCESS_WATCHES) throw new Error('Upstream watch capacity exceeded');
        upstream = {
          connection: { ...route.connection, adapter: watch.adapter },
          registry: watches,
          uri: route.upstreamIdentity,
          owners: new Set(),
          operation: Promise.resolve(),
          subscribed: false,
          cleanupFailed: false,
        };
        upstreamReservations.add(upstream);
        watches.set(route.upstreamIdentity, upstream);
      }
      watch.upstream = upstream;
      upstream.owners.add(watch);
      const selected = upstream;
      const operation = upstream.operation
        .catch(() => {})
        .then(async () => {
          if (!watch.active) return;
          if (selected.subscribed && !selected.cleanupFailed) return;
          await assertWakeRouteCurrent();
          if (!watch.active || owner.closed) throw new Error('Resource subscription cancelled');
          await requestLegacyOutbound(selected.connection, 'resources/subscribe', { uri: route.upstreamIdentity });
          selected.subscribed = true;
          selected.cleanupFailed = false;
        });
      upstream.operation = operation;
      await operation;
      if (!watch.active || owner.closed) throw new Error('Resource subscription cancelled');
      await assertWatchCurrent(watch);
      monitorOwner(owner);
    } catch (error) {
      await detach(watch).catch(() => {});
      throw error;
    } finally {
      releaseWake?.();
      signal?.removeEventListener('abort', cancel);
      setupCount--;
      owner.setups--;
      releaseIdleProjectSubscription(owner);
    }
  })();
  return watch.ready;
}

export async function unsubscribeOwnedResource(inbound: InboundConnection, uri: string): Promise<void> {
  const watch = owners
    .get(inbound)
    ?.get(getRequestSession(inbound) ?? '')
    ?.watches.get(uri);
  if (watch) await detach(watch);
}

/** One upstream callback fans out without awaiting any recipient's delivery queue. */
export function deliverOwnedResourceUpdate(connection: LegacyOutboundConnection, notification: Update): void {
  const uri = notification.params?.uri;
  if (typeof uri !== 'string') return;
  const upstream = upstreamWatches.get(connection)?.get(uri);
  if (!upstream) return;
  for (const watch of upstream.owners) deliverWatch(watch, notification);
}

function deliverWatch(watch: Watch, notification: Update): void {
  if (
    !watch.active ||
    notification.method !== 'notifications/resources/updated' ||
    notification.params?.uri !== watch.upstreamUri
  )
    return;
  const encoded = JSON.stringify(notification);
  const snapshot = structuredClone(notification);
  enqueue(watch.owner, Buffer.byteLength(encoded), async () => {
    await watch.ready;
    if (!watch.active || watch.owner.closed) return;
    try {
      await assertWatchCurrent(watch);
    } catch {
      loseWatchCoverage(watch);
      return;
    }
    if (!watch.active || watch.owner.closed) return;
    const params = { ...snapshot.params, uri: watch.uri, server: watch.connection?.name };
    const meta = snapshot.params?._meta;
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      Object.assign(params, {
        _meta: Object.fromEntries(
          Object.entries(meta).filter(([key]) => key !== 'io.modelcontextprotocol/subscriptionId'),
        ),
      });
    }
    await watch.owner.inbound.adapter.notify({
      method: snapshot.method,
      params: toJsonValue(params),
    });
  });
}

/** Coverage loss is terminal; streams are never silently reattached or replayed. */
export function loseOwnedResourceCoverage(connection: LegacyOutboundConnection, uri?: string): void {
  const watches = upstreamWatches.get(connection);
  if (!watches) return;
  for (const [upstreamUri, upstream] of watches) {
    if (uri !== undefined && upstreamUri !== uri) continue;
    for (const watch of Array.from(upstream.owners)) loseWatchCoverage(watch);
  }
}
