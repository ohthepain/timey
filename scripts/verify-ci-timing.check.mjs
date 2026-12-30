import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/test.yml', 'utf8'));
const action = parse(readFileSync('.github/actions/verify-suite/action.yml', 'utf8'));

void test('Verify installs Chromium without refreshing unrelated apt feeds', (t) => {
  const step = action.runs.steps.find(({ id }) => id === 'install-browser');
  const output = join(fixtureDirectory(t), 'output');
  const prelude = `pnpm() {
    echo "$*"
    if [[ "$*" == *--with-deps* ]]; then
      echo "Simulated apt feed 403 (exit 100)" >&2
      return 1
    fi
  }
`;
  const result = spawnSync('bash', ['--noprofile', '--norc', '-ec', prelude + step.run], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'exec playwright-cli install-browser chromium');
  assert.match(readFileSync(output, 'utf8'), /^duration-ms=\d+\n$/);
});

void test('Times only Verify commands and combines Early checks with the repair step', (t) => {
  const directory = fixtureDirectory(t);
  const suiteSteps = action.runs.steps;
  const runStep = (step, env = {}, prelude = '') => {
    const output = join(directory, step.id + '.output');
    writeFileSync(output, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', prelude + step.run], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_WORKSPACE: directory,
        GITHUB_OUTPUT: output,
        AUDIT_BASE: 'base',
        VERIFY_SUITE: 'early',
        ...env,
      },
    });
    return { ...result, output: readFileSync(output, 'utf8') };
  };
  const plan = [0, 1].map((index) => ({ index, count: 1 }));
  for (const { index } of plan) {
    const root = join(directory, 'repairs', 'repair-coverage-' + index);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'duration-ms'), String(100 + index));
    writeFileSync(join(root, 'coverage-123.json'), String(index));
  }
  const repair = runStep(
    suiteSteps.find(({ id }) => id === 'repair'),
    { RUNNER_TEMP: directory, REPAIR_PLAN: JSON.stringify(plan) }
  );
  assert.equal(repair.status, 0, repair.stderr);
  assert.equal(repair.output, 'duration-ms=101\n');
  for (const { index } of plan)
    assert.equal(
      readFileSync(join(directory, '.issues/repair-first-coverage', index + '-coverage-123.json'), 'utf8'),
      String(index)
    );
  const verify = runStep(
    suiteSteps.find(({ id }) => id === 'verify'),
    {},
    'node() { if [[ $1 == -p ]]; then command node "$@"; return; fi; sleep 0.02; echo verify-stdout; echo verify-stderr >&2; return 17; }\n'
  );
  assert.equal(repair.status, 0);
  assert.equal(verify.status, 17);
  assert.equal(verify.stdout, 'verify-stdout\n');
  assert.equal(verify.stderr, 'verify-stderr\n');
  const recorded = (step) => {
    assert.match(step.output, /^duration-ms=\d+\n$/);
    const milliseconds = Number(step.output.split('=')[1]);
    assert.ok(milliseconds >= 20);
    return milliseconds;
  };
  for (const [id, variable] of [
    ['install-dependencies', 'TIMEY_CI_DEPENDENCY_INSTALL_MS'],
    ['install-browser', 'TIMEY_CI_BROWSER_INSTALL_MS'],
  ]) {
    const install = runStep(
      suiteSteps.find((step) => step.id === id),
      {},
      'pnpm() { sleep 0.02; }\n'
    );
    assert.equal(install.status, 0, install.stderr);
    recorded(install);
    assert.equal(
      suiteSteps.find(({ id }) => id === 'verify').env[variable],
      '${{ steps.' + id + '.outputs.duration-ms }}'
    );
  }
  const timing = suiteSteps.find(({ id }) => id === 'timing');
  assert.equal(timing.if, 'always()');
  const smoke = runStep(
    suiteSteps.find(({ id }) => id === 'verify'),
    { VERIFY_SUITE: 'flow-browser-smoke' },
    `now=100000
node() {
  if [[ $1 == -p ]]; then echo "$now"; else now=120000; fi
}
`
  );
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.equal(smoke.output, 'duration-ms=20000\n');
  const collected = runStep(timing, { REPAIR_DURATION_MS: '', VERIFY_DURATION_MS: String(recorded(smoke)) });
  assert.equal(collected.status, 0, collected.stderr);
  assert.equal(collected.output, 'duration-ms=20000\n');
  const both = runStep(timing, { REPAIR_DURATION_MS: '1234', VERIFY_DURATION_MS: '5678' });
  assert.equal(both.status, 0);
  assert.equal(both.output, 'duration-ms=6912\n');
  const failedVerify = runStep(timing, { REPAIR_DURATION_MS: '', VERIFY_DURATION_MS: String(recorded(verify)) });
  assert.equal(failedVerify.output, 'duration-ms=' + recorded(verify) + '\n');
  const failedRepair = runStep(timing, { REPAIR_DURATION_MS: String(recorded(repair)), VERIFY_DURATION_MS: '' });
  assert.equal(failedRepair.output, 'duration-ms=' + recorded(repair) + '\n');
  const skipped = runStep(timing, { REPAIR_DURATION_MS: '', VERIFY_DURATION_MS: '' });
  assert.equal(skipped.output, '');
});

void test('Publishes each Flow browser attempt’s timing file even after verification fails', () => {
  const retained = action.runs.steps.find(({ name }) => name === 'Retain Flow browser timings');
  assert.equal(
    retained.if,
    "always() && startsWith(inputs.suite, 'flow-browser-') && inputs.suite != 'flow-browser-smoke'"
  );
  assert.equal(retained.with.name, 'verify-browser-timings-${{ inputs.suite }}-${{ github.run_attempt }}');
  assert.equal(retained.with.path, '.issues/verify-timing/flow-browser.json');
  assert.equal(retained.with['include-hidden-files'], true);
});

void test('Publishes timings for completed jobs when a peer fails and compares against prior successful main runs', (t) => {
  const directory = fixtureDirectory(t);
  const { test: aggregate, ...otherJobs } = workflow.jobs;
  const jobs = Object.fromEntries(
    Object.entries(otherJobs).filter(([, job]) =>
      job.steps.some(({ uses }) => uses === './.github/actions/verify-suite')
    )
  );
  assert.equal(aggregate.if, 'always()');
  assert.deepEqual(aggregate.needs, Object.keys(jobs));
  const report = aggregate.steps.find(({ name }) => name === 'Report Verify job timings');
  const retained = aggregate.steps.find(({ name }) => name === 'Retain Verify job timings');
  assert.equal(retained.with['include-hidden-files'], true, 'The uploader must include the generated .issues file.');
  const required = aggregate.steps.find(({ name }) => name === 'Require all suites to pass');
  assert.equal(report.env.SUITES, required.env.SUITES);
  const durations = { early: '1000', 'timey-browser': '8000' };
  const suites = Object.fromEntries(
    Object.entries(jobs).map(([id, job]) => {
      assert.equal(job.outputs['duration-ms'], '${{ steps.verify.outputs.duration-ms }}');
      return [id, { result: 'success', outputs: { 'duration-ms': durations[id] ?? '2000' } }];
    })
  );
  suites['non-browser-2'] = { result: 'failure', outputs: { 'duration-ms': '' } };
  const summary = join(directory, 'summary.md');
  installHistoryFixture(directory);
  const env = {
    ...process.env,
    PATH: directory + ':' + process.env.PATH,
    SUITES: JSON.stringify(suites),
    GITHUB_REPOSITORY: 'example/timey',
    GITHUB_RUN_ID: '25',
    GITHUB_STEP_SUMMARY: summary,
  };
  const result = spawnSync('bash', ['-e', '-c', report.run], { cwd: directory, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const gate = spawnSync('bash', ['-e', '-c', required.run], { cwd: directory, env, encoding: 'utf8' });
  assert.equal(gate.status, 1, gate.stderr);
  assert.match(gate.stdout, /non-browser-2: failure/);
  const markdown = readFileSync(summary, 'utf8');
  const row = (name) => markdown.split('\n').find((line) => line.startsWith('| ' + name + ' |'));
  const early = row('Early checks');
  assert.match(early, /^\| Early checks \| success \| 1\.00 s \| 4\.00 s \| 2 \| #5 — · #6 —/);
  assert.match(early, /#22 2\.00 s · #23 — · #24 6\.00 s \|$/);
  assert.deepEqual(
    early.match(/#\d+/g),
    Array.from({ length: 20 }, (_, index) => '#' + (index + 5))
  );
  assert.match(row('Non-browser tests 2'), /^\| Non-browser tests 2 \| failure \| — \| — \| 0 \|/);
  assert.match(row('Timey browser'), /^\| Timey browser \| success \| 8\.00 s \| 0\.00 s \| 1 \|/);
  for (const { name } of Object.values(jobs)) assert.ok(row(name), 'missing summary row for ' + name);
  assert.equal(markdown.match(/^\| /gm).length, Object.keys(jobs).length + 2);
  if (process.env.VERIFY_TIMING_PROOF) writeFileSync(process.env.VERIFY_TIMING_PROOF, markdown);
});

function fixtureDirectory(t) {
  const root = resolve('.issues/verify-timing-check');
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'fixture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function installHistoryFixture(directory) {
  const script = resolve('scripts/verify-ci-timing.mjs');
  mkdirSync(join(directory, 'scripts'));
  writeFileSync(join(directory, 'scripts/verify-ci-timing.mjs'), 'import ' + JSON.stringify(script) + '\n');
  writeFileSync(
    join(directory, 'gh'),
    `#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const [command, target, resource, ...args] = process.argv.slice(2);
const artifact = { name: 'verify-job-timings', expired: false };
const created = '2026-11-29T13:00:00Z';
if (command === 'api') {
  const endpoint = new URL(target, 'https://api.github.test');
  const base = '/repos/example/timey/actions/';
  if (endpoint.pathname === base + 'runs/25') {
    console.log(JSON.stringify({ run_number: 25, created_at: created }));
  } else if (endpoint.pathname === base + 'workflows/test.yml/runs') {
    assert.deepEqual(Object.fromEntries(endpoint.searchParams), {
      branch: 'main', event: 'push', status: 'success',
      created: '<=' + created, per_page: '100', page: '1'
    });
    const runs = Array.from({ length: 26 }, (_, i) => ({ id: 26 - i, run_number: 26 - i }));
    console.log(JSON.stringify({ workflow_runs: runs }));
  } else {
    const run = Number(endpoint.pathname.split('/').at(-2));
    assert.equal(endpoint.pathname, base + 'runs/' + run + '/artifacts');
    assert.equal(endpoint.searchParams.get('name'), artifact.name);
    const measured = [4, 22, 24, 26].includes(run);
    console.log(JSON.stringify({ artifacts: measured ? [artifact] : [] }));
  }
} else {
  assert.equal(command, 'run');
  assert.equal(target, 'download');
  assert.deepEqual(args.slice(0, -1), ['--repo', 'example/timey', '--name', artifact.name, '--dir']);
  const destination = args.at(-1);
  fs.mkdirSync(destination, { recursive: true });
  const timings = resource === '22' ? { early: 2000 } : { early: 6000, 'timey-browser': 0 };
  fs.writeFileSync(path.join(destination, 'timings.json'), JSON.stringify(timings));
}
`,
    { mode: 0o755 }
  );
}
