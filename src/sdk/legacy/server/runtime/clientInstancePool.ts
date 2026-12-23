import { setTimeout } from 'node:timers/promises';

import { projectPaths } from '@src/application/projectLifecycle.js';
import { getRuntimeScopeEnvironment } from '@src/config/runtimeScopeEnv.js';
import { createRuntimeTargetFingerprint } from '@src/config/runtimeTargetFingerprint.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { BackendStdioSupervisor, type BackendSupervisionSnapshot } from '@src/core/server/backendStdioSupervisor.js';
import {
  createTemplateInstanceId,
  resolveTemplateInstanceId,
  serializePoolIdentity,
  templateRuntimeHash,
} from '@src/core/server/templateIdentity.js';
import type { MCPServerParams } from '@src/core/types/transport.js';
import logger, { debugIf, infoIf } from '@src/logger/logger.js';
import type { AuthProviderTransport } from '@src/sdk/legacy/client/runtime/legacyTransport.js';
import { HandlebarsTemplateRenderer } from '@src/template/handlebarsTemplateRenderer.js';
import type { ContextData } from '@src/types/context.js';

import { createPooledClientInstance } from './clientInstanceFactory.js';
import { ClientPoolOptions, DEFAULT_POOL_OPTIONS, PooledClientInstance } from './clientInstancePoolTypes.js';

export type { ClientPoolOptions, PooledClientInstance };

interface PendingCreation {
  runtimeFingerprint: string;
  promise: Promise<PooledClientInstance>;
}

class StaleRuntimeEnvironmentError extends Error {}

/**
 * Manages a pool of MCP client instances created from templates
 *
 * This class handles:
 * - Creating new client instances from templates with specific variables
 * - Reusing existing instances when template variables match
 * - Managing client connections per instance
 * - Cleaning up idle instances to free resources
 */
export class ClientInstancePool {
  private readonly failedRemovals = new WeakSet<PooledClientInstance>();
  private readonly projectReleases = new WeakSet<PooledClientInstance>();
  private readonly processIdentities = new WeakMap<PooledClientInstance, Map<AuthProviderTransport, number>>();
  private readonly gracefulStops = new WeakSet<AuthProviderTransport>();
  private instances = new Map<string, PooledClientInstance>();
  private templateToInstances = new Map<string, Set<string>>();
  private options: ClientPoolOptions;
  private pendingCreations = new Map<string, PendingCreation>();
  private reservedCreationsByTemplate = new Map<string, number>();
  private reservedCreationCount = 0;
  private removalOperations = new Map<string, Promise<void>>();
  private supervisionPublisher?: (instance: PooledClientInstance, snapshot: BackendSupervisionSnapshot) => void;
  private isShuttingDown = false;
  private shutdownPromise?: Promise<void>;

  constructor(options: Partial<ClientPoolOptions> = {}) {
    this.options = { ...DEFAULT_POOL_OPTIONS, ...options };

    debugIf(() => ({ message: 'clientInstancePool.clientinstancepool.initialized.bc827c78' }));
  }

  setSupervisionPublisher(
    publisher: (instance: PooledClientInstance, snapshot: BackendSupervisionSnapshot) => void,
  ): void {
    this.supervisionPublisher = publisher;
  }

  /**
   * Creates or retrieves a client instance for the given template and variables
   */
  async getOrCreateClientInstance(
    templateName: string,
    templateConfig: MCPServerParams,
    context: ContextData,
    clientId: string,
    options?: {
      shareable?: boolean;
      perClient?: boolean;
      idleTimeout?: number;
    },
  ): Promise<PooledClientInstance> {
    this.assertActive();

    // Render template with context data
    const renderer = new HandlebarsTemplateRenderer();
    const renderedConfig = renderer.renderTemplate(templateConfig, context);
    // Constant commands can still depend on checkout state. Scope both routing and pooling.
    const paths = templateConfig.projectTarget?.mode === 'independent' ? [] : projectPaths(context);
    const runtimeHash = templateRuntimeHash(renderedConfig);
    const renderedHash = paths.length ? templateRuntimeHash({ paths, runtimeHash }) : runtimeHash;

    // Debug logging to verify template rendering
    debugIf(() => ({
      message: 'clientInstancePool.template.rendering.details.9f3abae5',
      meta: { clientId: clientId },
    }));

    infoIf(() => ({
      message: 'clientInstancePool.processing.template.for.client.instance.b0d9550d',
      meta: { clientId, templateName, templateId: templateName },
    }));

    // Get template configuration with proper defaults
    const templateSettings = this.getTemplateSettings(templateConfig, options);
    const instanceKey = this.createInstanceKey(
      templateName,
      renderedHash,
      templateSettings.perClient || !templateSettings.shareable ? clientId : undefined,
    );
    logger.info('clientInstancePool.template.renderedhash.instance.key.78f982b5', {
      templateName,
      templateId: templateName,
      renderedHash,
      instanceKey,
      shareable: templateSettings.shareable,
      perClient: templateSettings.perClient,
      idleTimeout: templateSettings.idleTimeout,
    });

    while (true) {
      const runtimeFingerprint = this.createRuntimeFingerprint(renderedConfig);
      const existingInstance = this.instances.get(instanceKey);
      if (existingInstance?.status === 'terminating') {
        await this.removeInstance(instanceKey);
        continue;
      }
      if (existingInstance) {
        if (existingInstance.runtimeFingerprint !== runtimeFingerprint) {
          await this.removeInstance(instanceKey);
          continue;
        }
        if (templateSettings.shareable || existingInstance.clientIds.has(clientId)) {
          return this.addClientToInstance(existingInstance, clientId);
        }
      }

      const pendingCreation = this.pendingCreations.get(instanceKey);
      if (pendingCreation) {
        try {
          const instance = await pendingCreation.promise;
          const currentFingerprint = this.createRuntimeFingerprint(renderedConfig);
          if (
            pendingCreation.runtimeFingerprint === currentFingerprint &&
            instance.runtimeFingerprint === currentFingerprint &&
            instance.status !== 'terminating'
          ) {
            return this.addClientToInstance(instance, clientId);
          }
          if (this.instances.get(instanceKey) === instance) {
            await this.removeInstance(instanceKey);
          }
        } catch (error) {
          if (
            !(error instanceof StaleRuntimeEnvironmentError) &&
            pendingCreation.runtimeFingerprint === this.createRuntimeFingerprint(renderedConfig)
          ) {
            throw error;
          }
        }
        continue;
      }

      const instancePromise = (async (): Promise<PooledClientInstance> => {
        this.reserveCreation(templateName, templateSettings.maxInstances);
        try {
          const instance = await createPooledClientInstance({
            instanceId: createTemplateInstanceId(),
            instanceKey,
            templateName,
            processedConfig: renderedConfig,
            renderedHash,
            runtimeFingerprint,
            clientId,
            idleTimeout: templateSettings.idleTimeout,
          });
          if (this.isShuttingDown) {
            await this.disposeInstance(instance);
            throw new Error('ClientInstancePool is shutting down');
          }
          if (this.createRuntimeFingerprint(renderedConfig) !== runtimeFingerprint) {
            await this.disposeInstance(instance);
            throw new StaleRuntimeEnvironmentError();
          }
          this.configureInstanceSupervision(instance);
          this.captureProcessIdentity(instance);
          this.instances.set(instanceKey, instance);
          this.addToTemplateIndex(templateName, instanceKey);

          infoIf(() => ({
            message: 'clientInstancePool.created.new.client.instance.from.template.383bd90b',
            meta: { clientId, templateName, instanceId: instance.id, instanceKey },
          }));
          return instance;
        } finally {
          this.releaseCreationReservation(templateName);
        }
      })();

      const pending = { runtimeFingerprint, promise: instancePromise };
      this.pendingCreations.set(instanceKey, pending);
      try {
        return await instancePromise;
      } catch (error) {
        if (!(error instanceof StaleRuntimeEnvironmentError)) throw error;
      } finally {
        if (this.pendingCreations.get(instanceKey) === pending) {
          this.pendingCreations.delete(instanceKey);
        }
      }
    }
  }

  /**
   * Adds a client to an existing instance
   */
  addClientToInstance(instance: PooledClientInstance, clientId: string): PooledClientInstance {
    if (!instance.clientIds.has(clientId)) {
      instance.clientIds.add(clientId);
      instance.referenceCount++;
      instance.lastUsedAt = new Date();
      instance.status = 'active';

      debugIf(() => ({
        message: 'clientInstancePool.added.client.to.existing.client.instance.c1fc1d9e',
        meta: {
          clientId,
          clientCount: instance.referenceCount,
          templateName: instance.templateName,
          instanceId: instance.id,
          instanceKey: instance.instanceKey,
        },
      }));
    }

    return instance;
  }

  /**
   * Removes a client from an instance
   */
  removeClientFromInstance(instanceKey: string, clientId: string, idleSince: Date = new Date()): void {
    const instance = this.instances.get(instanceKey);
    if (!instance) {
      return;
    }

    if (!instance.clientIds.delete(clientId)) return;
    instance.referenceCount = instance.clientIds.size;

    debugIf(() => ({
      message: 'clientInstancePool.removed.client.from.client.instance.1bece201',
      meta: {
        clientId,
        clientCount: instance.referenceCount,
        templateName: instance.templateName,
        instanceId: instance.id,
        instanceKey: instance.instanceKey,
      },
    }));

    // Mark as idle if no more clients
    if (instance.referenceCount === 0) {
      const supervisionState = instance.supervisor?.snapshot().state;
      if (supervisionState === 'restarting' || supervisionState === 'crash-loop') {
        instance.status = 'terminating';
        void this.removeInstance(instance.instanceKey).catch((error) => {
          logger.warn('clientInstancePool.failed.to.remove.idle.template.instance.after.child.exit.ab6feca9', {
            error,
          });
        });
        return;
      }
      instance.status = 'idle';
      instance.lastUsedAt = idleSince; // Set lastUsedAt to when it became idle

      infoIf(() => ({
        message: 'clientInstancePool.client.instance.marked.as.idle.11131bab',
        meta: {
          templateName: instance.templateName,
          instanceId: instance.id,
          instanceKey,
          idleTimeout: instance.idleTimeout,
        },
      }));
    }
  }

  /**
   * Gets an instance by its key
   */
  getInstance(instanceKey: string): PooledClientInstance | undefined {
    return this.instances.get(instanceKey);
  }

  /**
   * Gets an instance key by its generated instance ID
   */
  getInstanceKeyById(instanceId: string): string | undefined {
    const resolvedId = resolveTemplateInstanceId(
      instanceId,
      Array.from(this.instances.values(), (instance) => instance.id),
    );
    if (!resolvedId) {
      return undefined;
    }

    for (const [instanceKey, instance] of this.instances) {
      if (instance.id === resolvedId) {
        return instanceKey;
      }
    }

    return undefined;
  }

  /**
   * Gets all instances for a specific template
   */
  getTemplateInstances(templateName: string): PooledClientInstance[] {
    const instanceKeys = this.templateToInstances.get(templateName);
    if (!instanceKeys) {
      return [];
    }

    return Array.from(instanceKeys)
      .map((key) => this.instances.get(key))
      .filter((instance): instance is PooledClientInstance => !!instance);
  }

  /**
   * Resolves a full or unambiguous-prefix instance ID within one template.
   */
  resolveTemplateInstance(templateName: string, instanceIdOrPrefix: string): PooledClientInstance | undefined {
    const instances = this.getTemplateInstances(templateName);
    const resolvedId = resolveTemplateInstanceId(
      instanceIdOrPrefix,
      instances.map((instance) => instance.id),
    );
    return resolvedId ? instances.find((instance) => instance.id === resolvedId) : undefined;
  }

  /**
   * Gets all active instances in the pool
   */
  getAllInstances(): PooledClientInstance[] {
    return Array.from(this.instances.values());
  }

  /**
   * Manually removes an instance from the pool
   */
  /** Explicit checkout release requires positive close evidence before forgetting the owned process. */
  async releaseInstance(instanceKey: string): Promise<void> {
    const instance = this.instances.get(instanceKey);
    if (!instance) return;
    if (instance.referenceCount > 0) throw new Error('Backend instance is still shared');
    this.projectReleases.add(instance);
    return this.removeInstance(instanceKey);
  }

  private captureProcessIdentity(instance: PooledClientInstance): void {
    const pid = instance.transport.pid;
    if (!pid) return;
    const known = this.processIdentities.get(instance) ?? new Map<AuthProviderTransport, number>();
    const exit = instance.transport.stdioSupervision?.getLastExit();
    if (exit?.pid === pid) return;
    known.set(instance.transport, pid);
    this.processIdentities.set(instance, known);
  }

  private processAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'ESRCH') return false;
      throw error;
    }
  }

  private trackedProcesses(instance: PooledClientInstance): Map<AuthProviderTransport, number> {
    const identities = this.processIdentities.get(instance) ?? new Map<AuthProviderTransport, number>();
    for (const [transport, pid] of identities) {
      // A recorded child exit is authoritative even if the OS has reused its PID.
      if (transport.stdioSupervision?.getLastExit()?.pid === pid) identities.delete(transport);
    }
    return identities;
  }

  private async waitForProcessExit(instance: PooledClientInstance): Promise<void> {
    const deadline = Date.now() + 500;
    while ([...this.trackedProcesses(instance).values()].some((pid) => this.processAlive(pid))) {
      if (Date.now() >= deadline) throw new Error('Owned backend process exit is not confirmed');
      await setTimeout(10);
    }
  }

  private async closeProjectInstance(instance: PooledClientInstance): Promise<void> {
    const pid = this.trackedProcesses(instance).get(instance.transport);
    if (instance.processedConfig.type === 'stdio' && instance.transport.pid === undefined)
      throw new Error('Owned backend process identity is unavailable');
    // SDK close escalates to SIGKILL. Request graceful termination before calling it.
    if (pid && this.processAlive(pid)) {
      if (instance.transport.pid !== pid) throw new Error('Owned backend process handle was cleared before exit');
      if (process.platform === 'win32') throw new Error('Graceful backend shutdown is unavailable on this platform');
      if (!this.gracefulStops.has(instance.transport)) {
        this.gracefulStops.add(instance.transport);
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          if ((error as { code?: string }).code !== 'ESRCH') throw error;
        }
      }
      const deadline = Date.now() + 500;
      while (this.processAlive(pid) && Date.now() < deadline) await setTimeout(10);
      if (this.processAlive(pid)) throw new Error('Owned backend process exit is not confirmed');
    }
    await instance.client.close();
    await instance.transport.close();
  }

  async removeInstance(instanceKey: string): Promise<void> {
    const instance = this.instances.get(instanceKey);
    if (!instance) {
      return;
    }

    // Make the removal visible before yielding so concurrent lookups cannot
    // attach new memberships to an instance that is already being closed.
    this.captureProcessIdentity(instance);
    instance.status = 'terminating';
    return this.scheduleRemoval(instanceKey, instance);
  }

  private scheduleRemoval(instanceKey: string, instance: PooledClientInstance): Promise<void> {
    const previousRemoval = this.removalOperations.get(instanceKey) ?? Promise.resolve();
    const removal = previousRemoval
      .catch(() => undefined)
      .then(() => this.removeCapturedInstance(instanceKey, instance))
      .catch((error) => {
        this.failedRemovals.add(instance);
        throw error;
      });
    this.removalOperations.set(instanceKey, removal);
    void removal.then(
      () => {
        if (this.removalOperations.get(instanceKey) === removal) {
          this.removalOperations.delete(instanceKey);
        }
      },
      () => {
        if (this.removalOperations.get(instanceKey) === removal) {
          this.removalOperations.delete(instanceKey);
        }
      },
    );
    return removal;
  }

  private async removeCapturedInstance(instanceKey: string, instance: PooledClientInstance): Promise<void> {
    if (this.instances.get(instanceKey) !== instance) {
      return;
    }

    instance.status = 'terminating';
    await instance.supervisor?.stop();

    if (this.projectReleases.has(instance)) await this.closeProjectInstance(instance);
    else if (!(await this.disposeInstance(instance))) throw new Error('Owned backend close is not confirmed');
    await this.waitForProcessExit(instance);

    if (this.instances.get(instanceKey) === instance) {
      this.instances.delete(instanceKey);
      this.removeFromTemplateIndex(instance.templateName, instanceKey);
    }

    infoIf(() => ({
      message: 'clientInstancePool.removed.client.instance.from.pool.0595d1e2',
      meta: { clientCount: instance.referenceCount },
    }));
  }

  canRetryRemoval(instance: PooledClientInstance): boolean {
    return this.failedRemovals.has(instance) && instance.referenceCount === 0;
  }

  /**
   * Forces cleanup of idle instances
   */
  async cleanupIdleInstances(): Promise<void> {
    const now = new Date();
    const instancesToRemove: string[] = [];

    for (const [instanceKey, instance] of this.instances) {
      const idleTime = now.getTime() - instance.lastUsedAt.getTime();

      // Use instance-specific timeout if available, otherwise use pool-wide timeout
      const timeoutThreshold = instance.idleTimeout ?? this.options.idleTimeout!;

      if (this.canRetryRemoval(instance)) {
        instancesToRemove.push(instanceKey);
        continue;
      }
      if (instance.status === 'idle' && idleTime >= timeoutThreshold) {
        instancesToRemove.push(instanceKey);
      }
    }

    if (instancesToRemove.length > 0) {
      infoIf(() => ({
        message: 'clientInstancePool.cleaning.up.idle.client.instances.e51e9e32',
        meta: { count: instancesToRemove.length },
      }));

      await Promise.all(instancesToRemove.map((key) => this.removeInstance(key)));
    }
  }

  /**
   * Shuts down the instance pool and cleans up all resources
   */
  async shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.isShuttingDown = true;
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    await Promise.allSettled(Array.from(this.pendingCreations.values(), ({ promise }) => promise));

    await Promise.allSettled(
      Array.from(this.instances, ([instanceKey, instance]) => this.scheduleRemoval(instanceKey, instance)),
    );
    await Promise.allSettled(Array.from(this.removalOperations.values()));

    this.instances.clear();
    this.templateToInstances.clear();
    this.pendingCreations.clear();
    this.reservedCreationsByTemplate.clear();
    this.reservedCreationCount = 0;
    this.removalOperations.clear();

    debugIf(() => ({ message: 'clientInstancePool.clientinstancepool.shutdown.complete.929283e2' }));
  }

  private assertActive(): void {
    if (this.isShuttingDown) {
      throw new Error('ClientInstancePool is shutting down');
    }
  }

  private createRuntimeFingerprint(config: MCPServerParams): string {
    return createRuntimeTargetFingerprint(
      config,
      getRuntimeScopeEnvironment(),
      AgentConfigManager.getInstance().isEnvSubstitutionEnabled(),
    );
  }

  private async disposeInstance(instance: PooledClientInstance): Promise<boolean> {
    let confirmed = true;
    try {
      await instance.client.close();
    } catch (_error) {
      confirmed = false;
      logger.warn('clientInstancePool.error.closing.client.for.instance.55a390b9', { error: _error });
    }
    try {
      await instance.transport.close();
    } catch (_error) {
      confirmed = false;
      logger.warn('clientInstancePool.error.closing.transport.for.instance.312c23b4', { error: _error });
    }
    return confirmed;
  }

  async restartInstance(instance: PooledClientInstance): Promise<BackendSupervisionSnapshot> {
    if (!instance.supervisor) {
      throw new Error(`Template instance ${instance.id} does not have stdio supervision enabled`);
    }
    await instance.supervisor.restartNow();
    return instance.supervisor.snapshot();
  }

  private configureInstanceSupervision(instance: PooledClientInstance): void {
    const metadata = instance.transport.stdioSupervision;
    if (!metadata) return;

    const supervisor =
      instance.supervisor ??
      new BackendStdioSupervisor({
        backendId: `template:${instance.templateName}:${instance.id}`,
        policy: metadata.policy,
        initialPid: (instance.transport as AuthProviderTransport & { pid?: number }).pid ?? null,
        recover: async (signal) => {
          const currentClient = instance.client;
          currentClient.onclose = undefined;
          try {
            await currentClient.close();
          } catch (_error) {
            debugIf(() => ({ message: 'clientInstancePool.could.not.close.template.instance.879417ae' }));
          }
          if (signal.aborted || instance.status === 'terminating') {
            throw new Error(`Template recovery cancelled for ${instance.id}`);
          }

          const clientId = instance.clientIds.values().next().value as string | undefined;
          if (!clientId) {
            throw new Error(`Template instance ${instance.id} has no active memberships`);
          }
          const candidate = await createPooledClientInstance({
            instanceId: instance.id,
            instanceKey: instance.instanceKey,
            templateName: instance.templateName,
            processedConfig: instance.processedConfig,
            renderedHash: instance.renderedHash,
            runtimeFingerprint: instance.runtimeFingerprint,
            clientId,
            idleTimeout: instance.idleTimeout,
          });
          const dispose = async (): Promise<void> => {
            candidate.client.onclose = undefined;
            await candidate.client.close().catch(() => candidate.transport.close().catch(() => undefined));
          };
          return {
            pid: (candidate.transport as AuthProviderTransport & { pid?: number | null }).pid ?? null,
            activate: () => {
              instance.client = candidate.client;
              instance.transport = candidate.transport;
              this.captureProcessIdentity(instance);
              this.configureInstanceSupervision(instance);
            },
            dispose,
          };
        },
        onStateChange: (snapshot) => {
          instance.supervision = snapshot;
          if (snapshot.state === 'restarting') instance.status = 'restarting';
          if (snapshot.state === 'crash-loop') instance.status = 'crash-loop';
          if (snapshot.state === 'connected') instance.status = instance.referenceCount > 0 ? 'active' : 'idle';
          if (snapshot.state === 'stopped') instance.status = 'terminating';
          logger.info('clientInstancePool.template.backend.stdio.supervision.state.changed.for.841a0aba', {
            attempt: snapshot.attempt,
            error: snapshot.lastError,
          });
          this.supervisionPublisher?.(instance, snapshot);
        },
      });
    instance.supervisor = supervisor;
    instance.supervision = supervisor.snapshot();

    const client = instance.client;
    client.onclose = () => {
      if (instance.client !== client || instance.status === 'terminating') return;
      if (instance.referenceCount === 0) {
        instance.status = 'terminating';
        void this.removeInstance(instance.instanceKey).catch((error) => {
          logger.warn('clientInstancePool.failed.to.remove.idle.template.instance.after.child.exit.ab6feca9', {
            error: error,
          });
        });
        return;
      }
      supervisor.handleUnexpectedExit(
        instance.transport.stdioSupervision?.getLastExit() ?? {
          code: null,
          signal: null,
          pid: (instance.transport as AuthProviderTransport & { pid?: number | null }).pid ?? null,
          at: new Date(),
        },
      );
    };
  }

  /**
   * Gets pool statistics for monitoring
   */
  getStats(): {
    totalInstances: number;
    activeInstances: number;
    idleInstances: number;
    templateCount: number;
    totalClients: number;
  } {
    const instances = Array.from(this.instances.values());
    const activeCount = instances.filter((i) => i.status === 'active').length;
    const idleCount = instances.filter((i) => i.status === 'idle').length;
    const totalClients = instances.reduce((sum, i) => sum + i.referenceCount, 0);

    return {
      totalInstances: instances.length,
      activeInstances: activeCount,
      idleInstances: idleCount,
      templateCount: this.templateToInstances.size,
      totalClients,
    };
  }

  /**
   * Gets template configuration with proper defaults
   */
  private getTemplateSettings(
    templateConfig: MCPServerParams,
    options?: {
      shareable?: boolean;
      perClient?: boolean;
      idleTimeout?: number;
    },
  ): {
    shareable: boolean;
    perClient: boolean;
    idleTimeout: number;
    maxInstances: number;
  } {
    // Apply defaults if template configuration is undefined
    if (!templateConfig.template) {
      return {
        shareable: options?.shareable !== false, // Default to true
        perClient: options?.perClient === true, // Default to false
        idleTimeout: options?.idleTimeout ?? this.options.idleTimeout!,
        maxInstances: this.options.maxInstances!,
      };
    }

    return {
      shareable: templateConfig.template.shareable !== false, // Default to true
      perClient: templateConfig.template.perClient === true, // Default to false
      idleTimeout: templateConfig.template.idleTimeout ?? options?.idleTimeout ?? this.options.idleTimeout!,
      maxInstances: templateConfig.template.maxInstances ?? this.options.maxInstances!,
    };
  }

  /**
   * Creates a unique instance key from template name and variable hash
   */
  private createInstanceKey(templateName: string, variableHash: string, clientId?: string): string {
    return serializePoolIdentity({ templateName, renderedHash: variableHash, sessionId: clientId });
  }

  /**
   * Checks if creating a new instance would exceed limits
   */
  private reserveCreation(templateName: string, maxInstances: number): void {
    // Check per-template limit
    if (maxInstances > 0) {
      const templateInstances = this.getTemplateInstances(templateName);
      const activeCount = templateInstances.filter((instance) => instance.status !== 'terminating').length;
      const reservedCount = this.reservedCreationsByTemplate.get(templateName) ?? 0;

      if (activeCount + reservedCount >= maxInstances) {
        throw new Error(`Maximum instances (${maxInstances}) reached for template '${templateName}'`);
      }
    }

    // Check total limit
    if (this.options.maxTotalInstances && this.options.maxTotalInstances > 0) {
      const activeCount = Array.from(this.instances.values()).filter(
        (instance) => instance.status !== 'terminating',
      ).length;

      if (activeCount + this.reservedCreationCount >= this.options.maxTotalInstances) {
        throw new Error(`Maximum total instances (${this.options.maxTotalInstances}) reached`);
      }
    }

    this.reservedCreationsByTemplate.set(templateName, (this.reservedCreationsByTemplate.get(templateName) ?? 0) + 1);
    this.reservedCreationCount++;
  }

  private releaseCreationReservation(templateName: string): void {
    const reservedCount = this.reservedCreationsByTemplate.get(templateName) ?? 0;
    if (reservedCount <= 1) {
      this.reservedCreationsByTemplate.delete(templateName);
    } else {
      this.reservedCreationsByTemplate.set(templateName, reservedCount - 1);
    }
    this.reservedCreationCount--;
  }

  /**
   * Adds an instance to the template index
   */
  private addToTemplateIndex(templateName: string, instanceKey: string): void {
    if (!this.templateToInstances.has(templateName)) {
      this.templateToInstances.set(templateName, new Set());
    }
    this.templateToInstances.get(templateName)!.add(instanceKey);
  }

  /**
   * Removes an instance from the template index
   */
  private removeFromTemplateIndex(templateName: string, instanceKey: string): void {
    const instanceKeys = this.templateToInstances.get(templateName);
    if (instanceKeys) {
      instanceKeys.delete(instanceKey);
      if (instanceKeys.size === 0) {
        this.templateToInstances.delete(templateName);
      }
    }
  }
}
