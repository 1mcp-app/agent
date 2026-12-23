import { createHash, randomUUID } from 'node:crypto';

import { getConfiguredServerTargets } from '@src/config/configuredServerTargets.js';
import {
  getCapabilityPaginationGeneration,
  registerCapabilityPaginationNotifications,
  unregisterCapabilityPaginationForwarder,
} from '@src/core/capabilities/capabilityPagination.js';
import { type ResourceRouteOwner } from '@src/core/capabilities/capabilityVisibility.js';
import {
  acquireRuntimeCapabilityCatalog,
  RuntimeCatalogBackendChangedError,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { resolveCapabilityVisibility } from '@src/core/protocol/requestHandlerUtils.js';
import { resolveResourceRoute } from '@src/core/protocol/resourceTemplateRouting.js';
import type { ServerManager } from '@src/core/server/serverManager.js';
import type { InboundConnectionConfig, OutboundConnection, OutboundConnections } from '@src/core/types/index.js';
import type { GatewayOperation } from '@src/gateway/contracts/gatewayRequest.js';
import { toImmutableJsonValue } from '@src/gateway/contracts/immutableJson.js';
import type { InteractionBinding } from '@src/gateway/interactions/interactionOwner.js';
import { withInteractionRoute } from '@src/gateway/interactions/interactionRoute.js';
import type { AuthInfo } from '@src/transport/http/middlewares/scopeAuthMiddleware.js';

import { modernCatalogUnavailableError } from './modernCatalogErrors.js';

const identities = new WeakMap<object, string>();
const sourceEpochs = new WeakMap<OutboundConnection, OutboundConnections>();
const bindingSources = new WeakMap<
  InteractionBinding,
  {
    connection: OutboundConnection;
    connections: OutboundConnections;
    kind: 'tools' | 'resources' | 'prompts';
    pin: Parameters<typeof withInteractionRoute>[0];
  }
>();

/** Only the selected provider's relevant invalidation can terminate this live operation. */
export function watchModernInteractionBinding(binding: InteractionBinding, invalidate: () => void): () => void {
  const source = bindingSources.get(binding);
  if (!source) return () => undefined;
  const key = {};
  registerCapabilityPaginationNotifications(source.connections, source.connection, key, async (notification) => {
    if (notification.method === `notifications/${source.kind}/list_changed`) invalidate();
  });
  return () => unregisterCapabilityPaginationForwarder(source.connections, key);
}
function identity(value: object): string {
  let id = identities.get(value);
  if (!id) identities.set(value, (id = randomUUID()));
  return id;
}

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const entries = Object.entries(item).sort(([a], [b]) => {
      if (a < b) return -1;
      if (a > b) return 1;
      return 0;
    });
    return Object.fromEntries(entries);
  });

  return createHash('sha256').update(json).digest('hex');
}

/** Synchronous source fence used after the final asynchronous authorization check. */
export function isModernInteractionBindingCurrent(binding: InteractionBinding): boolean {
  return bindingSources.get(binding)?.pin.isCurrent?.() === true;
}

/** Carry the resolved route through the private bridge to the actual upstream dispatch guard. */
export function withModernInteractionBinding<T>(binding: InteractionBinding, operation: () => Promise<T>): Promise<T> {
  const source = bindingSources.get(binding);
  if (!source) throw new Error('Interaction route is unavailable');
  return withInteractionRoute(source.pin, operation);
}

/** Reauthorize a continuation against the same public route, never a private bridge's temporary id. */
export async function createModernInteractionBinding(
  manager: Pick<ServerManager, 'getClients'>,
  config: InboundConnectionConfig,
  operation: GatewayOperation,
  params: unknown,
  auth: AuthInfo | undefined,
  capabilities: unknown,
  signal?: AbortSignal,
  resourceOwner?: ResourceRouteOwner,
): Promise<InteractionBinding | undefined> {
  // Anonymous bearer continuations need an explicit listener policy; they are not enabled implicitly.
  if (!auth || !['tools/call', 'prompts/get', 'resources/read'].includes(operation)) return undefined;
  const captured = toImmutableJsonValue(params ?? {});
  if (!captured || typeof captured !== 'object' || Array.isArray(captured)) return undefined;
  let kind: 'tools' | 'prompts' | 'resources' = 'resources';
  if (operation === 'tools/call') kind = 'tools';
  else if (operation === 'prompts/get') kind = 'prompts';
  const record = captured as Readonly<
    Record<string, import('@src/gateway/contracts/immutableJson.js').ImmutableJsonValue>
  >;
  const publicIdentity = record[kind === 'resources' ? 'uri' : 'name'];
  if (typeof publicIdentity !== 'string') return undefined;
  const { snapshot, selected } = await (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const connections = manager.getClients();
        let visibility = resolveCapabilityVisibility(
          connections,
          config,
          config.bindingId ?? config.logicalTemplateSessionId,
          kind,
        );
        if (kind === 'resources') {
          visibility = { ...visibility, resourceOwner };
        }
        const serverConfigs = getConfiguredServerTargets();

        const snapshot = await acquireRuntimeCapabilityCatalog(
          connections,
          visibility,
          kind === 'resources' ? { signal, reuse: true } : { serverConfigs, signal, reuse: true },
        );
        const selected =
          kind === 'resources'
            ? resolveResourceRoute(snapshot, publicIdentity)
            : snapshot.resolve(kind, publicIdentity);
        return { snapshot, selected };
      } catch (error) {
        if (!(error instanceof RuntimeCatalogBackendChangedError)) throw error;
        if (attempt === 1 || signal?.aborted) throw modernCatalogUnavailableError();
        // Only read-only capture/selection is retried; no tools/call is replayed.
        // The next attempt resolves current candidates and configuration again.
      }
    }
  })();
  if (!selected?.connection) return undefined;
  const { entry, connection } = selected;
  let epochConnections = sourceEpochs.get(connection);
  if (!epochConnections) {
    epochConnections = new Map([[entry.route.connectionKey, connection]]);
    sourceEpochs.set(connection, epochConnections);
  }
  registerCapabilityPaginationNotifications(epochConnections, connection);
  const adapter = connection.adapter;
  const epoch = epochConnections;
  const generation = () =>
    digest([
      identity(connection),
      identity(connection.adapter),
      connection.adapter.connectionId,
      entry.sourceObject,
      getConfiguredServerTargets()[entry.route.server],
      connection.capabilities,
      getCapabilityPaginationGeneration(epoch, kind),
      ...(kind === 'resources' ? [getCapabilityPaginationGeneration(epoch, 'resourceTemplates')] : []),
    ]);
  const pin = connection.adapter.protocol ?? {
    era: 'legacy',
    revision: connection.adapter.protocolRevision ?? '2025-11-25',
  };
  const { _meta: _meta, ...semanticParams } = record;
  const binding = Object.freeze({
    // Tokens are already verified by middleware. Hashing also prevents unrelated grants of one OAuth client sharing flows.
    principal: digest([auth.clientId, auth.token]),
    request: digest([
      operation,
      semanticParams,
      toImmutableJsonValue(capabilities ?? {}),
      [...auth.grantedScopes].sort(),
      [...auth.grantedTags].sort(),
      config,
    ]),
    route: digest(entry.route),
    provider: connection.adapter.connectionId,
    generation: generation(),
    inbound: 'modern:2026-07-28',
    outbound: `${pin.era}:${pin.revision}`,
  });
  bindingSources.set(binding, {
    connection,
    connections: epochConnections,
    kind,
    pin: {
      adapter,
      method: operation,
      identity:
        'upstreamIdentity' in selected && typeof selected.upstreamIdentity === 'string'
          ? selected.upstreamIdentity
          : entry.route.upstreamIdentity,
      isCurrent: () =>
        snapshot.isProviderCurrent(entry.route.connectionKey, kind) &&
        manager.getClients().get(entry.route.connectionKey) === connection &&
        connection.adapter === adapter &&
        generation() === binding.generation,
    },
  });
  return binding;
}
