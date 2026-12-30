import {
  getCapabilityPaginationGeneration,
  registerCapabilityPaginationNotifications,
  unregisterCapabilityPaginationConnections,
} from '@src/core/capabilities/capabilityPagination.js';
import { acquireRuntimeCapabilityCatalog } from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { getRequestSession, resolveCapabilityVisibility } from '@src/core/protocol/requestHandlerUtils.js';
import { InboundConnection } from '@src/core/types/index.js';
import { withSelectedNativeInputResponses } from '@src/gateway/interactions/nativeInputResponses.js';
import { RESPONSE_JSON_VALUE_LIMITS } from '@src/sdk/contracts/index.js';
import {
  type LegacyOutboundConnections,
  requestLegacyOutbound,
} from '@src/sdk/legacy/client/runtime/legacyOutboundConnection.js';
import { revalidateLegacyRequestAuthInfo } from '@src/sdk/legacy/server/auth/requestAuthRevalidation.js';
import { getLegacyInboundServer } from '@src/sdk/legacy/server/runtime/legacyInboundConnection.js';
import {
  CompleteRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  McpError,
} from '@src/sdk/legacy/types.js';
import { withErrorHandling } from '@src/utils/core/errorHandling.js';

import { withCatalogBackendRetry } from './catalogRequestRetry.js';
import { withPrivateInteractionConnection } from './privateInteractionConnection.js';
import { withInboundProjectAdmission } from './projectAdmission.js';
import { withProviderRequestProgress } from './requestProviderProgress.js';
import { bindOwnedCatalogConnections, bindOwnedNotificationAuthorization } from './resourceSubscriptions.js';

export function registerPromptHandlers(outboundConns: LegacyOutboundConnections, inboundConn: InboundConnection): void {
  const handle = <T, Args extends readonly unknown[]>(work: (...args: Args) => Promise<T>, message: string) =>
    withErrorHandling(withInboundProjectAdmission(inboundConn, work), message);
  const acquire = (cursor?: string, signal?: AbortSignal) =>
    acquireRuntimeCapabilityCatalog(
      outboundConns,
      resolveCapabilityVisibility(outboundConns, inboundConn, getRequestSession(inboundConn), 'prompts'),
      {
        signal,
        continuation: cursor
          ? { kind: 'prompts', cursor, enablePagination: inboundConn.enablePagination ?? false }
          : undefined,
      },
    );
  const server = getLegacyInboundServer(inboundConn);
  server.setRequestHandler(
    ListPromptsRequestSchema,
    handle(async (request, extra) => {
      if (extra?.authInfo)
        bindOwnedNotificationAuthorization(outboundConns, inboundConn, () =>
          revalidateLegacyRequestAuthInfo(extra.authInfo),
        );
      const result = await withCatalogBackendRetry(
        async () => {
          bindOwnedCatalogConnections(outboundConns, inboundConn, 'prompts');
          return (await acquire(request.params?.cursor, extra?.signal)).list('prompts', {
            cursor: request.params?.cursor,
            enablePagination: inboundConn.enablePagination ?? false,
            responseBudget: { limits: RESPONSE_JSON_VALUE_LIMITS },
          });
        },
        { cursor: request.params?.cursor, signal: extra?.signal },
      );
      return {
        prompts: result.items,
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        ...(result._meta === undefined ? {} : { _meta: result._meta }),
      };
    }, 'Error listing prompts'),
  );
  server.setRequestHandler(
    GetPromptRequestSchema,
    handle(async (request, extra) => {
      const route = (await acquire()).resolve('prompts', request.params.name);
      if (!route?.connection) throw new Error(`Unknown prompt: ${request.params.name}`);
      const { _meta: _callerMeta, ...params } = request.params;
      return withProviderRequestProgress(
        outboundConns,
        route.connection,
        route.entry,
        extra,
        request.params._meta?.progressToken,
        async () => {
          const observed = new Map([[route.entry.route.connectionKey, route.connection!]]);
          registerCapabilityPaginationNotifications(observed, route.connection!);
          const generation = getCapabilityPaginationGeneration(observed, 'prompts');
          try {
            const refreshed = await acquire(undefined, extra.signal);
            const current = refreshed.resolve('prompts', request.params.name);
            if (!current?.connection) throw new McpError(-32602, `Unknown prompt: ${request.params.name}`);
            if (
              current.connection !== route.connection ||
              JSON.stringify(current.entry.sourceObject) !== JSON.stringify(route.entry.sourceObject)
            ) {
              throw new McpError(-32602, 'Prompt contract changed after wake; inspect prompts again');
            }
            const assertCurrent = () => {
              const visibility = resolveCapabilityVisibility(
                outboundConns,
                inboundConn,
                getRequestSession(inboundConn),
                'prompts',
              );
              if (
                !visibility.serverCandidates.has(route.entry.route.connectionKey) ||
                !refreshed.isCurrent() ||
                getCapabilityPaginationGeneration(observed, 'prompts') !== generation
              ) {
                throw new McpError(-32602, 'Prompt route is no longer available');
              }
            };
            assertCurrent();
            return await withPrivateInteractionConnection(
              route.connection!,
              inboundConn,
              extra,
              current.entry,
              (selected) =>
                withSelectedNativeInputResponses(
                  request.params.name,
                  'prompts/get',
                  selected.adapter,
                  route.entry.route.upstreamIdentity,
                  () =>
                    requestLegacyOutbound(selected, 'prompts/get', {
                      ...params,
                      name: route.entry.route.upstreamIdentity,
                    }),
                ),
              assertCurrent,
            );
          } finally {
            unregisterCapabilityPaginationConnections(observed);
          }
        },
      );
    }, 'Error getting prompt'),
  );
}

export function registerCompletionHandlers(
  outboundConns: LegacyOutboundConnections,
  inboundConn: InboundConnection,
): void {
  const handle = <T, Args extends readonly unknown[]>(work: (...args: Args) => Promise<T>, message: string) =>
    withErrorHandling(withInboundProjectAdmission(inboundConn, work), message);
  getLegacyInboundServer(inboundConn).setRequestHandler(
    CompleteRequestSchema,
    handle(async (request, extra) => {
      const ref = request.params.ref;
      const prompt = ref.type === 'ref/prompt';
      const snapshot = await acquireRuntimeCapabilityCatalog(
        outboundConns,
        resolveCapabilityVisibility(
          outboundConns,
          inboundConn,
          getRequestSession(inboundConn),
          prompt ? 'prompts' : 'resources',
        ),
        { signal: extra?.signal },
      );
      const identity = prompt ? ref.name : ref.uri;
      const route =
        snapshot.resolve(prompt ? 'prompts' : 'resourceTemplates', identity) ??
        (!prompt ? snapshot.resolve('resources', identity) : undefined);
      if (!route?.connection) throw new Error(`Unknown completion reference: ${identity}`);
      return requestLegacyOutbound(
        route.connection,
        'completion/complete',
        {
          ...request.params,
          ref: prompt
            ? { ...ref, name: route.entry.route.upstreamIdentity }
            : { ...ref, uri: route.entry.route.upstreamIdentity },
        },
        extra?.signal,
      );
    }, 'Error handling completion'),
  );
}
