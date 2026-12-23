import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTestProcessEnvironment } from '../../../scripts/test-process-environment.mjs';
import { CliTestRunner, CommandTestEnvironment, TestProcessManager } from '../utils/index.js';

const cli = path.join(process.cwd(), 'build', 'index.js');
const oldPassword = 'original isolated password';
const newPassword = 'replacement isolated password';

describe('built CLI Admin recovery', () => {
  let environment: CommandTestEnvironment;
  let runner: CliTestRunner;
  let processes: TestProcessManager;
  let env: Record<string, string | undefined>;
  let scope: string;

  beforeEach(async () => {
    environment = new CommandTestEnvironment({ name: 'admin-recovery', createConfigFile: true });
    await environment.setup();
    scope = environment.getConfigDir();
    const home = path.join(environment.getTempDir(), 'home');
    fs.mkdirSync(home);
    env = createTestProcessEnvironment({
      ...environment.getEnvironmentVariables(),
      ONE_MCP_CONFIG: '',
      HOME: home,
      USERPROFILE: home,
    });
    runner = new CliTestRunner(environment);
    processes = new TestProcessManager();
  });
  afterEach(async () => {
    await processes.cleanup();
    await environment.cleanup();
  });

  async function command(subcommand: string, args: string[] = []) {
    return runner.runCommand('admin', subcommand, {
      args: ['--config-dir', scope, ...args],
      envOverrides: env as Record<string, string>,
    });
  }

  it('rejects piped passwords and argument mistakes without disclosing values', async () => {
    const help = await command('reset-password', ['--help']);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('reset-password');
    expect(help.stdout).not.toContain('--password');
    const noninteractive = await runner.runCommand('admin', 'reset-password', {
      args: ['--config-dir', scope, '--username', 'operator'],
      input: newPassword + '\n' + newPassword + '\n',
      envOverrides: env as Record<string, string>,
    });
    expect(noninteractive.exitCode).toBe(2);
    expect(noninteractive.stderr).toContain('interactive terminal');
    for (const args of [
      ['--password', newPassword],
      [newPassword],
      ['--', newPassword],
      ['--new-password', newPassword],
    ]) {
      const result = await command('reset-password', ['--username', 'operator', ...args]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout + result.stderr).not.toContain(newPassword);
    }
    expect(fs.existsSync(path.join(scope, 'runtime-identity.json'))).toBe(false);
  });

  it('rejects conflicting inherited scope selectors before changing either scope', async () => {
    expect((await command('bootstrap', ['--username', 'operator', '--password', oldPassword])).exitCode).toBe(0);
    const otherScope = path.join(environment.getTempDir(), 'other-config');
    fs.mkdirSync(otherScope);
    fs.copyFileSync(environment.getConfigPath(), path.join(otherScope, 'mcp.json'));
    const otherBootstrap = await runner.runCommand('admin', 'bootstrap', {
      args: ['--config-dir', otherScope, '--username', 'operator', '--password', oldPassword],
      envOverrides: env as Record<string, string>,
    });
    expect(otherBootstrap.exitCode).toBe(0);
    const snapshots = [scope, otherScope].map((directory) => {
      const file = path.join(
        directory,
        'admin',
        fs.readdirSync(path.join(directory, 'admin')).find((name) => name.startsWith('admin-state-'))!,
      );
      return { file, content: fs.readFileSync(file, 'utf8') };
    });
    const selections: Array<{ args: string[]; inherited: Record<string, string> }> = [
      { args: ['--config-dir', otherScope], inherited: { ONE_MCP_CONFIG: path.join(scope, 'mcp.json') } },
      { args: ['--config', path.join(otherScope, 'mcp.json')], inherited: { ONE_MCP_CONFIG_DIR: scope } },
    ];
    for (const selection of selections) {
      const result = await runner.runCommand('admin', 'reset-password', {
        args: [...selection.args, '--username', 'operator', '--json'],
        envOverrides: { ...env, ...selection.inherited } as Record<string, string>,
      });
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout).error.code).toBe('validation_admin_recovery_scope_ambiguous');
      for (const snapshot of snapshots) expect(fs.readFileSync(snapshot.file, 'utf8')).toBe(snapshot.content);
    }
    const fileOnly = await runner.runCommand('admin', 'reset-password', {
      args: ['--config', path.join(otherScope, 'mcp.json'), '--username', 'operator', '--json'],
      envOverrides: { ...env, ONE_MCP_CONFIG_DIR: '' } as Record<string, string>,
    });
    expect(JSON.parse(fileOnly.stdout).error.code).toBe('credential_interactive_required');
  });

  it.skipIf(process.platform === 'win32')(
    'fails terminal harness timeouts and redacts captured passwords',
    async () => {
      const hangingCli = path.join(environment.getTempDir(), 'hanging-cli.mjs');
      fs.writeFileSync(
        hangingCli,
        `console.error(${JSON.stringify('exclusive offline ownership ' + newPassword)}); setInterval(() => {}, 1000);`,
      );
      let failure: Error | undefined;
      try {
        await runTerminal('hang', { cli: hangingCli, timeoutSeconds: 2 });
      } catch (error) {
        failure = error as Error;
      }
      expect(failure?.message).toContain('exceeded terminal deadline');
      expect(failure?.message).toContain('exclusive offline ownership');
      expect(failure?.message).toContain('[REDACTED]');
      expect(failure?.message).not.toContain(newPassword);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'recovers through hidden terminal prompts, restarts and verifies browser and CLI sessions',
    async () => {
      expect((await command('bootstrap', ['--username', 'operator', '--password', oldPassword])).exitCode).toBe(0);
      const first = await startRuntime();
      const browserLogin = await fetch(first.url + '/admin/api/session/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'operator', password: oldPassword }),
      });
      expect(browserLogin.status).toBe(200);
      const cookie = browserLogin.headers.get('set-cookie')!.split(';')[0];
      const cliLogin = await fetch(first.url + '/admin/cli/v1/session/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'operator', password: oldPassword }),
      });
      const oldCliToken = (await cliLogin.json()).result.sessionToken;
      const initialLogin = await command('login', [
        '--context',
        'local',
        '--username',
        'operator',
        '--password',
        oldPassword,
      ]);
      expect(initialLogin.exitCode, initialLogin.stderr + initialLogin.stdout).toBe(0);
      const active = await runTerminal('active');
      expect(active.prompts).toBe(0);
      expect(active.exitCode).toBe(1);
      expect(active.output).toContain('exclusive offline ownership');
      await processes.stopProcess(first.id);
      const statePath = path.join(
        scope,
        'admin',
        fs.readdirSync(path.join(scope, 'admin')).find((file) => file.startsWith('admin-state-'))!,
      );
      const before = fs.readFileSync(statePath, 'utf8');
      const outcomes = [
        { mode: 'cancel', exitCode: 2 },
        { mode: 'mismatch', exitCode: 2 },
        { mode: 'reuse', exitCode: 1 },
        { mode: 'success', exitCode: 0 },
      ];
      for (const { mode, exitCode } of outcomes) {
        const terminal = await runTerminal(mode);
        expect(terminal.prompts).toBe(2);
        expect(terminal.output).not.toContain(newPassword);
        expect(terminal.output).not.toContain(oldPassword);
        expect(terminal.exitCode).toBe(exitCode);
        expect(fs.readFileSync(statePath, 'utf8') !== before).toBe(mode === 'success');
      }
      const second = await startRuntime();
      const oldBrowser = await fetch(second.url + '/admin/api/session', { headers: { Cookie: cookie } });
      expect((await oldBrowser.json()).authenticated).toBe(false);
      const oldCli = await fetch(second.url + '/admin/cli/v1/session/status', {
        headers: { Authorization: `Bearer ${oldCliToken}` },
      });
      expect(oldCli.status).toBe(200);
      expect((await oldCli.json()).result.authenticated).toBe(false);
      const savedStatus = await command('status', ['--context', 'local', '--json']);
      expect(JSON.parse(savedStatus.stdout).result.authenticated).toBe(false);
      const oldLogin = await command('login', [
        '--context',
        'local',
        '--username',
        'operator',
        '--password',
        oldPassword,
      ]);
      expect(oldLogin.exitCode).not.toBe(0);
      expect(
        (await command('login', ['--context', 'local', '--username', 'operator', '--password', newPassword])).exitCode,
      ).toBe(0);
      const status = await command('status', ['--context', 'local', '--json']);
      expect(JSON.parse(status.stdout).result.authenticated).toBe(true);
    },
  );

  async function startRuntime() {
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test port');
        server.close(() => resolve(address.port));
      });
    });
    const id = `runtime-${port}`;
    await processes.startProcess(id, {
      command: process.execPath,
      args: [cli, 'serve', '--config-dir', scope, '--transport', 'http', '--host', '127.0.0.1', '--port', String(port)],
      env: env as Record<string, string>,
    });
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(url + '/health/ready')).ok) return { id, url };
      } catch {
        /* Await loopback readiness. */
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Isolated runtime did not become ready');
  }

  async function runTerminal(
    mode: string,
    requestOverrides: Record<string, unknown> = {},
  ): Promise<{ exitCode: number; output: string; prompts: number }> {
    const child = spawn('python3', [path.join(process.cwd(), 'test/e2e/fixtures/admin-recovery-terminal.py')], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', (data) => {
      output += String(data);
    });
    child.stderr.on('data', (data) => {
      errors += String(data);
    });
    const completion = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const password = mode === 'reuse' ? oldPassword : newPassword;
    const confirmation = mode === 'mismatch' ? password + 'different' : password;
    child.stdin.end(
      JSON.stringify({
        node: process.execPath,
        cli,
        configDir: scope,
        password,
        confirmation,
        cancel: mode === 'cancel',
        ...requestOverrides,
      }),
    );
    try {
      const code = await completion;
      if (code !== 0) throw new Error(`Terminal fixture failed (${code}): ${errors}`);
      return JSON.parse(output);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }
});
