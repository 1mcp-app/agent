import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ConfigManager } from '@src/config/configManager.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import type { ServerManager } from '@src/core/server/serverManager.js';
import type { MCPServerParams } from '@src/core/types/transport.js';
import { ConfiguredCommandPreparationAdapter } from '@src/domains/backend-preparation/configuredCommandAdapter.js';
import type { BackendPreparationAdapter, BackendReadiness } from '@src/domains/backend-preparation/contracts.js';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BackendPreparationCoordinator,
  persistedProjectPreparationBlockers,
  type PreparationGrant,
  type PublicPreparationStatus,
  refreshPreparedBackendCapabilities,
} from './backendPreparationCoordinator.js';

vi.mock('@src/config/configManager.js', () => ({ ConfigManager: { getInstance: vi.fn() } }));

const directories: string[] = [];
const coordinators: BackendPreparationCoordinator[] = [];
const required: BackendReadiness = {
  state: 'required',
  action: 'initialize',
  instructions: 'Initialize this checkout',
  evidence: { freshness: 'unknown', coverage: 'unknown', detail: 'uninitialized' },
};
const ready: BackendReadiness = {
  state: 'ready',
  evidence: { freshness: 'current', coverage: 'complete', detail: 'verified' },
};
const config: MCPServerParams = {
  command: 'fixture',
  template: {},
  tags: ['allowed'],
  preparation: {
    adapter: 'configured-command',
    affectedTools: ['codegraph_explore'],
    integration: {
      probe: { executable: '/installed/probe', args: ['{checkout}', '{operation}'] },
      readinessExitCodes: { '0': { state: 'ready' } },
      actions: {
        initialize: { executable: '/installed/prepare', args: [], successExitCodes: [0], transientExitCodes: [] },
      },
      containment: 'posix-process-group',
      inspectionTimeoutMs: 5000,
      outputLimitBytes: 16384,
      terminationGraceMs: 500,
    },
    allowedActions: ['initialize', 'sync'],
  },
};

describe('configured non-ready probe mappings', () => {
  it.each([
    { state: 'unsupported', instructions: 'Backend version is outside this recipe compatibility contract.' },
    { state: 'unknown', reason: 'probe_failed', instructions: 'Inspect the native configuration.' },
  ] as const)('keeps $state results blocked without scheduling an action', async (mapping) => {
    const adapter = new ConfiguredCommandPreparationAdapter({
      containment: 'posix-process-group',
      probe: { executable: process.execPath, args: ['-e', 'process.exit(20)'] },
      readinessExitCodes: { '20': mapping },
      actions: { initialize: { executable: process.execPath, args: ['-e', 'process.exit(0)'] } },
    });
    const prepare = vi.spyOn(adapter, 'prepare');
    const f = await fixture(adapter, {}, { requestWaitMs: 5000 });
    const grant = await f.resolve();
    expect(await f.coordinator.control(grant, { action: 'inspect' })).toEqual(mapping);
    expect(await f.coordinator.control(grant, { action: 'prepare' })).toEqual(mapping);
    expect(await f.coordinator.admit(grant, 'lookup')).toEqual(mapping);
    expect(prepare).not.toHaveBeenCalled();
  });
});

async function fixture(
  adapter?: BackendPreparationAdapter,
  overrides: Partial<MCPServerParams> = {},
  options: { maxRecords?: number; requestWaitMs?: number; executionDeadlineMs?: number } = {},
  onReady?: (target: import('@src/domains/backend-preparation/contracts.js').PreparationTarget) => Promise<void>,
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'preparation-runtime-'));
  directories.push(directory);
  const checkout = path.join(directory, 'checkout');
  await fs.mkdir(checkout);
  vi.mocked(ConfigManager.getInstance).mockReturnValue({
    loadDeclaredServerConfigs: () => ({
      staticServers: {},
      templateServers: { codegraph: { ...config, ...overrides } },
      errors: [],
    }),
  } as never);
  const prepare = vi.fn(async () => undefined);
  const fallback: BackendPreparationAdapter = {
    inspect: vi.fn(async () => required),
    prepare,
    classifyFailure: () => ({
      code: 'native_failure',
      message: 'Native failure',
      retryable: false,
      instructions: 'Repair prerequisite, then retry',
    }),
    reconcile: vi.fn(async () => required),
  };
  const native = adapter ?? fallback;
  const coordinator = new BackendPreparationCoordinator({
    adapterFactory: () => native,
    storagePath: path.join(directory, 'runtime'),
    options: { requestWaitMs: 50, executionDeadlineMs: 200, ...options },
    onReady,
  });
  coordinators.push(coordinator);
  const resolve = (owner = 'owner', checkoutPath = checkout, filterConfig = { tagFilterMode: 'none' as const }) =>
    coordinator.resolveGrant({ backendName: 'codegraph', checkoutPath, owner, filterConfig });
  return { coordinator, resolve, native, prepare, checkout, directory };
}

async function job(
  coordinator: BackendPreparationCoordinator,
  grant: PreparationGrant,
): Promise<PublicPreparationStatus> {
  const result = (await coordinator.control(grant, { action: 'prepare' })) as {
    state: string;
    status: PublicPreparationStatus;
  };
  expect(result.state).toBe('job');
  return result.status;
}

afterEach(async () => {
  await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.shutdown()));
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe('runtime preparation controls', () => {
  it('reports all active jobs and persisted restart uncertainty without creating a control handle', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const adapter: BackendPreparationAdapter = {
      inspect: async () => required,
      prepare: async () => gate,
      classifyFailure: () => ({ code: 'test', message: 'Test', retryable: false, instructions: 'Retry explicitly' }),
    };
    const f = await fixture(adapter);
    const config = AgentConfigManager.getInstance();
    const previous = config.get('runtimeScopeStoragePath');
    config.updateConfig({ runtimeScopeStoragePath: path.join(f.directory, 'runtime') });
    try {
      const started = await job(f.coordinator, await f.resolve());
      expect(f.coordinator.getProjectBlockers(f.checkout)).toEqual([
        { kind: 'preparation-job', id: expect.any(String) },
      ]);
      expect(persistedProjectPreparationBlockers(f.checkout)).toEqual([
        { kind: 'preparation-recovery', id: expect.any(String) },
      ]);
      finish();
      await f.coordinator.control(await f.resolve(), { action: 'wait', id: started.id, waitMs: 100 });
      expect(persistedProjectPreparationBlockers(f.checkout)).toEqual([]);
    } finally {
      finish();
      config.updateConfig({ runtimeScopeStoragePath: previous });
    }
  });

  it.each(['control', 'automatic', 'retry'] as const)(
    'rejects current backend revocation after a stalled %s native inspection before mutation',
    async (surface) => {
      let release!: (readiness: BackendReadiness) => void;
      let entered!: () => void;
      const inspecting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let deferInspection = surface !== 'retry';
      const prepare = vi.fn(async () => {
        throw new Error('Stable prerequisite failure');
      });
      const adapter: BackendPreparationAdapter = {
        inspect: async () => {
          if (!deferInspection) return required;
          entered();
          return new Promise<BackendReadiness>((resolve) => {
            release = resolve;
          });
        },
        prepare,
        classifyFailure: () => ({
          code: 'native_failure',
          message: 'Failure',
          retryable: false,
          instructions: 'Retry explicitly',
        }),
      };
      const overrides: Partial<MCPServerParams> = {};
      const f = await fixture(adapter, overrides);
      await fs.writeFile(
        path.join(f.checkout, '.1mcprc'),
        JSON.stringify({ preparation: { codegraph: { enabled: true } } }),
      );
      const grant = await f.resolve();
      let id: string | undefined;
      if (surface === 'retry') {
        const original = await job(f.coordinator, grant);
        id = original.id;
        expect(await f.coordinator.control(grant, { action: 'wait', id, waitMs: 100 })).toMatchObject({
          state: 'failed',
        });
        prepare.mockClear();
        deferInspection = true;
      }
      const pending =
        surface === 'automatic'
          ? f.coordinator.admit(grant, 'query')
          : f.coordinator.control(grant, { action: surface === 'retry' ? 'retry' : 'prepare', id });
      const rejected = expect(pending).rejects.toThrow();
      await inspecting;
      overrides.disabled = true;
      release(required);
      await rejected;
      expect(prepare).not.toHaveBeenCalled();
      expect(f.coordinator.service.scheduler.counts()).toEqual({ active: 0, queued: 0 });
      if (id)
        expect(await f.coordinator.control(grant, { action: 'status', id })).toMatchObject({ state: 'failed', id });
    },
  );
  it('coalesces and awaits exact-job catalog refresh before reporting ready to waiting callers', async () => {
    let state: BackendReadiness = required;
    let release!: () => void;
    const refresh = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onReady = vi.fn(async () => refresh);
    const f = await fixture(
      {
        inspect: async () => state,
        prepare: async () => {
          state = ready;
        },
        classifyFailure: () => {
          throw new Error('not used');
        },
      },
      {},
      {},
      onReady,
    );
    const grant = await f.resolve();
    const started = await job(f.coordinator, grant);
    let finished = false;
    const wait = f.coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 }).then((result) => {
      finished = true;
      return result;
    });
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const status = f.coordinator.control(grant, { action: 'status', id: started.id });
    expect(finished).toBe(false);
    release();
    expect(await wait).toMatchObject({ state: 'ready' });
    expect(await status).toMatchObject({ state: 'ready' });
    expect(onReady).toHaveBeenCalledOnce();
    expect(onReady).toHaveBeenCalledWith(grant.target);
  });
  it('inspects without preparation and reports unsupported absent runtime opt-in', async () => {
    const { coordinator, resolve, prepare } = await fixture(undefined, { preparation: undefined });
    expect(await coordinator.control(await resolve(), { action: 'status' })).toMatchObject({ state: 'unsupported' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(['inspect', 'status'] as const)(
    'skips native I/O for disconnected or zero-budget no-id %s',
    async (action) => {
      const inspect = vi.fn(async () => ready);
      const prepare = vi.fn(async () => undefined);
      const { coordinator, resolve } = await fixture({
        inspect,
        prepare,
        classifyFailure: () => {
          throw new Error('not used');
        },
      });
      const grant = await resolve();
      const controller = new AbortController();
      controller.abort();
      expect(await coordinator.control(grant, { action, signal: controller.signal })).toMatchObject({
        state: 'unknown',
        reason: 'caller_disconnected',
      });
      expect(await coordinator.control(grant, { action, waitMs: 0 })).toMatchObject({
        state: 'unknown',
        reason: 'inspection_timeout',
      });
      expect(inspect).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it('bounds a no-saved no-id status probe to the remaining caller budget', async () => {
    const inspect = vi.fn<BackendPreparationAdapter['inspect']>(async () => {
      await new Promise((resolve) => setTimeout(resolve, 35));
      return ready;
    });
    const { coordinator, resolve } = await fixture({
      inspect,
      prepare: async () => undefined,
      classifyFailure: () => {
        throw new Error('not used');
      },
    });
    const grant = await resolve();
    vi.useFakeTimers();
    try {
      const result = coordinator.control(grant, { action: 'status', waitMs: 10 });
      await vi.advanceTimersByTimeAsync(10);
      expect(await result).toMatchObject({ state: 'unknown', reason: 'inspection_timeout' });
      expect(inspect).toHaveBeenCalledTimes(1);
      const options = inspect.mock.calls[0]?.[2] as { signal: AbortSignal } | undefined;
      expect(options?.signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it('explicit preparation uses runtime permission independently of automatic project opt-in', async () => {
    let state: BackendReadiness = required;
    const prepare = vi.fn(async () => {
      state = ready;
    });
    const { coordinator, resolve } = await fixture({
      inspect: async () => state,
      prepare,
      classifyFailure: () => {
        throw new Error('not used');
      },
    });
    const grant = await resolve();
    expect(grant.preferences).toEqual({});
    const started = await job(coordinator, grant);
    expect(started.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(started.target).toEqual({ checkoutRoot: grant.target.checkoutRoot, backendName: 'codegraph' });
    expect(await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 })).toMatchObject({
      state: 'ready',
    });
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('rechecks native readiness for no-id status while retaining historical id status', async () => {
    let state: BackendReadiness = required;
    const inspect = vi.fn(async () => state);
    const { coordinator, resolve } = await fixture({
      inspect,
      prepare: async () => {
        state = ready;
      },
      classifyFailure: () => {
        throw new Error('not used');
      },
    });
    const grant = await resolve();
    const started = await job(coordinator, grant);
    await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 });
    state = { ...required, action: 'sync' };
    inspect.mockClear();
    expect(await coordinator.control(grant, { action: 'status', id: started.id })).toMatchObject({
      state: 'ready',
      operation: 'query',
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(await coordinator.control(grant, { action: 'status', operation: 'other' })).toMatchObject({
      state: 'required',
      action: 'sync',
    });
    expect(inspect).toHaveBeenCalledExactlyOnceWith(grant.target, 'other', expect.anything());
  });

  it('project opt-in cannot grant a runtime-forbidden action', async () => {
    const { coordinator, resolve, prepare, checkout } = await fixture(undefined, {
      preparation: { ...config.preparation!, allowedActions: [] },
    });
    await fs.writeFile(
      path.join(checkout, '.1mcprc'),
      JSON.stringify({ preparation: { codegraph: { enabled: true } } }),
    );
    expect(await coordinator.control(await resolve(), { action: 'prepare' })).toMatchObject({ state: 'forbidden' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects an excluded offline backend before reading a checkout or creating an adapter', async () => {
    const { resolve } = await fixture();
    await expect(
      resolve('owner', '/does/not/exist', { tagFilterMode: 'simple-or', tags: ['excluded'] } as never),
    ).rejects.toThrow('Backend is unavailable');
  });

  it('lets an explicit single-checkout selector replace its project default', async () => {
    const { resolve, checkout } = await fixture();
    await fs.writeFile(path.join(checkout, '.1mcprc'), JSON.stringify({ tags: ['frontend'] }));
    await expect(
      resolve('owner', checkout, { tagFilterMode: 'simple-or', tags: ['allowed'] } as never),
    ).resolves.toMatchObject({ target: { backendName: 'codegraph' } });
  });

  it('retains project defaults when the effective tags come only from authorization', async () => {
    const { resolve, checkout } = await fixture();
    await fs.writeFile(path.join(checkout, '.1mcprc'), JSON.stringify({ tags: ['frontend'] }));
    await expect(
      resolve('owner', checkout, {
        tagFilterMode: 'simple-or',
        projectFilterMode: 'none',
        tags: ['allowed'],
      } as never),
    ).rejects.toThrow('Backend is unavailable for this checkout');
  });

  it('keeps authorization restrictions when a project selector is explicit', async () => {
    const { resolve, checkout } = await fixture();
    await fs.writeFile(path.join(checkout, '.1mcprc'), JSON.stringify({ tags: ['allowed'] }));
    await expect(
      resolve('owner', checkout, { tagFilterMode: 'simple-or', tags: ['excluded'] } as never),
    ).rejects.toThrow('Backend is unavailable');
  });

  it('rejects guessed job ids from another owner or checkout', async () => {
    const { coordinator, resolve, directory } = await fixture();
    const owner = await resolve();
    const started = await job(coordinator, owner);
    const other = await resolve('other-owner');
    await expect(coordinator.control(other, { action: 'cancel', id: started.id })).rejects.toThrow(
      'Unknown preparation operation',
    );
    const secondCheckout = path.join(directory, 'second');
    await fs.mkdir(secondCheckout);
    const second = await resolve('owner', secondCheckout);
    await expect(coordinator.control(second, { action: 'status', id: started.id })).rejects.toThrow(
      'Unknown preparation operation',
    );
  });

  it('deduplicates compatible grants while issuing separate owner-bound public handles', async () => {
    let release!: () => void;
    const prepare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const adapter: BackendPreparationAdapter = {
      inspect: async () => required,
      prepare,
      classifyFailure: () => ({ code: 'test', message: 'Test', retryable: false, instructions: 'Retry explicitly' }),
    };
    const { coordinator, resolve } = await fixture(adapter);
    const first = await job(coordinator, await resolve('first'));
    const second = await job(coordinator, await resolve('second'));
    expect(first.id).not.toBe(second.id);
    expect(prepare).toHaveBeenCalledTimes(1);
    release();
  });

  it('recycles successful operations and advisory storage across ordinary checkout jobs', async () => {
    const prepared = new Set<string>();
    const adapter: BackendPreparationAdapter = {
      inspect: async (target) => (prepared.has(target.checkoutRoot) ? ready : required),
      prepare: async (target) => {
        prepared.add(target.checkoutRoot);
      },
      classifyFailure: () => {
        throw new Error('not used');
      },
    };
    const { coordinator, resolve, directory } = await fixture(adapter, {}, { maxRecords: 1 });
    for (let index = 0; index < 6; index++) {
      const checkout = path.join(directory, `checkout-${index}`);
      await fs.mkdir(checkout);
      const grant = await resolve('owner', checkout);
      const started = await job(coordinator, grant);
      expect(await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 })).toMatchObject({
        state: 'ready',
      });
    }
    expect(prepared.size).toBe(6);
    expect(JSON.parse(await fs.readFile(path.join(directory, 'runtime/backend-preparation.json'), 'utf8'))).toEqual([]);
  });

  it('allows ready checkouts through full failure storage and blocks only a new preparation', async () => {
    let readyCheckout: string | undefined;
    const prepare = vi.fn(async () => {
      throw new Error('stable failure');
    });
    const { coordinator, resolve, directory, native } = await fixture(
      {
        inspect: async (target) => (target.checkoutRoot === readyCheckout ? ready : required),
        prepare,
        classifyFailure: () => ({
          code: 'missing',
          message: 'missing',
          retryable: false,
          instructions: 'retry explicitly',
        }),
      },
      {},
      { maxRecords: 1 },
    );
    const failedGrant = await resolve();
    const started = await job(coordinator, failedGrant);
    await coordinator.control(failedGrant, { action: 'wait', id: started.id, waitMs: 100 });
    await coordinator.shutdown();
    const restarted = new BackendPreparationCoordinator({
      adapterFactory: () => native,
      storagePath: path.join(directory, 'runtime'),
      options: { maxRecords: 1, requestWaitMs: 50, executionDeadlineMs: 200 },
    });
    coordinators.push(restarted);
    const resolveRestarted = (checkoutPath: string) =>
      restarted.resolveGrant({
        backendName: 'codegraph',
        checkoutPath,
        owner: 'owner',
        filterConfig: { tagFilterMode: 'none' },
      });
    readyCheckout = path.join(directory, 'ready-checkout');
    await fs.mkdir(readyCheckout);
    readyCheckout = await fs.realpath(readyCheckout);
    const grant = await resolveRestarted(readyCheckout);
    expect(await restarted.admit(grant, 'query')).toMatchObject({ state: 'ready' });
    expect(await restarted.control(grant, { action: 'prepare' })).toMatchObject({ state: 'ready' });
    const unprepared = path.join(directory, 'unprepared-checkout');
    await fs.mkdir(unprepared);
    await fs.writeFile(
      path.join(unprepared, '.1mcprc'),
      JSON.stringify({ preparation: { codegraph: { enabled: true } } }),
    );
    const needed = await resolveRestarted(unprepared);
    await expect(restarted.admit(needed, 'query')).rejects.toThrow('Preparation recovery storage is full');
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('activates setup-selected definitions for fresh checkouts and changes identity on content updates', async () => {
    const overrides: Partial<MCPServerParams> = {};
    const f = await fixture(undefined, overrides);
    const file = path.join(f.directory, 'local-definition.json');
    const definition = {
      schemaVersion: 1,
      id: 'native-test',
      revision: '1',
      helperRevision: 'helper-1',
      compatibility: {
        backend: 'fixture',
        versions: ['1'],
        platforms: ['linux', 'darwin', 'win32'],
        readinessScope: 'selected checkout',
      },
      inputs: {},
      affectedTools: ['codegraph_explore'],
      integration: config.preparation!.integration,
    };
    await fs.writeFile(file, JSON.stringify(definition));
    overrides.preparation = {
      adapter: 'configured-command',
      definition: { id: 'native-test', file },
      activation: 'setup',
      allowedActions: ['initialize', 'sync'],
    };
    const grant = await f.resolve();
    expect(grant.preferences.codegraph).toEqual({ enabled: true });
    expect(grant.integrationAvailable).toBe(true);
    await fs.writeFile(file, JSON.stringify({ ...definition, helperRevision: 'helper-2' }));
    const changed = await f.resolve();
    expect(changed.target.configurationKey).not.toBe(grant.target.configurationKey);
    expect(changed.policy.allowedActions).toEqual(['initialize', 'sync']);
  });

  it('lets explicit project and backend disables override named setup activation and action permissions', async () => {
    const overrides: Partial<MCPServerParams> = {};
    const f = await fixture(undefined, overrides);
    const file = path.join(f.directory, 'definition.json');
    await fs.writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        id: 'native-test',
        revision: '1',
        helperRevision: '1',
        compatibility: {
          backend: 'fixture',
          versions: ['1'],
          platforms: ['linux', 'darwin', 'win32'],
          readinessScope: 'checkout',
        },
        inputs: {},
        affectedTools: ['codegraph_explore'],
        integration: config.preparation!.integration,
      }),
    );
    overrides.preparation = {
      adapter: 'configured-command',
      definition: { id: 'native-test', file },
      activation: 'setup',
      allowedActions: ['initialize'],
    };
    await fs.writeFile(
      path.join(f.checkout, '.1mcprc'),
      JSON.stringify({ preparation: { codegraph: { enabled: false } } }),
    );
    const projectDisabled = await f.resolve();
    expect(await f.coordinator.admit(projectDisabled, 'query')).toMatchObject({ state: 'disabled' });
    expect(await f.coordinator.control(projectDisabled, { action: 'prepare' })).toMatchObject({ state: 'forbidden' });
    await fs.rm(path.join(f.checkout, '.1mcprc'));
    overrides.preparation.enabled = false;
    const backendDisabled = await f.resolve();
    expect(await f.coordinator.admit(backendDisabled, 'query')).toMatchObject({ state: 'disabled' });
    expect(await f.coordinator.control(backendDisabled, { action: 'prepare' })).toMatchObject({ state: 'forbidden' });
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it('retains a resolved command snapshot for running work after a definition update without widening permissions', async () => {
    const overrides: Partial<MCPServerParams> = {};
    const f = await fixture(undefined, overrides);
    const coordinator = new BackendPreparationCoordinator({
      options: { requestWaitMs: 2000, executionDeadlineMs: 5000 },
    });
    coordinators.push(coordinator);
    const resolve = () =>
      coordinator.resolveGrant({
        backendName: 'codegraph',
        checkoutPath: f.checkout,
        owner: 'owner',
        filterConfig: { tagFilterMode: 'none' },
      });
    const action = (value: string) => ({
      executable: process.execPath,
      args: [
        '-e',
        'const fs=require("fs"); fs.writeFileSync("running", "yes"); const timer=setInterval(() => { if (!fs.existsSync("release")) return; clearInterval(timer); fs.writeFileSync("action", process.argv[1]); fs.writeFileSync("ready", "yes"); }, 10);',
        value,
      ],
    });
    const file = path.join(f.directory, 'definition.json');
    const definition = {
      schemaVersion: 1,
      id: 'native-test',
      revision: '1',
      helperRevision: '1',
      compatibility: {
        backend: 'fixture',
        versions: ['1'],
        platforms: ['linux', 'darwin', 'win32'],
        readinessScope: 'checkout',
      },
      inputs: {},
      affectedTools: ['codegraph_explore'],
      integration: {
        containment: 'posix-process-group',
        probe: {
          executable: process.execPath,
          args: ['-e', 'process.exit(require("fs").existsSync("ready") ? 0 : 10)'],
        },
        readinessExitCodes: {
          '0': { state: 'ready' },
          '10': { state: 'required', action: 'initialize', instructions: 'Initialize' },
        },
        actions: { initialize: action('old') },
      },
    };
    await fs.writeFile(file, JSON.stringify(definition));
    overrides.preparation = {
      adapter: 'configured-command',
      definition: { id: 'native-test', file },
      activation: 'setup',
      allowedActions: ['initialize'],
    };
    const original = await resolve();
    const started = await job(coordinator, original);
    await vi.waitFor(async () => expect(await fs.readFile(path.join(f.checkout, 'running'), 'utf8')).toBe('yes'));
    await fs.writeFile(
      file,
      JSON.stringify({
        ...definition,
        revision: '2',
        integration: { ...definition.integration, actions: { initialize: action('new'), paid: action('paid') } },
      }),
    );
    const updated = await resolve();
    expect(updated.target.configurationKey).not.toBe(original.target.configurationKey);
    expect(updated.policy.allowedActions).toEqual(['initialize']);
    await fs.writeFile(path.join(f.checkout, 'release'), 'yes');
    expect(await coordinator.control(original, { action: 'wait', id: started.id, waitMs: 3000 })).toMatchObject({
      state: 'ready',
      id: started.id,
    });
    expect(await fs.readFile(path.join(f.checkout, 'action'), 'utf8')).toBe('old');
  });

  it.skipIf(process.platform === 'win32')(
    'fails retained work without a ready refresh when its helper changes during the action',
    async () => {
      const overrides: Partial<MCPServerParams> = {};
      const f = await fixture(undefined, overrides);
      const onReady = vi.fn(async () => undefined);
      const coordinator = new BackendPreparationCoordinator({
        options: { requestWaitMs: 2000, executionDeadlineMs: 5000 },
        onReady,
      });
      coordinators.push(coordinator);
      const resolve = () =>
        coordinator.resolveGrant({
          backendName: 'codegraph',
          checkoutPath: f.checkout,
          owner: 'owner',
          filterConfig: { tagFilterMode: 'none' },
        });
      const helper = path.join(f.directory, 'helper.cjs');
      await fs.writeFile(
        helper,
        'const fs=require("fs"); if(process.argv[2]==="probe") process.exit(10); fs.writeFileSync("running","yes"); const timer=setInterval(()=>{ if(!fs.existsSync("release")) return; clearInterval(timer); },10);',
      );
      const file = path.join(f.directory, 'definition.json');
      await fs.writeFile(
        file,
        JSON.stringify({
          schemaVersion: 1,
          id: 'native-test',
          revision: '1',
          helperRevision: '1',
          helperFiles: ['./helper.cjs'],
          compatibility: {
            backend: 'fixture',
            versions: ['1'],
            platforms: ['linux', 'darwin', 'win32'],
            readinessScope: 'checkout',
          },
          inputs: {},
          affectedTools: ['codegraph_explore'],
          integration: {
            containment: 'posix-process-group',
            probe: { executable: process.execPath, args: ['./helper.cjs', 'probe'] },
            readinessExitCodes: {
              '0': { state: 'ready' },
              '10': { state: 'required', action: 'initialize', instructions: 'Initialize' },
            },
            actions: { initialize: { executable: process.execPath, args: ['./helper.cjs', 'prepare'] } },
          },
        }),
      );
      overrides.preparation = {
        adapter: 'configured-command',
        definition: { id: 'native-test', file },
        allowedActions: ['initialize'],
      };
      const original = await resolve();
      const started = await job(coordinator, original);
      await vi.waitFor(async () => expect(await fs.readFile(path.join(f.checkout, 'running'), 'utf8')).toBe('yes'));
      await fs.writeFile(helper, 'process.exit(0);');
      expect((await resolve()).target.configurationKey).not.toBe(original.target.configurationKey);
      await fs.writeFile(path.join(f.checkout, 'release'), 'yes');
      expect(await coordinator.control(original, { action: 'wait', id: started.id, waitMs: 3000 })).toMatchObject({
        state: 'failed',
        failure: { code: 'helper_revision_changed', retryable: false },
      });
      expect(onReady).not.toHaveBeenCalled();
    },
  );

  it.each(['admit', 'inspect', 'prepare'] as const)(
    'rejects a changed definition JSON before accepting a ready %s result',
    async (surface) => {
      const overrides: Partial<MCPServerParams> = {};
      let file = '';
      let recipe: Record<string, unknown>;
      const native: BackendPreparationAdapter = {
        inspect: async () => {
          await fs.writeFile(file, JSON.stringify({ ...recipe, revision: '2' }));
          return ready;
        },
        prepare: async () => undefined,
        classifyFailure: () => ({ code: 'failed', message: 'Failed', retryable: false, instructions: 'Retry' }),
      };
      const f = await fixture(native, overrides);
      file = path.join(f.directory, 'definition.json');
      await fs.writeFile(path.join(f.directory, 'helper.txt'), 'unchanged helper bytes');
      recipe = {
        schemaVersion: 1,
        id: 'native-test',
        revision: '1',
        helperRevision: '1',
        helperFiles: ['./helper.txt'],
        compatibility: {
          backend: 'fixture',
          versions: ['1'],
          platforms: ['linux', 'darwin', 'win32'],
          readinessScope: 'checkout',
        },
        inputs: {},
        affectedTools: ['codegraph_explore'],
        integration: config.preparation!.integration,
      };
      await fs.writeFile(file, JSON.stringify(recipe));
      overrides.preparation = {
        adapter: 'configured-command',
        definition: { id: 'native-test', file },
        allowedActions: ['initialize'],
      };
      const original = await f.resolve();
      const result =
        surface === 'admit'
          ? f.coordinator.admit(original, 'query')
          : f.coordinator.control(original, { action: surface, operation: 'query' });
      await expect(result).rejects.toThrow('Preparation authorization changed');
      expect(await fs.readFile(path.join(f.directory, 'helper.txt'), 'utf8')).toBe('unchanged helper bytes');
    },
  );

  it.each(['changed', 'invalid', 'missing'] as const)(
    'rejects a %s recipe before probing or refreshing a stale ready grant',
    async (state) => {
      const overrides: Partial<MCPServerParams> = {};
      const inspect = vi.fn(async () => ready);
      const f = await fixture(
        {
          inspect,
          prepare: async () => undefined,
          classifyFailure: () => ({ code: 'failed', message: 'Failed', retryable: false, instructions: 'Retry' }),
        },
        overrides,
      );
      const file = path.join(f.directory, 'definition.json');
      const recipe = {
        schemaVersion: 1,
        id: 'native-test',
        revision: '1',
        helperRevision: '1',
        compatibility: {
          backend: 'fixture',
          versions: ['1'],
          platforms: ['linux', 'darwin', 'win32'],
          readinessScope: 'checkout',
        },
        inputs: {},
        affectedTools: ['codegraph_explore'],
        integration: config.preparation!.integration,
      };
      await fs.writeFile(file, JSON.stringify(recipe));
      overrides.preparation = {
        adapter: 'configured-command',
        definition: { id: 'native-test', file },
        allowedActions: ['initialize'],
      };
      const original = await f.resolve();
      if (state === 'missing') await fs.unlink(file);
      else await fs.writeFile(file, state === 'invalid' ? '{' : JSON.stringify({ ...recipe, revision: '2' }));
      await expect(f.coordinator.admit(original, 'query')).rejects.toThrow('Preparation authorization changed');
      expect(inspect).not.toHaveBeenCalled();
      const getTemplateServerManager = vi.fn();
      await expect(
        refreshPreparedBackendCapabilities({ getTemplateServerManager } as unknown as ServerManager, original.target),
      ).resolves.toBeUndefined();
      expect(getTemplateServerManager).not.toHaveBeenCalled();
    },
  );

  it('keeps named configuration inactive until explicitly adopted through setup', async () => {
    const overrides: Partial<MCPServerParams> = {};
    const f = await fixture(undefined, overrides);
    const file = path.join(f.directory, 'definition.json');
    await fs.writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        id: 'native-test',
        revision: '1',
        helperRevision: '1',
        compatibility: {
          backend: 'fixture',
          versions: ['1'],
          platforms: ['linux', 'darwin', 'win32'],
          readinessScope: 'checkout',
        },
        inputs: {},
        affectedTools: ['codegraph_explore'],
        integration: config.preparation!.integration,
      }),
    );
    overrides.preparation = {
      adapter: 'configured-command',
      definition: { id: 'native-test', file },
      allowedActions: ['initialize'],
    };
    expect(await f.coordinator.admit(await f.resolve(), 'query')).toMatchObject({ state: 'disabled' });
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it('preserves inline project opt-in', async () => {
    const f = await fixture();
    expect(await f.coordinator.admit(await f.resolve(), 'query')).toMatchObject({ state: 'disabled' });
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it('reports missing configured commands as unsupported without preparing the gated backend', async () => {
    const { coordinator, resolve, native, prepare } = await fixture(undefined, {
      preparation: { adapter: 'configured-command', affectedTools: 'all', allowedActions: ['initialize'] },
    });
    const grant = await resolve();
    expect(await coordinator.control(grant, { action: 'inspect' })).toMatchObject({ state: 'unsupported' });
    expect(await coordinator.control(grant, { action: 'prepare' })).toMatchObject({ state: 'unsupported' });
    expect(await coordinator.admit(grant, 'lookup')).toMatchObject({ state: 'unsupported' });
    expect(native.inspect).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('returns a pending handle for an initially cold operation even when its action finishes immediately', async () => {
    let initialized = false;
    const prepare = vi.fn(async () => {
      initialized = true;
    });
    const onReady = vi.fn(async () => undefined);
    const { coordinator, resolve, checkout } = await fixture(
      {
        inspect: async () => (initialized ? ready : required),
        prepare,
        classifyFailure: () => {
          throw new Error('not used');
        },
      },
      {},
      {},
      onReady,
    );
    await fs.writeFile(
      path.join(checkout, '.1mcprc'),
      JSON.stringify({ preparation: { codegraph: { enabled: true } } }),
    );
    const grant = await resolve();
    const result = await coordinator.admit(grant, 'lookup');
    expect(result).toMatchObject({ state: 'pending', operationExecuted: false, operationQueued: false });
    if (result.state !== 'pending') throw new Error('Expected asynchronous admission');
    expect(await coordinator.control(grant, { action: 'wait', id: result.status.id, waitMs: 100 })).toMatchObject({
      state: 'ready',
      operation: 'lookup',
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(onReady).toHaveBeenCalledOnce();
  });

  it('reports the next required action without refreshing readiness or automatically chaining commands', async () => {
    let initialized = false;
    const prepare = vi.fn(async () => {
      initialized = true;
    });
    const onReady = vi.fn(async () => undefined);
    const { coordinator, resolve } = await fixture(
      {
        inspect: async () => (initialized ? { ...required, action: 'sync' } : required),
        prepare,
        classifyFailure: () => {
          throw new Error('not used');
        },
      },
      {},
      {},
      onReady,
    );
    const grant = await resolve();
    const started = await job(coordinator, grant);
    expect(await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 })).toMatchObject({
      state: 'not_ready',
      readiness: { state: 'required', action: 'sync' },
    });
    expect(await coordinator.control(grant, { action: 'prepare' })).toMatchObject({
      state: 'job',
      status: { state: 'not_ready' },
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(onReady).not.toHaveBeenCalled();
  });

  it('keeps inspection read-only while exposing an active job and explicit progress', async () => {
    let complete: () => void = () => undefined;
    const prepare = vi.fn<BackendPreparationAdapter['prepare']>(
      async (_target, _action, options) =>
        new Promise<void>((resolve) => {
          complete = resolve;
          options.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
    );
    const progress = vi.fn(async () => ({ completed: 2, total: 5, unit: 'files' }));
    const { coordinator, resolve, directory } = await fixture({
      inspect: async () => required,
      progress,
      prepare,
      classifyFailure: () => {
        throw new Error('not used');
      },
    });
    const grant = await resolve();
    const started = await job(coordinator, grant);
    const saved = await fs.readFile(path.join(directory, 'runtime/backend-preparation.json'), 'utf8');
    expect(await coordinator.control(grant, { action: 'inspect' })).toMatchObject({
      state: 'job',
      status: {
        id: started.id,
        action: 'initialize',
        progress: { completed: 2, total: 5, unit: 'files' },
        readiness: { state: 'required' },
      },
    });
    expect(await fs.readFile(path.join(directory, 'runtime/backend-preparation.json'), 'utf8')).toBe(saved);
    expect(prepare).toHaveBeenCalledOnce();
    expect(progress).toHaveBeenCalledOnce();
    complete();
    await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 });
  });

  it('retains a stable failure when only another operation has verified readiness', async () => {
    const native: BackendPreparationAdapter = {
      inspect: async (_target, operation) => (operation === 'other' ? ready : required),
      reconcile: async (_target, operation) => (operation === 'other' ? ready : required),
      prepare: async () => {
        throw new Error('stable failure');
      },
      classifyFailure: () => ({
        code: 'missing',
        message: 'missing',
        retryable: false,
        instructions: 'retry explicitly',
      }),
    };
    const { coordinator, resolve, directory } = await fixture(native);
    const grant = await resolve();
    const started = await job(coordinator, grant);
    await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 });
    expect(await coordinator.control(grant, { action: 'inspect', operation: 'other' })).toMatchObject({
      state: 'ready',
    });
    expect(await coordinator.admit(grant, 'other')).toMatchObject({ state: 'ready' });
    expect(
      JSON.parse(await fs.readFile(path.join(directory, 'runtime/backend-preparation.json'), 'utf8')),
    ).toMatchObject([{ operation: 'query', state: 'failed' }]);
  });

  it('uses one total control budget across recovery and a preparation probe', async () => {
    let slow = false;
    const delay = async () => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 35));
      return required;
    };
    const prepare = vi.fn(async () => {
      throw new Error('stable failure');
    });
    const native: BackendPreparationAdapter = {
      inspect: delay,
      reconcile: delay,
      prepare,
      classifyFailure: () => ({
        code: 'missing',
        message: 'missing',
        retryable: false,
        instructions: 'retry explicitly',
      }),
    };
    const { coordinator, resolve, directory } = await fixture(native);
    const grant = await resolve();
    const started = await job(coordinator, grant);
    await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 });
    await coordinator.shutdown();
    const file = path.join(directory, 'runtime/backend-preparation.json');
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    saved[0].state = 'running';
    delete saved[0].failure;
    await fs.writeFile(file, JSON.stringify(saved));
    const restarted = new BackendPreparationCoordinator({
      adapterFactory: () => native,
      storagePath: path.join(directory, 'runtime'),
      options: { requestWaitMs: 50, executionDeadlineMs: 200 },
    });
    coordinators.push(restarted);
    const refreshed = await restarted.resolveGrant({
      backendName: 'codegraph',
      checkoutPath: grant.target.checkoutRoot,
      owner: grant.owner,
      filterConfig: { tagFilterMode: 'none' },
    });
    slow = true;
    vi.useFakeTimers();
    try {
      const result = restarted.control(refreshed, { action: 'prepare' });
      await vi.advanceTimersByTimeAsync(50);
      expect(await result).toMatchObject({ state: 'unknown', reason: 'inspection_timeout' });
      expect(prepare).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it('awaits adapter disposal only after owned preparation settles at shutdown', async () => {
    const events: string[] = [];
    const adapter = {
      inspect: async () => required,
      prepare: async (_target: unknown, _action: unknown, { signal }: { signal: AbortSignal }) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            'abort',
            () => {
              events.push('settled');
              resolve();
            },
            { once: true },
          ),
        );
      },
      classifyFailure: () => {
        throw new Error('not used');
      },
      dispose: async () => {
        await Promise.resolve();
        events.push('disposed');
      },
    };
    const { coordinator, resolve } = await fixture(adapter);
    await job(coordinator, await resolve());
    await coordinator.shutdown();
    await coordinator.shutdown();
    expect(events).toEqual(['settled', 'disposed']);
  });

  it('reprobes saved active commands after external reconciliation while keeping genuine writer conflicts blocked', async () => {
    const integration = {
      containment: 'posix-process-group' as const,
      probe: {
        executable: process.execPath,
        args: ['-e', 'process.exit(Number(require("fs").readFileSync("native-state","utf8")))'],
      },
      readinessExitCodes: {
        '0': { state: 'ready' as const },
        '10': { state: 'required' as const, action: 'initialize' as const, instructions: 'Initialize this checkout' },
        '12': { state: 'conflict' as const, instructions: 'Native writer still owns checkout' },
      },
      actions: {
        initialize: {
          executable: process.execPath,
          args: ['-e', 'const fs=require("fs"); fs.appendFileSync("actions","initialize\\n")'],
          successExitCodes: [0],
          transientExitCodes: [],
        },
      },
      inspectionTimeoutMs: 2000,
      outputLimitBytes: 16384,
      terminationGraceMs: 50,
    };
    const { coordinator, resolve, directory, checkout } = await fixture(
      new ConfiguredCommandPreparationAdapter(integration),
      { preparation: { ...config.preparation!, integration } },
      { requestWaitMs: 2000, executionDeadlineMs: 5000 },
    );
    await fs.writeFile(path.join(checkout, 'native-state'), '10');
    const grant = await resolve();
    const started = await job(coordinator, grant);
    await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 3000 });
    await coordinator.shutdown();
    const storage = path.join(directory, 'runtime', 'backend-preparation.json');
    const records = JSON.parse(await fs.readFile(storage, 'utf8'));
    records[0].state = 'running';
    delete records[0].failure;
    await fs.writeFile(storage, JSON.stringify(records));
    const restarted = new BackendPreparationCoordinator({
      storagePath: path.join(directory, 'runtime'),
      options: { requestWaitMs: 2000, executionDeadlineMs: 5000 },
    });
    coordinators.push(restarted);
    const refreshed = await restarted.resolveGrant({
      backendName: 'codegraph',
      checkoutPath: checkout,
      owner: grant.owner,
      filterConfig: { tagFilterMode: 'none' },
    });
    await fs.writeFile(path.join(checkout, 'native-state'), '12');
    expect(await restarted.control(refreshed, { action: 'retry' })).toMatchObject({
      state: 'conflict',
      instructions: 'Native writer still owns checkout',
    });
    await fs.writeFile(path.join(checkout, 'native-state'), '10');
    expect(await restarted.control(refreshed, { action: 'inspect' })).toMatchObject({
      state: 'required',
      action: 'initialize',
    });
    expect(await fs.readFile(path.join(checkout, 'actions'), 'utf8')).toBe('initialize\n');
    const retried = (await restarted.control(refreshed, { action: 'retry' })) as {
      state: string;
      status: PublicPreparationStatus;
    };
    expect(retried).toMatchObject({ state: 'job' });
    await restarted.control(refreshed, { action: 'wait', id: retried.status.id, waitMs: 3000 });
    expect(await fs.readFile(path.join(checkout, 'actions'), 'utf8')).toBe('initialize\ninitialize\n');
  });

  it('explicit runtime retry admits the next required command as a separate job without automatic chaining', async () => {
    const action = (name: string, state: number) => ({
      executable: process.execPath,
      args: [
        '-e',
        `const fs=require("fs");fs.appendFileSync("actions",${JSON.stringify(name + '\n')});fs.writeFileSync("native-state",${JSON.stringify(String(state))})`,
      ],
      successExitCodes: [0],
      transientExitCodes: [],
    });
    const integration = {
      containment: 'posix-process-group' as const,
      probe: {
        executable: process.execPath,
        args: ['-e', 'process.exit(Number(require("fs").readFileSync("native-state","utf8")))'],
      },
      readinessExitCodes: {
        '0': { state: 'ready' as const },
        '10': { state: 'required' as const, action: 'initialize' as const, instructions: 'Initialize' },
        '11': { state: 'required' as const, action: 'sync' as const, instructions: 'Synchronize' },
      },
      actions: { initialize: action('initialize', 11), sync: action('sync', 0) },
      inspectionTimeoutMs: 2000,
      outputLimitBytes: 16384,
      terminationGraceMs: 50,
    };
    const { coordinator, resolve, checkout } = await fixture(
      new ConfiguredCommandPreparationAdapter(integration),
      { preparation: { ...config.preparation!, integration } },
      { requestWaitMs: 2000, executionDeadlineMs: 5000 },
    );
    await fs.writeFile(path.join(checkout, 'native-state'), '10');
    const grant = await resolve();
    const first = await job(coordinator, grant);
    expect(await coordinator.control(grant, { action: 'wait', id: first.id, waitMs: 3000 })).toMatchObject({
      state: 'not_ready',
      action: 'initialize',
      readiness: { state: 'required', action: 'sync' },
    });
    expect(await coordinator.control(grant, { action: 'prepare' })).toMatchObject({
      state: 'job',
      status: { id: first.id, state: 'not_ready' },
    });
    expect(await fs.readFile(path.join(checkout, 'actions'), 'utf8')).toBe('initialize\n');
    const second = (await coordinator.control(grant, { action: 'retry', id: first.id })) as {
      state: string;
      status: PublicPreparationStatus;
    };
    expect(second).toMatchObject({ state: 'job', status: { action: 'sync' } });
    expect(second.status.id).not.toBe(first.id);
    expect(await coordinator.control(grant, { action: 'wait', id: second.status.id, waitMs: 3000 })).toMatchObject({
      state: 'ready',
      action: 'sync',
    });
    expect(await coordinator.control(grant, { action: 'status', id: first.id })).toMatchObject({
      state: 'not_ready',
      action: 'initialize',
    });
    expect(await fs.readFile(path.join(checkout, 'actions'), 'utf8')).toBe('initialize\nsync\n');
  });

  it('persists stable failure, reconciles without preparing after restart, and permits explicit retry', async () => {
    const prepare = vi.fn(async () => {
      throw new Error('Missing prerequisite');
    });
    const native: BackendPreparationAdapter = {
      inspect: async () => required,
      prepare,
      classifyFailure: () => ({
        code: 'prerequisite_missing',
        message: 'Missing prerequisite',
        retryable: false,
        instructions: 'Correct prerequisite and retry',
      }),
      reconcile: vi.fn(async () => required),
    };
    const { coordinator, resolve, directory } = await fixture(native, {}, { executionDeadlineMs: 5_000 });
    const grant = await resolve();
    const started = await job(coordinator, grant);
    await vi.waitFor(async () => {
      expect(await coordinator.control(grant, { action: 'status', id: started.id })).toMatchObject({ state: 'failed' });
    });
    await coordinator.shutdown();
    const restarted = new BackendPreparationCoordinator({
      adapterFactory: () => native,
      storagePath: path.join(directory, 'runtime'),
      options: { requestWaitMs: 50, executionDeadlineMs: 5_000 },
    });
    coordinators.push(restarted);
    const refreshed = await restarted.resolveGrant({
      backendName: 'codegraph',
      checkoutPath: grant.target.checkoutRoot,
      owner: grant.owner,
      filterConfig: { tagFilterMode: 'none' },
    });
    const status = await restarted.control(refreshed, { action: 'status' });
    expect(status).toMatchObject({
      state: 'job',
      status: { state: 'failed', failure: { code: 'prerequisite_missing' } },
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(native.reconcile).toHaveBeenCalledTimes(1);
    await restarted.control(refreshed, { action: 'retry' });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
  });

  it.each(['backend_failed', 'not_ready'] as const)(
    'keeps oversized %s diagnostics observable and restores a bounded stable failure after restart',
    async (code) => {
      const terminal = code === 'not_ready' ? 'not_ready' : 'failed';
      const message = `CodeGraph exited 1: ${'worker stderr '.repeat(700)}`;
      const instructions = `Inspect the prerequisite and explicitly retry. ${'native diagnostic '.repeat(700)}`;
      let prepared = false;
      const prepare = vi.fn(async () => {
        prepared = true;
        if (code === 'backend_failed') throw new Error(message);
      });
      const native: BackendPreparationAdapter = {
        inspect: async () => (prepared && code === 'not_ready' ? { state: 'unsupported', instructions } : required),
        prepare,
        classifyFailure: () => ({ code, message, retryable: false, instructions }),
        reconcile: vi.fn(async () => required),
      };
      const { coordinator, resolve, directory } = await fixture(native);
      const grant = await resolve();
      const started = await job(coordinator, grant);
      const file = path.join(directory, 'runtime/backend-preparation.json');
      // The background monitor must persist the terminal state before another control attempts to save it.
      await vi.waitFor(async () => {
        expect(JSON.parse(await fs.readFile(file, 'utf8'))[0]).toMatchObject({ state: terminal });
      });
      for (const action of ['wait', 'status', 'cancel'] as const) {
        expect(await coordinator.control(grant, { action, id: started.id })).toMatchObject({
          state: terminal,
          failure: { code, instructions, ...(code === 'backend_failed' ? { message } : {}) },
        });
      }
      expect(await coordinator.control(grant, { action: 'prepare' })).toMatchObject({
        state: 'job',
        status: { state: terminal, failure: { instructions } },
      });
      expect(prepare).toHaveBeenCalledOnce();
      const saved = JSON.parse(await fs.readFile(file, 'utf8'))[0];
      expect(saved.failure.instructions).toBe(instructions.slice(0, 4096));
      expect(saved.failure.message.length).toBeLessThanOrEqual(4096);
      if (code === 'backend_failed') expect(saved.failure.message).toBe(message.slice(0, 4096));
      await coordinator.shutdown();
      const restarted = new BackendPreparationCoordinator({
        adapterFactory: () => native,
        storagePath: path.join(directory, 'runtime'),
        options: { requestWaitMs: 50, executionDeadlineMs: 200 },
      });
      coordinators.push(restarted);
      const refreshed = await restarted.resolveGrant({
        backendName: 'codegraph',
        checkoutPath: grant.target.checkoutRoot,
        owner: grant.owner,
        filterConfig: { tagFilterMode: 'none' },
      });
      expect(await restarted.control(refreshed, { action: 'status' })).toMatchObject({
        state: 'job',
        status: { state: terminal, failure: saved.failure },
      });
      expect(await restarted.control(refreshed, { action: 'prepare' })).toMatchObject({
        state: 'job',
        status: { state: terminal, failure: saved.failure },
      });
      expect(native.reconcile).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledOnce();
    },
  );

  it('clears a saved failure only after verified native readiness', async () => {
    let state: BackendReadiness = required;
    const native: BackendPreparationAdapter = {
      inspect: async () => state,
      prepare: async () => {
        throw new Error('failed');
      },
      classifyFailure: () => ({ code: 'failed', message: 'Failed', retryable: false, instructions: 'Retry' }),
      reconcile: async () => state,
    };
    const { coordinator, resolve, directory } = await fixture(native);
    const grant = await resolve();
    const started = await job(coordinator, grant);
    await coordinator.control(grant, { action: 'wait', id: started.id, waitMs: 100 });
    await coordinator.shutdown();
    state = ready;
    const restarted = new BackendPreparationCoordinator({
      adapterFactory: () => native,
      storagePath: path.join(directory, 'runtime'),
      options: { requestWaitMs: 50, executionDeadlineMs: 200 },
    });
    coordinators.push(restarted);
    const refreshed = await restarted.resolveGrant({
      backendName: 'codegraph',
      checkoutPath: grant.target.checkoutRoot,
      owner: grant.owner,
      filterConfig: { tagFilterMode: 'none' },
    });
    expect(await restarted.control(refreshed, { action: 'status' })).toMatchObject({ state: 'ready' });
  });
});
