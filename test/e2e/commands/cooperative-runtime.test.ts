import { type ChildProcess, fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { connectRuntimeControl, type RuntimeControlDescription } from '@src/core/server/runtimeControl.js';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createTestProcessEnvironment } from '../../../scripts/test-process-environment.mjs';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
interface Owner {
  pid: number;
  claimId: string;
}
interface Runtime {
  pid: number;
  port: number;
  ownerClaimId: string;
}
interface Scope {
  directory: string;
  managed: boolean;
  inspectionLog: string;
}
interface Audit {
  invocation: string;
  event: string;
}
const buildRoot = path.resolve('build');
const nodeCli = path.join(buildRoot, 'index.js');
const binary = process.env.ONE_MCP_TEST_BINARY;
const fixtures = path.resolve('test/e2e/fixtures');
const scopes: Scope[] = [];
const temporaryDirectories: string[] = [];
const fixtureChildren = new Set<ChildProcess>();
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const cliTimeout = 25_000;

// Never put untrusted tool output, CLI arguments, credentials or paths in failure diagnostics.
function diagnostic(output: string): string {
  const codes = [
    'schema_evaluation_timeout',
    'schema_evaluation_unavailable',
    'schema_input_invalid',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'AbortError',
    'TimeoutError',
    'Runtime activated',
    'Draining',
    'Fixture tool error',
    'Unexpected fixture response',
    'CLI timed out',
    'Runtime restart aborted at the drain deadline',
  ];
  return codes.filter((code) => output.includes(code)).join(', ') || 'no recognized status';
}

// Read only the tail of isolated logs and emit closed labels and bounded durations.
function reportSchemaTimeouts(s: Scope, source: 'server' | 'cli' | 'proxy') {
  const log = path.join(s.directory, 'logs', `${source}.log`);
  if (!fs.existsSync(log)) return;
  const file = fs.openSync(log, 'r');
  try {
    const tail = Buffer.alloc(32_768);
    const count = fs.readSync(file, tail, 0, tail.length, Math.max(0, fs.fstatSync(file).size - tail.length));
    const lines = tail
      .toString('utf8', 0, count)
      .split('\n')
      .filter((line) => line.includes('"event":"schema.validation.timeout"'));
    for (const line of lines.slice(-3)) {
      const fields = line.match(
        /"operation":"(?:compile|evaluate)"|"phase":"(?:queue|compile|evaluate)"|"(?:queue|compile|evaluate)Ms":\d{1,5}\b/g,
      );
      console.error('Schema validation timed out', source, fields?.slice(0, 5).join(' '));
    }
  } finally {
    fs.closeSync(file);
  }
}

function observe<T>(result: Promise<T>, describe: (value: T) => string) {
  let outcome: string | undefined;
  void result.then(
    (value) => {
      outcome = describe(value);
    },
    (error: unknown) => {
      outcome = `rejected (${diagnostic(String(error))})`;
    },
  );
  return {
    result,
    assertPending(phase: string) {
      if (outcome !== undefined) throw new Error(`Settled before ${phase}: ${outcome}`);
    },
  };
}

function environment(scope: Scope): Record<string, string | undefined> {
  const env = { ...process.env };
  // Do not inherit the developer's CLI scope, preset, auth, or logging overrides.
  for (const name of Object.keys(env)) if (name.startsWith('ONE_MCP_')) delete env[name];
  env.NODE_ENV = 'test';
  env.COOPERATIVE_TEST_INSPECTION_LOG = scope.inspectionLog;
  if (!binary)
    env.NODE_OPTIONS = `--import=${pathToFileURL(path.join(fixtures, 'cooperative-inspection-denied.mjs')).href}`;
  else delete env.NODE_OPTIONS; // SEA does not promise support for Node preload injection.
  return createTestProcessEnvironment({}, env);
}

function createProxy(s: Scope) {
  return new StdioClientTransport({
    command: binary ? path.resolve(binary) : process.execPath,
    args: [
      ...(binary ? [] : [nodeCli]),
      'proxy',
      '--config-dir',
      s.directory,
      '--log-file',
      path.join(s.directory, 'logs', 'proxy.log'),
    ],
    cwd: s.directory,
    env: Object.fromEntries(
      Object.entries(environment(s)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    stderr: 'pipe',
  });
}

function scope(): Scope {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), '1mcp-cooperative-e2e-'));
  const result = { directory, managed: false, inspectionLog: path.join(directory, 'inspection.ndjson') };
  fs.writeFileSync(path.join(directory, 'mcp.json'), '{"mcpServers":{}}');
  scopes.push(result);
  return result;
}

function owner(s: Scope): Owner {
  return JSON.parse(fs.readFileSync(path.join(s.directory, 'runtime.owner', 'owner.json'), 'utf8')) as Owner;
}
function runtime(s: Scope): Runtime {
  return JSON.parse(fs.readFileSync(path.join(s.directory, 'server.pid'), 'utf8')) as Runtime;
}
function hasOwner(s: Scope): boolean {
  return fs.existsSync(path.join(s.directory, 'runtime.owner'));
}

function run(s: Scope, args: string[], options: { cli?: string; timeout?: number } = {}): Promise<CliResult> {
  const useBinary = binary && !options.cli;
  const executable = useBinary ? path.resolve(binary) : process.execPath;
  const prefix = useBinary ? [] : [options.cli ?? nodeCli];
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...prefix, ...args, '--config-dir', s.directory], {
      cwd: s.directory,
      env: environment(s),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill(); // This exact spawned CLI, never an arbitrary PID from lifecycle metadata.
      reject(new Error(`CLI timed out after ${options.timeout ?? cliTimeout}ms (${diagnostic(stdout + stderr)})`));
    }, options.timeout ?? cliTimeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      stdout += text;
    });
    child.stderr.on('data', (text: string) => {
      stderr += text;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('No fixture port'));
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function start(s: Scope, port: number, cli?: string): Promise<CliResult> {
  s.managed = true;
  const result = await run(s, ['serve', '--background', '--port', String(port), '--host', '127.0.0.1'], { cli });
  expect(result.code, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain('Runtime activated');
  return result;
}

async function eventually(check: () => boolean | Promise<boolean>, timeout = 10000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(30);
  }
  throw new Error('Timed out waiting for fixture state');
}

async function healthy(port: number): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
  expect(response.status).toBe(200);
}

function audit(file: string): Audit[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Audit);
}

async function invoke(
  port: number,
  invocation: string,
  { tool = 'fixture/wait', ...args }: { tool?: string; delayMs?: number; hold?: boolean } = {},
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/v1/tool-invocations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool, args: { invocation, ...args } }),
    signal: AbortSignal.timeout(args.hold ? 40_000 : 12_000),
  });
}

async function invokeWait(port: number, invocation: string, options?: { hold: true } | { tool: string }) {
  const response = await invoke(port, invocation, options);
  const body = await response.json();
  if (response.status === 200) {
    if (body.result?.isError) throw new Error('Fixture tool error');
    if (body.result?.content?.[0]?.text !== invocation) throw new Error('Unexpected fixture response');
  }
  return {
    status: response.status,
    retryable: body.retryable === true,
    retryAfter: response.headers.get('retry-after'),
  };
}

function heldInvocation(journal: string, invocation: string) {
  const events = () =>
    audit(journal)
      .filter((entry) => entry.invocation === invocation)
      .map((entry) => entry.event);
  return {
    arguments: { invocation, hold: true as const },
    async waitForStart(call: { assertPending(phase: string): void }) {
      try {
        await eventually(() => {
          call.assertPending('fixture start');
          return events().includes('start');
        });
      } catch (error) {
        const tail = events()
          .slice(-5)
          .filter((event) => ['start', 'finish', 'timeout'].includes(event));
        console.error('Fixture events before start failure', tail);
        throw error;
      }
      expect(events()).toEqual(['start']);
    },
    assertHeld() {
      expect(events()).toEqual(['start']);
      const probes = audit(journal).filter((entry) => entry.invocation !== invocation);
      expect(probes.filter((entry) => entry.event === 'start')).toHaveLength(
        probes.filter((entry) => entry.event === 'finish').length,
      );
    },
    release() {
      fs.writeFileSync(`${journal}.${encodeURIComponent(invocation)}.release`, 'release');
    },
    async waitForFinish() {
      await eventually(() => events().includes('finish'));
    },
    assertCompletedOnce() {
      expect(events()).toEqual(['start', 'finish']);
      const starts = audit(journal).filter((entry) => entry.event === 'start');
      expect(new Set(starts.map((entry) => entry.invocation)).size).toBe(starts.length);
    },
  };
}

async function restartDuringCall(
  s: Scope,
  port: number,
  seconds: string,
  assertHeld: () => void,
  onRefusal?: () => void,
) {
  const control = await connectRuntimeControl(s.directory);
  if (!control) throw new Error('Missing cooperative owner before restart');
  const restart = observe(
    run(s, ['serve', '--restart', '--drain-timeout', seconds, '--on-drain-timeout', 'abort']),
    ({ code, stdout, stderr }) => `restart exit ${code} (${diagnostic(stdout + stderr)})`,
  );
  let probe = 0;
  try {
    // A request admitted during CLI preflight can outlast the entire drain. Wait for the
    // supervisor to begin closing admission, then require the worker's actual HTTP refusal.
    await eventually(async () => {
      restart.assertPending('drain refusal');
      assertHeld();
      const description = await control.request<RuntimeControlDescription>('describe');
      if (description.state !== 'draining') return false;
      const invocation = `probe-${probe++}`;
      const response = await invokeWait(port, invocation, { tool: 'probe/check_admission' });
      if (response.status === 200) return false;
      expect(response).toEqual({ status: 503, retryable: true, retryAfter: '1' });
      expect(audit(path.join(s.directory, 'calls.ndjson')).some((entry) => entry.invocation === invocation)).toBe(
        false,
      );
      return true;
    }, cliTimeout);
    assertHeld();
    onRefusal?.();
    return await restart.result;
  } finally {
    // Settle this owned CLI before scope teardown even when a probe or an assertion fails.
    await Promise.allSettled([restart.result]);
  }
}

async function expectAbortAndResume(s: Scope, port: number, original: Owner, seconds: string, assertHeld: () => void) {
  const aborted = await restartDuringCall(s, port, seconds, assertHeld);
  expect(aborted.code).toBeGreaterThan(0);
  // The CLI presents the fixed public lifecycle message, without private error details.
  expect(diagnostic(aborted.stdout + aborted.stderr)).toContain('Runtime restart aborted at the drain deadline');
  expect(owner(s)).toEqual(original);
  assertHeld();
  expect((await invokeWait(port, 'after-resume', { tool: 'probe/check_admission' })).status).toBe(200);
  assertHeld();
  expect(owner(s)).toEqual(original);
}

function retryRestart(s: Scope) {
  // A forced interruption must not pass as successful completion of the retry.
  return run(s, ['serve', '--restart', '--drain-timeout', '5', '--on-drain-timeout', 'abort']);
}

async function expectReplacement(s: Scope, port: number, original: Owner, result: CliResult) {
  expect(result.code, diagnostic(result.stderr + result.stdout)).toBe(0);
  expect(result.stdout.match(/Runtime activated/g)).toHaveLength(1);
  expect(owner(s).claimId).not.toBe(original.claimId);
  expect(runtime(s).ownerClaimId).toBe(owner(s).claimId);
  await waitForFixture(port);
  expect((await invokeWait(port, 'after-replacement')).status).toBe(200);
}

function configureSlowFixture(s: Scope, options: { initializationGate?: string; probe?: boolean } = {}): string {
  const journal = path.join(s.directory, 'calls.ndjson');
  const server = (args: string[]) => ({
    type: 'stdio',
    command: process.execPath,
    args: [path.join(fixtures, 'cooperative-slow-server.mjs'), journal, ...args],
  });
  fs.writeFileSync(
    path.join(s.directory, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        fixture: server(options.initializationGate ? [options.initializationGate] : []),
        // Legacy interaction leases disallow overlapping calls to the same adapter.
        ...(options.probe ? { probe: server(['--probe']) } : {}),
      },
    }),
  );
  return journal;
}

async function waitForFixture(port: number, tools = ['wait']): Promise<void> {
  await eventually(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/tools`, { signal: AbortSignal.timeout(2000) });
    const listing = await response.text();
    return response.ok && tools.every((tool) => listing.includes(tool));
  });
}

beforeAll(() => {
  expect(fs.existsSync(nodeCli), 'Build the Node distribution before cooperative lifecycle E2E').toBe(true);
  if (binary) expect(fs.existsSync(binary), 'ONE_MCP_TEST_BINARY must name the built SEA executable').toBe(true);
});

afterEach(async () => {
  for (const child of fixtureChildren) {
    if (child.connected) child.send('stop');
    await eventually(() => child.exitCode !== null || child.signalCode !== null, 3000).catch(() => child.kill());
  }
  fixtureChildren.clear();
  const failures: string[] = [];
  for (const s of scopes.splice(0)) {
    if (s.managed && hasOwner(s)) {
      const stopped = await run(s, ['serve', '--stop'], { timeout: 15000 }).catch((error: unknown) => ({
        code: -1,
        stdout: '',
        stderr: String(error),
      }));
      if (stopped.code !== 0 || hasOwner(s)) {
        failures.push(`Scope retained for recovery: ${s.directory}: ${stopped.stderr}`);
        continue; // Never discard evidence or signal a numeric PID read from metadata.
      }
    }
    reportSchemaTimeouts(s, 'server');
    reportSchemaTimeouts(s, 'cli');
    reportSchemaTimeouts(s, 'proxy');
    if (!binary && fs.existsSync(s.inspectionLog)) {
      const entries = fs
        .readFileSync(s.inspectionLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind: string; detail?: string });
      if (entries.some((entry) => entry.kind === 'attempt'))
        failures.push(
          `Unexpected process inspection in ${s.directory}: ${JSON.stringify(entries.filter((entry) => entry.kind === 'attempt'))}`,
        );
    }
    // Windows can retain process file handles briefly after the owner releases its scope.
    fs.rmSync(s.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  expect(failures).toEqual([]);
});

describe('cooperative runtime real-process lifecycle', () => {
  it('recovers an uncleanly stopped generation with one restart command', { timeout: 55_000 }, async () => {
    const s = scope();
    const port = await freePort();
    await start(s, port);
    const previousOwner = owner(s);
    const previousRuntime = runtime(s);
    // These processes were launched by this fixture; force an exit without metadata retirement.
    process.kill(previousOwner.pid, 'SIGKILL');
    process.kill(previousRuntime.pid, 'SIGKILL');
    await eventually(() => {
      try {
        process.kill(previousOwner.pid, 0);
        return false;
      } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ESRCH';
      }
    });
    await eventually(() => {
      try {
        process.kill(previousRuntime.pid, 0);
        return false;
      } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ESRCH';
      }
    });
    expect(owner(s)).toEqual(previousOwner);
    const records = ['server.pid', 'background-runtime.json', 'runtime-control.json', 'runtime.owner/owner.json'];
    const evidence = records.map((name) => fs.readFileSync(path.join(s.directory, name), 'utf8'));
    const status = await run(s, ['serve', '--status']);
    expect(status.code).toBe(2);
    expect(status.stdout).toContain(`1mcp serve --config-dir '${fs.realpathSync(s.directory)}' --restart`);
    fs.writeFileSync(path.join(s.directory, 'mcp.json'), '{broken');
    const invalid = await run(s, ['serve', '--restart', '--port', String(port)]);
    expect(invalid.code).not.toBe(0);
    expect(records.map((name) => fs.readFileSync(path.join(s.directory, name), 'utf8'))).toEqual(evidence);
    fs.writeFileSync(path.join(s.directory, 'mcp.json'), '{"mcpServers":{}}');
    const restarted = await run(s, ['serve', '--restart', '--port', String(port), '--host', '127.0.0.1']);
    expect(restarted.code, restarted.stdout + restarted.stderr).toBe(0);
    expect(restarted.stderr).toContain('Recovered stale cooperative runtime');
    expect(owner(s).claimId).not.toBe(previousOwner.claimId);
    expect(runtime(s).ownerClaimId).toBe(owner(s).claimId);
    await healthy(port);
  });

  it(
    'launches, attaches, restarts preserving explicit port, reports status and stops without inspection',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      const port = await freePort();
      await start(s, port);
      const firstOwner = owner(s);
      const firstRuntime = runtime(s);
      expect(firstRuntime.ownerClaimId).toBe(firstOwner.claimId);
      await healthy(port);
      const status = await run(s, ['serve', '--status']);
      expect(status.code, status.stderr).toBe(0);
      expect(status.stdout).toContain(String(firstRuntime.pid));
      const attached = await run(s, ['inspect']);
      expect(attached.code, attached.stderr + attached.stdout).toBe(0);
      if (!binary) {
        const loaded = fs
          .readFileSync(s.inspectionLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { kind: string; pid: number })
          .filter((entry) => entry.kind === 'loaded');
        expect(loaded.some((entry) => entry.pid === firstOwner.pid)).toBe(true);
        expect(loaded.some((entry) => entry.pid === firstRuntime.pid)).toBe(true);
      }
      const restarted = await run(s, ['serve', '--restart']);
      expect(restarted.code, restarted.stderr + restarted.stdout).toBe(0);
      expect(owner(s).claimId).not.toBe(firstOwner.claimId);
      expect(owner(s).pid).not.toBe(firstOwner.pid);
      expect(runtime(s).pid).not.toBe(firstRuntime.pid);
      expect(runtime(s).port).toBe(port);
      await healthy(port);
      expect((await run(s, ['serve', '--stop'])).code).toBe(0);
      expect(hasOwner(s)).toBe(false);
      expect(fs.existsSync(path.join(s.directory, 'server.pid'))).toBe(false);
      expect(fs.existsSync(path.join(s.directory, 'runtime-control.json'))).toBe(false);
    },
  );

  it(
    'attaches contextual CLI and STDIO proxy clients to the authenticated cooperative owner',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      fs.writeFileSync(
        path.join(s.directory, 'mcp.json'),
        JSON.stringify({
          mcpServers: {},
          mcpTemplates: {
            contextual: {
              type: 'stdio',
              command: process.execPath,
              args: [path.join(fixtures, 'inspect-template-server.js'), '{{project.path}}'],
              template: { shareable: true },
            },
          },
        }),
      );
      await start(s, await freePort());
      const original = owner(s);
      const result = await run(s, [
        'run',
        'contextual/find_symbol',
        '--args',
        '{"name_path_pattern":"ContextFromCli"}',
        '--log-file',
        path.join(s.directory, 'logs', 'cli.log'),
        '--format',
        'text',
      ]);
      expect(result.code, diagnostic(result.stderr + result.stdout)).toBe(0);
      expect(result.stdout).toContain('ContextFromCli');
      expect(result.stdout).toContain(JSON.stringify(fs.realpathSync(s.directory)).slice(1, -1));
      const proxy = createProxy(s);
      const client = new Client({ name: 'cooperative-proxy-fixture', version: '1.0.0' }, { capabilities: {} });
      try {
        await client.connect(proxy);
        const listed = await client.listTools();
        const tool = listed.tools.find((entry) => entry.name.endsWith('find_symbol'));
        expect(tool).toBeDefined();
        if (!tool) throw new Error('Contextual template tool was not published to proxy');
        const called = await client.callTool({ name: tool.name, arguments: { name_path_pattern: 'ContextFromProxy' } });
        expect(JSON.stringify(called)).toContain('ContextFromProxy');
        expect(JSON.stringify(called)).toContain(
          JSON.stringify(fs.realpathSync(s.directory)).slice(1, -1).replaceAll('\\', '\\\\'),
        );
        expect(owner(s)).toEqual(original);
      } finally {
        await client.close();
      }
    },
  );

  it('keeps a canceled backend call in the drain until its real response arrives', { timeout: 55_000 }, async () => {
    const s = scope();
    const journal = configureSlowFixture(s, { probe: true });
    const port = await freePort();
    await start(s, port);
    await waitForFixture(port, ['wait', 'check_admission']);
    const original = owner(s);
    const proxy = createProxy(s);
    const client = new Client({ name: 'cancel-drain-fixture', version: '1.0.0' }, { capabilities: {} });
    const held = heldInvocation(journal, 'canceled-backend');
    let stderr = '';
    proxy.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4096);
    });
    try {
      await client.connect(proxy);
      const tool = (await client.listTools()).tools.find((item) => item.name.endsWith('wait'));
      if (!tool) throw new Error('Slow tool missing');
      const cancellation = new AbortController();
      const call = observe(
        client.callTool({ name: tool.name, arguments: held.arguments }, undefined, { signal: cancellation.signal }),
        (value) => (value.isError ? 'proxy tool error' : 'proxy response'),
      );
      try {
        await held.waitForStart(call);
        cancellation.abort(new Error('cancel held invocation'));
        await expect(call.result).rejects.toThrow('cancel held invocation');
        await expectAbortAndResume(s, port, original, '0.3', held.assertHeld);
      } catch (error) {
        console.error(`Proxy stderr: ${diagnostic(stderr)}`);
        throw error;
      } finally {
        held.release();
      }
      await held.waitForFinish();
      await expectReplacement(s, port, original, await retryRestart(s));
      held.assertCompletedOnce();
    } finally {
      await client.close();
    }
  });

  it(
    'keeps current backend files after a worker crash without changing supervisor launch settings',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      const port = await freePort();
      const originalJournal = path.join(s.directory, 'original.ndjson');
      const currentJournal = path.join(s.directory, 'current.ndjson');
      fs.writeFileSync(path.join(s.directory, '.env'), `COOPERATIVE_RESTART_JOURNAL=${originalJournal}\n`);
      fs.writeFileSync(path.join(s.directory, 'config.toml'), 'host = "127.0.0.1"\n');
      await start(s, port);
      const initialOwner = owner(s);
      const initialRuntime = runtime(s);

      fs.writeFileSync(path.join(s.directory, '.env'), `COOPERATIVE_RESTART_JOURNAL=${currentJournal}\n`);
      fs.writeFileSync(
        path.join(s.directory, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            fixture: {
              type: 'stdio',
              command: process.execPath,
              args: [path.join(fixtures, 'cooperative-slow-server.mjs'), '${COOPERATIVE_RESTART_JOURNAL}'],
            },
          },
        }),
      );
      await waitForFixture(port);
      expect((await invoke(port, 'before-crash')).ok).toBe(true);
      await eventually(() => audit(currentJournal).some((entry) => entry.invocation === 'before-crash'));
      // Ordinary crash recovery preserves app launch settings; changing these needs serve --restart.
      fs.writeFileSync(path.join(s.directory, 'config.toml'), 'transport = "stdio"\n');
      expect(runtime(s).ownerClaimId).toBe(initialOwner.claimId);
      process.kill(initialRuntime.pid, 'SIGKILL');
      await eventually(() => {
        try {
          return runtime(s).pid !== initialRuntime.pid;
        } catch {
          return false;
        }
      }, 15000);
      await eventually(async () => {
        try {
          return (await invoke(port, 'after-crash')).ok;
        } catch {
          return false;
        }
      }, 15000);
      expect(owner(s)).toEqual(initialOwner);
      await eventually(() => audit(currentJournal).some((entry) => entry.invocation === 'after-crash'));
      expect(fs.existsSync(originalJournal)).toBe(false);
    },
  );

  it('retains a custom configuration filename across restart by scope', { timeout: 55_000 }, async () => {
    const s = scope();
    const custom = path.join(s.directory, 'custom.json');
    fs.renameSync(path.join(s.directory, 'mcp.json'), custom);
    s.managed = true;
    const launched = await run(s, [
      'serve',
      '--background',
      '--config',
      custom,
      '--port',
      String(await freePort()),
      '--host',
      '127.0.0.1',
    ]);
    expect(launched.code, launched.stdout + launched.stderr).toBe(0);
    const original = owner(s);
    const restarted = await run(s, ['serve', '--restart']);
    expect(restarted.code, restarted.stdout + restarted.stderr).toBe(0);
    expect(owner(s).claimId).not.toBe(original.claimId);
    expect(fs.existsSync(path.join(s.directory, 'mcp.json'))).toBe(false);
  });

  it('activates the listener before a held backend with async loading disabled', { timeout: 55_000 }, async () => {
    const s = scope();
    const gate = path.join(s.directory, 'allow-backend-initialize');
    const journal = configureSlowFixture(s, { initializationGate: gate });
    const port = await freePort();
    s.managed = true;
    const launched = performance.now();
    let activationMs: number | undefined;
    try {
      const result = await run(s, [
        'serve',
        '--background',
        '--port',
        String(port),
        '--host',
        '127.0.0.1',
        '--enable-async-loading=false',
      ]);
      expect(result.code, diagnostic(result.stderr + result.stdout)).toBe(0);
      expect(result.stdout.includes('Runtime activated')).toBe(true);
      activationMs = Math.round(performance.now() - launched);
      await eventually(() =>
        audit(journal).some((entry) => entry.invocation === '__initialize__' && entry.event === 'start'),
      );
      expect(audit(journal).some((entry) => entry.event === 'finish')).toBe(false);
      const readiness = await fetch(`http://127.0.0.1:${port}/health/mcp`, { signal: AbortSignal.timeout(2000) });
      expect(readiness.status).toBe(202);
      expect((await readiness.json()).summary).toMatchObject({ loading: 1, ready: 0 });
      expect(audit(journal).map((entry) => entry.event)).toEqual(['start']);
    } catch (error) {
      console.error('Listener readiness failed', { activationMs, elapsedMs: Math.round(performance.now() - launched) });
      throw error;
    } finally {
      fs.writeFileSync(gate, 'release');
    }
    await waitForFixture(port);
    expect(audit(journal).map((entry) => entry.event)).toEqual(['start', 'finish']);
    expect((await invokeWait(port, 'after-backend-release')).status).toBe(200);
  });

  it('allows one owner when two independent starts race for the same scope', { timeout: 55_000 }, async () => {
    const s = scope();
    const port = await freePort();
    s.managed = true;
    const args = ['serve', '--background', '--port', String(port), '--host', '127.0.0.1'];
    const outcomes = await Promise.all([run(s, args), run(s, args)]);
    expect(
      outcomes.filter((result) => result.code === 0),
      JSON.stringify(outcomes),
    ).toHaveLength(1);
    expect(outcomes.filter((result) => result.code !== 0)).toHaveLength(1);
    expect(runtime(s).ownerClaimId).toBe(owner(s).claimId);
    await healthy(port);
  });

  it('resumes admission when the preparing coordinator exits without committing', { timeout: 55_000 }, async () => {
    const s = scope();
    configureSlowFixture(s);
    const port = await freePort();
    await start(s, port);
    await waitForFixture(port);
    const original = owner(s);
    const coordinator = fork(path.join(fixtures, 'cooperative-abandon-prepare.mjs'), [buildRoot, s.directory], {
      cwd: s.directory,
      env: environment(s),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    fixtureChildren.add(coordinator);
    let prepared = false;
    coordinator.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'prepared') prepared = true;
    });
    await eventually(() => prepared);
    expect((await invoke(port, 'while-coordinator-disappears')).status).toBe(503);
    await eventually(() => coordinator.exitCode === 0);
    fixtureChildren.delete(coordinator);
    await eventually(async () => (await invoke(port, 'after-coordinator-disappears')).status === 200);
    expect(owner(s)).toEqual(original);
    await healthy(port);
  });

  it(
    'rejects malformed current files and invalid explicit overrides while the old owner serves',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      const port = await freePort();
      await start(s, port);
      const original = owner(s);
      for (const [file, source] of [
        ['mcp.json', '{broken'],
        ['config.toml', 'port = "invalid"'],
      ]) {
        fs.writeFileSync(path.join(s.directory, file), source);
        const rejected = await run(s, ['serve', '--restart']);
        expect(rejected.code).not.toBe(0);
        expect(owner(s)).toEqual(original);
        await healthy(port);
        if (file === 'mcp.json') fs.writeFileSync(path.join(s.directory, file), '{"mcpServers":{}}');
        else fs.unlinkSync(path.join(s.directory, file));
      }
      const invalidOption = await run(s, ['serve', '--restart', '--port', '99999']);
      expect(invalidOption.code).not.toBe(0);
      expect(owner(s)).toEqual(original);
      await healthy(port);
    },
  );

  it(
    'replaces a synthetic earlier compatible Node distribution with the invoking installation',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      const distribution = fs.mkdtempSync(path.join(os.tmpdir(), '1mcp-synthetic-previous-'));
      temporaryDirectories.push(distribution);
      fs.cpSync(buildRoot, path.join(distribution, 'build'), {
        recursive: true,
        filter: (source) => path.basename(source) !== '.tmp',
      });
      fs.copyFileSync(path.resolve('package.json'), path.join(distribution, 'package.json'));
      fs.symlinkSync(
        path.resolve('node_modules'),
        path.join(distribution, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const versionFile = path.join(distribution, 'build/constants/mcp.js');
      const original = fs.readFileSync(versionFile, 'utf8');
      const modified = original.replace(/(MCP_SERVER_VERSION\s*=\s*)['"][^'"]+['"]/, "$1'0.0.0-cooperative-fixture'");
      expect(modified).not.toBe(original);
      fs.writeFileSync(versionFile, modified);
      // This fixture changes only the advertised version; it is not evidence for an actual historical release.
      const launched = await start(s, await freePort(), path.join(distribution, 'build/index.js'));
      expect(launched.stdout).toContain('0.0.0-cooperative-fixture');
      const previousOwner = owner(s);
      const previousRuntime = runtime(s);
      const upgraded = await run(s, ['serve', '--restart']);
      expect(upgraded.code, upgraded.stderr + upgraded.stdout).toBe(0);
      expect(upgraded.stdout).not.toContain('0.0.0-cooperative-fixture');
      expect(owner(s).claimId).not.toBe(previousOwner.claimId);
      expect(owner(s).pid).not.toBe(previousOwner.pid);
      expect(runtime(s).pid).not.toBe(previousRuntime.pid);
      expect(runtime(s).port).toBe(previousRuntime.port);
    },
  );

  it(
    'drains a slow REST call, rejects new work, resumes on timeout, then retries without replay',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      const journal = configureSlowFixture(s, { probe: true });
      const port = await freePort();
      await start(s, port);
      await waitForFixture(port, ['wait', 'check_admission']);
      const attached = await run(s, ['inspect', 'fixture']);
      expect(attached.code, diagnostic(attached.stderr + attached.stdout)).toBe(0);
      expect(attached.stdout).toContain('wait');
      const original = owner(s);
      const held = heldInvocation(journal, 'slow-original');
      const slow = observe(
        invokeWait(port, held.arguments.invocation, { hold: true }),
        ({ status }) => `REST ${status}`,
      );
      try {
        await held.waitForStart(slow);
        await expectAbortAndResume(s, port, original, '0.5', () => {
          held.assertHeld();
          slow.assertPending('backend release');
        });
      } finally {
        held.release();
      }
      expect((await slow.result).status).toBe(200);
      held.assertCompletedOnce();
      await expectReplacement(s, port, original, await retryRestart(s));
      held.assertCompletedOnce();
    },
  );

  it('commits when the last active REST call finishes during the drain', { timeout: 55_000 }, async () => {
    const s = scope();
    const journal = configureSlowFixture(s, { probe: true });
    const port = await freePort();
    await start(s, port);
    await waitForFixture(port, ['wait', 'check_admission']);
    const original = owner(s);
    const held = heldInvocation(journal, 'finish-during-drain');
    const slow = observe(invokeWait(port, held.arguments.invocation, { hold: true }), ({ status }) => `REST ${status}`);
    try {
      await held.waitForStart(slow);
      const restarted = await restartDuringCall(
        s,
        port,
        '5',
        () => {
          held.assertHeld();
          slow.assertPending('backend release');
        },
        held.release,
      );
      expect((await slow.result).status).toBe(200);
      await expectReplacement(s, port, original, restarted);
      held.assertCompletedOnce();
    } finally {
      held.release();
    }
  });

  it.each([{ policy: [] }, { policy: ['--on-drain-timeout', 'restart'] }])(
    'interrupts unfinished work at the deadline and activates once with %j',
    { timeout: 55_000 },
    async ({ policy }) => {
      const s = scope();
      const journal = configureSlowFixture(s);
      const port = await freePort();
      await start(s, port);
      await waitForFixture(port);
      const previousOwner = owner(s);
      const previousRuntime = runtime(s);
      const unfinished = invoke(port, 'interrupted-original', { delayMs: 60_000 })
        .then(async (response) => ({ status: response.status, body: await response.text() }))
        .catch(() => ({ status: 0, body: '' }));
      await eventually(() =>
        audit(journal).some((entry) => entry.invocation === 'interrupted-original' && entry.event === 'start'),
      );
      const restarted = await run(s, ['serve', '--restart', '--drain-timeout', '0.3', ...policy]);
      expect(restarted.code, restarted.stdout + restarted.stderr).toBe(0);
      expect(restarted.stderr).toContain('Drain deadline reached after 0.3s; 1 request remains unresolved');
      expect(restarted.stderr).toContain('will not be replayed');
      expect(restarted.stdout).toContain('Runtime activated');
      expect(owner(s).claimId).not.toBe(previousOwner.claimId);
      expect(owner(s).pid).not.toBe(previousOwner.pid);
      expect(runtime(s).pid).not.toBe(previousRuntime.pid);
      expect(runtime(s).port).toBe(port);
      expect((await unfinished).status).not.toBe(200);
      await waitForFixture(port);
      expect((await invoke(port, 'after-interruption')).status).toBe(200);
      const original = audit(journal).filter((entry) => entry.invocation === 'interrupted-original');
      expect(original).toEqual([{ invocation: 'interrupted-original', event: 'start' }]);
    },
  );

  it(
    'preserves incompatible authenticated owners and unreachable cooperative metadata',
    { timeout: 55_000 },
    async () => {
      const s = scope();
      const child = fork(path.join(fixtures, 'cooperative-incompatible-owner.mjs'), [buildRoot, s.directory], {
        cwd: s.directory,
        env: environment(s),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      fixtureChildren.add(child);
      const methods: string[] = [];
      let ready = false;
      child.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object' || !('type' in message)) return;
        if (message.type === 'ready') ready = true;
        if (message.type === 'operation' && 'method' in message) methods.push(String(message.method));
      });
      await eventually(() => ready);
      const original = owner(s);
      const rejected = await run(s, ['serve', '--restart']);
      expect(rejected.code).not.toBe(0);
      expect(owner(s)).toEqual(original);
      expect(methods).toContain('describe');
      expect(methods).not.toContain('prepare-replacement');
      expect(methods).not.toContain('commit-replacement');
      child.send('stop');
      await eventually(() => child.exitCode !== null);
      fixtureChildren.delete(child);
      fs.mkdirSync(path.join(s.directory, 'runtime.owner'));
      const evidence = JSON.stringify({
        version: 1,
        pid: process.pid,
        claimId: randomUUID(),
        kind: 'background-supervisor',
        cooperative: true,
        claimedAt: new Date().toISOString(),
      });
      fs.writeFileSync(path.join(s.directory, 'runtime.owner', 'owner.json'), evidence);
      const unreachable = await run(s, ['serve', '--restart']);
      expect(unreachable.code).not.toBe(0);
      expect(fs.readFileSync(path.join(s.directory, 'runtime.owner', 'owner.json'), 'utf8')).toBe(evidence);
    },
  );
});
