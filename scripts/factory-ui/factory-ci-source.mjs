import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { StrategyProvider } from './strategy-provider.mjs';

const artifactShape = z.object({
  version: z.literal(1),
  configuration: z.string().min(1).max(200),
  tests: z
    .array(
      z.object({
        id: z.string().min(1).max(1000),
        suite: z.string().min(1).max(1000),
        name: z.string().min(1).max(1000),
        status: z.enum(['passed', 'failed']),
      })
    )
    .max(100_000),
});

async function pages(provider, path, field) {
  const data = JSON.parse(await provider.gh(['api', '--paginate', '--slurp', path]));
  return data.flatMap((entry) => entry[field] ?? []);
}

function testResultJSON(path) {
  try {
    return artifactShape.safeParse(JSON.parse(readFileSync(path, 'utf8'))).data ?? null;
  } catch {
    return null;
  }
}

function readableArtifact(directory) {
  const path = join(directory, 'factory-test-results.json');
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size > 16 * 1024 * 1024) return null;
  return testResultJSON(path);
}

async function importArtifact(provider, run, name) {
  const directory = mkdtempSync(join(tmpdir(), 'factory-ci-results-'));
  try {
    await provider.gh([
      'run',
      'download',
      String(run),
      '--repo',
      provider.config.repository,
      '--name',
      name,
      '--dir',
      directory,
    ]);
    return readableArtifact(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

function executionKey(report, test) {
  return createHash('sha256')
    .update(JSON.stringify([report.configuration, test.id]))
    .digest('hex');
}

function recordedTests(report, run, repository) {
  const prs = (run.pull_requests ?? []).map(({ number }) => Number(number)).filter(Number.isSafeInteger);
  return report.tests.map(({ suite, name, status, id }) => ({
    suite,
    name,
    status,
    prs,
    execution: executionKey(report, { id }),
    config: JSON.stringify([run.workflow_id, report.configuration]),
    commit: run.head_sha,
    workflow: run.name,
    url: run.html_url,
    repository,
  }));
}

function matchesAttempt({ name, expired }, attempt) {
  return !expired && name.startsWith('factory-test-results-') && name.endsWith('-attempt-' + attempt);
}

function missingJobs(jobs, reports) {
  const configurations = new Set(reports.map(({ configuration }) => configuration));
  return jobs
    .filter(({ name, conclusion }) => conclusion !== 'skipped' && !configurations.has(name))
    .map(({ name, conclusion }) => ({ name, conclusion }));
}

async function sources(provider, prefix, run) {
  const endpoint = prefix + '/runs/' + run.id;
  const [artifacts, jobs] = await Promise.all([
    pages(provider, endpoint + '/artifacts?per_page=100', 'artifacts'),
    pages(provider, endpoint + '/attempts/' + run.run_attempt + '/jobs?per_page=100', 'jobs'),
  ]);
  const reports = [];
  for (const { name } of artifacts.filter((artifact) => matchesAttempt(artifact, run.run_attempt))) {
    const report = await importArtifact(provider, run.id, name);
    if (report) reports.push(report);
  }
  return { jobs, reports };
}

async function collectAttempt(store, provider, prefix, run, since) {
  if (run.status !== 'completed' || Date.parse(run.updated_at) < Date.parse(since)) return;
  const { jobs, reports } = await sources(provider, prefix, run);
  const gaps = missingJobs(jobs, reports);
  const available = reports.length > 0;
  await store.importAttempt({
    run: run.id,
    attempt: run.run_attempt,
    at: run.updated_at,
    workflow: run.name,
    conclusion: run.conclusion,
    url: run.html_url,
    complete: available && gaps.length === 0,
    gaps,
    tests: reports.flatMap((report) => recordedTests(report, run, provider.config.repository)),
  });
}

async function loadAttempt(provider, prefix, latest, attempt) {
  if (latest.run_attempt === attempt) return latest;
  return JSON.parse(await provider.gh(['api', prefix + '/runs/' + latest.id + '/attempts/' + attempt]));
}

async function collectRun(store, provider, prefix, latest, since) {
  for (let attempt = latest.run_attempt; attempt > 0; attempt -= 1) {
    if (await store.attemptKnown(latest.id, attempt)) continue;
    const run = await loadAttempt(provider, prefix, latest, attempt);
    if (Date.parse(run.updated_at) < Date.parse(since)) break;
    await collectAttempt(store, provider, prefix, { ...latest, ...run }, since);
  }
}

function workWindow(from, through) {
  const timestamp = (seconds) => new Date(seconds * 1000).toISOString();
  return encodeURIComponent(timestamp(from) + '..' + timestamp(through));
}

async function listRuns(provider, prefix, from, through) {
  const path = prefix + '/runs?per_page=100&created=' + workWindow(from, through);
  const observed = await pages(provider, path, 'workflow_runs');
  if (observed.length < 1000) return observed;
  if (from >= through) throw Error('GitHub truncated workflow discovery in a one-second window.');
  const middle = Math.floor((from + through) / 2);
  const first = await listRuns(provider, prefix, from, middle);
  const second = await listRuns(provider, prefix, middle + 1, through);
  return [...first, ...second];
}

export async function importGitHubTestResults(store, provider, since, now = Date.now()) {
  const prefix = 'repos/' + provider.config.repository + '/actions';
  const through = Math.ceil(now / 1000);
  // GitHub permits reruns for 30 days and execution for up to 35 more days.
  const runs = await listRuns(provider, prefix, through - 67 * 86_400, through);
  for (const run of runs) {
    if (Date.parse(run.updated_at) >= Date.parse(since)) await collectRun(store, provider, prefix, run, since);
  }
}

export function githubTestProvider(root) {
  const path = join(root, '.issues', 'issue-delivery-config.json');
  if (!existsSync(path)) return null;
  const config = JSON.parse(readFileSync(path, 'utf8'));
  return config.provider === 'github' && /^[\w.-]+\/[\w.-]+$/.test(config.repository)
    ? new StrategyProvider(root, config)
    : null;
}
