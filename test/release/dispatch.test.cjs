const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse } = require('yaml');
const { validRange } = require('semver');

const script = path.resolve('scripts/release-recovery.cjs');

test('publication preserves signed dispatch identity when candidate preparation advances HEAD', (t) => {
  const workflow = parse(fs.readFileSync('.github/workflows/publish-to-npm.yml', 'utf8'));
  const publish = workflow.jobs.publish.steps.find((step) => step.run?.includes('release-publications.cjs versions'));
  assert.ok(publish);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-provenance-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const node = path.join(directory, 'node');
  fs.writeFileSync(node, '#!/bin/sh\nprintf "%s\\n" "$GITHUB_SHA" "$GITHUB_REF" "$RELEASE_SHA"\n', { mode: 0o755 });
  const dispatchSha = 'a'.repeat(40);
  const candidateSha = 'b'.repeat(40);
  const result = spawnSync('bash', ['-e', '-c', publish.run], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${directory}${path.delimiter}${process.env.PATH}`,
      GITHUB_SHA: dispatchSha,
      GITHUB_REF: 'refs/heads/main',
      RELEASE_SHA: candidateSha,
      RELEASE_REF: 'main',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [dispatchSha, 'refs/heads/main', candidateSha]);
});

function dispatch(t, inputs, summaryOverrides = {}, attempts = ['1'], runAttempt = 1) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-dispatch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'outputs');
  const run = {
    id: 123,
    run_attempt: runAttempt,
    repository: { full_name: '1mcp-app/agent' },
    path: '.github/workflows/release-pipeline.yml',
    event: 'workflow_dispatch',
    status: 'completed',
    head_branch: 'main',
  };
  const summary = {
    runId: '123',
    artifactRunId: '123',
    attempt: String(runAttempt),
    runUrl: 'https://github.com/1mcp-app/agent/actions/runs/123',
    sha: 'a'.repeat(40),
    version: '1.2.3-beta.1',
    channel: 'next',
    releaseRef: 'release-1.2',
    jobs: { ci: { result: 'success' }, 'native-security': { result: 'success' } },
    gates: {
      sha: 'a'.repeat(40),
      ci: 'success',
      infrastructureVerdict: 'green',
      productVerdict: 'green',
      checks: Object.fromEntries(
        [
          'static',
          'unit-admin',
          'test-e2e-parallel',
          'test-e2e-system',
          'test-e2e-browser',
          'test-conformance',
          'test-legacy-upgrade',
          'test-windows-installer',
          'release-lifecycle',
        ].map((name) => [name, { result: 'success' }]),
      ),
    },
    ...summaryOverrides,
  };
  // Preload the command boundary in the child Node process, avoiding platform-specific executables.
  const preload = path.join(directory, 'fake-tools.cjs');
  fs.writeFileSync(
    preload,
    `const fs = require('node:fs');
const path = require('node:path');
require('node:child_process').execFileSync = (command, args) => {
  if (command === 'git' && args[0] === 'ls-remote') {
    const error = new Error('Tag absent');
    error.status = 2;
    throw error;
  }
  if (command === 'gh' && args.includes('--paginate')) return ${JSON.stringify(attempts.map((_, index) => index + 1).join('\n'))};
  if (command === 'gh' && args[1]?.endsWith('/zip')) return args[1].split('/').at(-2);
  if (command === 'unzip') {
    const index = Number(fs.readFileSync(args[1], 'utf8')) - 1;
    return JSON.stringify({ ...${JSON.stringify(summary)}, attempt: ${JSON.stringify(attempts)}[index], ...${JSON.stringify(summaryOverrides)} });
  }
  if (command === 'gh' && args[0] === 'api') return ${JSON.stringify(JSON.stringify(run))};
  throw new Error('Unexpected external command');
};
`,
  );
  const result = spawnSync(process.execPath, ['--require', preload, script, 'validate'], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      GITHUB_RUN_ID: '456',
      GITHUB_REPOSITORY: '1mcp-app/agent',
      RECOVERY_RUN_ID: '',
      VERSION: '',
      TARGET_REF: '',
      ...inputs,
    },
  });
  const outputs = fs.existsSync(output)
    ? Object.fromEntries(
        fs
          .readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      )
    : {};
  return { result, outputs };
}

test('new release CLI needs only a version and emits source/channel/artifact outputs', (t) => {
  const { result, outputs } = dispatch(t, { VERSION: '1.2.3' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(outputs.release_ref, 'main');
  assert.equal(outputs.version_tag, 'v1.2.3');
  assert.equal(outputs.npm_tag, 'latest');
  assert.equal(outputs.release_sha, '');
  assert.equal(outputs.artifact_run_id, '456');
});

test('recovery CLI derives all workflow outputs from the selected original run', (t) => {
  const { result, outputs } = dispatch(t, { RECOVERY_RUN_ID: '123', TARGET_REF: 'main' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(outputs.version, '1.2.3-beta.1');
  assert.equal(outputs.version_tag, 'v1.2.3-beta.1');
  assert.equal(outputs.release_ref, 'release-1.2');
  assert.equal(outputs.expected_release_branch, 'release-1.2');
  assert.equal(outputs.npm_tag, 'next');
  assert.equal(outputs.docker_raw_tag, 'beta');
  assert.equal(outputs.is_prerelease, 'true');
  assert.equal(outputs.release_sha, 'a'.repeat(40));
  assert.equal(outputs.artifact_run_id, '123');
});

test('invalid or historical recovery evidence emits no usable workflow outputs', (t) => {
  for (const overrides of [{ releaseRef: undefined }, { attempt: '2' }, { artifactRunId: '999' }]) {
    const { result, outputs } = dispatch(t, { RECOVERY_RUN_ID: '123' }, overrides);
    assert.equal(result.status, 1);
    assert.deepEqual(outputs, {});
  }
});

test('recovery selects the unique current attempt regardless of artifact order', (t) => {
  for (const attempts of [
    ['2', '3', '1'],
    ['1', '2'],
    ['3', '2', '3'],
  ]) {
    const { result, outputs } = dispatch(t, { RECOVERY_RUN_ID: '123' }, {}, attempts, 3);
    assert.equal(result.status, attempts.filter((attempt) => attempt === '3').length === 1 ? 0 : 1, result.stderr);
    if (result.status !== 0) assert.deepEqual(outputs, {});
  }
});

test('recovery CLI accepts versioned protocol gates and rejects unsuccessful protocol checks', (t) => {
  const { REQUIRED_CHECKS, createReleaseChecks } = require('../../scripts/release-checks.cjs');
  const gates = createReleaseChecks(
    'a'.repeat(40),
    Object.fromEntries(REQUIRED_CHECKS.map((name) => [name, { result: 'success' }])),
    'a'.repeat(40),
  );
  const recovered = dispatch(t, { RECOVERY_RUN_ID: '123' }, { gates });
  assert.equal(recovered.result.status, 0, recovered.result.stderr);
  for (const result of ['failure', 'cancelled', 'skipped']) {
    const invalid = { ...gates, checks: { ...gates.checks, 'test-protocol': { result } } };
    assert.notEqual(dispatch(t, { RECOVERY_RUN_ID: '123' }, { gates: invalid }).result.status, 0);
  }
});

test('stable maintenance dispatch selects only the matching minor line', (t) => {
  const { result, outputs } = dispatch(t, { VERSION: '0.40.5', TARGET_REF: 'release-0.40' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(outputs.release_ref, 'release-0.40');
  assert.equal(outputs.is_prerelease, 'false');
  assert.equal(outputs.npm_tag, 'v0-40');
  assert.equal(validRange(outputs.npm_tag), null);
  assert.notEqual(validRange(outputs.docker_raw_tag), null);
  assert.equal(outputs.docker_raw_tag, 'v0.40');
});

test('fresh maintenance metadata cannot be pushed behind the branch or npm channel', (t) => {
  const workflow = parse(fs.readFileSync('.github/workflows/update-version.yml', 'utf8'));
  const commit = workflow.jobs['update-version'].steps.find((step) => step.run?.includes('git push origin'));
  assert.ok(commit.run.includes('release-publications.cjs check-metadata'));
  assert.ok(commit.run.indexOf('check-metadata') < commit.run.indexOf('git commit'));
  assert.equal(commit.env.WORKFLOW_SHA, '${{ github.sha }}');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-metadata-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'readbacks.cjs');
  fs.writeFileSync(
    preload,
    `
    require('node:child_process').execFileSync = (command, args) => {
      if (command !== 'git' || args.join(' ') !== 'show HEAD:package.json') throw new Error('Unexpected command');
      return JSON.stringify({version: process.env.BRANCH_VERSION});
    };
    global.fetch = async () => Response.json({'dist-tags': {'v0-40': process.env.NPM_VERSION}});
  `,
  );
  for (const [branch, npm, status] of [
    ['0.40.4', '0.40.4', 0],
    // A failed pre-publication gate may leave the same untagged version on the source branch.
    ['0.40.5', '0.40.4', 0],
    ['0.40.6', '0.40.4', 1],
    ['0.40.4', '0.40.10', 1],
    ['0.40.4', '0.41.0', 1],
  ]) {
    const result = spawnSync(
      process.execPath,
      ['--require', preload, 'scripts/release-publications.cjs', 'check-metadata'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          RELEASE_REF: 'release-0.40',
          VERSION: '0.40.5',
          BRANCH_VERSION: branch,
          NPM_VERSION: npm,
        },
      },
    );
    assert.equal(result.status, status, result.stderr);
    if (status !== 0) assert.match(result.stderr, /maintenance/);
  }
});
