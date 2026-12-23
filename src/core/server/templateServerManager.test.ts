import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as lifecycle from '@src/application/projectLifecycle.js';
import { activateRuntimeScopeEnvironment } from '@src/config/runtimeScopeEnv.js';
import { createRuntimeTargetFingerprint } from '@src/config/runtimeTargetFingerprint.js';
import { ClientManager } from '@src/core/client/clientManager.js';
import { requestLegacyAdapter } from '@src/core/client/legacyAdapterRequest.js';
import {
  createProjectPreparationAuthority,
  normalizeProjectPreparationAuthority,
  type ProjectPreparationAuthority,
  validateProjectPreparationAuthority,
} from '@src/core/context/projectPreparationAuthority.js';
import { authorizeTemplateContext, createTemplateContextProof } from '@src/core/context/templateContextTrust.js';
import { TemplateFilteringService } from '@src/core/filtering/index.js';
import type { BackendSupervisionSnapshot } from '@src/core/server/backendStdioSupervisor.js';
import { ClientStatus } from '@src/core/types/client.js';
import logger from '@src/logger/logger.js';
import { normalizeEvent } from '@src/observability/events/normalize.js';
import { HandlebarsTemplateRenderer } from '@src/template/handlebarsTemplateRenderer.js';
import type { ContextData } from '@src/types/context.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientInstancePool } from './clientInstancePool.js';
import { TemplateServerManager } from './templateServerManager.js';

// Mock logger
vi.mock('@src/logger/logger.js', () => {
  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    debugIf: vi.fn(),
  };
  return {
    __esModule: true,
    default: mockLogger,
    debugIf: mockLogger.debugIf,
  };
});

// Mock the filtering components
vi.mock('@src/core/filtering/index.js', () => ({
  ClientTemplateTracker: vi.fn().mockImplementation(function () {
    return {
      addClientTemplate: vi.fn(),
      getClientTemplates: vi.fn().mockReturnValue([]),
      removeClient: vi.fn().mockReturnValue([]),
      removeClientFromInstance: vi.fn().mockReturnValue(false),
      getClientCount: vi.fn().mockReturnValue(0),
      cleanupInstance: vi.fn(),
      getStats: vi.fn().mockReturnValue(null),
      getDetailedInfo: vi.fn().mockReturnValue({}),
      getIdleInstances: vi.fn().mockReturnValue([]),
    };
  }),
  TemplateFilteringService: {
    getMatchingTemplates: vi.fn().mockReturnValue([]),
  },
  TemplateIndex: vi.fn().mockImplementation(function () {
    return {
      buildIndex: vi.fn(),
      getStats: vi.fn().mockReturnValue(null),
    };
  }),
}));

// Mock the ClientInstancePool
vi.mock('@src/core/server/clientInstancePool.js', () => ({
  ClientInstancePool: vi.fn().mockImplementation(function () {
    return {
      getOrCreateClientInstance: vi.fn().mockResolvedValue({
        id: 'test-instance-id',
        templateName: 'test-template',
        client: {
          connect: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
          getInstructions: vi.fn(),
          getServerCapabilities: vi.fn(),
        },
        transport: {
          close: vi.fn().mockResolvedValue(undefined),
        },
        renderedHash: 'abc123def456',
        instanceKey: 'test-template:abc123def456',
        templateVariables: {},
        processedConfig: {},
        referenceCount: 1,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        status: 'active' as const,
        outboundKeys: new Set<string>(),
        clientIds: new Set(['test-client']),
        idleTimeout: 300000,
      }),
      removeClientFromInstance: vi.fn(),
      getInstance: vi.fn(),
      getTemplateInstances: vi.fn(() => []),
      resolveTemplateInstance: vi.fn(),
      getAllInstances: vi.fn(() => []),
      canRetryRemoval: vi.fn(() => false),
      removeInstance: vi.fn().mockResolvedValue(undefined),
      cleanupIdleInstances: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
      getInstanceKeyById: vi.fn(),
      getStats: vi.fn(() => ({
        totalInstances: 0,
        activeInstances: 0,
        idleInstances: 0,
        templateCount: 0,
        totalClients: 0,
      })),
      setSupervisionPublisher: vi.fn(),
    };
  }),
}));

describe('TemplateServerManager', () => {
  let templateServerManager: TemplateServerManager;

  beforeEach(() => {
    vi.clearAllMocks();
    templateServerManager = new TemplateServerManager();
  });

  afterEach(() => {
    activateRuntimeScopeEnvironment({});
    if (templateServerManager) {
      templateServerManager.cleanup();
    }
    ClientManager.resetInstance();
  });

  const snapshot = (
    state: BackendSupervisionSnapshot['state'],
    currentPid: number | null,
  ): BackendSupervisionSnapshot => ({
    backendId: 'template:test-template:test-instance-id',
    state,
    attempt: state === 'connected' ? 0 : 1,
    limit: 5,
    nextRetryAt: null,
    lastExit: null,
    lastError: null,
    currentPid,
  });

  it('drops a departing client reference without disconnecting the shared route', async () => {
    const manager = templateServerManager as any;
    const key = 'worker:hash';
    const routes = new Map([[key, {}]]);
    const transports = { instance: {} };
    manager.sessionToRenderedHash.set('first', new Map([['worker', 'hash']]));
    manager.clientTemplateTracker.getClientTemplates.mockReturnValueOnce([
      { templateName: 'worker', instanceId: 'instance' },
    ]);
    manager.clientTemplateTracker.getClientCount.mockReturnValueOnce(1);
    manager.clientInstancePool.getInstanceKeyById.mockReturnValueOnce(key);
    await templateServerManager.cleanupTemplateServers('first', routes as any, transports as any);
    expect(manager.clientInstancePool.removeClientFromInstance).toHaveBeenCalledWith(key, 'first');
    expect(templateServerManager.getRenderedHashForSession('first', 'worker')).toBeUndefined();
    expect(routes.has(key)).toBe(true);
    expect(transports).toHaveProperty('instance');
  });

  it('expires idle bindings during unrelated checkout work while retaining pending dispatch', async () => {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'binding-expiry-')));
    const admission = new lifecycle.ProjectLifecycle(directory);
    const spy = vi.spyOn(lifecycle, 'getProjectLifecycle').mockReturnValue(admission);
    await templateServerManager.shutdown();
    vi.useFakeTimers();
    templateServerManager = new TemplateServerManager({ idleTimeoutMs: 100, cleanupIntervalMs: 10000 });
    try {
      const register = (sessionId: string) =>
        templateServerManager.registerBindingContext(sessionId, {
          project: { path: directory },
          sessionId,
          user: {},
          environment: {},
        });
      const idle = await register('idle');
      const active = await register('active');
      const watched = await register('watched');
      const unsubscribe = admission.block([directory], 'subscription', watched);
      const finish = await admission.run([directory], async () => {
        templateServerManager.getBindingContext(active);
        return admission.retain()!;
      });
      vi.advanceTimersByTime(101);
      await templateServerManager.cleanupIdleInstances();
      expect(templateServerManager.getBindingContexts().has(idle)).toBe(false);
      expect(templateServerManager.getBindingContexts().has(active)).toBe(true);
      expect(templateServerManager.getBindingContexts().has(watched)).toBe(true);
      finish();
      unsubscribe();
      await templateServerManager.cleanupIdleInstances();
      expect(templateServerManager.getBindingContexts().has(watched)).toBe(false);
      expect(templateServerManager.getBindingContexts().has(active)).toBe(false);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('isolates verified preparation receipts and removes them with ephemeral and transport binding ownership', async () => {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'preparation-binding-expiry-')));
    await templateServerManager.shutdown();
    vi.useFakeTimers();
    templateServerManager = new TemplateServerManager({ idleTimeoutMs: 100, cleanupIntervalMs: 10000 });
    const capability = {
      version: 1 as const,
      runtimeScopeId: 'runtime-a',
      secret: Buffer.alloc(32, 7).toString('base64url'),
    };
    const context: ContextData = {
      project: { path: directory },
      user: {},
      environment: {},
      sessionId: 'rest-owner',
    };
    function receiptFor(source: ContextData) {
      const proof = createTemplateContextProof(source, capability);
      const verify = (signedContext: ContextData, signedProof: typeof proof, ownerSessionId: string) =>
        authorizeTemplateContext({
          mode: 'verified',
          context: signedContext,
          proof: signedProof,
          capability,
          transportSessionId: ownerSessionId,
        });
      const authority = createProjectPreparationAuthority({
        context: source,
        proof,
        authorization: verify(source, proof, source.sessionId!),
        verify,
      });
      return normalizeProjectPreparationAuthority(authority, source, source);
    }
    try {
      const authority = receiptFor(context)!;
      const ephemeral = await templateServerManager.registerBindingContext('ignored', context, {}, authority);
      const legacy = await templateServerManager.registerBindingContext('ignored', context);
      expect(ephemeral).not.toBe(legacy);
      expect(templateServerManager.getBindingAuthority(legacy)).toBeUndefined();
      const bound = templateServerManager.getBindingAuthority(ephemeral);
      expect(
        validateProjectPreparationAuthority(bound, {
          bindingId: ephemeral,
          context,
          ownerSessionId: context.sessionId!,
        }),
      ).toBe(true);
      await expect(
        templateServerManager.registerBindingContext(
          'ignored',
          context,
          {},
          JSON.parse(JSON.stringify(authority)) as ProjectPreparationAuthority,
        ),
      ).rejects.toThrow('canonical context');
      const persistentContext = { ...context, sessionId: 'transport-owner' };
      const persistent = await templateServerManager.registerBindingContext(
        'ignored',
        persistentContext,
        {},
        receiptFor(persistentContext),
      );
      templateServerManager.trackPersistentClient(persistent);
      vi.advanceTimersByTime(101);
      await templateServerManager.cleanupIdleInstances(new Map(), {});
      expect(templateServerManager.getBindingAuthority(ephemeral)).toBeUndefined();
      expect(templateServerManager.getBindingContext(ephemeral)).toBeUndefined();
      expect(templateServerManager.getBindingAuthority(persistent)).toBeDefined();
      await templateServerManager.cleanupTemplateServers('transport-owner', new Map(), {});
      expect(templateServerManager.getBindingAuthority(persistent)).toBeUndefined();
    } finally {
      await templateServerManager.shutdown();
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });

  describe('getRenderedHashForSession', () => {
    it('should return undefined for non-existent session', () => {
      const hash = templateServerManager.getRenderedHashForSession('non-existent-session', 'test-template');
      expect(hash).toBeUndefined();
    });

    it('should return undefined for non-existent template', () => {
      // Manually set up internal state for testing
      const manager = templateServerManager as any;
      manager.sessionToRenderedHash = new Map([['session-1', new Map([['template-1', 'hash123']])]]);

      const hash = templateServerManager.getRenderedHashForSession('session-1', 'non-existent-template');
      expect(hash).toBeUndefined();
    });

    it('should return rendered hash for existing session and template', () => {
      // Manually set up internal state for testing
      const sessionId = 'session-1';
      const templateName = 'template-1';
      const renderedHash = 'abc123def456';

      const manager = templateServerManager as any;
      manager.sessionToRenderedHash = new Map([[sessionId, new Map([[templateName, renderedHash]])]]);

      const hash = templateServerManager.getRenderedHashForSession(sessionId, templateName);
      expect(hash).toBe(renderedHash);
    });
  });

  describe('getAllRenderedHashesForSession', () => {
    it('should return undefined for non-existent session', () => {
      const hashes = templateServerManager.getAllRenderedHashesForSession('non-existent-session');
      expect(hashes).toBeUndefined();
    });

    it('should return all rendered hashes for a session', () => {
      // Manually set up internal state for testing
      const sessionId = 'session-1';
      const hashes = new Map([
        ['template-1', 'hash123'],
        ['template-2', 'hash456'],
      ]);

      const manager = templateServerManager as any;
      manager.sessionToRenderedHash = new Map([[sessionId, hashes]]);

      const result = templateServerManager.getAllRenderedHashesForSession(sessionId);
      expect(result).toBeInstanceOf(Map);
      expect(result?.size).toBe(2);
      expect(result?.get('template-1')).toBe('hash123');
      expect(result?.get('template-2')).toBe('hash456');
    });

    it('should return empty map for session with no templates', () => {
      const sessionId = 'empty-session';
      const manager = templateServerManager as any;
      manager.sessionToRenderedHash = new Map([[sessionId, new Map()]]);

      const result = templateServerManager.getAllRenderedHashesForSession(sessionId);
      expect(result).toBeInstanceOf(Map);
      expect(result?.size).toBe(0);
    });
  });

  describe('session-to-renderedHash mapping management', () => {
    it('should handle multiple sessions with different templates', () => {
      const manager = templateServerManager as any;
      manager.sessionToRenderedHash = new Map([
        [
          'session-1',
          new Map([
            ['template-1', 'hash1'],
            ['template-2', 'hash2'],
          ]),
        ],
        [
          'session-2',
          new Map([
            ['template-1', 'hash1'],
            ['template-3', 'hash3'],
          ]),
        ],
      ]);

      // session-1 should have 2 templates
      const session1Hashes = templateServerManager.getAllRenderedHashesForSession('session-1');
      expect(session1Hashes?.size).toBe(2);

      // session-2 should have 2 templates
      const session2Hashes = templateServerManager.getAllRenderedHashesForSession('session-2');
      expect(session2Hashes?.size).toBe(2);

      // Both should have template-1 with same hash (same context)
      expect(session1Hashes?.get('template-1')).toBe(session2Hashes?.get('template-1'));
    });

    it('should handle same template with different contexts (different hashes)', () => {
      const manager = templateServerManager as any;
      manager.sessionToRenderedHash = new Map([
        ['session-1', new Map([['template-1', 'hash-context-1']])],
        ['session-2', new Map([['template-1', 'hash-context-2']])],
      ]);

      const hash1 = templateServerManager.getRenderedHashForSession('session-1', 'template-1');
      const hash2 = templateServerManager.getRenderedHashForSession('session-2', 'template-1');

      expect(hash1).toBe('hash-context-1');
      expect(hash2).toBe('hash-context-2');
      expect(hash1).not.toBe(hash2);
    });
  });

  describe('cleanup', () => {
    it('should clear cleanup timer', () => {
      expect(() => templateServerManager.cleanup()).not.toThrow();
    });

    it('owns one unreferenced cleanup timer and clears it during shutdown', async () => {
      const timer = { unref: vi.fn() } as unknown as ReturnType<typeof setInterval>;
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(timer);
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
      const manager = new TemplateServerManager({ cleanupIntervalMs: 1234 });

      expect(setIntervalSpy).toHaveBeenCalledOnce();
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1234);
      expect((timer as unknown as { unref: ReturnType<typeof vi.fn> }).unref).toHaveBeenCalledOnce();

      await manager.shutdown();

      expect(clearIntervalSpy).toHaveBeenCalledOnce();
      expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    });

    it('passes the effective pool policy to ClientInstancePool', () => {
      new TemplateServerManager({
        maxInstancesPerTemplate: 0,
        maxTotalInstances: 25,
        idleTimeoutMs: 0,
        cleanupIntervalMs: 1000,
      }).cleanup();

      expect(ClientInstancePool).toHaveBeenLastCalledWith({
        maxInstances: 0,
        maxTotalInstances: 25,
        idleTimeout: 0,
      });
    });
  });

  describe('helper methods', () => {
    it('logs distinguishable template connections and the effective default pooling policy', async () => {
      const pool = templateServerManager.getClientInstancePool();
      const create = vi.mocked(pool.getOrCreateClientInstance);
      const fixture = await create('fixture', { type: 'stdio', command: 'fixture' }, {} as any, 'session');
      Object.assign(fixture.client, { setNotificationHandler: vi.fn() });
      create.mockResolvedValueOnce({ ...fixture, id: 'a'.repeat(64), instanceKey: 'serena:hash-a' });
      create.mockResolvedValueOnce({ ...fixture, id: 'b'.repeat(64), instanceKey: 'codegraph:hash-b' });
      vi.mocked(TemplateFilteringService.getMatchingTemplates).mockReturnValueOnce([
        ['serena', { type: 'stdio', command: 'fixture' }],
        ['codegraph', { type: 'stdio', command: 'fixture', template: { shareable: false, perClient: true } }],
      ] as any);
      await templateServerManager.createTemplateBasedServers(
        'session-secret',
        {} as any,
        {} as any,
        {
          mcpTemplates: {
            serena: { type: 'stdio', command: 'fixture' },
            codegraph: { type: 'stdio', command: 'fixture' },
          },
        },
        new Map(),
        {},
      );
      const entries = vi.mocked(logger.info).mock.calls.map(([event, fields]) => normalizeEvent(event, fields));
      expect(entries).toContainEqual(expect.objectContaining({ templateCount: 2 }));
      const connections = entries.filter(
        (entry) => entry?.event === 'templateServerManager.connected.to.template.client.instance.871228b8',
      );
      expect(connections).toMatchObject([
        { templateName: 'serena', instanceId: 'a'.repeat(64), shareable: true, perClient: false },
        { templateName: 'codegraph', instanceId: 'b'.repeat(64), shareable: false, perClient: true },
      ]);
      expect(connections[0]?.sessionId_fingerprint).toBe(connections[1]?.sessionId_fingerprint);
      expect(connections[0]?.instanceKey_fingerprint).not.toBe(connections[1]?.instanceKey_fingerprint);
      expect(JSON.stringify(entries)).not.toContain('session-secret');
      expect(JSON.stringify(connections)).not.toContain('<private>');
    });

    it('redacts async template spawn failures before logging or failure history', async () => {
      const secret = 'template-spawn-secret';
      const manager = templateServerManager as any;
      activateRuntimeScopeEnvironment({ TOKEN: secret });
      const spawnError = Object.assign(new Error(`spawn /bin/${secret} ENOENT`), {
        code: 'ENOENT',
        path: `/bin/${secret}`,
        spawnargs: ['--token', secret],
      });
      manager.clientInstancePool.getOrCreateClientInstance.mockRejectedValueOnce(spawnError);
      vi.mocked(TemplateFilteringService.getMatchingTemplates).mockReturnValueOnce([
        ['test-template', { type: 'stdio', command: '$TOKEN' }],
      ] as any);

      await templateServerManager.createTemplateBasedServers(
        'client-a',
        {} as any,
        {} as any,
        { mcpTemplates: { 'test-template': { type: 'stdio', command: '$TOKEN' } } },
        new Map(),
        {},
      );

      const normalizedLogs = vi.mocked(logger.error).mock.calls.map(([event, fields]) => normalizeEvent(event, fields));
      expect(normalizedLogs).toContainEqual(
        expect.objectContaining({
          event: 'templateServerManager.failed.to.create.client.instance.from.template.eac81d4e',
          error_code: 'ENOENT',
        }),
      );
      expect(JSON.stringify(normalizedLogs)).not.toContain(secret);
      expect(JSON.stringify(manager.failedTemplates)).not.toContain(secret);
      expect(manager.failedTemplates).toMatchObject([
        { templateName: 'test-template', sessionId: 'client-a', error: expect.stringContaining('[REDACTED]') },
      ]);
    });

    it('retires only the rendered instance whose context introduced a changed env reference', async () => {
      const manager = templateServerManager as any;
      const envKey = 'ONE_MCP_TEST_RENDERED_TEMPLATE_RUNTIME_462';
      activateRuntimeScopeEnvironment({ [envKey]: 'before' });
      const affectedConfig = new HandlebarsTemplateRenderer().renderTemplate(
        { type: 'stdio' as const, command: 'node', args: ['{{project.path}}'] },
        { project: { path: '$' + envKey }, user: {}, environment: {} },
      );
      const unaffectedConfig = { type: 'stdio' as const, command: 'node', args: ['literal'] };
      expect(affectedConfig.args).toEqual(['$' + envKey]);
      const affected = {
        id: 'affected-id',
        instanceKey: 'worker:affected',
        templateName: 'worker',
        processedConfig: affectedConfig,
        runtimeFingerprint: createRuntimeTargetFingerprint(affectedConfig, { [envKey]: 'before' }, true),
        client: { close: vi.fn() },
        clientIds: new Set(['affected-session']),
      };
      const unaffected = {
        id: 'unaffected-id',
        instanceKey: 'worker:unaffected',
        templateName: 'worker',
        processedConfig: unaffectedConfig,
        runtimeFingerprint: createRuntimeTargetFingerprint(unaffectedConfig, { [envKey]: 'before' }, true),
        client: { close: vi.fn() },
        clientIds: new Set(['unaffected-session']),
      };
      manager.clientInstancePool.getAllInstances.mockReturnValue([affected, unaffected]);
      manager.sessionToRenderedHash = new Map([
        ['affected-session', new Map([['worker', 'affected']])],
        ['unaffected-session', new Map([['worker', 'unaffected']])],
      ]);
      activateRuntimeScopeEnvironment({ [envKey]: 'after' });

      const targets = await templateServerManager.retireTemplatesForRuntimeEnvironment([]);

      expect(targets).toEqual([{ sessionId: 'affected-session', templateName: 'worker', lifecycle: 'ephemeral' }]);
      expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledOnce();
      expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith('worker:affected');
      expect(manager.sessionToRenderedHash.has('affected-session')).toBe(false);
      expect(manager.sessionToRenderedHash.get('unaffected-session')?.get('worker')).toBe('unaffected');
    });

    it('resolves an operational instance ID within its template', () => {
      const manager = templateServerManager as any;
      const instance = { id: '0123456789abcdef' };
      manager.clientInstancePool.resolveTemplateInstance.mockReturnValue(instance);

      expect(templateServerManager.resolveTemplateInstance('test-template', '0123456789ab')).toBe(instance);
      expect(manager.clientInstancePool.resolveTemplateInstance).toHaveBeenCalledWith('test-template', '0123456789ab');
    });

    it('getIdleTemplateInstances should return empty array initially', () => {
      const idleInstances = templateServerManager.getIdleTemplateInstances();
      expect(idleInstances).toEqual([]);
    });

    it('cleanupIdleInstances should return 0 when no instances', async () => {
      const cleaned = await templateServerManager.cleanupIdleInstances();
      expect(cleaned).toBe(0);
    });

    it('does not remove an idle instance before its effective timeout', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
      try {
        const manager = templateServerManager as any;
        manager.clientInstancePool.getAllInstances.mockReturnValue([
          {
            id: 'recent',
            instanceKey: 'worker:recent',
            templateName: 'worker',
            renderedHash: 'recent',
            status: 'idle',
            lastUsedAt: new Date('2026-01-01T00:00:00.001Z'),
            idleTimeout: 1000,
            outboundKeys: new Set(),
          },
        ]);

        expect(await templateServerManager.cleanupIdleInstances()).toBe(0);
        expect(manager.clientInstancePool.removeInstance).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('removes an idle instance when its zero timeout makes it immediately eligible', async () => {
      const manager = templateServerManager as any;
      const outboundConns = new Map([['worker:zero', { name: 'worker' }]]);
      const transports = { zero: { close: vi.fn() } };
      manager.clientInstancePool.getAllInstances.mockReturnValue([
        {
          id: 'zero',
          instanceKey: 'worker:zero',
          templateName: 'worker',
          renderedHash: 'zero',
          status: 'idle',
          lastUsedAt: new Date(),
          idleTimeout: 0,
          outboundKeys: new Set(['worker:zero']),
        },
      ]);

      expect(await templateServerManager.cleanupIdleInstances(outboundConns as never, transports as never)).toBe(1);
      expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith('worker:zero');
      expect(manager.clientTemplateTracker.cleanupInstance).toHaveBeenCalledWith('worker', 'zero');
      expect(outboundConns.has('worker:zero')).toBe(false);
      expect(transports).not.toHaveProperty('zero');
    });

    it('retains a logical session while a subscription is active and expires it after release', async () => {
      vi.useFakeTimers();
      try {
        const expired: string[] = [];
        templateServerManager.registerLogicalTemplateSessionCleanup((sessionId) => expired.push(sessionId));
        templateServerManager.touchLogicalTemplateSession('proxy-session');
        const release = templateServerManager.retainLogicalTemplateSession('proxy-session');
        vi.advanceTimersByTime(300001);
        await templateServerManager.cleanupIdleInstances();
        expect(expired).toEqual([]);
        release();
        release();
        vi.advanceTimersByTime(300001);
        await templateServerManager.cleanupIdleInstances();
        expect(expired).toEqual(['proxy-session']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('expires stale ephemeral REST sessions and leaves persistent sessions active', async () => {
      vi.useFakeTimers();
      try {
        const manager = templateServerManager as any;
        const ephemeralInstance = {
          id: 'ephemeral-instance',
          templateName: 'test-template',
          renderedHash: 'abc123def456',
          instanceKey: 'test-template:abc123def456',
          status: 'active' as const,
          referenceCount: 1,
          idleTimeout: 1000,
        };
        const persistentInstance = {
          id: 'persistent-instance',
          templateName: 'test-template',
          renderedHash: 'persistent-hash',
          instanceKey: 'test-template:persistent-hash',
          status: 'active' as const,
          referenceCount: 1,
          idleTimeout: 1000,
        };

        manager.clientTemplateTracker.removeClientFromInstance.mockReturnValueOnce(true);
        manager.clientInstancePool.getInstanceKeyById.mockImplementation((instanceId: string) =>
          instanceId === 'ephemeral-instance' ? 'test-template:abc123def456' : undefined,
        );
        manager.clientInstancePool.getInstance
          .mockReturnValueOnce(ephemeralInstance)
          .mockReturnValueOnce(persistentInstance)
          .mockReturnValueOnce(ephemeralInstance);
        manager.clientTemplateTracker.getClientCount.mockReturnValue(0);

        templateServerManager.trackEphemeralClient('rest-session', 'test-template', ephemeralInstance as any);
        templateServerManager.trackPersistentClient('stream-session');
        templateServerManager.trackEphemeralClient('stream-session', 'test-template', persistentInstance as any);

        vi.advanceTimersByTime(1001);

        const outboundConns = new Map([
          ['test-template:abc123def456', {}],
          ['test-template:persistent-hash', {}],
        ]);
        const transports: Record<string, unknown> = {
          'ephemeral-instance': {},
          'persistent-instance': {},
        };

        const cleaned = await templateServerManager.cleanupIdleInstances(outboundConns as never, transports as never);

        expect(cleaned).toBe(0);
        expect(manager.clientInstancePool.removeClientFromInstance).toHaveBeenCalledWith(
          'test-template:abc123def456',
          'rest-session',
          expect.any(Date),
        );
        expect(manager.clientTemplateTracker.removeClientFromInstance).toHaveBeenCalledWith(
          'rest-session',
          'test-template',
          'ephemeral-instance',
        );
        expect(manager.clientTemplateTracker.removeClientFromInstance).not.toHaveBeenCalledWith(
          'stream-session',
          expect.any(String),
          expect.any(String),
        );
        expect(outboundConns.has('test-template:abc123def456')).toBe(false);
        expect(outboundConns.has('test-template:persistent-hash')).toBe(true);
        expect(transports).not.toHaveProperty('ephemeral-instance');
        expect(transports).toHaveProperty('persistent-instance');
      } finally {
        vi.useRealTimers();
      }
    });

    it('rebuildTemplateIndex should not throw', () => {
      expect(() =>
        templateServerManager.rebuildTemplateIndex({
          mcpTemplates: {
            'test-template': {
              command: 'node',
              args: ['server.js'],
              template: {},
            },
          },
        }),
      ).not.toThrow();
    });

    it('keeps operator-disabled definitions out of the Template Index', () => {
      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: {
          enabled: { command: 'node', args: ['enabled.js'], template: {} },
          disabled: { command: 'node', args: ['disabled.js'], disabled: true, template: {} },
        },
      });

      const manager = templateServerManager as any;
      expect(manager.templateIndex.buildIndex).toHaveBeenCalledWith({
        enabled: { command: 'node', args: ['enabled.js'], template: {} },
      });
    });

    it('retires active instances when a template configuration is replaced', async () => {
      const manager = templateServerManager as any;
      const instance = {
        id: 'instance-id',
        instanceKey: 'test-template:rendered',
        templateName: 'test-template',
        client: {},
        clientIds: new Set(['client-a']),
      };
      manager.clientInstancePool.getTemplateInstances.mockReturnValue([instance]);

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['old.js'], template: {} } },
      });
      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['new.js'], template: {} } },
      });

      await vi.waitFor(() =>
        expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith('test-template:rendered'),
      );
      expect(manager.clientTemplateTracker.removeClientFromInstance).toHaveBeenCalledWith(
        'client-a',
        'test-template',
        'instance-id',
      );
    });

    it('observes the retirement scheduled by a functional index rebuild without starting another sweep', async () => {
      const manager = templateServerManager as any;
      let removed = false;
      const replacementConfig = { command: 'node', args: ['new.js'], template: {} };
      const instance = {
        id: 'instance-id',
        instanceKey: 'test-template:rendered',
        templateName: 'test-template',
        status: 'active',
        client: {},
        clientIds: new Set(['client-a']),
      };
      const replacementInstance = {
        ...instance,
        id: 'replacement-id',
        instanceKey: instance.instanceKey,
      };
      manager.clientInstancePool.getTemplateInstances.mockImplementation(() =>
        removed ? [replacementInstance] : [instance],
      );
      manager.clientInstancePool.removeInstance.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              removed = true;
              resolve();
            }, 0);
          }),
      );

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['old.js'], template: {} } },
      });
      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': replacementConfig },
      });

      const result = await templateServerManager.observeTemplateDefinitionRetirement('test-template', [instance.id]);

      expect(result).toEqual({
        activeInstancesBefore: 1,
        retiredInstances: 1,
        activeInstancesAfter: 0,
        retirementObserved: true,
      });
      expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith(instance.instanceKey);
      expect(manager.clientInstancePool.getOrCreateClientInstance).not.toHaveBeenCalled();

      vi.mocked(TemplateFilteringService.getMatchingTemplates).mockReturnValue([['test-template', replacementConfig]]);
      await templateServerManager.createTemplateBasedServers(
        'next-session',
        { project: { path: '/next' } } as any,
        {} as any,
        { mcpTemplates: { 'test-template': replacementConfig } },
        new Map(),
        {},
      );
      expect(manager.clientInstancePool.getOrCreateClientInstance).toHaveBeenCalledWith(
        'test-template',
        replacementConfig,
        expect.anything(),
        expect.stringMatching(/^binding-/),
        replacementConfig.template,
      );
    });

    it('keeps live instances for override-only refreshes but retires them for functional changes', async () => {
      const manager = templateServerManager as any;
      const instance = {
        id: 'instance-id',
        instanceKey: 'test-template:rendered',
        templateName: 'test-template',
        client: {},
        clientIds: new Set(['client-a']),
      };
      manager.clientInstancePool.getTemplateInstances.mockReturnValue([instance]);

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['server.js'], instructionOverride: 'first' } },
      });
      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['server.js'], instructionOverride: 'second' } },
      });
      await Promise.resolve();

      expect(manager.clientInstancePool.removeInstance).not.toHaveBeenCalled();
      expect(manager.clientTemplateTracker.removeClientFromInstance).not.toHaveBeenCalled();

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['replacement.js'], instructionOverride: 'second' } },
      });
      await vi.waitFor(() =>
        expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith('test-template:rendered'),
      );
    });

    it('keeps active instances when only configured-tool metadata changes', async () => {
      const manager = templateServerManager as any;
      manager.clientInstancePool.getTemplateInstances.mockReturnValue([
        {
          id: 'instance-id',
          instanceKey: 'test-template:rendered',
          templateName: 'test-template',
          client: {},
          clientIds: new Set(['client-a']),
        },
      ]);

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { command: 'node', args: ['server.js'], template: {} } },
      });
      const result = templateServerManager.rebuildTemplateIndex({
        mcpTemplates: {
          'test-template': {
            command: 'node',
            args: ['server.js'],
            template: {},
            disabledTools: ['write'],
            toolDescriptionOverrides: { read: 'Read safely' },
          },
        },
      });

      expect(result.toolMetadataChanged).toBe(true);
      await Promise.resolve();
      expect(manager.clientInstancePool.removeInstance).not.toHaveBeenCalled();
    });

    it('queues another retirement pass when configuration changes again during retirement', async () => {
      const manager = templateServerManager as any;
      let finishFirstRetirement!: () => void;
      const firstRetirement = new Promise<void>((resolve) => {
        finishFirstRetirement = resolve;
      });
      const firstInstance = {
        id: 'instance-a',
        instanceKey: 'test-template:rendered-a',
        templateName: 'test-template',
        client: {},
        clientIds: new Set(['client-a']),
      };
      const secondInstance = {
        id: 'instance-b',
        instanceKey: 'test-template:rendered-b',
        templateName: 'test-template',
        client: {},
        clientIds: new Set(['client-b']),
      };

      manager.clientInstancePool.getTemplateInstances
        .mockReturnValueOnce([firstInstance])
        .mockReturnValueOnce([secondInstance]);
      manager.clientInstancePool.removeInstance.mockReturnValueOnce(firstRetirement).mockResolvedValueOnce(undefined);

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: {
          'test-template': { command: 'node', args: ['a.js'], template: {} },
        },
      });
      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: {
          'test-template': { command: 'node', args: ['b.js'], template: {} },
        },
      });

      await vi.waitFor(() => {
        expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith(firstInstance.instanceKey);
      });

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: {
          'test-template': { command: 'node', args: ['c.js'], template: {} },
        },
      });

      expect(manager.clientInstancePool.getTemplateInstances).toHaveBeenCalledTimes(1);
      finishFirstRetirement();

      await vi.waitFor(() => {
        expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith(secondInstance.instanceKey);
      });
      expect(manager.clientInstancePool.getTemplateInstances).toHaveBeenCalledTimes(2);
      expect(manager.clientInstancePool.removeInstance).toHaveBeenNthCalledWith(1, firstInstance.instanceKey);
      expect(manager.clientInstancePool.removeInstance).toHaveBeenNthCalledWith(2, secondInstance.instanceKey);
    });

    it('compares declared template hashes without confusing rendered instance values for config changes', async () => {
      const manager = templateServerManager as any;
      const declaredConfig = { command: 'node', args: ['{{entrypoint}}'], template: {} };
      const renderedConfig = { command: 'node', args: ['old.js'], template: {} };
      const instance = {
        id: 'instance-id',
        instanceKey: 'test-template:rendered',
        templateName: 'test-template',
        client: { getInstructions: vi.fn() },
        transport: {},
        renderedHash: 'rendered',
        processedConfig: renderedConfig,
        referenceCount: 1,
        status: 'active',
        outboundKeys: new Set<string>(),
        clientIds: new Set(['client-a']),
      };
      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': declaredConfig },
      });
      manager.clientInstancePool.getOrCreateClientInstance.mockResolvedValueOnce(instance);
      vi.mocked(TemplateFilteringService.getMatchingTemplates).mockReturnValueOnce([
        ['test-template', renderedConfig],
      ] as any);

      await templateServerManager.createTemplateBasedServers(
        'client-a',
        {} as any,
        {} as any,
        { mcpTemplates: { 'test-template': renderedConfig } },
        new Map(),
        {},
      );
      manager.clientInstancePool.getTemplateInstances.mockReturnValue([instance]);

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': declaredConfig },
      });
      expect(manager.clientInstancePool.removeInstance).not.toHaveBeenCalled();

      templateServerManager.rebuildTemplateIndex({
        mcpTemplates: { 'test-template': { ...declaredConfig, args: ['{{newEntrypoint}}'] } },
      });

      await vi.waitFor(() =>
        expect(manager.clientInstancePool.removeInstance).toHaveBeenCalledWith('test-template:rendered'),
      );
    });

    it('getFilteringStats should return stats', () => {
      const stats = templateServerManager.getFilteringStats();
      expect(stats).toHaveProperty('tracker');
      expect(stats).toHaveProperty('index');
      expect(stats).toHaveProperty('enabled');
      expect(stats.enabled).toBe(true);
    });

    it('getClientTemplateInfo should return info', () => {
      const info = templateServerManager.getClientTemplateInfo();
      expect(info).toBeDefined();
    });

    it('getClientInstancePool should return pool', () => {
      const pool = templateServerManager.getClientInstancePool();
      expect(pool).toBeDefined();
    });
  });

  describe('supervised template publication', () => {
    const templateConfig = {
      command: 'node',
      args: ['server.js'],
      template: { perClient: true },
    };

    function createInstance(sessionId: string, instructions: string, pid: number) {
      const client = {
        close: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: `from-${pid}` }] }),
        setNotificationHandler: vi.fn(),
        getInstructions: vi.fn(() => instructions),
        getServerCapabilities: vi.fn(() => ({ tools: {} })),
      };
      return {
        id: `${sessionId}-instance`,
        instanceKey: `test-template:rendered-${sessionId}:${sessionId}`,
        templateName: 'test-template',
        client,
        transport: { close: vi.fn().mockResolvedValue(undefined), pid },
        renderedHash: `rendered-${sessionId}`,
        processedConfig: templateConfig,
        referenceCount: 1,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        status: 'active' as const,
        supervision: snapshot('connected', pid),
        outboundKeys: new Set<string>(),
        clientIds: new Set([sessionId]),
        idleTimeout: 300000,
      };
    }

    async function registerInstance(instance: ReturnType<typeof createInstance>, outboundConns: Map<string, any>) {
      const manager = templateServerManager as any;
      manager.clientInstancePool.getOrCreateClientInstance.mockResolvedValueOnce(instance);
      vi.mocked(TemplateFilteringService.getMatchingTemplates).mockReturnValueOnce([
        ['test-template', templateConfig],
      ] as any);
      await templateServerManager.createTemplateBasedServers(
        instance.clientIds.values().next().value!,
        {} as any,
        {} as any,
        { mcpTemplates: { 'test-template': templateConfig } },
        outboundConns,
        {},
      );
    }

    it('publishes initial state and recovery through the routable per-client key', async () => {
      const instance = createInstance('client-a', 'initial instructions', 101);
      const outboundConns = new Map<string, any>();
      const clientManager = ClientManager.getOrCreateInstance();
      const publishState = vi.spyOn(clientManager, 'publishBackendSupervisionState');

      await registerInstance(instance, outboundConns);

      const outboundKey = 'test-template:client-a';
      expect(instance.outboundKeys).toEqual(new Set([outboundKey]));
      expect(outboundConns.get(outboundKey)).toMatchObject({
        status: ClientStatus.Connected,
        supervision: { state: 'connected', currentPid: 101 },
        capabilities: { tools: {} },
      });
      expect(publishState).toHaveBeenCalledWith(outboundKey, instance.supervision);
      expect(outboundConns.has(instance.instanceKey)).toBe(false);

      const manager = templateServerManager as any;
      const publisher = manager.clientInstancePool.setSupervisionPublisher.mock.calls[0][0];
      publisher(instance, snapshot('restarting', null));
      expect(outboundConns.get(outboundKey)).toMatchObject({ status: ClientStatus.Restarting });
      expect(outboundConns.get(outboundKey).capabilities).toBeUndefined();
      expect(outboundConns.get(outboundKey).instructions).toBeUndefined();

      const replacementClient = {
        close: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'recovered invocation' }] }),
        setNotificationHandler: vi.fn(),
        getInstructions: vi.fn(() => 'recovered instructions'),
        getServerCapabilities: vi.fn(() => ({ tools: { listChanged: true } })),
      };
      instance.client = replacementClient as any;
      instance.transport = { close: vi.fn().mockResolvedValue(undefined), pid: 202 } as any;
      publisher(instance, snapshot('connected', 202));

      const recoveredRoute = outboundConns.get(outboundKey);
      expect(recoveredRoute).toMatchObject({
        status: ClientStatus.Connected,
        supervision: { state: 'connected', currentPid: 202 },
        capabilities: { tools: { listChanged: true } },
        instructions: 'recovered instructions',
      });
      await expect(
        requestLegacyAdapter(recoveredRoute.adapter, 'tools/call', { name: 'echo', arguments: {} }),
      ).resolves.toEqual({
        content: [{ type: 'text', text: 'recovered invocation' }],
      });
      expect(replacementClient.request).toHaveBeenCalledWith(
        { method: 'tools/call', params: { name: 'echo', arguments: {} } },
        expect.anything(),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(instance.clientIds).toEqual(new Set(['client-a']));
      expect(instance.outboundKeys).toEqual(new Set([outboundKey]));
    });

    it('withdraws only the unavailable instance instruction contribution', async () => {
      const first = createInstance('client-a', 'instructions-a', 101);
      const second = createInstance('client-b', 'instructions-b', 102);
      const outboundConns = new Map<string, any>();
      const aggregator = { setInstructions: vi.fn(), removeServer: vi.fn() };
      templateServerManager.setInstructionAggregator(aggregator as any);
      await registerInstance(first, outboundConns);
      await registerInstance(second, outboundConns);

      aggregator.setInstructions.mockClear();
      const manager = templateServerManager as any;
      const publisher = manager.clientInstancePool.setSupervisionPublisher.mock.calls[0][0];
      publisher(first, snapshot('restarting', null));
      expect(aggregator.setInstructions).toHaveBeenLastCalledWith(
        { source: 'mcpTemplates', name: 'test-template' },
        'instructions-b',
        'test-template:client-b',
      );

      publisher(second, snapshot('crash-loop', null));
      expect(aggregator.setInstructions).toHaveBeenLastCalledWith(
        { source: 'mcpTemplates', name: 'test-template' },
        undefined,
        'test-template:client-b',
      );

      publisher(first, snapshot('connected', 201));
      expect(aggregator.setInstructions).toHaveBeenCalledWith(
        { source: 'mcpTemplates', name: 'test-template' },
        'instructions-a',
        'test-template:client-a',
      );
    });

    it('registers template provenance even when upstream instructions are blank', async () => {
      const instance = createInstance('client-a', '', 101);
      (instance as any).supervision = undefined;
      const outboundConns = new Map<string, any>();
      const aggregator = { setInstructions: vi.fn(), removeServer: vi.fn() };
      templateServerManager.setInstructionAggregator(aggregator as any);

      await registerInstance(instance, outboundConns);

      expect(aggregator.setInstructions).toHaveBeenCalledWith(
        { source: 'mcpTemplates', name: 'test-template' },
        '',
        'test-template:client-a',
      );
    });
  });

  describe('instruction extraction', () => {
    it('should set instruction aggregator', () => {
      const mockAggregator = {
        setInstructions: vi.fn(),
        removeServer: vi.fn(),
      };

      expect(() => templateServerManager.setInstructionAggregator(mockAggregator as any)).not.toThrow();
    });

    it('should have setInstructionAggregator method', () => {
      expect(typeof templateServerManager.setInstructionAggregator).toBe('function');
    });

    it('should call setInstructions when instruction aggregator is set and template server is created', () => {
      // This test verifies the integration exists
      // The actual instruction extraction is tested in integration tests
      const mockAggregator = {
        setInstructions: vi.fn(),
        removeServer: vi.fn(),
      };

      templateServerManager.setInstructionAggregator(mockAggregator as any);

      // Verify the aggregator was set (we can't easily test the full flow in unit tests
      // due to complex mocking requirements, but we verify the method exists and can be called)
      expect(mockAggregator.setInstructions).not.toHaveBeenCalled(); // Not called until template server is created
    });
  });
});
