import { smokeIdentities } from './shared-verification.mjs';
import { importArtifacts } from './factory-ci-source.mjs';
import { indexCases, casePass, validFile } from './verification-plan.mjs';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ciSuites, factorySuiteIds } from '../verify-ci-suites.mjs';
import { repairIdentity } from '../verify-test-results.mjs';
import { cleanEnvironment, digest, git } from './common.mjs';

const workflow = '.github/workflows/test.yml';
const planner = 'scripts/pr-repair-tests.mjs';
const installed = (path) => new URL('../../' + path, import.meta.url);

// These revisions predate separate coverage reporting or receipts. CI commands and shard placement are unchanged.
const previousInputs = new Map([
  [workflow, '8643b56966991b6084f05c4f79347ed783de41f0b08f96d7325ed54d0057a13e'],
  [planner, 'e8d448b47bc436ddab3ed21bbd4c6845723fa316819c827cfdd445b8bc52b388'],
  ['scripts/verify.mjs', 'df94dfbc282155a5733e828402d417878d02b8dfe30f1d3ed862df83727fe15f'],
  ['scripts/verify-test-results.mjs', '0d73cd4d64075a6bea134f4b1e07d5073cb83a5828a19eae3e8a203297cf494e'],
]);
const beforeLocalPlan = new Map([
  [planner, '8134871534b806834856f4070e57e5ca1101db37168061787c99373f9829f084'],
  ['scripts/verify.mjs', 'cc05a07802737c159dc3c40b84386e3de274365a3866a7a0a8741ca1a4638e24'],
]);
function matchingInputs(checkout, paths) {
  return paths.every((path) => {
    const bytes = readFileSync(join(checkout, path));
    return (
      bytes.equals(readFileSync(installed(path))) ||
      [previousInputs.get(path), beforeLocalPlan.get(path)].includes(digest(bytes))
    );
  });
}

function repairPlan(checkout, target, mode = '--ci-coverage') {
  if (
    !matchingInputs(checkout, [
      planner,
      'scripts/node-test-reporter-options.mjs',
      'scripts/browser-scenario-policy.mjs',
      'scripts/pr-repair-case-reporter.mjs',
      'scripts/retro-replay.mjs',
      'scripts/verify-merge-checks.mjs',
      'scripts/flow-integration-tests.json',
      'scripts/verify-test-results.mjs',
    ])
  )
    return [];
  return JSON.parse(
    execFileSync(process.execPath, [fileURLToPath(installed(planner)), '--base', target, mode], {
      cwd: checkout,
      env: cleanEnvironment(),
      encoding: 'utf8',
      timeout: 10000,
    })
  );
}

export function localCheckSelector(checkout, target) {
  const hosted = new Set(repairPlan(checkout, target).flat());
  const files = new Set(factoryFiles(checkout));
  for (const key of smokeIdentities()) hosted.add(key);
  const select = (record) => {
    if (hosted.has(repairIdentity(record))) return false;
    return outsideFactoryFiles(record.command, files);
  };
  select.hosted = (record) => hosted.has(repairIdentity(record));
  select.affected = repairPlan(checkout, target, '--local-plan').filter((record) => !select.hosted(record));
  return select;
}

function outsideFactoryFiles([tool, mode, ...args], files) {
  if (tool !== 'node') return false;
  if (mode === 'scripts/flow-browser.mjs') return true;
  const tests = args.filter((arg, index) => !arg.startsWith('-') && args[index - 1] !== '--test-name-pattern');
  return [mode === '--test', tests.length !== 1 || !files.has(tests[0])].every(Boolean);
}

function factoryFiles(checkout) {
  const command = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).scripts['test:factory'];
  const prefix =
    'node --test ${TIMEY_FACTORY_TEST_CONCURRENCY:+--test-concurrency=$TIMEY_FACTORY_TEST_CONCURRENCY} ${TIMEY_FACTORY_TEST_SHARD:+--test-shard=$TIMEY_FACTORY_TEST_SHARD} ';
  if (!command.startsWith(prefix)) return [];
  const files = command.slice(prefix.length).split(' ');
  return files.every((file) => /^scripts\/[\w-]+\.check\.mjs$/.test(file)) ? files : [];
}

function matchingRun(run, number, { head, target }, config) {
  return [
    run.event === 'pull_request',
    run.path === workflow,
    run.head_sha === head,
    run.repository.full_name === config.repository,
    run.pull_requests.some(
      (pr) => pr.number === number && pr.head.sha === head && pr.base.sha === target && pr.base.ref === config.target
    ),
  ].every(Boolean);
}

function passingJob(jobs, name, step) {
  const matches = jobs.filter((job) => job.name === name);
  if (matches.length !== 1) return;
  const [job] = matches;
  if (
    [
      job.status !== 'completed',
      job.conclusion !== 'success',
      !job.steps.some((s) => s.name === step && s.conclusion === 'success'),
    ].some(Boolean)
  )
    return;
  return { id: job.id, name, url: job.html_url };
}

function collectPasses(jobs, plan) {
  const passes = new Map();
  for (const [index, tests] of plan.entries()) {
    const job = passingJob(jobs, 'PR repairs ' + index, 'Previously failing PR tests first');
    if (job) for (const identity of tests) passes.set(identity, job);
  }
  return passes;
}

function suitePasses(jobs, passes, checkout) {
  if (
    !matchingInputs(checkout, [
      '.github/actions/verify-suite/action.yml',
      'scripts/verify.mjs',
      'scripts/verify-ci-suites.mjs',
    ])
  )
    return {};
  const suites = {};
  const shards = factorySuiteIds.map((id) => passingJob(jobs, ciSuites[id].name, 'Run ./.github/actions/verify-suite'));
  if (shards.every(Boolean)) {
    suites.factory = { name: 'Factory tests', shards };
    for (const file of factoryFiles(checkout))
      passes.set(repairIdentity({ command: ['node', '--test', file] }), suites.factory);
  }
  return { ...suites, ...smokeSuite(jobs, passes, checkout), ...singleJobSuites(jobs) };
}

function smokeSuite(jobs, passes, checkout) {
  const smoke = passingJob(jobs, ciSuites['flow-browser-smoke'].name, 'Run ./.github/actions/verify-suite');
  if (smoke && matchingInputs(checkout, ['scripts/browser-scenario-policy.mjs', 'scripts/verify-test-results.mjs'])) {
    for (const key of smokeIdentities()) passes.set(key, smoke);
    return { browser: smoke };
  }
  return {};
}

function singleJobSuites(jobs) {
  const suites = {};
  for (const id of ['early', 'non-browser-app']) {
    const job = passingJob(jobs, ciSuites[id].name, 'Run ./.github/actions/verify-suite');
    if (job) for (const name of ciSuites[id].checks.filter((check) => check !== 'fallow')) suites[name] = job;
  }
  return suites;
}

async function factoryCases(provider, run, checkout, suites, passes) {
  if (!suites.factory) return [];
  try {
    if (!matchingInputs(checkout, ['scripts/ci-test-result-reporter.mjs', 'scripts/verify-test-results.mjs']))
      return [];
    const names = factorySuiteIds.map((id) => 'factory-test-results-' + id + '-' + id + '-attempt-' + run.run_attempt);
    const reports = await importArtifacts(provider, run.id, names);
    return indexCases(reports, suites.factory.shards, passes);
  } catch {
    return [];
  }
}

async function observeJobs(api, run, plan, ctx, maxPolls) {
  const path = 'runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100';
  for (let poll = 0; ; poll++) {
    const { jobs, total_count } = await api(path);
    const rows = jobs.length === total_count ? jobs : [];
    const matching = rows.filter(
      (job) => job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === run.head_sha
    );
    const pending = matching.some(
      (job) => job.status !== 'completed' && /^(Plan PR repairs|PR repairs \d+)$/.test(job.name)
    );
    if ([!pending, !plan.flat().length, poll >= maxPolls].some(Boolean)) return matching;
    ctx.onProgress('Waiting for GitHub PR repair results (' + (poll + 1) + '/8).\n', true);
    await wait(15000, undefined, { signal: ctx.signal });
  }
}

function verifiedCheckout(checkout, { head, tree, target }) {
  return [
    matchingInputs(checkout, [workflow]),
    git(checkout, 'merge-base', head, target) === target,
    git(checkout, 'rev-parse', 'HEAD') === head,
    git(checkout, 'rev-parse', 'HEAD^{tree}') === tree,
  ].every(Boolean);
}

function currentReceipt(prepared, run, number, candidate, repository) {
  if (!prepared) return;
  const expected = {
    repository,
    number,
    head: candidate.head,
    tree: candidate.tree,
    target: candidate.target,
    run: run.id,
    attempt: run.run_attempt,
  };
  if (Object.entries(expected).every(([key, value]) => prepared.source[key] === value) && validFile(prepared.file))
    return prepared;
}

export async function githubTestCoverage(ctx, provider, number, checkout, folder, candidate, maxPolls = 8, prepared) {
  const { head } = candidate;
  try {
    if (!verifiedCheckout(checkout, candidate)) return;
    const { repository } = provider.config;
    const api = async (path) => JSON.parse(await provider.gh(['api', 'repos/' + repository + '/actions/' + path]));
    const { workflow_runs: runs } = await api(
      'workflows/test.yml/runs?head_sha=' + head + '&event=pull_request&per_page=10'
    );
    const run = runs.find((row) => matchingRun(row, number, candidate, provider.config));
    if (!run) return;
    return await collectCoverage({
      ctx,
      provider,
      number,
      checkout,
      folder,
      candidate,
      maxPolls,
      api,
      run,
      repository,
      prepared,
    });
  } catch {
    ctx.signal.throwIfAborted();
    ctx.onProgress('GitHub test coverage unavailable. Running local checks.\n', true);
  }
}

async function collectCoverage({
  ctx,
  provider,
  number,
  checkout,
  folder,
  candidate,
  maxPolls,
  api,
  run,
  repository,
  prepared,
}) {
  const hit = currentReceipt(prepared, run, number, candidate, repository);
  if (hit) return hit;
  const { head, tree, target } = candidate;
  const plan = repairPlan(checkout, target);
  const jobs = await observeJobs(api, run, plan, ctx, maxPolls);
  const passes = collectPasses(jobs, plan);
  const suites = suitePasses(jobs, passes, checkout);
  const cases = await factoryCases(provider, run, checkout, suites, passes);

  return retainCoverage(
    ctx,
    folder,
    {
      repository,
      number,
      head,
      tree,
      target,
      run: run.id,
      attempt: run.run_attempt,
      verified: run.conclusion === 'success',
      repairPlan: plan.length > 0,
      readyForPreflight: [
        suites.factory,
        suites.typecheck,
        suites.tests,
        suites.build,
        plan.length,
        plan.flat().every((id) => passes.has(id)),
      ].every(Boolean),
    },
    suites,
    passes,
    cases
  );
}

function retainCoverage(ctx, folder, source, suites, passes, cases) {
  if (passes.size + Object.keys(suites).length === 0) return;
  const { run } = source;

  const bytes = JSON.stringify({ ...source, suites, passes: [...passes], cases }, null, 2);
  const sha256 = digest(bytes);
  const path = join(folder, 'github-tests-' + sha256 + '.json');
  writeFileSync(path, bytes, { mode: 0o600 });
  const file = { path, sha256, label: 'Passing GitHub tests' };
  ctx.onProgress('Matched ' + passes.size + ' test commands in GitHub Verify run ' + run + '.\n', true);
  return { source, file, passes, suites, cases };
}

export function githubPass(coverage, candidate, record) {
  if (!coverage) return;
  if (!['head', 'tree', 'target'].every((key) => coverage.source[key] === candidate[key])) return;
  const job = coverage.passes.get(repairIdentity(record));
  if (job) return { ...coverage.source, job };
  return casePass(coverage, record);
}

export function githubNodePass(coverage, candidate, record, localOnly) {
  if (localOnly || record.command[1] !== '--test') return;
  return githubPass(coverage, candidate, record);
}

export function retainGithubPass(ctx, path, pass) {
  const bytes = JSON.stringify(pass, null, 2);
  writeFileSync(path, bytes, { mode: 0o600 });
  ctx.onProgress('Reusing GitHub ' + pass.job.name + ' from run ' + pass.run + '.\n', true);
  return { path, sha256: digest(bytes), label: 'GitHub ' + pass.job.name };
}
