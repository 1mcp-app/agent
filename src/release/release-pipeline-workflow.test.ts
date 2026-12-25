import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { createTestProcessEnvironment } from '../../scripts/test-process-environment.mjs';

const workflow = parse(fs.readFileSync('.github/workflows/release-pipeline.yml', 'utf8'));
function jobRuns(
  condition: string | undefined,
  needs: Record<string, unknown>,
  cancelled = false,
  implicitSuccess = false,
  recoveryRunId = '',
): boolean {
  if (!condition) return implicitSuccess;
  const expression = condition
    .replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/needs\.([a-z]+(?:-[a-z]+)+)/g, "needs['$1']");
  if (!/\b(?:always|cancelled|success|failure)\(/.test(expression) && !implicitSuccess) return false;
  return Boolean(
    runInNewContext(
      expression,
      { needs, inputs: { recovery_run_id: recoveryRunId }, cancelled: () => cancelled },
      { timeout: 1000 },
    ),
  );
}
describe('release-pipeline workflow', () => {
  it('retains the Actions summary before rejecting missing gate evidence', () => {
    const releaseChecks = createRequire(import.meta.url)('../../scripts/release-checks.cjs');
    const steps = workflow.jobs.summary.steps;
    const validation = steps.at(-1);
    expect(steps.at(-2).with.name).toBe('release-summary');
    expect(validation.env.RELEASE_SHA).toBe('${{ needs.candidate.outputs.release_sha }}');
    const script = validation.run.match(/^node <<'NODE'\n([\s\S]+)\nNODE\s*$/)[1];
    const sha = 'a'.repeat(40);
    const checks = Object.fromEntries(
      releaseChecks.REQUIRED_CHECKS.map((name: string) => [name, { result: 'success' }]),
    );
    const gates = { sha, ci: 'success', schemaVersion: 1, checks };
    const validate = (gateRecord: unknown, overrides = {}) =>
      runInNewContext(script, {
        process: { env: { RELEASE_SHA: sha } },
        require: (name: string) => {
          if (name === './release-summary.json')
            return {
              gates: gateRecord,
              publicationPhase: 'promote',
              publicationStatus: 'success',
              artifacts: [{}],
              ...overrides,
            };
          if (name === './scripts/release-artifacts.cjs') return { loadArtifacts: () => [{}] };
          if (name === './scripts/release-checks.cjs') return releaseChecks;
          throw new Error('unexpected module');
        },
      });
    expect(() => validate(gates)).not.toThrow();
    expect(() => validate(gates, { publicationPhase: 'versions' })).toThrow('promotion evidence');
    expect(() => validate(gates, { publicationStatus: 'partial-or-failed' })).toThrow('promotion evidence');
    expect(() => validate(gates, { artifacts: [] })).toThrow('Incomplete release evidence');
    expect(() => validate(null)).toThrow('Release check identity');
    expect(() => validate({ sha: 'b'.repeat(40), ci: 'success' })).toThrow('Release check identity');
  });

  it('cleans only temporary artifacts after publication, finalization and evidence attachment', () => {
    const cleanup = workflow.jobs.cleanup;
    expect(cleanup.needs).toEqual(['release', 'finalize', 'attach-summary']);
    expect(cleanup.permissions).toEqual({ actions: 'write', contents: 'read' });
    const needs = Object.fromEntries(cleanup.needs.map((name: string) => [name, { result: 'success' }]));
    expect(jobRuns(cleanup.if, needs)).toBe(true);
    expect(jobRuns(cleanup.if, needs, true)).toBe(false);
    for (const name of cleanup.needs) {
      for (const result of ['failure', 'cancelled', 'skipped']) {
        expect(jobRuns(cleanup.if, { ...needs, [name]: { result } })).toBe(false);
      }
    }

    const docker = parse(fs.readFileSync('.github/workflows/build-docker-images.yml', 'utf8'));
    const build = docker.jobs.docker.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith('docker/build-push-action@'),
    );
    expect(build.env.DOCKER_BUILD_RECORD_UPLOAD).toBe('false');
    const temporary = [
      'cli-artifact-windows-acceptance',
      'product-usage-windows-acceptance',
      'windows-installer-powershell-abc',
      'windows-installer-pwsh-abc',
      ...[1, 2, 3, 4].map((shard) => `e2e-timings-shard-${shard}-abc`),
      'npm-candidate',
      'release-gates',
      'release-summary',
      'versioned-publication-state',
      'alias-publication-state',
      'docker-basic-amd64',
      'docker-basic-arm64',
      'docker-extended-amd64',
      'docker-extended-arm64',
    ];
    const artifacts = [
      ...temporary,
      '1mcp-linux-x64',
      '1mcp-win32-x64.exe',
      'docker-unknown',
      'e2e-timings-shard-1-other',
    ];
    const rows = artifacts.map((name, i) => ({ id: i + 1, name, expired: false }));
    const pages = [
      { artifacts: rows.slice(0, 5) },
      { artifacts: [...rows.slice(5), { id: 999, name: 'release-summary', expired: true }] },
    ];
    const calls: string[][] = [];
    const script = cleanup.steps[0].run.match(/^node <<'NODE'\n([\s\S]+)\nNODE\s*$/)?.[1];
    expect(script).toBeDefined();
    const digest = createHash('sha256').update('attached summary').digest('hex');
    function runCleanup(failAt = 0, expectedDigest = digest) {
      calls.length = 0;
      runInNewContext(script, {
        process: {
          env: {
            GITHUB_REPOSITORY: 'example/agent',
            GITHUB_RUN_ID: '123',
            GITHUB_SHA: 'abc',
            TAG: 'v1.2.3',
            ASSET: 'release-summary-123-1.json',
            DIGEST: expectedDigest,
          },
        },
        require: (module: string) => {
          if (module === 'node:crypto') return { createHash };
          expect(module).toBe('node:child_process');
          return {
            execFileSync(command: string, args: string[]) {
              calls.push([command, ...args]);
              if (calls.length === failAt) throw new Error('gh failed');
              if (args[0] === 'release') return 'attached summary';
              return JSON.stringify(pages);
            },
          };
        },
      });
    }
    for (const failAt of [1, 2, 4]) {
      expect(() => runCleanup(failAt)).toThrow('gh failed');
      expect(calls).toHaveLength(failAt);
    }
    expect(() => runCleanup(0, 'different')).toThrow('summary changed');
    expect(calls).toHaveLength(1);
    runCleanup();
    expect(calls).toEqual([
      [
        'gh',
        'release',
        'download',
        'v1.2.3',
        '--repo',
        'example/agent',
        '--pattern',
        'release-summary-123-1.json',
        '--output',
        '-',
      ],
      ['gh', 'api', '--paginate', '--slurp', 'repos/example/agent/actions/runs/123/artifacts?per_page=100'],
      ...temporary.map((_, i) => ['gh', 'api', '--method', 'DELETE', `repos/example/agent/actions/artifacts/${i + 1}`]),
    ]);
  });

  it('checks the final version SHA with the existing full quality and native-security workflows', () => {
    expect(workflow.jobs['update-version'].needs).toBe('validate');
    expect(workflow.jobs.ci.needs).toEqual(['validate', 'candidate']);
    expect(workflow.jobs.candidate.steps[0].with.ref).toBe('${{ github.sha }}');
    expect(workflow.jobs.candidate.steps[0].with['fetch-depth']).toBe(0);
    expect(workflow.jobs.candidate.steps[1].env.RELEASE_REF).toBe('${{ needs.validate.outputs.release_ref }}');
    expect(workflow.jobs.ci.with).toEqual({
      release_ref: '${{ needs.validate.outputs.release_ref }}',
      checkout_ref: '${{ needs.candidate.outputs.release_sha }}',
      release_gate: true,
    });
    expect(workflow.jobs['native-security'].with.checkout_ref).toBe(workflow.jobs.ci.with.checkout_ref);
    for (const job of ['package', 'binaries', 'docker'])
      expect(workflow.jobs[job].needs).toEqual(['validate', 'candidate']);
  });
  it('uses the Admin identity suite only for a 0.40 release without password recovery', () => {
    const ci = parse(fs.readFileSync('.github/workflows/test-and-validate.yml', 'utf8'));
    const lifecycle = parse(fs.readFileSync('.github/workflows/cooperative-runtime.yml', 'utf8'));
    const step = lifecycle.jobs['lifecycle-tests'].steps.find((entry: { name?: string }) =>
      entry.name?.startsWith('Verify Windows Admin'),
    );
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-admin-release-'));
    const recovery = 'src/commands/admin/resetPassword.windows.test.ts';
    const identity = 'src/domains/admin/adminIdentityService.test.ts';
    const write = (file: string, content = '') => {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), content);
    };
    const run = (releaseRef: string, version = '0.40.5', exit = 0) => {
      write('package.json', JSON.stringify({ version }));
      return spawnSync('bash', ['-e', '-c', `pnpm() { echo "$*"; return ${exit}; }\n${step.run}`], {
        cwd,
        encoding: 'utf8',
        env: createTestProcessEnvironment({ RELEASE_REF: releaseRef }),
      });
    };
    try {
      expect(run('release-0.40').status).not.toBe(0);
      write(identity);
      write('src/commands/admin/index.ts');
      write('src/domains/admin/adminIdentityService.ts');
      expect(run('release-0.40').stdout.trim()).toBe(`test:unit ${identity}`);
      expect(run('release-0.40', '0.40.5', 7).status).toBe(7);
      for (const ref of ['main', '', 'release-0.41']) expect(run(ref).status).not.toBe(0);
      expect(run('release-0.40', '0.41.1').status).not.toBe(0);
      write('src/commands/admin/index.ts', 'reset-password');
      expect(run('release-0.40').status).not.toBe(0);
      write('src/commands/admin/index.ts');
      write('src/domains/admin/adminIdentityService.ts', 'resetPasswordForRecovery');
      expect(run('release-0.40').status).not.toBe(0);
      write('src/domains/admin/adminIdentityService.ts');
      write('src/commands/admin/resetPassword.ts');
      expect(run('release-0.40').status).not.toBe(0);
      write(recovery);
      for (const ref of ['main', 'release-0.40']) expect(run(ref).stdout.trim()).toBe(`test:unit ${recovery}`);
      expect(step.if).toBe("runner.os == 'Windows' && matrix.runtime == 'Node'");
      expect(step.env.RELEASE_REF).toBe('${{ inputs.release_ref }}');
      expect(ci.jobs['release-lifecycle'].with.release_ref).toBe('${{ inputs.release_ref }}');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('requires all artifact jobs or explicit owner recovery before publication', () => {
    expect(workflow.jobs.release.needs).toEqual([
      'validate',
      'candidate',
      'ci',
      'native-security',
      'package',
      'binaries',
      'docker',
    ]);
    expect(workflow.jobs.release.if).toContain("needs.ci.result == 'success'");
    expect(workflow.jobs.release.if).toContain("needs.native-security.result == 'success'");
    expect(workflow.jobs.release.with.artifact_run_id).toBe('${{ needs.candidate.outputs.artifact_run_id }}');
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual(['target_ref', 'version', 'recovery_run_id']);
    expect(workflow.on.workflow_dispatch.inputs.version.required).toBe(false);
    expect(workflow.on.workflow_dispatch.inputs.target_ref.default).toBe('main');
    expect(workflow.jobs.validate.permissions.actions).toBe('read');
    expect(workflow.jobs.candidate.steps[1].env.RELEASE_SHA).toBe(
      '${{ needs.validate.outputs.release_sha || needs.update-version.outputs.release_sha }}',
    );
    expect(workflow.jobs.summary.steps.find((step: { id?: string }) => step.id === 'summary').env.VERSION).toBe(
      '${{ needs.validate.outputs.version }}',
    );
  });
  it.each(['ci', 'native-security'])(
    '%s checks run only for a new candidate and are reused during validated recovery',
    (job) => {
      expect(workflow.jobs[job].if).toBe(
        "${{ !cancelled() && needs.candidate.result == 'success' && inputs.recovery_run_id == '' }}",
      );
      const needs = { candidate: { result: 'success' }, 'update-version': { result: 'skipped' } };
      expect(jobRuns(workflow.jobs[job].if, needs)).toBe(true);
      expect(jobRuns(workflow.jobs[job].if, needs, false, false, '123')).toBe(false);
      for (const result of ['failure', 'cancelled', 'skipped'])
        expect(jobRuns(workflow.jobs[job].if, { candidate: { result } })).toBe(false);
      expect(jobRuns(workflow.jobs[job].if, needs, true)).toBe(false);
    },
  );
  it('requires validated original gates for recovery and all fresh gates and artifacts for new publication', () => {
    const needs = Object.fromEntries(workflow.jobs.release.needs.map((name: string) => [name, { result: 'success' }]));
    expect(jobRuns(workflow.jobs.release.if, needs)).toBe(true);
    for (const name of workflow.jobs.release.needs) {
      for (const result of ['failure', 'cancelled', 'skipped']) {
        expect(jobRuns(workflow.jobs.release.if, { ...needs, [name]: { result } })).toBe(false);
      }
    }
    const recovery = {
      ...needs,
      ci: { result: 'skipped' },
      'native-security': { result: 'skipped' },
      package: { result: 'skipped' },
      binaries: { result: 'skipped' },
      docker: { result: 'skipped' },
    };
    expect(jobRuns(workflow.jobs.release.if, recovery, false, false, '123')).toBe(true);
    expect(jobRuns(workflow.jobs.release.if, recovery)).toBe(false);
    expect(jobRuns(workflow.jobs.release.if, recovery, true, false, '123')).toBe(false);
    for (const name of ['validate', 'candidate']) {
      for (const result of ['failure', 'cancelled', 'skipped'])
        expect(jobRuns(workflow.jobs.release.if, { ...recovery, [name]: { result } }, false, false, '123')).toBe(false);
    }
    const download = workflow.jobs.summary.steps.find(
      (step: { with?: { name?: string } }) => step.with?.name === 'release-gates',
    );
    expect(download.with['run-id']).toBe('${{ needs.candidate.outputs.artifact_run_id || github.run_id }}');
  });
  it('finalizes successful recovery from main despite skipped ancestors and stops failed/cancelled releases', () => {
    const needs = {
      release: { result: 'success' },
      validate: { outputs: { release_ref: 'main' } },
      'update-version': { result: 'skipped' },
    };
    expect(jobRuns(workflow.jobs.finalize.if, needs)).toBe(true);
    expect(jobRuns(workflow.jobs.finalize.if, needs, true)).toBe(false);
    for (const result of ['failure', 'cancelled', 'skipped'])
      expect(jobRuns(workflow.jobs.finalize.if, { ...needs, release: { result } })).toBe(false);
    expect(
      jobRuns(workflow.jobs.finalize.if, { ...needs, validate: { outputs: { release_ref: 'release-1.2' } } }),
    ).toBe(true);
  });
  it('creates maintenance branches for prereleases and retains always-run evidence', () => {
    expect(workflow.jobs.finalize.if).toBe("${{ !cancelled() && needs.release.result == 'success' }}");
    expect(workflow.jobs.summary.if).toBe('always()');
    expect(workflow.jobs.summary.steps[0].with.ref).toBe('${{ github.sha }}');
    expect(workflow.jobs.summary.permissions.contents).toBe('read');
    expect(workflow.jobs['attach-summary'].environment).toBe('release');
    expect(workflow.jobs['attach-summary'].permissions.contents).toBe('write');
    expect(workflow.jobs.summary.needs).toContain('release');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    expect(JSON.stringify(workflow)).not.toContain('secrets: inherit');
  });
});

describe('maintenance branch publication', () => {
  it('creates, advances and retries the branch, but rejects a rewind or divergence', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'release-branch-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const step = workflow.jobs.finalize.steps.find((item: { run?: string }) => item.run);
    const publish = (sha: string) =>
      execFileSync('bash', ['-c', step.run], {
        cwd,
        env: { ...process.env, RELEASE_SHA: sha, EXPECTED_RELEASE_BRANCH: 'release-1.2' },
        stdio: 'pipe',
      });
    const branchHead = () => git('--git-dir=remote.git', 'rev-parse', 'refs/heads/release-1.2');
    try {
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Release test');
      git('init', '--bare', 'remote.git');
      git('remote', 'add', 'origin', path.join(cwd, 'remote.git'));
      git('commit', '--allow-empty', '-m', 'first release');
      const first = git('rev-parse', 'HEAD');
      publish(first);
      expect(branchHead()).toBe(first);
      git('commit', '--allow-empty', '-m', 'patch release');
      const next = git('rev-parse', 'HEAD');
      publish(next);
      publish(next);
      expect(branchHead()).toBe(next);
      expect(() => publish(first)).toThrow();
      git('checkout', '--detach', first);
      git('commit', '--allow-empty', '-m', 'divergent release');
      expect(() => publish(git('rev-parse', 'HEAD'))).toThrow();
      expect(branchHead()).toBe(next);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
