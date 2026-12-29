import type { OutboundConnection } from '@src/core/types/index.js';
import logger, { errorIf } from '@src/logger/logger.js';
import type { Tool } from '@src/sdk/contracts/index.js';

import { filterCapabilityPartialMeta } from './capabilityPagination.js';
import { buildCatalogGeneration, type CapabilityRoute, type CatalogGeneration } from './catalogGeneration.js';
import type { RuntimeCapabilitySnapshot } from './runtimeCapabilityCatalog.js';

/**
 * Lightweight tool metadata used for discovery and routing.
 */
export interface ToolMetadata {
  name: string;
  server: string;
  connectionKey?: string;
  description: string;
  inputSchema?: Tool['inputSchema'];
  tags?: string[];
  definition?: Tool;
  route?: CapabilityRoute;
}

/**
 * Options for listing tools from registry
 */
export interface ListToolsOptions {
  server?: string;
  pattern?: string;
  tag?: string;
  limit?: number;
  cursor?: string;
}

/**
 * Result of listing tools from registry
 */
export interface ListToolsResult {
  tools: ToolMetadata[];
  totalCount: number;
  hasMore: boolean;
  nextCursor?: string;
  _meta?: Record<string, unknown>;
}

/**
 * Decoded cursor for pagination
 */
interface PaginationCursor {
  offset: number;
  server?: string;
  pattern?: string;
  tag?: string;
}

/**
 * ToolRegistry maintains a lightweight registry of tool metadata without input schemas.
 *
 * This registry is used in meta-tool mode to provide fast tool discovery without
 * loading complex input schemas. Tools are identified by separate server and toolName
 * parameters for explicit routing.
 *
 * @example
 * ```typescript
 * const registry = ToolRegistry.build(connections);
 *
 * // List all tools
 * const result = registry.listTools({});
 *
 * // Filter by server
 * const filesystemTools = registry.listTools({ server: 'filesystem' });
 *
 * // Filter by pattern
 * const readTools = registry.listTools({ pattern: '*read*' });
 * ```
 */
const snapshotRegistries = new WeakMap<object, ToolRegistry>();

export class ToolRegistry {
  private tools: ToolMetadata[] = [];

  private constructor(
    tools: ToolMetadata[],
    private readonly connections?: ReadonlyMap<string, OutboundConnection>,
    private readonly current?: () => boolean,
    private readonly listingMeta?: Record<string, unknown>,
  ) {
    this.tools = tools;
  }

  /**
   * Build a ToolRegistry from a map of server names to their tools
   *
   * @param toolsByServer - Map of server name to array of tools from that server
   * @param serverTags - Optional map of server name to tags
   * @returns A new ToolRegistry instance
   */
  public static fromToolsMap(toolsByServer: Map<string, Tool[]>, serverTags?: Map<string, string[]>): ToolRegistry {
    return ToolRegistry.fromToolsWithServer(
      Array.from(toolsByServer).flatMap(([server, tools]) =>
        tools.map((tool) => ({ tool, server, tags: serverTags?.get(server) })),
      ),
    );
  }

  /**
   * Build a ToolRegistry from tools already loaded from servers
   * This is used when tools are fetched externally (e.g., from CapabilityAggregator)
   *
   * @param toolsWithServer - Array of tools with their server names
   * @returns A new ToolRegistry instance
   */
  public static fromToolsWithServer(
    toolsWithServer: Array<{ tool: Tool; server: string; connectionKey?: string; tags?: string[] }>,
    listingMeta?: Record<string, unknown>,
  ): ToolRegistry {
    const generation = buildCatalogGeneration(
      0,
      toolsWithServer.map(({ tool, server, connectionKey }) => ({
        kind: 'tools',
        server,
        connectionKey: connectionKey ?? server,
        object: tool,
      })),
      { allowTemplateInstances: true },
    );
    const tags = new Map(toolsWithServer.map((item) => [item.connectionKey ?? item.server, item.tags ?? []]));
    return ToolRegistry.fromGeneration(generation, tags, undefined, undefined, listingMeta);
  }

  public static fromGeneration(
    generation: CatalogGeneration,
    tags: ReadonlyMap<string, readonly string[]> = new Map(),
    connections?: ReadonlyMap<string, OutboundConnection>,
    isCurrent?: () => boolean,
    listingMeta?: Record<string, unknown>,
  ): ToolRegistry {
    if (generation.quarantine.length) {
      errorIf(() => ({ message: 'toolRegistry.capabilities.excluded.from.catalog.by.quarantine.06fb2156' }));
    }
    return new ToolRegistry(
      generation.entries
        .filter((entry) => entry.route.kind === 'tools' && entry.route.origin === 'external')
        .map((entry) => {
          const definition = entry.sourceObject as unknown as Tool;
          return Object.freeze({
            name: entry.route.upstreamIdentity,
            server: entry.route.server,
            connectionKey: entry.route.connectionKey,
            description: definition.description ?? '',
            inputSchema: definition.inputSchema,
            definition,
            route: entry.route,
            tags: Object.freeze([...(tags.get(entry.route.connectionKey) ?? [])]) as unknown as string[],
          });
        }),
      connections,
      isCurrent,
      listingMeta,
    );
  }

  /** Build a registry that stays bound to the backends a Capability Snapshot captured. */
  public static fromCapabilitySnapshot(
    snapshot: Pick<RuntimeCapabilitySnapshot, 'generation' | 'connections' | 'isCurrent' | 'capabilityMeta'>,
  ): ToolRegistry {
    const existing = snapshotRegistries.get(snapshot.generation);
    if (existing) return existing;
    const registry = ToolRegistry.fromGeneration(
      snapshot.generation,
      new Map(Array.from(snapshot.connections, ([key, connection]) => [key, connection.tags ?? []])),
      snapshot.connections,
      snapshot.isCurrent,
      snapshot.capabilityMeta?.tools,
    );
    snapshotRegistries.set(snapshot.generation, registry);
    return registry;
  }

  public getConnections(): ReadonlyMap<string, OutboundConnection> | undefined {
    return this.connections;
  }

  public isCurrent(): boolean {
    return this.current?.() ?? true;
  }

  public getListingMeta(): Record<string, unknown> | undefined {
    return this.listingMeta;
  }

  public withListingMeta(listingMeta?: Record<string, unknown>): ToolRegistry {
    return new ToolRegistry(this.tools, this.connections, this.current, listingMeta);
  }

  public withConnections(
    connections?: ReadonlyMap<string, OutboundConnection>,
    isCurrent?: () => boolean,
  ): ToolRegistry {
    return new ToolRegistry(this.tools, connections, isCurrent, this.listingMeta);
  }

  /**
   * Create an empty ToolRegistry
   */
  public static empty(): ToolRegistry {
    return new ToolRegistry([]);
  }

  /**
   * List tools with optional filtering and pagination
   *
   * @param options - Filtering and pagination options
   * @returns Filtered and paginated tool list
   */
  public listTools(options: ListToolsOptions = {}): ListToolsResult {
    if (options.cursor) {
      const decoded = ToolRegistry.decodeCursor(options.cursor);
      options = {
        ...options,
        server: options.server ?? decoded.server,
        pattern: options.pattern ?? decoded.pattern,
        tag: options.tag ?? decoded.tag,
      };
    }
    let filtered = [...this.tools];

    // Apply filters
    if (options.server) {
      filtered = filtered.filter((t) => t.server === options.server);
    }

    if (options.pattern) {
      filtered = filtered.filter((t) => {
        try {
          // Escape special regex characters except * and ?
          const escaped = options
            .pattern!.replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special chars
            .replace(/\*/g, '.*') // * becomes .*
            .replace(/\?/g, '.'); // ? becomes .
          const patternRegex = new RegExp(`^${escaped}$`);
          return patternRegex.test(t.name);
        } catch (error) {
          // Invalid regex pattern - log and exclude this tool
          errorIf(() => ({
            message: 'toolRegistry.invalid.pattern.regex.in.tool.filter.10735435',
            meta: { error: error },
          }));
          return false;
        }
      });
    }

    if (options.tag) {
      filtered = filtered.filter((t) => t.tags?.includes(options.tag!));
    }

    const totalCount = filtered.length;

    // Apply pagination
    let offset = 0;
    if (options.cursor) {
      const decoded = ToolRegistry.decodeCursor(options.cursor);
      // Validate that cursor matches current filters to prevent pagination inconsistency
      // Only validate if filters are explicitly provided (undefined means "use cursor's filters")
      const serverMismatch = options.server !== undefined && decoded.server !== options.server;
      const patternMismatch = options.pattern !== undefined && decoded.pattern !== options.pattern;
      const tagMismatch = options.tag !== undefined && decoded.tag !== options.tag;

      if (serverMismatch || patternMismatch || tagMismatch) {
        errorIf(() => ({
          message: 'toolRegistry.cursor.does.not.match.current.filters.resetting.to.first.page.c7cc0a9f',
        }));
        offset = 0;
      } else {
        offset = decoded.offset;
      }
    }

    const DEFAULT_PAGE_SIZE = 20;
    const limit = options.limit ? Math.min(options.limit, 5000) : DEFAULT_PAGE_SIZE;
    const paginated = filtered.slice(offset, offset + limit);
    const hasMore = offset + limit < filtered.length;

    // Encode next cursor
    let nextCursor: string | undefined;
    if (hasMore) {
      nextCursor = ToolRegistry.encodeCursor({
        offset: offset + limit,
        server: options.server,
        pattern: options.pattern,
        tag: options.tag,
      });
    }

    return {
      tools: paginated,
      totalCount,
      hasMore,
      nextCursor,
      ...(this.listingMeta ? { _meta: this.listingMeta } : {}),
    };
  }

  /**
   * Get all unique server names in the registry
   */
  public getServers(): string[] {
    const servers = new Set(this.tools.map((t) => t.server));
    return Array.from(servers).sort();
  }

  /**
   * Get all unique tags in the registry
   */
  public getTags(): string[] {
    const tags = new Set<string>();
    for (const tool of this.tools) {
      if (tool.tags) {
        for (const tag of tool.tags) {
          tags.add(tag);
        }
      }
    }
    return Array.from(tags).sort();
  }

  /**
   * Get tool count by server
   */
  public getToolCountByServer(): Record<string, number> {
    const counts: Record<string, number> = {};

    for (const tool of this.tools) {
      counts[tool.server] = (counts[tool.server] || 0) + 1;
    }

    return counts;
  }

  /**
   * Check if a tool exists in the registry
   */
  public hasTool(server: string, toolName: string): boolean {
    return this.getTool(server, toolName) !== undefined;
  }

  /**
   * Get tool metadata without inputSchema
   */
  public getTool(server: string, toolName: string): ToolMetadata | undefined {
    const matches = this.tools.filter((t) => t.server === server && t.name === toolName);
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Get total number of tools in registry
   */
  public size(): number {
    return this.tools.length;
  }

  /**
   * Get all tools in the registry
   */
  public getAllTools(): ToolMetadata[] {
    return [...this.tools];
  }

  /**
   * Group tools by server
   */
  public groupByServer(): Record<string, ToolMetadata[]> {
    const grouped: Record<string, ToolMetadata[]> = {};

    for (const tool of this.tools) {
      if (!grouped[tool.server]) {
        grouped[tool.server] = [];
      }
      grouped[tool.server].push(tool);
    }

    return grouped;
  }

  /**
   * Filter the registry to only include tools from specific servers
   *
   * @param serverNames - Set of server names to include
   * @returns A new ToolRegistry instance with filtered tools
   */
  public filterByConnectionKeys(connectionKeys: ReadonlySet<string>): ToolRegistry {
    const filteredTools = this.tools.filter((tool) => connectionKeys.has(tool.connectionKey ?? tool.server));
    return new ToolRegistry(
      filteredTools,
      this.connections,
      this.current,
      filterCapabilityPartialMeta(this.listingMeta, connectionKeys),
    );
  }

  /** Filter by exact connection identity, with clean-name fallback for legacy metadata only. */
  public filterByServerCandidates(serverCandidates: ReadonlyMap<string, string>): ToolRegistry {
    const connectionKeys = new Set(serverCandidates.keys());
    const publicServerNames = new Set(serverCandidates.values());
    const filteredTools = this.tools.filter((tool) =>
      tool.connectionKey ? connectionKeys.has(tool.connectionKey) : publicServerNames.has(tool.server),
    );
    return new ToolRegistry(
      filteredTools,
      this.connections,
      this.current,
      filterCapabilityPartialMeta(this.listingMeta, connectionKeys),
    );
  }

  /**
   * Encode pagination cursor to base64 string
   */
  private static encodeCursor(cursor: PaginationCursor): string {
    const json = JSON.stringify(cursor);
    return Buffer.from(json).toString('base64');
  }

  /**
   * Decode pagination cursor from base64 string
   */
  private static decodeCursor(cursor: string): PaginationCursor {
    try {
      const json = Buffer.from(cursor, 'base64').toString('utf-8');
      return JSON.parse(json) as PaginationCursor;
    } catch (_error) {
      logger.warn('toolRegistry.failed.to.decode.cursor.961a9ed1', { error: _error });
      return { offset: 0 };
    }
  }

  /**
   * Get tools grouped by category (based on server tags)
   */
  public categorizeByTags(): Record<string, { name: string; tools: ToolMetadata[] }> {
    const categorized: Record<string, { name: string; tools: ToolMetadata[] }> = {};

    for (const tool of this.tools) {
      if (!tool.tags || tool.tags.length === 0) {
        // Tools without tags go to "uncategorized"
        if (!categorized['uncategorized']) {
          categorized['uncategorized'] = {
            name: 'Uncategorized',
            tools: [],
          };
        }
        categorized['uncategorized'].tools.push(tool);
      } else {
        // Use first tag as category
        const category = tool.tags[0];
        if (!categorized[category]) {
          categorized[category] = {
            name: category,
            tools: [],
          };
        }
        categorized[category].tools.push(tool);
      }
    }

    return categorized;
  }
}
