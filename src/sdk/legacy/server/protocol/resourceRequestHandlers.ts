import {
  acquireRuntimeCapabilityCatalog,
  isIssuedRuntimeResourceEntry,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { getRequestSession, resolveCapabilityVisibility } from '@src/core/protocol/requestHandlerUtils.js';
import { BackendSleepAdapter } from '@src/core/server/backendSleepAdapter.js';
import { InboundConnection } from '@src/core/types/index.js';
import { createGatewayFailure } from '@src/gateway/contracts/gatewayFailure.js';
import { withSelectedNativeInputResponses } from '@src/gateway/interactions/nativeInputResponses.js';
import { RESPONSE_JSON_VALUE_LIMITS } from '@src/sdk/contracts/index.js';
import {
  type LegacyOutboundConnections,
  requestLegacyOutbound,
} from '@src/sdk/legacy/client/runtime/legacyOutboundConnection.js';
import { revalidateLegacyRequestAuthInfo } from '@src/sdk/legacy/server/auth/requestAuthRevalidation.js';
import { getLegacyInboundServer } from '@src/sdk/legacy/server/runtime/legacyInboundConnection.js';
import { projectResourceUri, resolveResourceRoute } from '@src/sdk/legacy/shared/resourceTemplateRouting.js';
import {
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@src/sdk/legacy/types.js';
import { withErrorHandling } from '@src/utils/core/errorHandling.js';

import { withCatalogBackendRetry } from './catalogRequestRetry.js';
import { withPrivateInteractionConnection } from './privateInteractionConnection.js';
import { withInboundProjectAdmission } from './projectAdmission.js';
import { withProviderRequestProgress } from './requestProviderProgress.js';
import {
  bindOwnedCatalogConnections,
  bindOwnedNotificationAuthorization,
  subscribeOwnedResource,
  unsubscribeOwnedResource,
} from './resourceSubscriptions.js';

export function registerResourceHandlers(
  outboundConns: LegacyOutboundConnections,
  inboundConn: InboundConnection,
): void {
  const handle = <T, Args extends readonly unknown[]>(work: (...args: Args) => Promise<T>, message: string) =>
    withErrorHandling(withInboundProjectAdmission(inboundConn, work), message);
  const acquire = (cursor?: string, kind: 'resources' | 'resourceTemplates' = 'resources', signal?: AbortSignal) =>
    acquireRuntimeCapabilityCatalog(
      outboundConns,
      resolveCapabilityVisibility(outboundConns, inboundConn, getRequestSession(inboundConn), 'resources'),
      {
        signal,
        continuation: cursor ? { kind, cursor, enablePagination: inboundConn.enablePagination ?? false } : undefined,
      },
    );
  const server = getLegacyInboundServer(inboundConn);
  server.setRequestHandler(
    ListResourcesRequestSchema,
    handle(async (request, extra) => {
      if (extra?.authInfo)
        bindOwnedNotificationAuthorization(outboundConns, inboundConn, () =>
          revalidateLegacyRequestAuthInfo(extra.authInfo),
        );
      const result = await withCatalogBackendRetry(
        async () => {
          bindOwnedCatalogConnections(outboundConns, inboundConn, 'resources');
          const snapshot = await acquire(request.params?.cursor, 'resources', extra?.signal);
          return snapshot.list('resources', {
            cursor: request.params?.cursor,
            enablePagination: inboundConn.enablePagination ?? false,
            responseBudget: { limits: RESPONSE_JSON_VALUE_LIMITS },
          });
        },
        { cursor: request.params?.cursor, signal: extra?.signal },
      );
      return {
        resources: result.items,
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        ...(result._meta === undefined ? {} : { _meta: result._meta }),
      };
    }, 'Error listing resources'),
  );
  server.setRequestHandler(
    ListResourceTemplatesRequestSchema,
    handle(async (request, extra) => {
      if (extra?.authInfo)
        bindOwnedNotificationAuthorization(outboundConns, inboundConn, () =>
          revalidateLegacyRequestAuthInfo(extra.authInfo),
        );
      const result = await withCatalogBackendRetry(
        async () => {
          bindOwnedCatalogConnections(outboundConns, inboundConn, 'resources');
          const snapshot = await acquire(request.params?.cursor, 'resourceTemplates', extra?.signal);
          return snapshot.list('resourceTemplates', {
            cursor: request.params?.cursor,
            enablePagination: inboundConn.enablePagination ?? false,
            responseBudget: { limits: RESPONSE_JSON_VALUE_LIMITS },
          });
        },
        { cursor: request.params?.cursor, signal: extra?.signal },
      );
      return {
        resourceTemplates: result.items,
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        ...(result._meta === undefined ? {} : { _meta: result._meta }),
      };
    }, 'Error listing resource templates'),
  );
  server.setRequestHandler(
    SubscribeRequestSchema,
    handle(async (request, extra) => {
      await subscribeOwnedResource(
        outboundConns,
        inboundConn,
        request.params.uri,
        extra.signal,
        extra.authInfo ? () => revalidateLegacyRequestAuthInfo(extra.authInfo) : undefined,
      );
      return {};
    }, 'Error subscribing to resource'),
  );
  server.setRequestHandler(
    UnsubscribeRequestSchema,
    withErrorHandling(async (request) => {
      await unsubscribeOwnedResource(inboundConn, request.params.uri);
      return {};
    }, 'Error unsubscribing from resource'),
  );
  server.setRequestHandler(
    ReadResourceRequestSchema,
    handle(async (request, extra) => {
      let snapshot = await acquire(undefined, 'resources', extra.signal);
      const route = resolveResourceRoute(snapshot, request.params.uri);
      const assertResourceCurrent = () => {
        // A private lease can wait past handle expiry or owner revocation.
        try {
          const visibility = resolveCapabilityVisibility(
            outboundConns,
            inboundConn,
            getRequestSession(inboundConn),
            'resources',
          );
          if (!visibility.serverCandidates.has(route.entry.route.connectionKey))
            throw new Error('Resource access lost');
          const current = resolveResourceRoute(snapshot, request.params.uri);
          if (
            current.entry.route.kind === route.entry.route.kind &&
            JSON.stringify(current.entry.sourceObject) === JSON.stringify(route.entry.sourceObject) &&
            current.connection === route.connection &&
            current.upstreamIdentity === route.upstreamIdentity
          )
            return;
        } catch {
          // Report only the trusted boundary failure, without the caller's URI.
        }
        throw createGatewayFailure({ kind: 'protocol', code: '-32602', message: 'Resource route is unavailable' });
      };
      const { _meta: _callerMeta, ...params } = request.params;
      const result = await withProviderRequestProgress(
        outboundConns,
        route.connection,
        route.entry,
        extra,
        request.params._meta?.progressToken,
        async () => {
          if (route.connection.adapter instanceof BackendSleepAdapter)
            snapshot = await acquire(undefined, 'resources', extra.signal);
          assertResourceCurrent();
          return withPrivateInteractionConnection(
            route.connection,
            inboundConn,
            extra,
            route.entry,
            (selected) =>
              withSelectedNativeInputResponses(
                request.params.uri,
                'resources/read',
                selected.adapter,
                route.upstreamIdentity,
                () =>
                  requestLegacyOutbound<{ contents: Array<{ uri: string; [key: string]: unknown }> }>(
                    selected,
                    'resources/read',
                    { ...params, uri: route.upstreamIdentity },
                  ),
              ),
            assertResourceCurrent,
            isIssuedRuntimeResourceEntry(route.entry) ? route.entry : undefined,
          );
        },
        assertResourceCurrent,
      );
      return {
        ...result,
        contents: result.contents.map((content) => ({
          ...content,
          uri: projectResourceUri(snapshot, route.entry.route.connectionKey, content.uri),
        })),
      };
    }, 'Error reading resource'),
  );
}
