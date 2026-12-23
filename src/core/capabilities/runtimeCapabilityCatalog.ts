import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { unwrapBackendSleepAdapter } from '@src/core/server/backendSleepAdapter.js';
import { isSourceToolDisabled } from '@src/core/server/disabledTools.js';
import { parseTemplateConnectionKey } from '@src/core/server/templateIdentity.js';
import { applySourceToolDescription } from '@src/core/server/toolDescriptionOverrides.js';
import { isBackendDiscoverable } from '@src/core/types/client.js';
import { type MCPServerParams, type OutboundConnection, type OutboundConnections } from '@src/core/types/index.js';
import { reuseAdmittedToolSchemas } from '@src/core/validation/admittedToolSchemas.js';
import { SchemaBoundaryError } from '@src/core/validation/schemaBoundary.js';
import {
  prepareToolValidation,
  projectToolSchemas,
  type ToolSchemaContracts,
} from '@src/core/validation/toolSchemaBoundary.js';
import { projectToolArguments } from '@src/domains/project-selection/projectPolicy.js';
import { observeProductRuntimeConfiguration } from '@src/productTelemetry/index.js';
import { getCatalogCoverageRevision, hasLostCatalogCoverage } from '@src/sdk/contracts/catalogCoverageInvalidation.js';
import { ErrorCode, type Tool } from '@src/sdk/contracts/index.js';
import { MCPError } from '@src/utils/core/errorTypes.js';

import {
  CapabilityCursorCapacityError,
  type CapabilityPage,
  type CapabilityPageProvider,
  type CapabilityPaginationResult,
  type CapabilityResponseBudget,
  compareCodePoints,
  createCapabilityPartialMeta,
  getCapabilityPaginationGeneration,
  getCapabilityProviderGeneration,
  getCapabilitySourceGeneration,
  registerCapabilityPaginationNotifications,
  unregisterCapabilityPaginationConnections,
  walkCapabilityPages,
} from './capabilityPagination.js';
import {
  type CapabilityVisibility,
  isResourceRouteOwnerActive,
  type ResourceRouteOwner,
} from './capabilityVisibility.js';
import {
  buildCatalogGeneration,
  type CapabilityKind,
  type CapabilitySource,
  type CatalogEntry,
  type CatalogGeneration,
} from './catalogGeneration.js';
import {
  clearConfiguredToolSnapshot,
  publishCompleteConfiguredToolTargetSnapshots,
  publishConfiguredToolSnapshot,
} from './configuredToolSnapshot.js';
import {
  acquireCapabilitySource,
  capabilitySourceExpiresAt,
  releaseCapabilitySources,
  waitForCatalogWork,
} from './runtimeCapabilitySources.js';

/** Only backend replacement is eligible for the aggregate's single collection retry. */
export class RuntimeCatalogBackendChangedError extends Error {
  constructor() {
    super('Capability catalog backend changed; retry the request');
    this.name = 'RuntimeCatalogBackendChangedError';
  }
}

/** The owning session's catalog scope was torn down while it was still being enumerated. */
export class RuntimeCatalogScopeEvictedError extends Error {
  constructor() {
    super('Capability catalog scope was evicted; the request session is closed');
    this.name = 'RuntimeCatalogScopeEvictedError';
  }
}

const METHODS: Record<CapabilityKind, string> = {
  tools: 'tools/list',
  prompts: 'prompts/list',
  resources: 'resources/list',
  resourceTemplates: 'resources/templates/list',
};

export interface RuntimeCatalogOptions {
  signal?: AbortSignal;
  /** Invocation may reuse a complete inventory; fresh first-page discovery is the default. */
  reuse?: boolean;
  /** Force a fresh backend inventory; existing pagination walks retain their snapshot. */
  refresh?: boolean;
  serverConfigs?: Record<string, MCPServerParams>;
  internalTools?: readonly unknown[];
  internalResources?: readonly unknown[];
  internalPrompts?: readonly unknown[];
  internalResourceTemplates?: readonly unknown[];
  unprefixedTools?: readonly Tool[];
  continuation?: {
    kind: CapabilityKind;
    cursor: string;
    enablePagination: boolean;
    pageSize?: number;
    internalOnly?: boolean;
    filterSelection?: unknown;
  };
}

interface SourcePages {
  kind: CapabilityKind;
  key: string;
  server: string;
  pages: Map<string | undefined, CapabilityPage<unknown>>;
  error?: unknown;
}

export interface PreparedToolCall {
  (result: unknown): Promise<void>;
  assertCurrent(): void;
  readonly targetArguments: unknown;
}

export interface RuntimeCapabilitySnapshot {
  readonly generation: CatalogGeneration;
  /** Bind request authority while sharing captured data and admitted contracts. */
  forVisibility(visibility: CapabilityVisibility | undefined): RuntimeCapabilitySnapshot;
  /** Synchronous completeness facts from this captured observation, independent of pagination walks. */
  readonly capabilityMeta?: Partial<Record<CapabilityKind, Record<string, unknown>>>;
  prepareToolCall(identity: string, args: unknown, signal?: AbortSignal): Promise<PreparedToolCall>;
  /** The same admitted schema projection used by tools/list, with its captured source fence. */
  getToolDefinition(identity: string): { tool: Record<string, unknown>; assertCurrent(): void } | undefined;
  readonly connections: ReadonlyMap<string, OutboundConnection>;
  isCurrent(): boolean;
  /** Scope and selected-provider currency, independent of sibling backends. */
  isProviderCurrent(connectionKey: string, kind: CapabilityKind): boolean;
  /** Whether a captured backend failed to enumerate this kind, leaving the snapshot partial. */
  hasFailedSources(kind: CapabilityKind): boolean;
  /** Issue an owner- or session-scoped, backend-bound route for a resource absent from discovery. */
  projectUnlistedResource(connectionKey: string, upstreamIdentity: string): string;
  resolve(
    kind: CapabilityKind,
    publicIdentity: string,
  ): { entry: CatalogEntry; connection?: OutboundConnection } | undefined;
  list<T>(
    kind: CapabilityKind,
    options: {
      cursor?: string;
      enablePagination: boolean;
      pageSize?: number;
      filterSelection?: unknown;
      internalOnly?: boolean;
      visibility?: CapabilityVisibility;
      serverConfigs?: Record<string, MCPServerParams>;
      /** Set when the page becomes a client response; see {@link CapabilityResponseBudget}. */
      responseBudget?: CapabilityResponseBudget<T>;
    },
  ): Promise<CapabilityPaginationResult<T>>;
}

interface RuntimeResourceRoute {
  entry: CatalogEntry;
  connection: OutboundConnection;
  adapter: OutboundConnection['adapter'];
  sessionId?: string;
  owner?: ResourceRouteOwner;
  expiresAt: number;
  resourcesEpoch: string;
  templatesEpoch: string;
}

interface RuntimeScope {
  sessionId?: string;
  latestStarted: number;
  lastAccess: number;
  snapshot?: RuntimeCapabilitySnapshot;
  reusableUntil?: number;
  reusable?: () => boolean;
  pending?: Promise<RuntimeCapabilitySnapshot>;
  controller?: AbortController;
  controllers: Set<AbortController>;
  observedTools?: { started: number; fingerprints: ReadonlyMap<string, string | null> };
  admissionOutcomes: Map<string, { started: number; connectionKey: string; error?: SchemaBoundaryError }>;
  paginationConnections: OutboundConnections;
  resourceSources: Map<string, OutboundConnections>;
  resourceRoutes: Map<string, RuntimeResourceRoute>;
}

interface RuntimeState {
  nextId: number;
  scopes: Map<string, RuntimeScope>;
  lookups: Map<string, { inputs: unknown; scope: string }>;
}
const catalogWorkOwners = new WeakMap<
  Promise<RuntimeCapabilitySnapshot>,
  { controller: AbortController; waiters: number; settled: boolean; joinUntil: number }
>();
const states = new WeakMap<OutboundConnections, RuntimeState>();
const issuedResourceEntries = new WeakSet<CatalogEntry>();

/** Provenance alone grants no authority: each read must also assert its current owner and route. */
export function isIssuedRuntimeResourceEntry(entry: CatalogEntry): boolean {
  return issuedResourceEntries.has(entry);
}

let activeAcquisitions = 0;
const MAX_ACTIVE_ACQUISITIONS = 256;
export const RUNTIME_CATALOG_SCOPE_TTL_MS = 15 * 60 * 1000;
export const MAX_RUNTIME_CATALOG_SCOPES = 256;

function resourceRouteIsCurrent(scope: RuntimeScope, route: RuntimeResourceRoute): boolean {
  if (Date.now() >= route.expiresAt) return false;
  if (route.owner && !isResourceRouteOwnerActive(route.owner)) return false;
  const source = scope.resourceSources.get(route.entry.route.connectionKey);
  return (
    !!source &&
    getCapabilityPaginationGeneration(source, 'resources') === route.resourcesEpoch &&
    getCapabilityPaginationGeneration(source, 'resourceTemplates') === route.templatesEpoch
  );
}

function pruneResourceRoutes(scope: RuntimeScope, connections: OutboundConnections): void {
  const retainedSources = new Set<string>();
  for (const [identity, route] of scope.resourceRoutes) {
    const key = route.entry.route.connectionKey;
    if (
      !resourceRouteIsCurrent(scope, route) ||
      connections.get(key) !== route.connection ||
      route.connection.adapter !== route.adapter ||
      !isBackendDiscoverable(route.connection)
    ) {
      scope.resourceRoutes.delete(identity);
    } else retainedSources.add(key);
  }
  for (const [key, source] of scope.resourceSources) {
    if (retainedSources.has(key)) continue;
    unregisterCapabilityPaginationConnections(source);
    scope.resourceSources.delete(key);
  }
}

function releaseResourceRoutes(scope: RuntimeScope): void {
  scope.resourceRoutes.clear();
  for (const source of scope.resourceSources.values()) unregisterCapabilityPaginationConnections(source);
  scope.resourceSources.clear();
}

function resourceRouteOwnedBy(route: RuntimeResourceRoute, visibility: CapabilityVisibility | undefined): boolean {
  if (visibility?.resourceOwner) return route.owner === visibility.resourceOwner;
  return route.owner === undefined && route.sessionId === visibility?.sessionId;
}

/** Reclaim revoked listener owners without changing legacy session or cursor ownership. */
export function pruneRuntimeResourceRoutes(connections: OutboundConnections): void {
  for (const scope of states.get(connections)?.scopes.values() ?? []) pruneResourceRoutes(scope, connections);
}

/** Release all visibility variants and in-flight publications owned by a disconnected session. */
export function evictRuntimeCapabilityCatalogSession(connections: OutboundConnections, sessionId: string): void {
  const state = states.get(connections);
  if (!state) return;
  for (const [key, scope] of state.scopes) {
    for (const [identity, route] of scope.resourceRoutes) {
      if (!route.owner && route.sessionId === sessionId) scope.resourceRoutes.delete(identity);
    }
    pruneResourceRoutes(scope, connections);
    if (scope.sessionId !== sessionId) continue;
    state.scopes.delete(key);
    for (const controller of scope.controllers) controller.abort(new RuntimeCatalogScopeEvictedError());
    unregisterCapabilityPaginationConnections(scope.paginationConnections);
    scope.paginationConnections.clear();
    releaseResourceRoutes(scope);
  }
  if (!state.scopes.size) {
    state.lookups.clear();
    releaseCapabilitySources(connections);
  }
}

/** Acquire all route and projection facts before dispatching any capability operation. */
export async function acquireRuntimeCapabilityCatalog(
  connections: OutboundConnections,
  visibility?: CapabilityVisibility,
  options: RuntimeCatalogOptions = {},
): Promise<RuntimeCapabilitySnapshot> {
  if (activeAcquisitions >= MAX_ACTIVE_ACQUISITIONS) {
    throw new CapabilityCursorCapacityError();
  }
  activeAcquisitions++;
  try {
    return await collectRuntimeCapabilityCatalog(connections, visibility, options);
  } finally {
    activeAcquisitions--;
  }
}

async function collectRuntimeCapabilityCatalog(
  connections: OutboundConnections,
  visibility: CapabilityVisibility | undefined,
  options: RuntimeCatalogOptions,
): Promise<RuntimeCapabilitySnapshot> {
  let state = states.get(connections);
  if (!state) {
    state = { nextId: 1, scopes: new Map(), lookups: new Map() };
    states.set(connections, state);
  }
  for (const [key, retained] of state.scopes) {
    pruneResourceRoutes(retained, connections);
    if (Date.now() - retained.lastAccess < RUNTIME_CATALOG_SCOPE_TTL_MS) continue;
    state.scopes.delete(key);
    for (const controller of retained.controllers) controller.abort(new RuntimeCatalogScopeEvictedError());
    unregisterCapabilityPaginationConnections(retained.paginationConnections);
    retained.paginationConnections.clear();
    releaseResourceRoutes(retained);
  }
  const captured = new Map(
    Array.from(connections).filter(
      ([key, connection]) => isBackendDiscoverable(connection) && (!visibility || visibility.serverCandidates.has(key)),
    ),
  );
  const capturedAdapters = new Map(Array.from(captured, ([key, connection]) => [key, connection.adapter]));
  const physicalAdapters = new Map(
    Array.from(captured, ([key, connection]) => [key, unwrapBackendSleepAdapter(connection.adapter)]),
  );
  const { continuation, signal: callerSignal, refresh: explicitRefresh, reuse, ...catalogOptions } = options;
  const refresh = explicitRefresh || !reuse;
  callerSignal?.throwIfAborted();
  const scopeSessionId = visibility?.projectContext
    ? visibility.sessionId
    : isSessionIndependent(visibility)
      ? undefined
      : visibility?.sessionId;
  const scopeInputs = [
    Array.from(captured.keys()).sort(),
    scopeSessionId,
    visibility?.filterSelection,
    visibility?.projectContext?.projectSet,
    visibility?.projectContext?.project.path,
    catalogOptions,
    visibility ? Array.from(visibility.serverCandidates).sort(([a], [b]) => compareCodePoints(a, b)) : null,
  ];
  const lookupKey = JSON.stringify([
    scopeInputs[0],
    scopeSessionId,
    options.internalTools?.length,
    options.unprefixedTools?.length,
  ]);
  const previousLookup = state.lookups.get(lookupKey);
  let scope: string;
  if (previousLookup && isDeepStrictEqual(previousLookup.inputs, scopeInputs)) {
    scope = previousLookup.scope;
  } else {
    scope = createHash('sha256')
      .update(
        JSON.stringify(scopeInputs, (_key, value: unknown) =>
          value !== null && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareCodePoints(left, right)))
            : value,
        ),
      )
      .digest('hex');
    if (state.lookups.size >= MAX_RUNTIME_CATALOG_SCOPES) state.lookups.delete(state.lookups.keys().next().value!);
    state.lookups.set(lookupKey, { inputs: structuredClone(scopeInputs), scope });
  }
  if (continuation) {
    const scopedPrevious = state.scopes.get(scope)?.snapshot;
    const previous =
      scopedPrevious ??
      Array.from(state.scopes.values())
        .reverse()
        .find((item) => item.snapshot)?.snapshot;
    if (previous) {
      await previous.list(continuation.kind, { ...continuation, visibility, serverConfigs: options.serverConfigs });
      if (!scopedPrevious)
        throw new MCPError('Invalid capability pagination cursor', ErrorCode.InvalidParams, {
          reason: 'stale_generation',
        });
      return previous;
    }
    await walkCapabilityPages({
      connections,
      providers: [],
      kind: continuation.kind,
      cursor: continuation.cursor,
      enablePagination: continuation.enablePagination,
      filterSelection: visibility?.filterSelection,
    });
    throw new Error('Capability cursor has no captured generation');
  }
  const started = state.nextId++;
  let currentScope = state.scopes.get(scope);
  if (!currentScope) {
    if (state.scopes.size >= MAX_RUNTIME_CATALOG_SCOPES) throw new CapabilityCursorCapacityError();
    currentScope = {
      sessionId: scopeSessionId,
      latestStarted: started,
      lastAccess: Date.now(),
      paginationConnections: new Map(captured),
      resourceRoutes: new Map(),
      resourceSources: new Map(),
      admissionOutcomes: new Map(),
      controllers: new Set(),
    };
    state.scopes.set(scope, currentScope);
  }
  if (
    !refresh &&
    currentScope.snapshot &&
    currentScope.reusable?.() &&
    Date.now() < (currentScope.reusableUntil ?? 0)
  ) {
    currentScope.lastAccess = Date.now();
    return currentScope.snapshot.forVisibility(visibility);
  }
  const join = async (pending: Promise<RuntimeCapabilitySnapshot>) => {
    const ownership = catalogWorkOwners.get(pending)!;
    ownership.waiters++;
    let released = false;
    const leave = () => {
      if (released) return;
      released = true;
      ownership.waiters--;
      if (!ownership.waiters && !ownership.settled)
        ownership.controller.abort(new Error('Capability catalog acquisition canceled'));
    };
    callerSignal?.addEventListener('abort', leave, { once: true });
    if (callerSignal?.aborted) leave();
    try {
      const snapshot = await waitForCatalogWork(pending, callerSignal);
      callerSignal?.throwIfAborted();
      if (reuse && !snapshot.isCurrent()) throw new RuntimeCatalogBackendChangedError();
      return snapshot.forVisibility(visibility);
    } finally {
      callerSignal?.removeEventListener('abort', leave);
      leave();
      if (!ownership.waiters && !ownership.settled) await pending.catch(() => undefined);
    }
  };
  if (
    !refresh &&
    currentScope.pending &&
    !currentScope.controller?.signal.aborted &&
    Date.now() < (catalogWorkOwners.get(currentScope.pending)?.joinUntil ?? 0)
  )
    return join(currentScope.pending);
  let joinUntil = Infinity;
  const acquisitionStartedAt = Date.now();
  for (const connection of captured.values())
    joinUntil = Math.min(joinUntil, capabilitySourceExpiresAt(connection, acquisitionStartedAt));
  const controller = new AbortController();
  currentScope.controller = controller;
  currentScope.controllers.add(controller);
  const signal = controller.signal;
  options = { ...options, serverConfigs: structuredClone(options.serverConfigs ?? {}) };
  const ownership = { controller, waiters: 0, settled: false, joinUntil };
  const build = async (): Promise<RuntimeCapabilitySnapshot> => {
    currentScope.latestStarted = started;
    currentScope.lastAccess = Date.now();
    const scopedState = currentScope;
    const observedConnections = scopedState.paginationConnections;
    for (const [identity, route] of scopedState.resourceRoutes) {
      if (
        captured.get(route.entry.route.connectionKey) !== route.connection ||
        route.connection.adapter !== route.adapter
      )
        scopedState.resourceRoutes.delete(identity);
    }
    const observeConnections = () => {
      observedConnections.clear();
      for (const key of captured.keys()) {
        const connection = connections.get(key);
        if (connection) {
          observedConnections.set(key, connection);
          registerCapabilityPaginationNotifications(observedConnections, connection);
        }
      }
    };
    observeConnections();
    const observationStamp = () =>
      JSON.stringify([
        getCapabilitySourceGeneration(observedConnections),
        Array.from(captured, ([key, connection]) => [
          key,
          connection.capabilities,
          connection.tags,
          // Coverage revisions are local to one physical adapter. A supervised
          // wake checks for changed lists before dispatching the retained call.
          getCatalogCoverageRevision(physicalAdapters.get(key)!),
        ]),
      ]);
    const capturedStamp = observationStamp();
    const filterSelection = structuredClone(visibility?.filterSelection);
    const isScopeCurrent = () => state.scopes.get(scope) === scopedState;
    const isBackendCurrent = () =>
      Array.from(captured).every(
        ([key, connection]) =>
          connections.get(key) === connection &&
          connection.adapter === capturedAdapters.get(key) &&
          isBackendDiscoverable(connection),
      );
    const isObservationCurrent = () => {
      if (capturedStamp !== observationStamp()) return false;
      for (const [key, connection] of captured) {
        const current = unwrapBackendSleepAdapter(connection.adapter);
        if (current !== physicalAdapters.get(key) && hasLostCatalogCoverage(current)) return false;
      }
      return true;
    };
    const providerEpochs = new Map<string, ReadonlyMap<CapabilityKind, number>>();
    const providerMetadata = new Map<string, string>();
    const providerStamp = (key: string, connection: OutboundConnection) =>
      JSON.stringify([
        connection.capabilities,
        connection.tags,
        getCatalogCoverageRevision(physicalAdapters.get(key)!),
      ]);
    for (const [key, connection] of captured) {
      providerEpochs.set(
        key,
        new Map(
          (Object.keys(METHODS) as CapabilityKind[]).map((kind) => [
            kind,
            getCapabilityProviderGeneration(connection, kind),
          ]),
        ),
      );
      providerMetadata.set(key, providerStamp(key, connection));
    }
    const sourceFences = new Map<string, (kind?: CapabilityKind) => boolean>();
    const isProviderRouteCurrent = (key: string, kind: CapabilityKind) => {
      if (!isScopeCurrent()) return false;
      const connection = captured.get(key);
      if (
        !connection ||
        connections.get(key) !== connection ||
        connection.adapter !== capturedAdapters.get(key) ||
        !isBackendDiscoverable(connection) ||
        providerMetadata.get(key) !== providerStamp(key, connection)
      )
        return false;
      const current = unwrapBackendSleepAdapter(connection.adapter);
      if (current !== physicalAdapters.get(key) && hasLostCatalogCoverage(current)) return false;
      const kinds = kind === 'resources' ? (['resources', 'resourceTemplates'] as const) : [kind];
      return kinds.every(
        (collection) =>
          providerEpochs.get(key)?.get(collection) === getCapabilityProviderGeneration(connection, collection),
      );
    };
    const isProviderCurrent = (key: string, kind: CapabilityKind) =>
      isProviderRouteCurrent(key, kind) &&
      (sourceFences.get(key)?.(kind) ?? true) &&
      (kind !== 'resources' || (sourceFences.get(key)?.('resourceTemplates') ?? true));
    const isCurrent = () =>
      isScopeCurrent() &&
      isBackendCurrent() &&
      isObservationCurrent() &&
      Array.from(sourceFences.values()).every((current) => current());
    const assertCurrent = () => {
      // A torn-down session must stay torn down; only backend replacement is retryable.
      if (!isScopeCurrent()) throw new RuntimeCatalogScopeEvictedError();
      if (!isBackendCurrent() || !isObservationCurrent()) throw new RuntimeCatalogBackendChangedError();
    };
    const sources: CapabilitySource[] = [];
    const sourcePages: SourcePages[] = [];
    let capturedItems = 0;
    let capturedBytes = 0;
    let reusableUntil = Infinity;
    const pendingSources = [...captured];
    const collectedProviders = new Set<string>();
    const budgetController = new AbortController();
    const collectionSignal = AbortSignal.any([signal, budgetController.signal]);
    const capacityError = new Error('Capability snapshot capacity exceeded');
    let budgetExceeded = false;
    let sourceIndex = 0;
    await Promise.all(
      Array.from({ length: Math.min(32, pendingSources.length) }, async () => {
        while (!budgetExceeded && sourceIndex < pendingSources.length) {
          const [key, connection] = pendingSources[sourceIndex++];
          const server = visibility?.serverCandidates.get(key) ?? connection.name ?? key;
          let source: Awaited<ReturnType<typeof acquireCapabilitySource>>;
          try {
            source = await waitForCatalogWork(
              acquireCapabilitySource(
                connections,
                key,
                connection,
                JSON.stringify(options.serverConfigs?.[server] ?? null),
                refresh,
                collectionSignal,
                (expiresAt) => {
                  ownership.joinUntil = Math.min(ownership.joinUntil, expiresAt);
                },
              ),
              collectionSignal,
            );
          } catch (error) {
            signal.throwIfAborted();
            if (budgetExceeded) return;
            throw error;
          }
          signal.throwIfAborted();
          if (budgetExceeded) return;
          source.observe();
          sourceFences.set(key, source.isDataCurrent);
          reusableUntil = Math.min(reusableUntil, source.expiresAt);
          for (const raw of source.pages) {
            const provider: SourcePages = { kind: raw.kind, error: raw.error, key, server, pages: new Map() };
            sourcePages.push(provider);
            collectedProviders.add(JSON.stringify([key, raw.kind]));
            for (const [cursor, page] of raw.pages) {
              const bytes = raw.pageBytes.get(cursor)!;
              if (capturedItems + page.items.length > 100000 || capturedBytes + bytes > 32 * 1024 * 1024) {
                provider.error = capacityError;
                const last = [...provider.pages.values()].at(-1);
                if (last) last.nextCursor = undefined;
                budgetExceeded = true;
                // Stop only this build's waits; a source shared by another scope
                // keeps its own remaining callers. Retained healthy pages survive.
                budgetController.abort(capacityError);
                break;
              }
              capturedItems += page.items.length;
              capturedBytes += bytes;
              provider.pages.set(cursor, { ...page });
              for (const object of page.items)
                sources.push({ kind: provider.kind, server, connectionKey: key, object });
            }
            if (budgetExceeded) break;
          }
        }
      }),
    );
    if (budgetExceeded) {
      for (const [key, connection] of captured) {
        const server = visibility?.serverCandidates.get(key) ?? connection.name ?? key;
        for (const kind of Object.keys(METHODS) as CapabilityKind[]) {
          if (!connection.capabilities?.[kind === 'resourceTemplates' ? 'resources' : kind]) continue;
          if (collectedProviders.has(JSON.stringify([key, kind]))) continue;
          sourcePages.push({ kind, key, server, pages: new Map(), error: capacityError });
        }
      }
    }

    signal?.throwIfAborted();
    for (const kind of Object.keys(METHODS) as CapabilityKind[]) {
      let items: readonly unknown[] | undefined;
      switch (kind) {
        case 'tools':
          items = options.internalTools;
          break;
        case 'resources':
          items = options.internalResources;
          break;
        case 'prompts':
          items = options.internalPrompts;
          break;
        default:
          items = options.internalResourceTemplates;
      }
      if (!items?.length) continue;
      const key = `\0app.1mcp/${kind}`;
      sourcePages.push({ kind, key, server: '1mcp', pages: new Map([[undefined, { items: [...items] }]]) });
      for (const object of items)
        sources.push({ kind, server: '1mcp', connectionKey: key, origin: 'internal', object });
    }
    if (options.unprefixedTools?.length) {
      const key = '\0app.1mcp/meta-tools';
      sourcePages.push({
        kind: 'tools',
        key,
        server: '1mcp',
        pages: new Map([[undefined, { items: [...options.unprefixedTools] }]]),
      });
      for (const object of options.unprefixedTools)
        sources.push({
          kind: 'tools',
          server: '1mcp',
          connectionKey: key,
          origin: 'internal',
          object,
          publicIdentity: object.name,
        });
    }

    const disconnected = new Set<string>();
    for (const [key, connection] of captured) {
      if (connections.get(key) !== connection || connection.adapter !== capturedAdapters.get(key)) {
        // Eviction wins the race: a torn-down session must not be revived by the caller's retry.
        if (!isScopeCurrent()) throw new RuntimeCatalogScopeEvictedError();
        throw new RuntimeCatalogBackendChangedError();
      }
      if (!isBackendDiscoverable(connection)) {
        disconnected.add(key);
        captured.delete(key);
        clearConfiguredToolSnapshot(connection);
      }
    }
    for (let index = sources.length - 1; index >= 0; index -= 1) {
      if (disconnected.has(sources[index].connectionKey)) sources.splice(index, 1);
    }
    for (let index = sourcePages.length - 1; index >= 0; index -= 1) {
      if (disconnected.has(sourcePages[index].key)) sourcePages.splice(index, 1);
    }
    assertCurrent();
    sources.sort(
      (left, right) => left.kind.localeCompare(right.kind) || left.connectionKey.localeCompare(right.connectionKey),
    );
    sourcePages.sort((left, right) => left.key.localeCompare(right.key) || left.kind.localeCompare(right.kind));
    const sourceFingerprints = new Map<string, string | null>();
    for (const source of sources) {
      if (source.kind !== 'tools') continue;
      const key = JSON.stringify([source.connectionKey, (source.object as { name?: unknown } | null)?.name]);
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify(source, (_key, value: unknown) =>
            value !== null && typeof value === 'object' && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => compareCodePoints(left, right)))
              : value,
          ),
        )
        .digest('hex');
      // A collision is not a usable source contract, even before admission finishes.
      sourceFingerprints.set(key, sourceFingerprints.has(key) ? null : fingerprint);
    }
    if (!scopedState.observedTools || started > scopedState.observedTools.started) {
      scopedState.observedTools = { started, fingerprints: sourceFingerprints };
      for (const [routeKey, outcome] of scopedState.admissionOutcomes) {
        if (sourceFingerprints.has(routeKey)) continue;
        const provider = sourcePages.find((page) => page.kind === 'tools' && page.key === outcome.connectionKey);
        // Failed listing does not prove a previously observed tool was removed.
        if (provider?.error) continue;
        scopedState.admissionOutcomes.delete(routeKey);
      }
    }
    const recordAdmission = (routeKey: string, connectionKey: string, error?: SchemaBoundaryError) => {
      if (!scopedState.observedTools?.fingerprints.has(routeKey)) return;
      const previous = scopedState.admissionOutcomes.get(routeKey);
      if (previous && previous.started > started) return;
      if (!previous && scopedState.admissionOutcomes.size >= 100000) throw new CapabilityCursorCapacityError();
      scopedState.admissionOutcomes.set(routeKey, { started, connectionKey, error });
      if (!error) return;
      const connection = captured.get(connectionKey);
      if (connection && isProviderCurrent(connectionKey, 'tools')) publishConfiguredToolSnapshot(connection, [], false);
    };
    const schemaContracts = new Map<string, ToolSchemaContracts>();
    const admissionTimeouts: string[] = [];
    for (let index = 0; index < sources.length;) {
      const source = sources[index];
      if (source.kind !== 'tools') {
        index++;
        continue;
      }
      const object = source.object as Record<string, unknown>;
      const routeKey = JSON.stringify([source.connectionKey, object?.name]);
      try {
        schemaContracts.set(
          routeKey,
          await reuseAdmittedToolSchemas(
            object,
            {
              routeKey,
              generation: String(started),
              sourceRevision: captured.get(source.connectionKey)?.adapter.protocolRevision,
              signal,
            },
            captured.get(source.connectionKey)?.adapter ?? scopedState,
          ),
        );
        signal?.throwIfAborted();
        recordAdmission(routeKey, source.connectionKey);
        index++;
      } catch (error) {
        signal?.throwIfAborted();
        recordAdmission(
          routeKey,
          source.connectionKey,
          error instanceof SchemaBoundaryError ? error : new SchemaBoundaryError('schema_invalid'),
        );
        if (!(error instanceof SchemaBoundaryError)) throw error;
        if (source.origin === 'internal') throw error;
        if (error.phase !== 'admission') throw error;
        if (error.code === 'schema_evaluation_unavailable') throw error;
        if (error.code === 'schema_evaluation_timeout') {
          admissionTimeouts.push(source.connectionKey);
        } else if (error.retryable) {
          throw error;
        }
        sources.splice(index, 1);
      }
    }
    assertCurrent();
    signal?.throwIfAborted();
    const generation = buildCatalogGeneration(started, sources, { allowTemplateInstances: visibility === undefined });
    const keys = new Set(captured.keys());
    for (const source of sources) if (source.origin === 'internal') keys.add(source.connectionKey);
    const accepted = new Map<string, CatalogEntry>();
    for (const entry of generation.entries) {
      accepted.set(JSON.stringify([entry.route.kind, entry.route.connectionKey, entry.route.upstreamIdentity]), entry);
    }
    const projectedTools = new Map<string, Record<string, unknown>>();
    const publicItems = (kind: CapabilityKind, key: string, items: unknown[]): unknown[] =>
      items.flatMap<unknown>((item) => {
        if (!item || typeof item !== 'object') return [];
        const raw = item as Record<string, unknown>;
        const identity = getCapabilityIdentity(kind, raw);
        const entry = accepted.get(JSON.stringify([kind, key, identity]));
        if (!entry) return [];
        if (kind === 'tools') {
          if (isSourceToolDisabled(options.serverConfigs ?? {}, entry.route.server, entry.route.upstreamIdentity))
            return [];
          const effective = applySourceToolDescription(
            entry.sourceObject as unknown as Tool,
            options.serverConfigs?.[entry.route.server],
            entry.route.server,
          );
          const projected = Object.freeze({
            ...projectToolSchemas(
              entry.publicObject as Record<string, unknown>,
              schemaContracts.get(JSON.stringify([key, entry.route.upstreamIdentity]))!,
            ),
            ...(effective.description === undefined ? {} : { description: effective.description }),
          });
          projectedTools.set(JSON.stringify([key, entry.route.upstreamIdentity]), projected);
          return [projected];
        }
        return [entry.publicObject];
      });
    for (const provider of sourcePages)
      for (const [cursor, page] of provider.pages) {
        provider.pages.set(cursor, { ...page, items: publicItems(provider.kind, provider.key, page.items) });
      }
    const entriesJson = JSON.stringify([
      generation.entries,
      admissionTimeouts,
      sourcePages.map((provider) => ({
        kind: provider.kind,
        key: provider.key,
        failed: !!provider.error,
        pages: [...provider.pages].map(([cursor, page]) => [cursor, page.nextCursor, page.items.length]),
      })),
    ]);
    let lastConfigsJson: string | undefined;
    let lastSignature: string;
    const signature = (serverConfigs: Record<string, MCPServerParams> | undefined) => {
      const configsJson = JSON.stringify(serverConfigs ?? null);
      if (configsJson !== lastConfigsJson) {
        lastSignature = createHash('sha256').update(`[${entriesJson},${configsJson}]`).digest('hex');
        lastConfigsJson = configsJson;
      }
      return lastSignature;
    };
    const capabilityMeta: Partial<Record<CapabilityKind, Record<string, unknown>>> = {};
    for (const kind of Object.keys(METHODS) as CapabilityKind[]) {
      const meta = createCapabilityPartialMeta(
        String(generation.id),
        sourcePages.filter((provider) => provider.kind === kind && provider.error).map((provider) => provider.key),
        kind === 'tools' ? admissionTimeouts : [],
      );
      if (meta) capabilityMeta[kind] = meta;
    }
    const bindSnapshot = (visibility: CapabilityVisibility | undefined): RuntimeCapabilitySnapshot => {
      const snapshot: RuntimeCapabilitySnapshot = Object.freeze({
        generation,
        forVisibility(requestVisibility: CapabilityVisibility | undefined) {
          return requestVisibility === visibility ? snapshot : bindSnapshot(requestVisibility);
        },
        ...(Object.keys(capabilityMeta).length > 0 ? { capabilityMeta: Object.freeze(capabilityMeta) } : {}),
        getToolDefinition(identity: string) {
          const resolved = snapshot.resolve('tools', identity);
          if (!resolved) return undefined;
          const routeKey = JSON.stringify([resolved.entry.route.connectionKey, resolved.entry.route.upstreamIdentity]);
          const contract = schemaContracts.get(routeKey);
          if (!contract) throw new SchemaBoundaryError('schema_invalid');
          const assertContractCurrent = () => {
            if (!resolved.connection) assertCurrent();
            if (!isScopeCurrent()) throw new RuntimeCatalogScopeEvictedError();
            if (resolved.connection && !isProviderRouteCurrent(resolved.entry.route.connectionKey, 'tools'))
              throw new RuntimeCatalogBackendChangedError();
            // Admission outcomes invalidate routes even when a newer pending read suppresses publication.
            const failure = scopedState.admissionOutcomes.get(routeKey)?.error;
            if (failure) throw new SchemaBoundaryError(failure.code, failure.retryable, failure.phase);
            // A known changed/removed source invalidates just this route, including an
            // admission that fails. Starting an otherwise identical read does not.
            if (scopedState.observedTools?.fingerprints.get(routeKey) !== sourceFingerprints.get(routeKey))
              throw new SchemaBoundaryError('schema_invalid');
            if (sourceFences.get(resolved.entry.route.connectionKey)?.('tools') === false)
              throw new SchemaBoundaryError('schema_invalid');
            const latestSnapshot = scopedState.snapshot;
            // A newer pending read can suppress this acquisition's publication. Its
            // previous published inventory may still be empty or hold an older schema.
            // Current observations and admission failures above still fence every read.
            if (latestSnapshot && latestSnapshot.generation.id >= started) {
              const latest = latestSnapshot.generation.resolve('tools', identity);
              if (
                !latest ||
                latestSnapshot.connections.get(latest.route.connectionKey) !== resolved.connection ||
                !isDeepStrictEqual(latest.route, resolved.entry.route) ||
                !isDeepStrictEqual(latest.sourceObject, resolved.entry.sourceObject)
              )
                throw new SchemaBoundaryError('schema_invalid');
            }
          };
          assertContractCurrent();
          return Object.freeze({
            tool: projectedTools.get(routeKey)!,
            assertCurrent: assertContractCurrent,
          });
        },
        async prepareToolCall(identity: string, args: unknown, signal?: AbortSignal) {
          const definition = snapshot.getToolDefinition(identity);
          if (!definition) throw new SchemaBoundaryError('schema_invalid');
          const resolved = snapshot.resolve('tools', identity)!;
          const targetArgs = projectToolArguments(
            options.serverConfigs?.[resolved.entry.route.server],
            visibility?.projectContext,
            args,
          );
          const routeKey = JSON.stringify([resolved.entry.route.connectionKey, resolved.entry.route.upstreamIdentity]);
          const contract = schemaContracts.get(routeKey)!;
          const validateOutput = await prepareToolValidation(contract, targetArgs, {
            routeKey,
            generation: String(started),
            signal,
          });
          definition.assertCurrent();
          return Object.freeze(
            Object.assign(validateOutput, { assertCurrent: definition.assertCurrent, targetArguments: targetArgs }),
          );
        },
        connections: readonlyConnections(captured),
        isCurrent,
        isProviderCurrent,
        hasFailedSources(kind: CapabilityKind) {
          return sourcePages.some((provider) => provider.kind === kind && provider.error !== undefined);
        },
        projectUnlistedResource(connectionKey: string, upstreamIdentity: string) {
          assertCurrent();
          if (visibility?.resourceOwner && !isResourceRouteOwnerActive(visibility.resourceOwner))
            throw new Error('Resource route owner is unavailable');
          pruneResourceRoutes(scopedState, connections);
          const connection = captured.get(connectionKey);
          if (!connection) throw new Error('Unknown resource backend');
          for (const [identity, route] of scopedState.resourceRoutes) {
            if (
              resourceRouteOwnedBy(route, visibility) &&
              route.entry.route.connectionKey === connectionKey &&
              route.entry.route.upstreamIdentity === upstreamIdentity
            )
              return identity;
          }
          if (scopedState.resourceRoutes.size >= 1000) throw new Error('Resource route capacity exceeded');
          let source = scopedState.resourceSources.get(connectionKey);
          if (!source) {
            source = new Map([[connectionKey, connection]]);
            scopedState.resourceSources.set(connectionKey, source);
            registerCapabilityPaginationNotifications(source, connection);
          }
          // Generated resource identities use a scheme extension; retained legacy identities contain the MCP separator.
          const identity = `urn:1mcp:resource:${randomUUID()}`;
          const server = visibility?.serverCandidates.get(connectionKey) ?? connection.name ?? connectionKey;
          const entry: CatalogEntry = Object.freeze({
            route: Object.freeze({
              kind: 'resources',
              origin: 'external',
              server,
              connectionKey,
              upstreamIdentity,
              publicIdentity: identity,
            }),
            sourceObject: Object.freeze({ name: upstreamIdentity, uri: upstreamIdentity }),
            publicObject: Object.freeze({ name: upstreamIdentity, uri: identity }),
          });
          issuedResourceEntries.add(entry);
          scopedState.resourceRoutes.set(identity, {
            entry,
            connection,
            adapter: connection.adapter,
            ...(visibility?.resourceOwner ? { owner: visibility.resourceOwner } : { sessionId: visibility?.sessionId }),
            expiresAt: Date.now() + RUNTIME_CATALOG_SCOPE_TTL_MS,
            resourcesEpoch: getCapabilityPaginationGeneration(source, 'resources'),
            templatesEpoch: getCapabilityPaginationGeneration(source, 'resourceTemplates'),
          });
          return identity;
        },
        resolve(kind: CapabilityKind, identity: string) {
          const retainedRoute = kind === 'resources' ? scopedState.resourceRoutes.get(identity) : undefined;
          if (retainedRoute && !resourceRouteIsCurrent(scopedState, retainedRoute)) return undefined;
          assertCurrent();
          const routed = kind === 'resources' ? scopedState.resourceRoutes.get(identity) : undefined;
          const issued =
            routed && resourceRouteOwnedBy(routed, visibility) && resourceRouteIsCurrent(scopedState, routed)
              ? routed
              : undefined;
          const entry =
            generation.resolve(kind, identity, keys) ??
            (issued &&
            captured.get(issued.entry.route.connectionKey) === issued.connection &&
            capturedAdapters.get(issued.entry.route.connectionKey) === issued.adapter
              ? issued.entry
              : undefined);
          if (
            !entry ||
            (kind === 'tools' &&
              isSourceToolDisabled(options.serverConfigs ?? {}, entry.route.server, entry.route.upstreamIdentity))
          )
            return undefined;
          return { entry, connection: captured.get(entry.route.connectionKey) };
        },
        async list<T>(
          kind: CapabilityKind,
          listOptions: {
            cursor?: string;
            enablePagination: boolean;
            pageSize?: number;
            filterSelection?: unknown;
            internalOnly?: boolean;
            visibility?: CapabilityVisibility;
            serverConfigs?: Record<string, MCPServerParams>;
            responseBudget?: CapabilityResponseBudget<T>;
          },
        ) {
          if (state.scopes.get(scope) !== scopedState) {
            throw new MCPError('Invalid capability pagination cursor', ErrorCode.InvalidParams, {
              reason: 'stale_generation',
            });
          }
          scopedState.lastAccess = Date.now();
          if (listOptions.cursor === undefined) assertCurrent();
          observeConnections();
          const currentVisibility = listOptions.visibility ?? visibility;
          const selectedProviders = sourcePages.filter(
            (provider) => provider.kind === kind && (!listOptions.internalOnly || !captured.has(provider.key)),
          );
          const identity = (item: unknown): string => {
            const value = item as Record<string, unknown>;
            return String(getCapabilityIdentity(kind, value));
          };
          const sorted = selectedProviders
            .flatMap((provider) => [...provider.pages.values()].flatMap((page) => page.items))
            .sort((left, right) => compareCodePoints(identity(left), identity(right)));
          const pageSize = listOptions.pageSize;
          if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 5000)) {
            throw new MCPError('Invalid capability page size', ErrorCode.InvalidParams);
          }
          let providers: CapabilityPageProvider<T>[];
          if (pageSize !== undefined) {
            providers = selectedProviders
              .filter((provider) => provider.error)
              .map((provider) => ({
                id: provider.key,
                name: '',
                async list(): Promise<CapabilityPage<T>> {
                  throw provider.error;
                },
              }));
            if (sorted.length > 0 || providers.length === 0) {
              providers.push({
                id: '\0app.1mcp/snapshot-pages',
                name: 'page',
                async list(cursor?: string): Promise<CapabilityPage<T>> {
                  const offset = cursor === undefined ? 0 : Number(cursor);
                  if (!Number.isSafeInteger(offset) || offset < 0 || offset > sorted.length) {
                    throw new MCPError('Invalid capability page position', ErrorCode.InvalidParams);
                  }
                  return {
                    items: sorted.slice(offset, offset + pageSize) as T[],
                    nextCursor: offset + pageSize < sorted.length ? String(offset + pageSize) : undefined,
                  };
                },
              });
            }
          } else if (listOptions.internalOnly) {
            providers = [
              {
                id: '\0app.1mcp/lazy-tools',
                name: '1mcp',
                async list() {
                  return { items: sorted as T[] };
                },
              },
            ];
          } else {
            let offset = 0;
            providers = [...selectedProviders]
              .sort(
                (left, right) => compareCodePoints(left.server, right.server) || compareCodePoints(left.key, right.key),
              )
              .map((provider) => {
                const pages = new Map(
                  [...provider.pages].map(([cursor, page]) => {
                    const items = sorted.slice(offset, offset + page.items.length) as T[];
                    offset += page.items.length;
                    return [cursor, { items, nextCursor: page.nextCursor }] as const;
                  }),
                );
                return {
                  id: provider.key,
                  name: provider.server,
                  async list(cursor?: string) {
                    const page = pages.get(cursor);
                    if (!page) throw provider.error ?? new Error('Unknown captured upstream cursor');
                    return { ...page, items: [...page.items] };
                  },
                };
              });
          }
          const result = await walkCapabilityPages<T>({
            connections: observedConnections,
            kind,
            ...listOptions,
            filterSelection: {
              visibility: listOptions.visibility ? listOptions.visibility.filterSelection : filterSelection,
              keys: currentVisibility
                ? Array.from(currentVisibility.serverCandidates.keys()).sort()
                : Array.from(captured.keys()).sort(),
              selection: listOptions.filterSelection,
              pageSize,
              internalOnly: listOptions.internalOnly,
            },
            failedProviderIds: sourcePages
              .filter((provider) => provider.kind === kind && provider.error)
              .map((provider) => provider.key),
            upstreamToolAdmissionTimeouts: kind === 'tools' ? admissionTimeouts : undefined,
            extraGenerationSignature: signature(listOptions.serverConfigs ?? options.serverConfigs),
            providers,
          });
          assertCurrent();
          return result;
        },
      });
      return snapshot;
    };
    const snapshot = bindSnapshot(visibility);
    if (snapshot.isCurrent() && (started === scopedState.latestStarted || !scopedState.snapshot)) {
      scopedState.snapshot = snapshot;
      // A supervised wake can replace the physical adapter while preserving the
      // validated retained contract. Fence future reuse without rejecting that call.
      scopedState.reusable = () =>
        isCurrent() &&
        Array.from(captured).every(
          ([key, connection]) => unwrapBackendSleepAdapter(connection.adapter) === physicalAdapters.get(key),
        );
      scopedState.reusableUntil =
        sourcePages.some((provider) => provider.error) ||
        sources.filter((source) => source.kind === 'tools').length !== sourceFingerprints.size
          ? 0
          : reusableUntil;
      for (const [key, connection] of captured) {
        const provider = sourcePages.find((page) => page.kind === 'tools' && page.key === key);
        if (!provider || provider.error) clearConfiguredToolSnapshot(connection);
        else
          publishConfiguredToolSnapshot(
            connection,
            generation.entries
              .filter((entry) => entry.route.kind === 'tools' && entry.route.connectionKey === key)
              .map((entry) => entry.sourceObject as unknown as Tool),
            !admissionTimeouts.includes(key),
          );
      }
      publishCompleteConfiguredToolTargetSnapshots(connections);
      if (capabilityMeta.tools) return snapshot;
      observeProductRuntimeConfiguration(
        'tools',
        generation.entries.filter((entry) => {
          if (entry.route.kind !== 'tools') return false;
          if (entry.route.origin !== 'external') return false;
          return !isSourceToolDisabled(options.serverConfigs ?? {}, entry.route.server, entry.route.upstreamIdentity);
        }).length,
      );
    }
    return snapshot;
  };
  const pending = build().catch((error: unknown) => {
    // Promise.all can fail while other source workers are still pending. Retire
    // this build's waits before its controller leaves scope ownership tracking.
    controller.abort(error);
    throw error;
  });
  currentScope.pending = pending;
  catalogWorkOwners.set(pending, ownership);
  void pending
    .finally(() => {
      ownership.settled = true;
      currentScope.controllers.delete(controller);
      if (currentScope.pending === pending) currentScope.pending = undefined;
    })
    .catch(() => {});
  return join(pending);
}

/**
 * Static servers look the same to every session, so their catalog scope can be shared.
 * Stateless inbound requests run each page in a fresh session; a shared scope lets the
 * next request resume a cursor. Session-scoped template instances keep their own scope.
 */
function isSessionIndependent(visibility: CapabilityVisibility | undefined): boolean {
  if (!visibility) return true;
  for (const key of visibility.serverCandidates.keys()) {
    if (parseTemplateConnectionKey(key).kind !== 'static') return false;
  }
  return true;
}

function getCapabilityIdentity(kind: CapabilityKind, value: Record<string, unknown>): unknown {
  if (kind === 'resources') return value.uri;
  if (kind === 'resourceTemplates') return value.uriTemplate;
  return value.name;
}

function readonlyConnections(map: Map<string, OutboundConnection>): ReadonlyMap<string, OutboundConnection> {
  return Object.freeze({
    get size() {
      return map.size;
    },
    get: (key: string) => map.get(key),
    has: (key: string) => map.has(key),
    entries: () => map.entries(),
    keys: () => map.keys(),
    values: () => map.values(),
    [Symbol.iterator]: () => map[Symbol.iterator](),
    forEach: (
      callback: (value: OutboundConnection, key: string, map: ReadonlyMap<string, OutboundConnection>) => void,
      thisArg?: unknown,
    ) => {
      map.forEach((value, key) => callback.call(thisArg, value, key, readonlyConnections(map)));
    },
  });
}
