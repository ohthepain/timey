import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { git } from './factory-ui/common.mjs';
import { importGitHubTestResults } from './factory-ui/factory-ci-source.mjs';
import { createFactoryTelemetryStore } from './factory-ui/factory-telemetry-store.mjs';
import { localFailureObservations } from './factory-ui/factory-local-test-failures.mjs';
import { factoryWorkActions, groupLocalFailures } from './factory-ui/factory-telemetry.mjs';
import { mergeIssueTarget } from './factory-ui/flow-update-branch.mjs';
import { runStackVerification } from './factory-ui/flow-verification.mjs';
import { summarizeFactoryTests } from './factory-ui/factory-test-summary.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { ciResultEnvironment, publishCITestResults } from './verify-test-results.mjs';

const base = Date.UTC(2026, 8, 1);
const iso = (minutes) => new Date(base + minutes * 60_000).toISOString();
const range = [iso(0), iso(900)];
const { chromium } = createRequire(createRequire(import.meta.url).resolve('@playwright/cli/package.json'))(
  'playwright'
);

function postgres(t, output) {
  const data = join(output, 'data');
  execFileSync('initdb', ['-D', data, '-A', 'trust', '-U', 'fixture'], { stdio: 'pipe' });
  const socket = mkdtempSync('/tmp/factory-telemetry-');
  execFileSync('pg_ctl', ['-D', data, '-l', join(output, 'postgres.log'), '-o', `-h "" -k ${socket}`, '-w', 'start']);
  const pool = new pg.Pool({ host: socket, user: 'fixture', database: 'postgres' });
  t.after(async () => {
    await pool.end();
    execFileSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(data, { force: true, recursive: true });
    rmSync(socket, { force: true, recursive: true });
  });
  return pool;
}

function action(id, issue, status, summary = '', telemetryPaused = false) {
  return { id, issues: [{ id: issue }], active: true, status, summary, telemetryPaused };
}

async function recordWork(store) {
  const first = factoryWorkActions([
    action('work-1', 'one', 'running'),
    action('merge-1', 'one', 'running', 'Waiting for GitHub checks'),
    action('human-input', 'x', 'awaiting-input'),
    action('human-permission', 'x', 'running', 'Permission required', true),
  ]);
  const second = factoryWorkActions([
    action('work-1', 'one', 'running'),
    action('work-2', 'two', 'running'),
    action('store-task', 'y', 'running', 'Shared storage is unavailable.', true),
    action('review', 'z', 'running', 'Waiting for required PR review', true),
  ]);
  await store.sample({ runner: 'server-1', name: 'Runner 1', at: iso(0), heap: 28_000_000, actions: [] });
  await store.sample({ runner: 'server-1', name: 'Runner 1', at: iso(1), heap: 30_000_000, actions: first });
  await store.sample({ runner: 'server-2', name: 'Runner 2', at: iso(1), heap: 20_000_000, actions: second });
  await store.sample({ runner: 'server-1', name: 'Runner 1', at: iso(9), heap: 33_000_000, actions: [] });
  await store.issueEvents(
    [
      { kind: 'opened', issue: 'one', at: iso(0) },
      { kind: 'opened', issue: 'old', at: iso(-1) },
      { kind: 'closed', issue: 'one', at: iso(8) },
      { kind: 'closed', issue: 'one', at: iso(8) },
    ],
    iso(0)
  );
}

function workflow(id, runAttempt, at, pr, sha, name = 'Verify') {
  const workflowId = name === 'Verify' ? 1 : 2;
  return {
    id,
    run_attempt: runAttempt,
    updated_at: iso(at),
    head_sha: sha,
    pull_requests: pr ? [{ number: pr }] : [],
    name,
    status: 'completed',
    conclusion: 'success',
    workflow_id: workflowId,
    html_url: `https://github.com/example/project/actions/runs/${id}`,
  };
}

function fixtureWorkflows() {
  return [
    workflow(11, 1, 10, 7, 'old'),
    workflow(11, 2, 20, 7, 'old'),
    workflow(11, 3, 40, 7, 'old'),
    workflow(12, 1, 50, 7, 'second'),
    workflow(13, 1, 60, 7, 'fixed'),
    workflow(14, 1, 70, 8, 'another'),
    workflow(15, 1, 80, null, 'other', 'Integration'),
    workflow(16, 1, 90, null, 'no-report', 'Integration'),
  ];
}

function report(run, attempt) {
  const cases = {
    '11-1': [
      ['recovers CI', 'failed'],
      ['always clean', 'passed'],
    ],
    '11-2': [['recovers CI', 'failed']],
    '11-3': [['recovers CI', 'passed']],
    '12-1': [['recovers CI', 'failed']],
    '13-1': [['recovers CI', 'passed']],
    '14-1': [['recovers CI', 'failed']],
    '15-1': [['separate suite', 'failed']],
  };
  return {
    version: 1,
    configuration: 'Linux',
    tests: cases[run + '-' + attempt].map(([name, status]) => ({
      id: name,
      name,
      suite: run === 15 ? 'Integration' : 'Factory',
      status,
    })),
  };
}

function artifactName(run, attempt) {
  return `factory-test-results-${run}-attempt-${attempt}`;
}

function fixtureArtifacts(run, workflows) {
  return workflows
    .filter(({ id }) => id === run && id !== 16)
    .map(({ id, run_attempt }) => ({ name: artifactName(id, run_attempt), expired: false }));
}

function fixtureAPI(workflows, path) {
  if (path.includes('/artifacts?'))
    return [{ artifacts: fixtureArtifacts(Number(path.match(/runs\/(\d+)/)[1]), workflows) }];
  if (path.includes('/jobs?')) return [{ jobs: [{ name: 'Linux', conclusion: 'success' }] }];
  const match = /\/runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
  if (match)
    return workflows.find(({ id, run_attempt }) => id === Number(match[1]) && run_attempt === Number(match[2]));
  return [
    { workflow_runs: workflows.filter((row, index) => workflows.findLastIndex(({ id }) => id === row.id) === index) },
  ];
}

function provider() {
  const workflows = fixtureWorkflows();
  return {
    config: { repository: 'example/project' },
    async gh(args) {
      if (args[0] === 'api') return JSON.stringify(fixtureAPI(workflows, args.at(-1)));
      const run = Number(args[2]);
      const attempt = Number(
        args
          .find((part) => part.startsWith('factory-test-results'))
          .split('-')
          .at(-1)
      );
      writeFileSync(join(args.at(-1), 'factory-test-results.json'), JSON.stringify(report(run, attempt)));
      return '';
    },
  };
}

async function verifyCI(store) {
  const remote = provider();
  await importGitHubTestResults(store, remote, iso(0), base);
  await importGitHubTestResults(store, remote, iso(0), base);
  const { executions, gaps } = await store.tests(...range);
  const tests = summarizeFactoryTests(executions);
  const flaky = tests.find(({ name }) => name === 'recovers CI');
  const clean = tests.find(({ name }) => name === 'always clean');
  const nonPR = tests.find(({ name }) => name === 'separate suite');
  assert.deepEqual([flaky.runs, flaky.failures, flaky.failureRate, flaky.affectedPRs], [6, 4, 4 / 6, 2]);
  assert.deepEqual([flaky.suspectedFlaky, flaky.lostMs, flaky.openIntervals], [true, 40 * 60_000, 1]);
  assert.deepEqual([clean.runs, clean.failures, nonPR.failures, nonPR.affectedPRs], [1, 0, 1, 0]);
  assert.deepEqual(
    gaps.map(({ run }) => run),
    ['16']
  );
  return { tests, gaps };
}

async function prepare(t, output, store) {
  const root = join(output, 'project');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const fixture = {
    start() {},
    close() {},
    async metrics(params) {
      const [from, until] = [params.get('from'), params.get('until')];
      return { ...(await store.metrics(from, until)), from, until, since: iso(0) };
    },
    async tests(params) {
      const [from, until] = [params.get('from'), params.get('until')];
      const { executions, gaps } = await store.tests(from, until);
      return { tests: summarizeFactoryTests(executions), gaps, from, until, since: iso(0) };
    },
    async localFailures(params) {
      const [from, until] = [params.get('from'), params.get('until')];
      return { failures: groupLocalFailures(await store.localFailures(from, until)), from, until, since: iso(0) };
    },
  };
  const server = createFactoryServer(new FactoryUI(root, { preview: true }), {
    telemetry: fixture,
    projectAccountOrigin: '',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  return page;
}

async function customDate(panel) {
  await panel.locator('[data-range]').selectOption('custom');
  await panel.getByLabel('From', { exact: true }).fill('2026-09-01');
  await panel.getByLabel('To', { exact: true }).fill('2026-09-01');
}

async function plotDimensions(page) {
  const selector = '#project-metrics canvas';
  await page.waitForFunction((path) => {
    const plots = [...document.querySelectorAll(path)];
    return (
      plots.length === 3 &&
      plots.every(
        (plot) =>
          Math.abs(plot.width - plot.clientWidth * devicePixelRatio) <= 1 &&
          Math.abs(plot.height - plot.clientHeight * devicePixelRatio) <= 1
      )
    );
  }, selector);
  return page.locator(selector).evaluateAll((nodes) =>
    nodes.map((plot) => ({
      rendered: [plot.clientWidth, plot.clientHeight],
      bitmap: [plot.width, plot.height],
      devicePixelRatio,
    }))
  );
}

function chartLayout(view) {
  return view.evaluate((grid) => {
    const bounds = grid.getBoundingClientRect();
    return [...grid.children].map((card) => {
      const { left, top, width, bottom } = card.getBoundingClientRect();
      return {
        title: card.querySelector('h3').textContent,
        unit: card.querySelector('[data-unit]').textContent,
        legend: [...card.querySelectorAll('li')].map((entry) => entry.textContent.trim()),
        fullWidth: left === bounds.left && width === bounds.width,
        top,
        bottom,
      };
    });
  });
}

function renderedSeries(panel) {
  return panel.locator('.telemetry-card').evaluateAll((cards) =>
    cards.map((card) => {
      const canvas = card.querySelector('canvas');
      if (!canvas) return { drawn: true };
      const { width, height } = canvas;
      const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
      const colors = new Set(new Uint32Array(pixels.buffer));
      const legendColors = [...card.querySelectorAll('[data-series-color]')].map((swatch) => {
        const rgb = getComputedStyle(swatch).color.match(/\d+/g).map(Number);
        return new Uint32Array(Uint8Array.of(...rgb, 255).buffer)[0];
      });
      return { drawn: legendColors.every((color) => colors.has(color)), bitmap: canvas.toDataURL() };
    })
  );
}

async function openTelemetry(page, name) {
  await page.locator('#project-tab-home').click();
  await page.getByRole('link', { name: 'Open ' + name, exact: true }).click();
}

async function verifyCharts(page, output) {
  await openTelemetry(page, 'Metrics');
  const panel = page.getByRole('tabpanel', { name: 'Metrics' });
  await customDate(panel);
  await panel.locator('[data-until="2026-09-02T00:00:00.000Z"]').first().waitFor();
  const charts = panel.locator('.telemetry-card');
  await plotDimensions(page);
  const layout = await chartLayout(panel.locator('[data-view]'));
  assert.deepEqual(
    layout.map(({ title }) => title),
    ['Work and issue activity', 'GitHub CI test failures', 'GitHub Merge Conflicts', 'Node.js heap usage']
  );
  assert.deepEqual(
    layout.map(({ unit }) => unit),
    ['Count', 'Count', 'Count', 'MiB']
  );
  assert.deepEqual(
    layout.map(({ legend }) => legend),
    [
      ['Active actions', 'Active issues', 'Issues opened', 'Issues closed'],
      ['Failed executions (15)'],
      ['Conflicted merges (0)'],
      ['Runner 1', 'Runner 2'],
    ]
  );
  assert.ok(layout.every(({ fullWidth, top }, index) => fullWidth && top >= (layout[index - 1]?.bottom ?? 0)));
  const before = await renderedSeries(panel);
  assert.ok(before.every(({ drawn }) => drawn));
  const original = await charts.evaluateAll((nodes) => nodes.map(({ dataset }) => dataset.until));
  const changed = page.waitForResponse((response) => response.url().includes('/api/project-metrics'));
  await panel.getByLabel('To', { exact: true }).fill('2026-09-02');
  await changed;
  const expected = '2026-09-03T00:00:00.000Z';
  await panel.locator(`[data-until="${expected}"]`).last().waitFor();
  const updated = await charts.evaluateAll((nodes) => nodes.map(({ dataset }) => dataset.until));
  assert.deepEqual(original, Array(4).fill('2026-09-02T00:00:00.000Z'));
  assert.deepEqual(updated, Array(4).fill(expected));
  const dimensions = await plotDimensions(page);
  const after = await renderedSeries(panel);
  assert.ok(after.every(({ drawn, bitmap }, index) => drawn && (!bitmap || bitmap !== before[index].bitmap)));
  await panel.getByRole('heading', { name: 'Metrics', exact: true }).click();
  await page.screenshot({ path: join(output, 'metrics.png') });
  return { original, updated, dimensions, layout };
}

async function verifyTestLayouts(page, output) {
  await openTelemetry(page, 'Tests');
  const panel = page.getByRole('tabpanel', { name: 'Tests', exact: true });
  await customDate(panel);
  const test = panel.getByRole('button', { name: 'recovers CI' });
  await test.first().waitFor();
  assert.equal(await panel.getByText('always clean', { exact: true }).count(), 1);
  assert.equal(await panel.locator('[data-order]').inputValue(), 'affectedPRs');
  await page.screenshot({ path: join(output, 'all-tests.png') });
  await test.click();
  await panel.getByRole('dialog').getByRole('link', { name: 'PR #7' }).first().waitFor();
  await panel.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await panel.getByLabel('Search tests or suites').fill('recover');
  await panel.getByLabel('Failures only').check();
  await panel.getByLabel('Suspected flaky').check();
  await panel.locator('[data-order]').selectOption('runs');
  for (const [layout, file] of [
    ['Triage view', 'triage'],
    ['By suite', 'by-suite'],
  ]) {
    await panel.getByRole('button', { name: layout, exact: true }).click();
    assert.equal(await panel.getByLabel('Search tests or suites').inputValue(), 'recover');
    assert.equal(await panel.locator('[data-order]').inputValue(), 'runs');
    assert.equal(await panel.locator('[data-range]').inputValue(), 'custom');
    assert.equal(await panel.getByLabel('From', { exact: true }).inputValue(), '2026-09-01');
    assert.ok(await panel.getByLabel('Failures only').isChecked());
    assert.ok(await panel.getByLabel('Suspected flaky').isChecked());
    await page.screenshot({ path: join(output, file + '.png') });
  }
}

async function recordChartActivity(store) {
  const issues = Array.from({ length: 48 }, (_, index) => 'fixture-issue-' + index);
  await store.issueEvents(
    issues.flatMap((issue, index) => [
      { issue, kind: 'opened', at: iso(180 + 240 * (index % 10)) },
      { issue, kind: 'closed', at: iso(300 + 240 * (index % 10)) },
    ]),
    iso(0)
  );
  for (const [index, count] of [5, 11, 9, 15, 13, 9, 14, 18, 12, 16].entries()) {
    const at = iso(180 + 270 * index);
    await store.sample({
      runner: 'server-1',
      name: 'Runner 1',
      at,
      heap: (31 + index * 2) * 1024 ** 2,
      actions: issues.slice(0, count).map((issue, item) => ({ id: 'work-' + item, issues: [issue] })),
    });
    await store.sample({
      runner: 'server-2',
      name: 'Runner 2',
      at,
      heap: (19 + index) * 1024 ** 2,
      actions: [{ id: 'merge-1', issues: [issues[0]] }],
    });
    await store.importAttempt({
      run: 100 + index,
      attempt: 1,
      at,
      complete: true,
      tests: Array.from({ length: 1 + (count % 3) }, (_, execution) => ({ execution, status: 'failed' })),
    });
  }
  return issues;
}

function localConflictCheckout(output) {
  const checkout = join(output, 'merge-checkout');
  git(output, 'init', '-q', '-b', 'target', checkout);
  git(checkout, 'config', 'user.name', 'Factory fixture');
  git(checkout, 'config', 'user.email', 'factory@example.test');
  const files = ['first.txt', 'second.txt'];
  const commit = (text) => {
    for (const file of files) writeFileSync(join(checkout, file), text + '\n');
    git(checkout, 'add', '--', ...files);
    git(checkout, 'commit', '-qm', text);
  };
  commit('base');
  git(checkout, 'branch', 'candidate');
  commit('target');
  const target = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'switch', '-q', 'candidate');
  commit('candidate');
  return { checkout, target, files };
}

async function verifyConflictCount(page, output, store) {
  await store.importAttempt({
    run: 501,
    attempt: 1,
    at: new Date().toISOString(),
    complete: true,
    tests: [{ execution: 'ci', status: 'failed' }],
  });
  const panel = page.getByRole('tabpanel', { name: 'Metrics' });
  await panel.locator('[data-range]').selectOption('7');
  const count = (text) => panel.getByText(text, { exact: true }).waitFor();
  await count('Conflicted merges (0)');
  await count('Failed executions (1)');
  const { checkout, target, files } = localConflictCheckout(output);
  const merge = (onConflict) =>
    mergeIssueTarget(
      checkout,
      target,
      (command, args) => execFileSync(command, args, { cwd: checkout, stdio: 'pipe' }),
      onConflict,
      store
    );
  const detected = await merge((paths) => paths);
  assert.deepEqual(detected, files);
  git(checkout, 'merge', '--abort');
  assert.deepEqual(await merge((paths) => paths), files);
  await openTelemetry(page, 'Tests');
  await openTelemetry(page, 'Metrics');
  await count('Conflicted merges (1)');
  await count('Failed executions (1)');
  await panel.getByRole('heading', { name: 'GitHub Merge Conflicts' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, 'merge-conflict-metrics.png') });
  return {
    detected,
    observations: ['Conflicted merges (0)', 'Conflicted merges (1)', 'Failed executions (1)'],
    retried: true,
  };
}

test('Factory Metrics shows local merge conflicts alongside CI failures', async (t) => {
  const parent = join(import.meta.dirname, '../.issues/evidence');
  mkdirSync(parent, { recursive: true });
  const output = process.env.TIMEY_FOCUSED_TEST_OUTPUT ?? mkdtempSync(join(parent, 'factory-telemetry-'));
  const store = createFactoryTelemetryStore(postgres(t, output), 'example/project');
  await store.init();
  await recordWork(store);
  const ci = await verifyCI(store);
  const metrics = await store.metrics(...range);
  assert.deepEqual(metrics.heap.map(({ name }) => name).sort(), ['Runner 1', 'Runner 1', 'Runner 1', 'Runner 2']);
  assert.deepEqual(
    metrics.work.map(({ actions, issues }) => [Number(actions), Number(issues)]),
    [
      [3, 2],
      [0, 0],
    ]
  );
  assert.deepEqual(
    metrics.activity.map(({ kind }) => kind),
    ['opened', 'closed']
  );
  assert.deepEqual(
    metrics.failures.reduce((count, { count: amount }) => count + Number(amount), 0),
    5
  );
  const issues = await recordChartActivity(store);
  const page = await prepare(t, output, store);
  const charts = await verifyCharts(page, output);
  const conflicts = await verifyConflictCount(page, output, store);
  writeFileSync(
    join(output, 'factory-telemetry.json'),
    JSON.stringify(
      { metrics, ci, charts, conflicts, issues, source: git(import.meta.dirname, 'rev-parse', 'HEAD') },
      null,
      2
    ) + '\n'
  );
  t.diagnostic('Evidence ' + output);
});

test('Factory Tests switches layouts with the same date range and filters', async (t) => {
  const parent = join(import.meta.dirname, '../.issues/evidence');
  mkdirSync(parent, { recursive: true });
  const output = mkdtempSync(join(parent, 'factory-telemetry-'));
  const store = createFactoryTelemetryStore(postgres(t, output), 'example/project');
  await store.init();
  await verifyCI(store);
  const page = await prepare(t, output, store);
  await verifyTestLayouts(page, output);
  t.diagnostic('Evidence ' + output);
});

test('the Verify artifact includes actual individual successful and failed Node test results', (t) => {
  const evidence = join(import.meta.dirname, '../.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const dir = mkdtempSync(join(evidence, 'test-reporter-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const snapshot = join(import.meta.dirname, '..');
  const file = join(dir, 'individual-cases.check.mjs');
  writeFileSync(join(dir, 'nested.check.mjs'), 'import { test } from "node:test"; test("nested case", () => {});');
  writeFileSync(
    file,
    `import { test } from 'node:test';
    import { execFileSync } from 'node:child_process';
    test('successful case', () => {});
    test('nested runner', async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const { NODE_TEST_CONTEXT, ...env } = process.env;
      execFileSync(process.execPath, ['--test', 'nested.check.mjs'], { env });
    });
    test('failed case', () => { throw Error('fixture failure'); });
    test('skipped case', { skip: true }, () => {});
  `
  );
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const env = ciResultEnvironment('non-browser-1', 'factory', childEnv, snapshot, dir);
  const call = spawnSync(process.execPath, ['--test', file], { env, cwd: dir, encoding: 'utf8' });
  assert.equal(call.status, 1, call.stderr);
  publishCITestResults({ configuration: 'Linux', dir, output: dir, snapshot, reportDir: dir });
  const report = JSON.parse(readFileSync(join(dir, 'factory-test-results.json'), 'utf8'));
  assert.deepEqual(
    report.tests.map(({ suite, name, status }) => [suite, name, status]),
    [
      ['individual-cases.check.mjs', 'successful case', 'passed'],
      ['individual-cases.check.mjs', 'nested runner', 'passed'],
      ['individual-cases.check.mjs', 'failed case', 'failed'],
    ]
  );
});

test('CI telemetry shares its scan cadence and reserves wide discovery for older runs', async (t) => {
  const output = mkdtempSync('/tmp/factory-ci-cadence-');
  const pool = postgres(t, output);
  const first = createFactoryTelemetryStore(pool, 'example/project');
  const second = createFactoryTelemetryStore(pool, 'example/project');
  await first.init();
  const spans = [];
  const remote = {
    config: { repository: 'example/project' },
    async gh(args) {
      const range = new URLSearchParams(args.at(-1).split('?')[1]).get('created');
      const [from, until] = range.split('..').map(Date.parse);
      spans.push((until - from) / 86_400_000);
      return '[{"workflow_runs":[]}]';
    },
  };
  await Promise.all([first, second].map((store) => importGitHubTestResults(store, remote, iso(0), base)));
  await importGitHubTestResults(second, remote, iso(0), base + 5 * 60_000);
  await importGitHubTestResults(first, remote, iso(0), base + 6 * 3_600_000);
  assert.deepEqual(spans, [67, 1, 67]);
});

test('CI telemetry batches matching artifacts and backs off incomplete attempts', async (t) => {
  const output = mkdtempSync('/tmp/factory-ci-downloads-');
  const store = createFactoryTelemetryStore(postgres(t, output), 'example/project');
  await store.init();
  const run = workflow(12, 1, 0, 7, 'candidate');
  const names = ['factory-test-results-linux-attempt-1', 'factory-test-results-mac-attempt-1'];
  const downloads = [];
  let artifactLists = 0;
  const remote = {
    config: { repository: 'example/project' },
    async gh(args) {
      const path = args.at(-1);
      if (args[0] === 'run') {
        const selected = args.filter((_, index) => args[index - 1] === '--name');
        downloads.push(selected);
        for (const name of selected) {
          const directory = selected.length === 1 ? path : join(path, name);
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, 'factory-test-results.json'), JSON.stringify(report(12, 1)));
        }
        return '';
      }
      if (path.includes('/artifacts?')) {
        artifactLists++;
        return JSON.stringify([{ artifacts: names.map((name) => ({ name })) }]);
      }
      if (path.includes('/jobs?')) return '[{"jobs":[{"name":"Linux"},{"name":"Missing report"}]}]';
      return JSON.stringify([{ workflow_runs: [run] }]);
    },
  };
  for (const minutes of [0, 5, 25, 30]) await importGitHubTestResults(store, remote, iso(0), Date.parse(iso(minutes)));
  assert.deepEqual(downloads, [names, names]);
  assert.equal(artifactLists, 2);
  assert.equal((await store.tests(...range)).gaps.length, 1);
});

test('local Factory failures deduplicate per execution, retain shard changes, and survive a runner restart', async (t) => {
  const parent = join(import.meta.dirname, '../.issues/evidence');
  mkdirSync(parent, { recursive: true });
  const output = mkdtempSync(join(parent, 'factory-local-failure-db-'));
  const pool = postgres(t, output);
  const runnerOne = createFactoryTelemetryStore(pool, 'example/project');
  const runnerTwo = createFactoryTelemetryStore(pool, 'example/project');
  await runnerOne.init();
  await runnerTwo.init();

  const checkout = join(output, 'checkout');
  mkdirSync(checkout);
  execFileSync('git', ['init', '-q', checkout]);
  writeFileSync(join(checkout, 'suite.check.mjs'), 'export const value = 1;\n');
  execFileSync('git', ['-C', checkout, 'add', '.']);
  const args = ['node', '--test', 'suite.check.mjs', '--test-shard'];
  const first = localFailureObservations({
    factoryVerification: true,
    runnerId: 'runner-one',
    checkout,
    issueId: 'issue-1',
    runId: 'shared-run',
    at: iso(1),
    args: [...args, '1/2'],
    output: 'not ok 1 - rejects invalid input\n',
    evidence: join(checkout, 'failure.log'),
  })[0];
  const retry = localFailureObservations({
    factoryVerification: true,
    runnerId: 'runner-two',
    checkout,
    issueId: 'issue-1',
    runId: 'shared-run',
    at: iso(2),
    args: [...args, '2/2'],
    output: 'not ok 1 - rejects invalid input\n',
  })[0];
  assert.equal(first.testId, retry.testId);
  assert.equal(first.snapshot, retry.snapshot);
  assert.notEqual(first.execution, retry.execution);
  assert.deepEqual(
    localFailureObservations({
      factoryVerification: true,
      runnerId: 'runner-one',
      checkout,
      issueId: 'issue-1',
      runId: 'ok',
      args,
      output: 'ok 1 - passed',
    }),
    []
  );
  assert.deepEqual(
    localFailureObservations({
      factoryVerification: false,
      runnerId: 'runner-one',
      checkout,
      issueId: 'issue-1',
      runId: 'manual',
      args: ['node', 'scripts/flow-browser.mjs', '--project-discuss'],
      output: 'PASS Project Discuss',
    }),
    []
  );
  const browserFailure = localFailureObservations({
    factoryVerification: true,
    runnerId: 'runner-one',
    checkout,
    issueId: 'issue-1',
    runId: 'browser',
    args: ['node', 'scripts/flow-browser.mjs', '--ci-part=1b', '--project-discuss'],
    output: 'FAIL Project Discuss',
  })[0];
  const stackedBrowserFailure = localFailureObservations({
    factoryVerification: true,
    runnerId: 'runner-two',
    checkout,
    issueId: 'issue-1',
    runId: 'browser-stack',
    args: ['node', 'scripts/verify.mjs', '--stack-browser-parts'],
    output: 'FAIL Project Discuss',
  })[0];
  assert.deepEqual([browserFailure.name, browserFailure.shard], ['Browser scenario Project Discuss', '1b']);
  assert.equal(browserFailure.testId, stackedBrowserFailure.testId);

  await runnerOne.recordLocalFailure(first);
  await runnerTwo.recordLocalFailure(retry);
  await runnerOne.recordLocalFailure(first);
  writeFileSync(join(checkout, 'suite.check.mjs'), 'export const value = 2;\n');
  const changed = localFailureObservations({
    factoryVerification: true,
    runnerId: 'runner-two',
    checkout,
    issueId: 'issue-1',
    runId: 'run-3',
    at: iso(3),
    args: [...args, '3/4'],
    output: 'not ok 1 - rejects invalid input\n',
  })[0];
  assert.equal(changed.testId, first.testId);
  assert.notEqual(changed.snapshot, first.snapshot);
  await runnerTwo.recordLocalFailure(changed);
  const outsideRange = { ...changed, execution: 'outside-range', at: iso(901) };
  await runnerOne.recordLocalFailure(outsideRange);
  const manual = localFailureObservations({
    factoryVerification: false,
    runnerId: 'runner-one',
    checkout,
    issueId: 'issue-1',
    runId: 'manual-shell',
    at: iso(4),
    args: ['node', '--test', 'suite.check.mjs'],
    output: 'not ok 1 - rejects invalid input',
  });
  assert.deepEqual(manual, []);
  assert.equal((await runnerOne.localFailures(...range)).length, 3);
  assert.equal((await runnerOne.localFailures(iso(900), iso(950))).length, 1);
  assert.deepEqual(
    (await runnerOne.localFailures(...range)).map(({ payload }) => payload.shard),
    ['3/4', '2/2', '1/2']
  );

  const restartedPool = new pg.Pool({ ...pool.options });
  t.after(() => restartedPool.end());
  const restartedRunner = createFactoryTelemetryStore(restartedPool, 'example/project');
  await restartedRunner.init();
  const restartedRows = await restartedRunner.localFailures(...range);
  assert.equal(restartedRows.length, 3);
  writeFileSync(
    join(output, 'local-failure-proof.json'),
    JSON.stringify(
      {
        sameTestAcrossShards: first.testId === retry.testId,
        sameSnapshotAcrossRunners: first.snapshot === retry.snapshot,
        separateRunnerObservations: new Set([first.execution, retry.execution]).size,
        replayDidNotDuplicate: restartedRows.filter(({ payload }) => payload.runId === 'shared-run').length === 2,
        changedSnapshotCountedAgain: changed.snapshot !== first.snapshot,
        recordedShards: restartedRows.map(({ payload }) => payload.shard),
        manualShellRows: manual.length,
        outsideSelectedRange: (await restartedRunner.localFailures(iso(900), iso(950))).length,
        observationsAfterPoolRestart: restartedRows.length,
      },
      null,
      2
    ) + '\n'
  );
});

test('Factory stack verification marks its test command for local failure capture', async (t) => {
  const root = join(import.meta.dirname, '..');
  const folder = mkdtempSync(join(root, '.issues/evidence/stack-failure-marker-'));
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  const calls = [];
  await assert.rejects(
    runStackVerification(
      { signal: new AbortController().signal, onProgress() {} },
      { checkout: root, base: 'comparison-base' },
      folder,
      async (input) => {
        calls.push(input);
        throw Object.assign(Error('fixture failure'), {
          exitCode: 1,
          commandOutput: 'not ok 1 - fixture test failure',
        });
      }
    )
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].factoryVerification, true);
});

const localRunnerSource = `
import { once } from 'node:events';
import { captureLocalTestFailures } from ${JSON.stringify(new URL('./factory-ui/factory-local-test-failures.mjs', import.meta.url).href)};
import { executeCommand } from ${JSON.stringify(new URL('./factory-ui/flow-executor.mjs', import.meta.url).href)};
import { createFactoryTelemetry } from ${JSON.stringify(new URL('./factory-ui/factory-telemetry.mjs', import.meta.url).href)};
import { createFactoryServer } from ${JSON.stringify(new URL('./factory-ui/http.mjs', import.meta.url).href)};
import { FactoryUI } from ${JSON.stringify(new URL('./factory-ui/service.mjs', import.meta.url).href)};
const [root, runner, mode, shard, log] = process.argv.slice(1);
const service = new FactoryUI(root);
const telemetry = createFactoryTelemetry(service, runner);
const server = createFactoryServer(service, { telemetry, projectAccountOrigin: '' });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
let exitCode;
try {
  if (mode !== 'read') {
    const args = ['--test', '--test-shard=' + shard, 'local.check.mjs'];
    if (mode === 'pass') args.splice(1, 0, '--test-name-pattern=^successful case$');
    const record = telemetry.recordLocalFailures.bind(telemetry);
    telemetry.recordLocalFailures = async (rows) => { await record(rows); await record(rows); };
    await captureLocalTestFailures(telemetry, { issue: { id: 'local-proof-issue' }, attempt: { id: runner + ':' + mode } }, {
      factoryVerification: mode !== 'manual', command: process.execPath, args, cwd: root, log,
      signal: new AbortController().signal, onProgress() {},
    }, executeCommand).catch((error) => { exitCode = error.exitCode; });
  }
  const page = await fetch(origin);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  await page.text();
  const response = await fetch(origin + '/api/project-local-failures', { headers: { cookie } });
  if (!response.ok) throw Error(await response.text());
  const { failures } = await response.json();
  console.log(JSON.stringify({ runner, pid: process.pid, exitCode, failures }));
} finally {
  service.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
`;

function localRunnerCheckout(output, runner) {
  const root = join(output, runner);
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/fixture/local-failure-proof.git']);
  writeFileSync(join(root, '.gitignore'), '/.issues/\n');
  writeFileSync(
    join(root, 'local.check.mjs'),
    `
import { test } from 'node:test';
test('real failing case', () => { throw Error('intentional test failure'); });
test('successful case', () => {});
`
  );
  return root;
}

test('two Factory runner processes record real failures and keep shared history after restart', async (t) => {
  const output = mkdtempSync(join(import.meta.dirname, '../.issues/evidence/factory-local-runners-'));
  const pool = postgres(t, output);
  await pool.query('CREATE DATABASE factory_local_proof');
  const env = {
    ...process.env,
    FACTORY_METRICS_DB_URL:
      'postgresql://fixture@localhost/factory_local_proof?host=' + encodeURIComponent(pool.options.host),
  };
  for (const key of [
    'FACTORY_STORAGE_POSTGRES_USER',
    'FACTORY_STORAGE_POSTGRES_PASSWORD',
    'DATABASE_URL',
    'AUTH_DATABASE_URL',
  ])
    delete env[key];
  delete env.NODE_TEST_CONTEXT;
  const one = localRunnerCheckout(output, 'one');
  const two = localRunnerCheckout(output, 'two');
  const run = (root, runner, mode, shard) => {
    const log = join(output, runner + '-' + mode + '.log');
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', localRunnerSource, root, runner, mode, shard, log],
      { env: { ...env, FACTORY_CREDENTIAL_PROJECT_ROOT: root }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  };
  const first = run(one, 'one', 'fail', '1/2');
  const second = run(two, 'two', 'fail', '1/2');
  assert.notEqual(first.pid, second.pid);
  assert.equal(first.exitCode, 1);
  assert.equal(second.exitCode, 1);
  assert.equal(second.failures.length, 1);
  assert.equal(second.failures[0].name, 'real failing case');
  assert.equal(second.failures[0].failureCount, 1);
  assert.deepEqual(
    second.failures[0].groups[0].observations.map(({ runnerId }) => runnerId),
    ['two', 'one']
  );
  writeFileSync(join(two, 'uncommitted.mjs'), 'export const changed = true;\n');
  const changed = run(two, 'two', 'changed', '1/3');
  assert.equal(changed.exitCode, 1);
  assert.equal(changed.failures[0].failureCount, 2);
  assert.equal(changed.failures[0].latestAssignment, '1/3');
  const manual = run(one, 'one', 'manual', '1/2');
  const successful = run(one, 'one', 'pass', '1/2');
  assert.equal(manual.exitCode, 1);
  assert.equal(successful.exitCode, undefined);
  const restarted = run(one, 'one', 'read', '1/2');
  assert.notEqual(restarted.pid, first.pid);
  assert.deepEqual(restarted.failures, changed.failures);
  writeFileSync(
    join(output, 'two-runner-proof.json'),
    JSON.stringify({ first, second, changed, manual, successful, restarted }, null, 2)
  );
  t.diagnostic('Two-runner proof: ' + join(output, 'two-runner-proof.json'));
});

test('Tests Local failures filters, sorts, and opens retained observations', async (t) => {
  const parent = join(import.meta.dirname, '../.issues/evidence');
  mkdirSync(parent, { recursive: true });
  const output = mkdtempSync(join(parent, 'factory-local-failure-panel-'));
  const store = createFactoryTelemetryStore(postgres(t, output), 'example/project');
  await store.init();
  const observation = (testId, snapshot, name, runId, shard, at) => ({
    testId,
    snapshot,
    suite: 'tests/input.check.mjs',
    name,
    execution: runId,
    at: iso(at),
    assignment: shard,
    shard,
    issueId: 'issue-1',
    runId,
  });
  await store.recordLocalFailure(observation('test-one', 'snapshot-a', 'rejects invalid input', 'run-1', '1/2', 1));
  await store.recordLocalFailure(observation('test-one', 'snapshot-a', 'rejects invalid input', 'run-2', '1/2', 2));
  await store.recordLocalFailure(observation('test-one', 'snapshot-b', 'rejects invalid input', 'run-3', '2/2', 3));
  await store.recordLocalFailure(observation('test-two', 'snapshot-c', 'accepts valid input', 'run-4', '3/4', 4));
  const page = await prepare(t, output, store);
  await openTelemetry(page, 'Tests');
  const panel = page.getByRole('tabpanel', { name: 'Tests', exact: true });
  await customDate(panel);
  await panel.getByRole('button', { name: 'Local failures' }).click();
  const localView = panel.locator('[data-local-view]');
  await localView.getByRole('button', { name: 'rejects invalid input' }).waitFor();
  const first = await localView.locator('[data-local-failure]').first().getAttribute('data-local-failure');
  assert.equal(first, 'test-one');
  await panel.locator('[data-local-sort]').selectOption('name');
  assert.equal(await localView.locator('[data-local-failure]').first().getAttribute('data-local-failure'), 'test-two');
  await panel.locator('[data-local-sort]').selectOption('count');
  assert.equal(await localView.locator('[data-local-failure]').first().getAttribute('data-local-failure'), 'test-one');
  await panel.getByLabel('Search local tests or suites').fill('accepts');
  assert.equal(await localView.locator('[data-local-failure]').count(), 1);
  await panel.getByLabel('Search local tests or suites').fill('rejects');
  await localView.getByRole('button', { name: 'rejects invalid input' }).click();
  const dialog = panel.getByRole('dialog');
  await dialog.getByText('2/2', { exact: false }).waitFor();
  await dialog.getByRole('link', { name: 'issue-1' }).first().waitFor();
  await page.screenshot({ path: join(output, 'local-failure-details.png') });
});
