import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ciSuites, requiredCiSuites } from './verify-ci-suites.mjs';

const artifact = 'verify-job-timings';
const directory = '.issues/verify-timing';
const limit = 20;
const repository = process.env.GITHUB_REPOSITORY;

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
}

function api(path) {
  return JSON.parse(gh('api', 'repos/' + repository + '/actions/' + path));
}

function priorRuns() {
  const current = api('runs/' + process.env.GITHUB_RUN_ID);
  const query = new URLSearchParams({
    branch: 'main',
    event: 'push',
    status: 'success',
    created: '<=' + current.created_at,
    per_page: '100',
  });
  const previous = [];
  for (let page = 1; previous.length < limit; page += 1) {
    query.set('page', String(page));
    const { workflow_runs: runs } = api('workflows/test.yml/runs?' + query);
    previous.push(...runs.filter((run) => run.run_number < current.run_number));
    if (runs.length < 100) break;
  }
  return previous
    .sort((a, b) => b.run_number - a.run_number)
    .slice(0, limit)
    .reverse();
}

function historicalDurations(run, temporary) {
  const { artifacts } = api('runs/' + run.id + '/artifacts?name=' + artifact);
  if (!artifacts.some((entry) => entry.name === artifact && !entry.expired)) return {};
  const destination = join(temporary, String(run.id));
  gh('run', 'download', String(run.id), '--repo', repository, '--name', artifact, '--dir', destination);
  return JSON.parse(readFileSync(join(destination, 'timings.json'), 'utf8'));
}

function loadHistory() {
  const temporary = mkdtempSync(join(directory, 'history-'));
  try {
    return priorRuns().map((run) => {
      try {
        return { number: run.run_number, durations: historicalDurations(run, temporary) };
      } catch {
        console.warn('::warning::Could not read Verify timings for main run #' + run.run_number);
        return { number: run.run_number, durations: {} };
      }
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function currentDurations(suites) {
  return Object.fromEntries(
    Object.entries(suites)
      .map(([id, { outputs }]) => [id, Number(outputs?.['duration-ms'] || NaN)])
      .filter(([, value]) => measured(value))
  );
}

function measured(duration) {
  return Number.isSafeInteger(duration) && duration >= 0;
}

function seconds(duration) {
  return duration === undefined ? '—' : (duration / 1000).toFixed(2) + ' s';
}

function timingRow(id, name, suites, current, history) {
  const observations = history.map(({ durations }) => durations?.[id]);
  const samples = observations.filter(measured);
  const mean = samples.length ? samples.reduce((sum, duration) => sum + duration, 0) / samples.length : undefined;
  const series = observations.map(
    (value, index) => '#' + history[index].number + ' ' + seconds(measured(value) ? value : undefined)
  );
  const result = suites[id].result;
  return [name, result, seconds(current[id]), seconds(mean), samples.length, series.join(' · ') || '—'];
}

const suites = JSON.parse(process.env.SUITES);
const current = currentDurations(suites);
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, 'timings.json'), JSON.stringify(current) + '\n');

let history = [];
let note =
  'Baseline covers the 20 most recent prior successful Verify runs on `main`, or all such runs if fewer exist. The series runs oldest to newest. — means no measurement.';
try {
  history = loadHistory();
} catch {
  console.warn('::warning::Could not load prior successful Verify runs on main');
  note = 'The `main` baseline could not be loaded. — means no measurement.';
}
const rows = requiredCiSuites.map((id) => timingRow(id, ciSuites[id].name, suites, current, history));
appendFileSync(
  process.env.GITHUB_STEP_SUMMARY,
  [
    '## Verify job timings',
    '',
    note,
    '',
    '| Job | Result | Current | Historical mean | Samples | Main run series |',
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...rows.map((row) => '| ' + row.join(' | ') + ' |'),
    '',
    '',
  ].join('\n')
);
