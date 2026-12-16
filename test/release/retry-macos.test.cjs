const assert = require('node:assert/strict');
const { test } = require('node:test');
const { retryMacOS } = require('../../scripts/retry-macos.cjs');

const targets = [
  ['test-and-validate', 'test-legacy-upgrade (macos-15-intel)'],
  ['cooperative-runtime', 'Lifecycle / macos-15-intel / Node and SEA'],
  ['native-credentials', 'Native store / macos-15-intel / Node and SEA'],
];

async function simulate({
  target = targets[0],
  attempt = 1,
  job = {},
  current = {},
  event = 'push',
  head = 'abc',
  state = 'open',
  message = 'The job was not acquired by Runner of type hosted even after multiple attempts',
} = {}) {
  const run = {
    id: 4,
    path: '.github/workflows/' + target[0] + '.yml',
    event,
    head_branch: 'main',
    head_sha: 'abc',
    conclusion: 'failure',
    status: 'completed',
    run_attempt: attempt,
    pull_requests: [{ number: 8 }],
  };
  const responses = {
    ['actions/runs/4/attempts/' + attempt + '/jobs?per_page=100']: {
      jobs: [
        { id: 1, name: 'Lifecycle / Node and SEA', conclusion: 'failure' },
        {
          id: 2,
          name: target[1],
          labels: ['macos-15-intel'],
          conclusion: 'cancelled',
          runner_id: 0,
          steps: [],
          ...job,
        },
      ],
    },
    'check-runs/2/annotations': [{ message }],
    'actions/runs/4': { ...run, ...current },
    'branches/main': { commit: { sha: head } },
    'pulls/8': { state, head: { sha: head } },
  };
  const requests = [];
  await retryMacOS(
    run,
    (path, method) => {
      if (method === 'POST') return requests.push(path);
      assert.ok(Object.hasOwn(responses, path), path);
      return responses[path];
    },
    (ms) => {
      requests.push(ms);
    },
  );
  return requests;
}

for (const target of targets) {
  test('retries only the abandoned job in ' + target[0], async () => {
    assert.deepEqual(await simulate({ target }), [300000, 'actions/jobs/2/rerun']);
  });
}

test('allows a second retry for a current PR and stops after attempt three', async () => {
  assert.deepEqual(await simulate({ event: 'pull_request', attempt: 2 }), [300000, 'actions/jobs/2/rerun']);
  assert.deepEqual(await simulate({ attempt: 3 }), []);
});

test('requires positive evidence of failed macOS runner acquisition', async () => {
  for (const job of [
    { conclusion: 'failure' },
    { runner_id: 123 },
    { steps: [{}] },
    { labels: ['ubuntu-latest'] },
    { name: 'other' },
  ]) {
    assert.deepEqual(await simulate({ job }), []);
  }
  assert.deepEqual(
    await simulate({ message: 'Due to capacity constraints, jobs may experience longer queue times.' }),
    [],
  );
});

test('rechecks the attempt and revision after waiting', async () => {
  for (const options of [
    { current: { run_attempt: 2 } },
    { current: { status: 'in_progress' } },
    { head: 'new' },
    { event: 'pull_request', head: 'new' },
    { event: 'pull_request', state: 'closed' },
  ]) {
    assert.deepEqual(await simulate(options), [300000]);
  }
});
