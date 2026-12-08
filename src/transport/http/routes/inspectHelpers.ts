import { MCP_URI_SEPARATOR } from '@src/constants.js';
import { buildCatalogGeneration, readPublicCapabilityRoute } from '@src/core/capabilities/catalogGeneration.js';
import { FilteringService } from '@src/core/filtering/filteringService.js';
import { tagGrantAllows } from '@src/core/filtering/tagGrant.js';
import { LoadingState, type ServerLoadingInfo } from '@src/core/loading/loadingStateTracker.js';
import { ClientStatus, type OutboundConnection } from '@src/core/types/client.js';
import { InboundConnectionConfig } from '@src/core/types/index.js';
import { TagQueryEvaluator } from '@src/domains/preset/parsers/tagQueryEvaluator.js';
import { TagQueryParser } from '@src/domains/preset/parsers/tagQueryParser.js';
import type { Tool } from '@src/sdk/contracts/index.js';
import {
  getPresetName,
  getRequestTagGrant,
  getTagExpression,
  getTagFilterMode,
  getTagQuery,
  getValidatedTags,
} from '@src/transport/http/middlewares/scopeAuthMiddleware.js';
import type { ClientServerStatus } from '@src/types/serverStatus.js';
import { parseUri } from '@src/utils/core/parsing.js';
import { buildPublicToolName } from '@src/utils/core/toolNames.js';
import { normalizeTag } from '@src/utils/validation/sanitization.js';

import { Response } from 'express';

// ---- Response payload types ----

export interface ServerSummary {
  server: string;
  type: string;
  status: ClientServerStatus;
  available: boolean;
  /** True only for enabled, configured static servers tracked during startup. */
  loadTracked: boolean;
  toolCount: number;
  toolCountKnown?: boolean;
  hasInstructions: boolean;
}

export interface InspectServersPayload {
  kind: 'servers';
  servers: ServerSummary[];
  serverInstructions?: Record<string, string>;
}

export interface InspectServerPayload {
  kind: 'server';
  server: string;
  type: string;
  status: ClientServerStatus;
  available: boolean;
  loadTracked: boolean;
  instructions: string | null;
  authorizationUrl?: string;
  error?: string;
  tools: Array<{
    tool: string;
    qualifiedName: string;
    description: string;
    requiredArgs: number;
    optionalArgs: number;
  }>;
  totalTools: number;
  hasMore: boolean;
  nextCursor?: string;
}

export interface InspectToolPayload {
  kind: 'tool';
  server: string;
  tool: string;
  qualifiedName: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export type ToolSummary = InspectServerPayload['tools'][number];

// ---- Helpers ----

export function buildFilterConfig(res: Response): InboundConnectionConfig {
  const tagFilterMode = getTagFilterMode(res);
  const validatedTags = getValidatedTags(res);

  // When no explicit tag filter was requested but auth granted specific tags,
  // enforce those tags so scoped tokens cannot enumerate out-of-scope servers.
  if (tagFilterMode === 'none' && validatedTags.length > 0) {
    return {
      projectFilterMode: tagFilterMode,
      grantedTags: getRequestTagGrant(res),
      tags: validatedTags,
      tagExpression: undefined,
      tagQuery: undefined,
      tagFilterMode: 'simple-or',
      presetName: getPresetName(res),
    };
  }

  return {
    projectFilterMode: tagFilterMode,
    grantedTags: getRequestTagGrant(res),
    tags: validatedTags,
    tagExpression: getTagExpression(res),
    tagQuery: getTagQuery(res),
    tagFilterMode,
    presetName: getPresetName(res),
  };
}

export function parseTarget(
  raw: string,
):
  | { kind: 'server'; serverName: string }
  | { kind: 'tool'; serverName: string; toolName: string; qualifiedName: string }
  | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes('/')) {
    return { kind: 'server', serverName: trimmed };
  }
  const parts = trimmed.split('/');
  if (parts.length !== 2 || parts.some((p) => p.trim().length === 0)) return null;
  const [serverName, toolName] = parts.map((p) => p.trim());
  return {
    kind: 'tool',
    serverName,
    toolName,
    qualifiedName: buildPublicToolName(serverName, toolName),
  };
}

export function getServerName(qualifiedName: string): string {
  try {
    return parseUri(qualifiedName, MCP_URI_SEPARATOR).clientName;
  } catch {
    return '';
  }
}

export function getToolName(qualifiedName: string): string {
  try {
    return parseUri(qualifiedName, MCP_URI_SEPARATOR).resourceName;
  } catch {
    return qualifiedName;
  }
}

export function qualifyToolName(serverName: string, toolName: string): string {
  return buildPublicToolName(serverName, toolName);
}

export function summarizeToolSchema(tool: Tool): ToolSummary {
  const inputSchema =
    tool.inputSchema && typeof tool.inputSchema === 'object' ? (tool.inputSchema as Record<string, unknown>) : {};
  const properties =
    inputSchema.properties && typeof inputSchema.properties === 'object'
      ? (inputSchema.properties as Record<string, unknown>)
      : {};
  const required =
    Array.isArray(inputSchema.required) &&
    inputSchema.required.every((value): value is string => typeof value === 'string' && value.length > 0)
      ? inputSchema.required
      : [];

  return {
    tool: readPublicCapabilityRoute(tool)?.upstreamIdentity ?? tool.name,
    qualifiedName: tool.name,
    description: tool.description ?? '',
    requiredArgs: required.length,
    optionalArgs: Math.max(Object.keys(properties).length - required.length, 0),
  };
}

export function summarizeDirectServerTool(serverName: string, tool: Tool): ToolSummary {
  const generation = buildCatalogGeneration(0, [
    { kind: 'tools', server: serverName, connectionKey: serverName, object: tool },
  ]);
  const entry = generation.entries[0];
  if (!entry) throw new Error('Invalid source tool');
  return summarizeToolSchema(entry.publicObject as unknown as Tool);
}

export function resolveConnectionByServerName(
  connections: ReturnType<typeof FilteringService.getFilteredConnections>,
  serverName: string,
) {
  const direct = connections.get(serverName);
  if (direct) return direct;

  for (const [key, connection] of connections) {
    const cleanKey = key.includes(':') ? key.split(':')[0] : key;
    if (cleanKey === serverName || connection.name === serverName) {
      return connection;
    }
  }

  return undefined;
}

export function deriveServerState(
  adapterStatus: string | undefined,
  adapterAvailable: boolean | undefined,
  connection?: OutboundConnection,
  loadingInfo?: ServerLoadingInfo,
): { status: ClientServerStatus; available: boolean } {
  // During async startup, the loading tracker is the authoritative source until
  // a server has reached Ready. A stale connection must not make a loading or
  // terminal backend look callable.
  if (loadingInfo && loadingInfo.state !== LoadingState.Ready) {
    return { status: loadingInfo.state, available: false };
  }

  if (connection) {
    switch (connection.status) {
      case ClientStatus.Connected:
        return { status: 'connected', available: true };
      case ClientStatus.Sleeping:
        if (connection.sleep?.state === 'release-failed' || connection.sleep?.state === 'stopped') {
          return { status: 'error', available: false };
        }
        if (connection.sleep?.state === 'wake-failed' && Date.now() < (connection.sleep.retryAt ?? 0)) {
          return { status: 'error', available: false };
        }
        return { status: 'sleeping', available: true };
      case ClientStatus.Disconnected:
        return { status: 'disconnected', available: false };
      case ClientStatus.Error:
        return { status: 'error', available: false };
      case ClientStatus.AwaitingOAuth:
        return { status: 'awaiting_oauth', available: false };
      default:
        break;
    }
  }

  return {
    status: normalizeAdapterStatus(adapterStatus),
    available: adapterAvailable ?? false,
  };
}

function normalizeAdapterStatus(status: string | undefined): ClientServerStatus {
  switch (status) {
    case 'connected':
    case 'initializing':
    case 'disconnected':
    case 'error':
    case 'awaiting_oauth':
      return status;
    default:
      return 'unknown';
  }
}

export function matchesFilterConfig(tags: string[] | undefined, filterConfig: InboundConnectionConfig): boolean {
  const serverTags = tags ?? [];
  if (!tagGrantAllows(filterConfig.grantedTags)(serverTags)) return false;

  if (!filterConfig.tagFilterMode || filterConfig.tagFilterMode === 'none') {
    return true;
  }

  if (filterConfig.tagFilterMode === 'preset' && filterConfig.tagQuery) {
    return TagQueryEvaluator.evaluate(filterConfig.tagQuery, serverTags);
  }

  if (filterConfig.tagFilterMode === 'advanced' && filterConfig.tagExpression) {
    return TagQueryParser.evaluate(filterConfig.tagExpression, serverTags);
  }

  if (filterConfig.tags?.length) {
    const normalizedServerTags = serverTags.map((tag) => normalizeTag(tag));
    const normalizedFilterTags = filterConfig.tags.map((tag) => normalizeTag(tag));
    return normalizedServerTags.some((tag) => normalizedFilterTags.includes(tag));
  }

  return true;
}
