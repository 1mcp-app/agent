const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

const targets = new Map([
  ['.github/workflows/test-and-validate.yml', 'test-legacy-upgrade (macos-15-intel)'],
  ['.github/workflows/cooperative-runtime.yml', 'Lifecycle / macos-15-intel / Node and SEA'],
  ['.github/workflows/native-credentials.yml', 'Native store / macos-15-intel / Node and SEA'],
]);

async function retryMacOS(run, api, wait = delay) {
  const target = targets.get(run.path);
  if (!target || run.conclusion !== 'failure' || ![1, 2].includes(run.run_attempt)) return;
  const runPath = 'actions/runs/' + run.id;
  const { jobs } = api(runPath + '/attempts/' + run.run_attempt + '/jobs?per_page=100');
  const job = jobs.find((candidate) => candidate.name === target);
  if (job?.conclusion !== 'cancelled' || job.runner_id !== 0 || job.steps?.length !== 0) return;
  if (!job.labels.includes('macos-15-intel')) return;

  const annotations = api('check-runs/' + job.id + '/annotations');
  if (!annotations.some(({ message }) => message.includes('The job was not acquired by Runner of type hosted'))) return;

  console.log('Hosted macOS runner unavailable for job %d. Waiting five minutes.', job.id);
  await wait(300_000);

  const current = api(runPath);
  if (current.run_attempt !== run.run_attempt || current.status !== 'completed' || current.conclusion !== 'failure')
    return;
  if (run.event === 'pull_request') {
    if (run.pull_requests.length !== 1) return;
    const pr = api('pulls/' + run.pull_requests[0].number);
    if (pr.state !== 'open' || pr.head.sha !== run.head_sha) return;
  } else {
    if (run.event !== 'push' || run.head_branch !== 'main') return;
    if (api('branches/main').commit.sha !== run.head_sha) return;
  }

  // GitHub also reruns dependent gates. Never rerun unrelated failed tests.
  api('actions/jobs/' + job.id + '/rerun', 'POST');
  console.log('Requested retry for job %d.', job.id);
}

if (require.main === module) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  retryMacOS(event.workflow_run, (path, method = 'GET') => {
    const output = execFileSync(
      'gh',
      ['api', '--method', method, 'repos/' + process.env.GITHUB_REPOSITORY + '/' + path],
      {
        encoding: 'utf8',
      },
    );
    if (method === 'GET') return JSON.parse(output);
  });
}

module.exports = { retryMacOS };
