import { ciSuites, factorySuiteIds, requiredCiSuites } from '../verify-ci-suites.mjs';
import { digest, requireThat } from './common.mjs';

const commonJobs = [
  'test',
  'Terraform',
  ...requiredCiSuites.filter((id) => !ciSuites[id].factoryShard).map((id) => ciSuites[id].name),
];
const factoryJobs = factorySuiteIds.map((id) => ciSuites[id]);
const historicalJobs = factoryJobs.slice(0, 3).map(({ name }, index) => ({ name, factoryShard: index + 1 + '/3' }));

function verifyAttempt(suite) {
  requireThat(
    suite?.app?.slug === 'github-actions' && suite.workflowRun?.workflow?.name === 'Verify',
    'Required check lacks trusted GitHub Actions Verify provenance.'
  );
  return suite.workflowRun.runAttempt;
}

function checkIdentity(check, repository, verdict) {
  const attempt = verifyAttempt(check.checkSuite);
  requireThat(
    check.name === 'test' && check.status === 'COMPLETED' && check.conclusion === verdict.toUpperCase(),
    'Required test check outcome changed.'
  );
  const match = /\/actions\/runs\/(\d+)\/job\/(\d+)$/.exec(check.detailsUrl);
  requireThat(match, 'Missing required test job URL.');
  const run = Number(match[1]);
  const requiredJob = Number(match[2]);
  const url = `https://github.com/${repository}/actions/runs/${run}`;
  requireThat(
    check.detailsUrl === `${url}/job/${requiredJob}`,
    'Cannot identify required test run and job in this repository.'
  );
  return { run, requiredJob, url, attempt };
}

function verifyHead(run, pr) {
  requireThat(
    run.repository?.full_name === pr.base.repo.full_name &&
      run.head_sha === pr.head.sha &&
      run.head_branch === pr.head.ref,
    'Verify run belongs to another repository or PR head.'
  );
}

function validateRun(run, identity, pr, verdict) {
  verifyHead(run, pr);
  requireThat(run.id === identity.run, 'Verify run changed.');
  requireThat(Number.isSafeInteger(run.run_attempt), 'Missing Verify run attempt.');
  requireThat(run.run_attempt === identity.attempt, 'Verify run attempt changed.');
  requireThat(run.event === 'pull_request', 'Untrusted Verify event.');
  requireThat(run.path === '.github/workflows/test.yml', 'Untrusted Verify workflow.');
  requireThat(Number.isSafeInteger(run.workflow_id), 'Missing Verify workflow identity.');
  requireThat(run.status === 'completed', 'Verify run has not completed.');
  requireThat(run.conclusion === verdict, 'Verify run conclusion changed.');
}

function verifyJobAttempt(job, run) {
  requireThat(
    job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === run.head_sha,
    `Wrong run, attempt or head for ${job.name}.`
  );
  requireThat(job.status === 'completed', `Pending Verify job ${job.name}.`);
}

function validateJobs({ jobs, total_count }, run) {
  requireThat(jobs.length === total_count, 'Incomplete Verify job history.');
  const byName = new Map();
  const ids = new Set();
  for (const job of jobs) {
    verifyJobAttempt(job, run);
    requireThat(Number.isSafeInteger(job.id), `Missing Verify job ID for ${job.name}.`);
    requireThat(!ids.has(job.id), `Duplicate Verify job ID ${job.id}.`);
    requireThat(!byName.has(job.name), `Ambiguous Verify job ${job.name}.`);
    ids.add(job.id);
    byName.set(job.name, job);
  }
  for (const name of commonJobs) requireThat(byName.has(name), `Missing Verify job ${name}.`);
  return byName;
}

function verifyShardLayout(jobs, expectedShards = []) {
  const suites = factoryJobs.slice(3).some(({ name }) => jobs.has(name)) ? factoryJobs : historicalJobs;
  for (const { name } of suites) requireThat(jobs.has(name), 'Missing Verify job ' + name + '.');
  const assignments = new Map(suites.map((job) => [job.name, job.factoryShard]));
  requireThat(
    expectedShards.every(({ shard, factoryShard }) => assignments.get(shard) === factoryShard),
    'Factory shard layout changed.'
  );
  return suites;
}

function verifyResults(jobs, requiredJob, verdict, expectedShards) {
  const suites = verifyShardLayout(jobs, expectedShards);
  const aggregate = jobs.get('test');
  requireThat(aggregate.id === requiredJob, 'Required test job does not match the Verify attempt.');
  const gates = aggregate.steps.filter((step) => step.name === 'Require all suites to pass');
  requireThat(gates.length === 1, 'Missing or ambiguous required suite gate.');
  requireThat(gates[0].conclusion === verdict, 'Cannot verify the required suite gate.');
  const failures = suites.filter((suite) => jobs.get(suite.name).conclusion === 'failure');
  if (verdict === 'failure') requireThat(failures.length, 'Cannot identify the failed Factory shard.');
  verifySuiteConclusions(jobs, failures, verdict);
  return failures.map(({ name, factoryShard }) => ({ shard: name, factoryShard }));
}

function verifySuiteConclusions(jobs, failures, verdict) {
  const outcomes = new Map([
    ['test', verdict],
    ...failures.map(({ name }) => [name, verdict]),
    ['deploy-staging', 'skipped'],
    ['deploy-production', 'skipped'],
  ]);
  for (const [name, job] of jobs) {
    const expected = outcomes.get(name) ?? 'success';
    requireThat(job.conclusion === expected, `Unverified Verify job ${name} (${job.conclusion}).`);
  }
}

async function shardLog(api, run, pr, shardJob) {
  const log = await api(`actions/jobs/${shardJob}/logs`);
  const linked = run.pull_requests?.length
    ? run.pull_requests.length === 1 && run.pull_requests[0].number === pr.number
    : log.includes('refs/remotes/pull/' + pr.number + '/merge');
  requireThat(linked, 'Verify attempt cannot be linked to PR #' + pr.number + '.');
  return log;
}

export async function repairRun(api, pr, check, verdict, expectedShards) {
  const identity = checkIdentity(check, pr.base.repo.full_name, verdict);
  const path = 'actions/runs/' + identity.run;
  const run = await api(path);
  validateRun(run, identity, pr, verdict);
  const page = await api(`${path}/attempts/${identity.attempt}/jobs?per_page=100`);
  const jobs = validateJobs(page, run);
  const failures = verifyResults(jobs, identity.requiredJob, verdict, expectedShards);
  const logs = new Map();
  const shards = [];
  for (const { shard, factoryShard } of expectedShards ?? failures) {
    const shardJob = jobs.get(shard).id;
    const log = await shardLog(api, run, pr, shardJob);
    logs.set(shard, log);
    shards.push({ shard, factoryShard, shardJob, logSha256: digest(log) });
  }
  return {
    ...identity,
    workflow: run.workflow_id,
    verdict,
    logs,
    shards,
    jobs: page.jobs.map(({ name, id, conclusion }) => ({ name, id, conclusion })),
  };
}
