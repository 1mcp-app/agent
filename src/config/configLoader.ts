import fs from 'fs';
import path from 'path';

import { getUnknownGlobalConfigKeys, mergeGlobalAndServerConfig } from '@src/config/mcpConfigMerge.js';
import { DEFAULT_CONFIG, getGlobalConfigPath } from '@src/constants.js';
import { MCP_CONFIG_SCHEMA_URL } from '@src/constants/schema.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import {
  ApplicationConfig,
  applicationConfigSchema,
  GlobalTransportConfig,
  globalTransportConfigSchema,
  MCPServerParams,
  transportConfigSchema,
} from '@src/core/types/transport.js';
import { validatePreparationConfig } from '@src/domains/backend-preparation/integrationDefinitions.js';
import { writeLocalDiagnostic } from '@src/logger/localDiagnostics.js';
import logger, { debugIf } from '@src/logger/logger.js';

import { parse as parseToml } from 'smol-toml';
import { ZodError } from 'zod';

import { getFrozenRuntimeBootstrap } from './runtimeBootstrap.js';
import { getRuntimeScopeEnvPath } from './runtimeScopeEnv.js';

interface ErrnoException extends Error {
  code?: string;
}

interface RawConfigLoadResult {
  config: unknown;
  lastModified: number;
  schemaInjected: boolean;
}

export interface LoadedMcpConfig {
  rawConfig: Record<string, unknown>;
  processedConfig: Record<string, unknown>;
  globalConfig: GlobalTransportConfig;
  appConfig: ApplicationConfig;
  rawServers: Record<string, MCPServerParams>;
  validatedServers: Record<string, MCPServerParams>;
  lastModified: number;
  schemaInjected: boolean;
}

interface ConfigLoaderOptions {
  ensureConfigExists?: boolean;
}

interface LoadParsedConfigOptions {
  includeAppConfig?: boolean;
}

function formatZodIssues(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ');
}

function getValidationErrorMessage(context: string, error: unknown): string {
  if (error instanceof ZodError) {
    return `${context}: ${formatZodIssues(error)}`;
  }

  return `${context}: ${error instanceof Error ? error.message : String(error)}`;
}

function warnIfLegacyAppConfig(rawConfig: unknown, _configFilePath: string): void {
  if (!rawConfig || typeof rawConfig !== 'object') {
    return;
  }

  const configObj = rawConfig as Record<string, unknown>;
  if (configObj.app === undefined) {
    return;
  }

  logger.warn('configLoader.the.app.key.in.mcp.json.is.deprecated.please.move.your.app.settings.to.the..973af260');
}

function warnForLegacyLazyLoadingConfig(rawConfig: unknown, _tomlPath: string): void {
  if (!rawConfig || typeof rawConfig !== 'object') {
    return;
  }

  const lazyLoading = (rawConfig as Record<string, unknown>).lazyLoading;
  if (!lazyLoading || typeof lazyLoading !== 'object' || !('mode' in lazyLoading)) {
    return;
  }

  logger.warn('configLoader.the.lazyloading.mode.setting.in.is.deprecated.and.ignored.lazy.loading.is.c.21f87e57');
}

function warnForUnknownGlobalConfigKeys(rawGlobal: unknown): void {
  const unknownGlobalKeys = getUnknownGlobalConfigKeys(rawGlobal);
  if (unknownGlobalKeys.length === 0) {
    return;
  }

  logger.warn('configLoader.unknown.properties.in.global.mcp.configuration.were.ignored.b3b38387');
}

function normalizeRawServerConfigs(rawServers: unknown): Record<string, MCPServerParams> {
  if (!rawServers || typeof rawServers !== 'object') {
    return {};
  }

  const normalizedServers: Record<string, MCPServerParams> = {};

  for (const [serverName, serverConfig] of Object.entries(rawServers)) {
    if (serverConfig && typeof serverConfig === 'object') {
      normalizedServers[serverName] = serverConfig as MCPServerParams;
    }
  }

  return normalizedServers;
}

export function loadAppConfigFromTomlPath(tomlPath: string): ApplicationConfig {
  try {
    const frozen = getFrozenRuntimeBootstrap();
    if (frozen && path.join(path.dirname(frozen.configFilePath), 'config.toml') === path.resolve(tomlPath)) {
      return frozen.appConfig;
    }
    if (!fs.existsSync(tomlPath)) {
      return {};
    }
    const raw = fs.readFileSync(tomlPath, 'utf8');
    const parsed = parseToml(raw);
    warnForLegacyLazyLoadingConfig(parsed, tomlPath);
    return applicationConfigSchema.parse(parsed);
  } catch (error) {
    if (error instanceof ZodError) {
      // Never discard authentication settings because one app-level field is invalid.
      if (
        error.issues.some((issue) =>
          ['inboundHttpEra', 'httpBodyLimit', 'catalogMaxAgeMs'].includes(String(issue.path[0])),
        )
      )
        throw error;
      logger.error('configLoader.invalid.app.configuration.in.config.toml.ignored.1d694a3c', { error: error });
    } else {
      logger.error('configLoader.failed.to.load.app.configuration.from.7e70a1f8', { error: error });
    }
    return {};
  }
}

export class ConfigLoader {
  private configFilePath: string;
  private lastModified = 0;
  private runtimeEnvSignature = '';
  private failedRuntimeEnvSignature?: string;

  constructor(configFilePath?: string, options?: ConfigLoaderOptions) {
    this.configFilePath = configFilePath || getGlobalConfigPath();
    this.runtimeEnvSignature = this.getRuntimeEnvSignature();
    if (options?.ensureConfigExists !== false && !getFrozenRuntimeBootstrap(this.configFilePath)) {
      this.ensureConfigExists();
    }
  }

  private ensureConfigExists(): void {
    try {
      const configDir = path.dirname(this.configFilePath);
      if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true });
        logger.info('configLoader.created.config.directory.fbb7f778');
      }

      if (!fs.existsSync(this.configFilePath)) {
        fs.writeFileSync(this.configFilePath, JSON.stringify(DEFAULT_CONFIG, null, 2));
        logger.info('configLoader.created.default.config.file.06a17671');
      }
    } catch (error) {
      logger.error('configLoader.failed.to.ensure.config.exists.927bf77f', { error: error });
      throw error;
    }
  }

  public getConfigFilePath(): string {
    return this.configFilePath;
  }

  public getRuntimeEnvFilePath(): string {
    return getRuntimeScopeEnvPath(this.configFilePath);
  }

  public checkRuntimeEnvModified(): boolean {
    const nextSignature = this.getRuntimeEnvSignature();
    return nextSignature !== this.runtimeEnvSignature && nextSignature !== this.failedRuntimeEnvSignature;
  }

  public captureRuntimeEnvSignature(): string {
    return this.getRuntimeEnvSignature();
  }

  public markRuntimeEnvObserved(signature: string): void {
    this.runtimeEnvSignature = signature;
    this.failedRuntimeEnvSignature = undefined;
  }

  public markRuntimeEnvAttempted(signature: string): void {
    this.failedRuntimeEnvSignature = signature;
  }

  private getRuntimeEnvSignature(): string {
    try {
      const stats = fs.statSync(this.getRuntimeEnvFilePath());
      return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    } catch (error) {
      const code = (error as ErrnoException).code;
      if (code === 'ENOENT') return 'missing';
      return `error:${code ?? 'unknown'}`;
    }
  }

  public checkFileModified(): boolean {
    try {
      const stats = fs.statSync(this.configFilePath);
      const currentModified = stats.mtime.getTime();

      if (currentModified !== this.lastModified) {
        this.lastModified = currentModified;
        return true;
      }
      return false;
    } catch (error) {
      // For file modification checking, returning false is reasonable behavior
      // when file doesn't exist or can't be accessed - there's nothing to compare
      const errorCode = (error as ErrnoException).code;
      if (errorCode === 'ENOENT' || errorCode === 'EACCES') {
        logger.debug('configLoader.cannot.check.file.modification.time.for.59fe199f');
        return false;
      }
      logger.warn('configLoader.failed.to.check.file.modification.time.bdf720cd', { error: error });
      return false;
    }
  }

  private loadRawConfigResult(): RawConfigLoadResult {
    const frozen = getFrozenRuntimeBootstrap(this.configFilePath);
    if (frozen) return { config: frozen.mcpConfig, lastModified: 0, schemaInjected: false };
    try {
      const stats = fs.statSync(this.configFilePath);
      const lastModified = stats.mtime.getTime();
      this.lastModified = lastModified;
      const rawConfigData = fs.readFileSync(this.configFilePath, 'utf8');
      const config = JSON.parse(rawConfigData) as Record<string, unknown>;
      let schemaInjected = false;

      // Ensure $schema field is present for IDE autocompletion
      if (config && typeof config === 'object' && !('$schema' in config)) {
        config.$schema = MCP_CONFIG_SCHEMA_URL;
        schemaInjected = true;

        // Log the enhancement for debugging and transparency
        debugIf(() => ({ message: 'configLoader.added.schema.property.to.config.for.ide.autocompletion.6c801f82' }));
      }

      return { config, lastModified, schemaInjected };
    } catch (error) {
      logger.error('configLoader.loadrawconfigresult.diagnostic.3af0e367', { error: error });
      throw error;
    }
  }

  public loadRawConfig(): unknown {
    return this.loadRawConfigResult().config;
  }

  public validateServerConfig(serverName: string, config: unknown): MCPServerParams {
    try {
      const validated = transportConfigSchema.parse(config);
      if (validated.preparation) validatePreparationConfig(validated.preparation);
      return validated;
    } catch (error) {
      throw new Error(getValidationErrorMessage(`Invalid configuration for server '${serverName}'`, error));
    }
  }

  public validateGlobalConfig(config: unknown): GlobalTransportConfig {
    try {
      return globalTransportConfigSchema.parse(config);
    } catch (error) {
      throw new Error(getValidationErrorMessage('Invalid global configuration', error));
    }
  }

  public validateAppConfig(config: unknown): ApplicationConfig {
    try {
      return applicationConfigSchema.parse(config);
    } catch (error) {
      throw new Error(getValidationErrorMessage('Invalid app configuration', error));
    }
  }

  public loadAppConfig(): ApplicationConfig {
    // Check for legacy app key in mcp.json and warn
    try {
      warnIfLegacyAppConfig(this.loadRawConfig(), this.configFilePath);
    } catch (_error) {
      logger.debug('configLoader.could.not.check.for.legacy.app.key.5cb7a5d5');
    }

    return this.loadAppConfigFromToml();
  }

  public loadAppConfigFromToml(): ApplicationConfig {
    const tomlPath = path.join(path.dirname(this.configFilePath), 'config.toml');
    return loadAppConfigFromTomlPath(tomlPath);
  }

  public loadParsedConfig(options?: LoadParsedConfigOptions): LoadedMcpConfig {
    let rawResult: RawConfigLoadResult;
    try {
      rawResult = this.loadRawConfigResult();
    } catch (error) {
      const errorMsg = `Failed to load raw configuration: ${error instanceof Error ? error.message : String(error)}`;
      logger.error('configLoader.loadparsedconfig.diagnostic.9ed41a05', { error: error });
      throw new Error(errorMsg, { cause: error });
    }

    const processedConfig = rawResult.config;

    if (!processedConfig || typeof processedConfig !== 'object') {
      const errorMsg = 'Invalid configuration format';
      logger.error('configLoader.loadparsedconfig.diagnostic.9ed41a05');
      throw new Error(errorMsg);
    }

    const configObj = processedConfig as Record<string, unknown>;
    const rawGlobal = configObj.serverDefaults;
    warnForUnknownGlobalConfigKeys(rawGlobal);
    let globalConfig: GlobalTransportConfig = {};
    if (rawGlobal !== undefined) {
      try {
        globalConfig = this.validateGlobalConfig(rawGlobal);
      } catch (_error) {
        logger.warn('configLoader.ignoring.invalid.serverdefaults.configuration.56393432', { error: _error });
      }
    }

    warnIfLegacyAppConfig(configObj, this.configFilePath);
    const appConfig = options?.includeAppConfig === false ? {} : this.loadAppConfigFromToml();

    const rawServers = normalizeRawServerConfigs(configObj.mcpServers);
    const templateServerNames = new Set(Object.keys(normalizeRawServerConfigs(configObj.mcpTemplates)));
    const validatedServers: Record<string, MCPServerParams> = {};

    for (const [serverName, serverConfig] of Object.entries(rawServers)) {
      try {
        // Validate the raw server first, then re-validate after applying serverDefaults
        // so merged config errors are surfaced instead of silently accepted.
        const validatedServerConfig = this.validateServerConfig(serverName, serverConfig);
        const mergedConfig = mergeGlobalAndServerConfig(globalConfig, validatedServerConfig);
        validatedServers[serverName] = this.validateServerConfig(serverName, mergedConfig);
        debugIf(() => ({
          message: 'configLoader.validated.configuration.for.server.190b0b32',
          meta: { serverName: serverName },
        }));
      } catch (_error) {
        logger.error('configLoader.configuration.validation.failed.fdd8b126', { error: _error });
        writeLocalDiagnostic('warn', 'config.server.rejected', () => ({
          source: this.configFilePath,
          serverName,
          stage: 'validate',
          errorType: _error instanceof Error ? 'Error' : 'unknown',
        }));
      }
    }

    const conflictingServers: string[] = [];
    for (const serverName of Object.keys(validatedServers)) {
      if (templateServerNames.has(serverName)) {
        conflictingServers.push(serverName);
        delete validatedServers[serverName];
      }
    }

    if (conflictingServers.length > 0) {
      logger.warn('configLoader.ignoring.static.server.s.that.conflict.with.template.servers.18d2369c');
    }

    writeLocalDiagnostic('debug', 'config.validation.completed', () => ({
      source: this.configFilePath,
      declaredCount: Object.keys(rawServers).length,
      acceptedServers: Object.keys(validatedServers),
      conflictingServers,
    }));
    return {
      rawConfig: rawResult.config as Record<string, unknown>,
      processedConfig: configObj,
      globalConfig,
      appConfig,
      rawServers,
      validatedServers,
      lastModified: rawResult.lastModified,
      schemaInjected: rawResult.schemaInjected,
    };
  }

  public loadParsedConfigWithEnvSubstitution(): LoadedMcpConfig {
    return this.loadParsedConfig();
  }

  public loadConfigWithEnvSubstitution(): Record<string, MCPServerParams> {
    return this.loadParsedConfigWithEnvSubstitution().validatedServers;
  }

  public getTransportConfig(transportConfig: Record<string, MCPServerParams>): Record<string, MCPServerParams> {
    const filtered: Record<string, MCPServerParams> = {};
    for (const [serverName, serverParams] of Object.entries(transportConfig)) {
      if (!serverParams.disabled) {
        filtered[serverName] = serverParams;
      }
    }
    return filtered;
  }

  public getAvailableTags(transportConfig: Record<string, MCPServerParams>): string[] {
    const tags = new Set<string>();

    for (const serverParams of Object.values(transportConfig)) {
      if (serverParams.disabled) continue;
      if (serverParams.tags?.[Symbol.iterator]) {
        for (const tag of serverParams.tags) tags.add(tag);
      }
    }

    return Array.from(tags).sort();
  }

  public isReloadEnabled(): boolean {
    const agentConfig = AgentConfigManager.getInstance();
    return agentConfig.get('features').configReload;
  }
}
