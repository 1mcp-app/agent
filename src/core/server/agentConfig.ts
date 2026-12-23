import {
  AUTH_CONFIG,
  HOST,
  HTTP_REQUEST_BODY_LIMIT,
  PORT,
  RATE_LIMIT_CONFIG,
  STREAMABLE_HTTP_ENDPOINT,
} from '@src/constants.js';
import type { TemplateContextTrustMode } from '@src/core/context/templateContextTrust.js';
import { type BackendLoadingPolicy, DEFAULT_BACKEND_LOADING_POLICY } from '@src/core/loading/backendLoadingPolicy.js';
import {
  DEFAULT_TEMPLATE_INSTANCE_POOL_POLICY,
  type TemplateInstancePoolPolicy,
} from '@src/core/server/clientInstancePoolTypes.js';

/**
 * Deep merge utility for nested objects
 */
function deepMerge<T extends Record<string, unknown>>(target: T, source: Partial<T>): T {
  const result = { ...target };

  for (const key in source) {
    if (source[key] !== undefined) {
      if (typeof source[key] === 'object' && source[key] !== null && !Array.isArray(source[key])) {
        result[key] = deepMerge(
          (result[key] || {}) as Record<string, unknown>,
          source[key] as Record<string, unknown>,
        ) as T[Extract<keyof T, string>];
      } else {
        result[key] = source[key] as T[Extract<keyof T, string>];
      }
    }
  }

  return result;
}

/**
 * Configuration interface for agent-specific settings.
 *
 * Defines the structure for authentication and session management configuration
 * that can be customized via CLI arguments or environment variables.
 */
export interface AgentConfig {
  host: string;
  port: number;
  inboundHttpEra: 'dual' | 'legacy-only';
  httpBodyLimit: number | string;
  catalogMaxAgeMs: number;
  externalUrl?: string;
  runtimeScopeStoragePath?: string;
  trustProxy: string | boolean;
  admin: {
    enabled: boolean;
    rateLimit: {
      login: { windowMs: number; maxRequests: number; maxFailedAttempts: number };
      status: { windowMs: number; maxRequests: number };
      sensitive: { windowMs: number; maxRequests: number };
    };
    audit: { retentionMs: number };
  };
  templateContext: {
    trust: TemplateContextTrustMode;
  };
  templateInstancePool: TemplateInstancePoolPolicy;
  auth: {
    credentialStore: 'file' | 'native';
    enabled: boolean;
    sessionTtlMinutes: number;
    sessionStoragePath?: string;
    oauthCodeTtlMs: number;
    oauthTokenTtlMs: number;
  };
  rateLimit: {
    windowMs: number;
    max: number;
  };
  features: {
    auth: boolean;
    scopeValidation: boolean;
    enhancedSecurity: boolean;
    configReload: boolean;
    envSubstitution: boolean;
    sessionPersistence: boolean;
    clientNotifications: boolean;
    jsonRpcErrorLogging: boolean;
    internalTools: boolean;
    internalToolsList: string[];
  };
  health: {
    detailLevel: 'full' | 'basic' | 'minimal';
    rateLimit: { windowMs: number; maxRequests: number };
  };
  asyncLoading: {
    enabled: boolean;
    notifyOnServerReady: boolean;
    waitForMinimumServers: number;
    initialLoadTimeoutMs: number;
    batchNotifications: boolean;
    batchDelayMs: number;
    loadingPolicy: BackendLoadingPolicy;
  };
  lazyLoading: {
    enabled: boolean;
    inlineCatalog: boolean;
    catalogFormat: 'flat' | 'grouped' | 'categorized';
    directExpose: string[];
    cache: {
      maxEntries: number;
      strategy: 'lru';
      ttlMs?: number;
    };
    preload: {
      patterns: string[];
      keywords: string[];
    };
    fallback: {
      onError: 'skip' | 'full';
      timeoutMs: number;
    };
  };
  configReload: {
    debounceMs: number;
  };
  sessionPersistence: {
    persistRequests: number;
    persistIntervalMinutes: number;
    backgroundFlushSeconds: number;
  };
}

/**
 * AgentConfigManager manages agent-specific configuration settings.
 *
 * This singleton class handles authentication and session configuration
 * that differs from the main MCP server configuration. It provides
 * centralized access to agent settings with default values and
 * runtime configuration updates.
 *
 * @example
 * ```typescript
 * const configManager = AgentConfigManager.getInstance();
 * configManager.updateConfig({
 *   auth: { enabled: true, sessionTtlMinutes: 60 }
 * });
 * ```
 */
export class AgentConfigManager {
  private static instance: AgentConfigManager;
  private config: AgentConfig;

  /**
   * Private constructor to enforce singleton pattern.
   *
   * Initializes the configuration with default values from constants.
   * Should not be called directly - use getInstance() instead.
   */
  private constructor() {
    this.config = {
      host: HOST,
      port: PORT,
      inboundHttpEra: 'dual',
      httpBodyLimit: HTTP_REQUEST_BODY_LIMIT,
      catalogMaxAgeMs: 30000,
      trustProxy: 'loopback',
      admin: {
        enabled: true,
        rateLimit: {
          login: { windowMs: 15 * 60 * 1000, maxRequests: 30, maxFailedAttempts: 5 },
          status: { windowMs: 60 * 1000, maxRequests: 120 },
          sensitive: { windowMs: 15 * 60 * 1000, maxRequests: 10 },
        },
        audit: { retentionMs: 30 * 24 * 60 * 60 * 1000 },
      },
      templateContext: {
        trust: 'verified',
      },
      templateInstancePool: { ...DEFAULT_TEMPLATE_INSTANCE_POOL_POLICY },
      auth: {
        credentialStore: 'file',
        enabled: AUTH_CONFIG.SERVER.DEFAULT_ENABLED,
        sessionTtlMinutes: AUTH_CONFIG.SERVER.SESSION.TTL_MINUTES,
        oauthCodeTtlMs: AUTH_CONFIG.SERVER.AUTH_CODE.TTL_MS,
        oauthTokenTtlMs: AUTH_CONFIG.SERVER.TOKEN.TTL_MS,
      },
      rateLimit: {
        windowMs: RATE_LIMIT_CONFIG.OAUTH.WINDOW_MS,
        max: RATE_LIMIT_CONFIG.OAUTH.MAX,
      },
      features: {
        auth: AUTH_CONFIG.SERVER.DEFAULT_ENABLED,
        scopeValidation: AUTH_CONFIG.SERVER.DEFAULT_ENABLED,
        enhancedSecurity: false,
        configReload: true,
        envSubstitution: true,
        sessionPersistence: true,
        clientNotifications: true,
        jsonRpcErrorLogging: true,
        // Internal tools - disabled by default for security
        internalTools: false,
        internalToolsList: [], // Empty list means no custom tools specified
      },
      health: {
        detailLevel: 'minimal',
        rateLimit: { windowMs: 5 * 60 * 1000, maxRequests: 200 },
      },
      asyncLoading: {
        enabled: false, // Default: disabled (opt-in behavior)
        notifyOnServerReady: true,
        waitForMinimumServers: 0,
        initialLoadTimeoutMs: 30000, // 30 seconds
        batchNotifications: true,
        batchDelayMs: 1000, // 1 second
        loadingPolicy: { ...DEFAULT_BACKEND_LOADING_POLICY },
      },
      lazyLoading: {
        enabled: false, // Default: disabled (opt-in behavior)
        inlineCatalog: false, // Don't include full catalog by default
        catalogFormat: 'grouped', // Group tools by server
        directExpose: [], // No direct exposure by default
        cache: {
          maxEntries: 1000, // LRU cache max entries
          strategy: 'lru', // Only LRU supported currently
          ttlMs: undefined, // No TTL by default (LRU only)
        },
        preload: {
          patterns: [], // No preload patterns by default
          keywords: [], // No preload keywords by default
        },
        fallback: {
          onError: 'skip', // Skip failed tools, don't fallback to full
          timeoutMs: 5000, // 5 second timeout for on-demand loading
        },
      },
      configReload: {
        debounceMs: 500,
      },
      sessionPersistence: {
        persistRequests: 100,
        persistIntervalMinutes: 5,
        backgroundFlushSeconds: 60,
      },
    };
  }

  /**
   * Gets the singleton instance of AgentConfigManager.
   *
   * Creates a new instance if one doesn't exist, otherwise returns
   * the existing instance to ensure configuration consistency.
   *
   * @returns The singleton AgentConfigManager instance
   */
  public static getInstance(): AgentConfigManager {
    if (!AgentConfigManager.instance) {
      AgentConfigManager.instance = new AgentConfigManager();
    }
    return AgentConfigManager.instance;
  }

  /**
   * Updates the agent configuration with new values.
   *
   * Merges the provided updates with existing configuration, allowing
   * partial updates while preserving other settings.
   *
   * @param updates - Partial configuration object with new values
   */
  public updateConfig(updates: Partial<AgentConfig>): void {
    this.config = deepMerge(
      this.config as unknown as Record<string, unknown>,
      updates as unknown as Record<string, unknown>,
    ) as unknown as AgentConfig;
  }

  /**
   * Gets a copy of the current agent configuration.
   *
   * Returns a deep copy to prevent external modification of the
   * internal configuration state.
   *
   * @returns Current agent configuration
   */
  public getConfig(): AgentConfig {
    return { ...this.config };
  }

  /**
   * Generic type-safe getter for accessing configuration properties.
   *
   * Provides type-safe access to any config property with full TypeScript
   * inference. Use this method instead of individual getters for better
   * maintainability and consistency.
   *
   * @param key - The configuration key to access
   * @returns The configuration value with proper typing
   *
   * @example
   * ```typescript
   * const configManager = AgentConfigManager.getInstance();
   *
   * // Access nested properties with full type safety
   * const sessionTtl = configManager.get('auth').sessionTtlMinutes;
   * const rateLimitMax = configManager.get('rateLimit').max;
   * const isAsyncEnabled = configManager.get('asyncLoading').enabled;
   * ```
   */
  public get<K extends keyof AgentConfig>(key: K): AgentConfig[K] {
    return this.config[key];
  }

  // Convenience methods for frequently used properties
  public getUrl(): string {
    return this.get('externalUrl') || `http://${this.get('host')}:${this.get('port')}`;
  }

  public getStreambleHttpUrl(): string {
    return `${this.getUrl()}${STREAMABLE_HTTP_ENDPOINT}`;
  }

  public getTrustProxy(): string | boolean {
    return this.get('trustProxy');
  }

  public isAuthEnabled(): boolean {
    return this.get('features').auth;
  }

  public isAsyncLoadingEnabled(): boolean {
    return this.get('asyncLoading').enabled;
  }

  public isConfigReloadEnabled(): boolean {
    return this.get('features').configReload;
  }

  public isScopeValidationEnabled(): boolean {
    return this.get('features').scopeValidation;
  }

  public isEnhancedSecurityEnabled(): boolean {
    return this.get('features').enhancedSecurity;
  }

  public getHealthDetailLevel(): 'full' | 'basic' | 'minimal' {
    return this.get('health').detailLevel;
  }

  public isClientNotificationsEnabled(): boolean {
    return this.get('features').clientNotifications;
  }

  public getSessionStoragePath(): string | undefined {
    return this.get('auth').sessionStoragePath;
  }

  public getSessionTtlMinutes(): number {
    return this.get('auth').sessionTtlMinutes;
  }

  public getOAuthCodeTtlMs(): number {
    return this.get('auth').oauthCodeTtlMs;
  }

  public getOAuthTokenTtlMs(): number {
    return this.get('auth').oauthTokenTtlMs;
  }

  public getRateLimitWindowMs(): number {
    return this.get('rateLimit').windowMs;
  }

  public getRateLimitMax(): number {
    return this.get('rateLimit').max;
  }

  public isEnvSubstitutionEnabled(): boolean {
    return this.get('features').envSubstitution;
  }

  public getConfigReloadDebounceMs(): number {
    return this.get('configReload').debounceMs;
  }

  public isBatchNotificationsEnabled(): boolean {
    return this.get('asyncLoading').batchNotifications;
  }

  public getBatchDelayMs(): number {
    return this.get('asyncLoading').batchDelayMs;
  }

  public isNotifyOnServerReadyEnabled(): boolean {
    return this.get('asyncLoading').notifyOnServerReady;
  }

  public isSessionPersistenceEnabled(): boolean {
    return this.get('features').sessionPersistence;
  }

  public getSessionPersistRequests(): number {
    return this.get('sessionPersistence').persistRequests;
  }

  public getSessionPersistIntervalMinutes(): number {
    return this.get('sessionPersistence').persistIntervalMinutes;
  }

  public getSessionBackgroundFlushSeconds(): number {
    return this.get('sessionPersistence').backgroundFlushSeconds;
  }

  public isJsonRpcErrorLoggingEnabled(): boolean {
    return this.get('features').jsonRpcErrorLogging;
  }

  // Internal tool convenience methods
  public areInternalToolsEnabled(): boolean {
    return this.get('features').internalTools;
  }

  /**
   * Get the internal tools list
   */
  public getInternalToolsList(): string[] {
    return this.get('features').internalToolsList;
  }

  /**
   * Set the internal tools list
   */
  public setInternalToolsList(toolsList: string[]): void {
    this.updateConfig({
      features: {
        ...this.get('features'),
        internalToolsList: toolsList,
      },
    });
  }

  /**
   * Check if a specific tool is enabled - simplified for single internal tools flag
   *
   * @param category - Tool category (currently only 'internalTools' is supported)
   * @param subcategory - Tool subcategory (unused in simplified structure)
   * @param tool - Specific tool name (unused in simplified structure)
   * @returns boolean indicating if the tool is enabled
   */
  public isToolEnabled(category: string, _subcategory?: string, _tool?: string): boolean {
    const features = this.get('features');

    // Only support internalTools category with simplified structure
    if (category === 'internalTools') {
      return features.internalTools;
    }

    return false;
  }
}
