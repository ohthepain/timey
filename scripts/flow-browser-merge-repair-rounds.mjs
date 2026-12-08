import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

const issueId = '20261204-merge-repair-rounds';
const title = 'Keep Merge repair rounds across retries';
const stopReason = 'The repair dependency was unavailable.';
const runPlans = [
  {
    status: 'blocked',
    summary: 'Verification passed. Delivery is held for an explicit retry.',
    suites: [
      { name: 'Factory smoke suite', failedTests: [] },
      { name: 'Factory unit suite', failedTests: ['remembers the issue after reload', 'keeps the active issue'] },
      { name: 'Focused Merge rerun', failedTests: ['keeps the active issue'] },
      { name: 'Final passing run', failedTests: [] },
    ],
  },
  {
    status: 'blocked',
    summary: 'Retry browser suite failed. Repair stopped: ' + stopReason,
    suites: [
      { name: 'Retry browser suite', failedTests: ['shows the saved attempt'] },
      { name: 'Retry passing run', failedTests: [] },
    ],
  },
];

function runNodeSuite(script, suite) {
  const command = ['node', '--test', '--test-reporter=spec', script];
  const failed = suite.failedTests.length > 0;
  const cases = failed ? suite.failedTests : ['verification passes'];
  writeFileSync(
    script,
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      cases.map((name) => `void test(${JSON.stringify(name)}, () => assert.equal(${!failed}, true));`).join('\n')
  );
  const startedAt = new Date().toISOString();
  const run = spawnSync(process.execPath, command.slice(1), { encoding: 'utf8' });
  if (run.error) throw run.error;
  assert.equal(run.status, Number(failed), 'Fixture outcome for ' + suite.name);
  return { command, startedAt, exitCode: run.status, log: run.stdout + run.stderr };
}

async function runFixtureSuite(ctx, folder, suite, index) {
  const { mergeTiming, onProgress } = ctx;
  const path = join(folder, `suite-${index}.log`);
  const { command, startedAt, exitCode, log } = runNodeSuite(join(folder, `suite-${index}.check.mjs`), suite);
  const output = `Output from ${suite.name}`;
  const file = { path, label: suite.name + ' output' };
  writeFileSync(path, output + '\n' + log);
  mergeTiming.record('focused-command', {
    name: suite.name,
    command,
    status: exitCode === 0 ? 'passed' : 'failed',
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode,
    evidence: [file],
  });
  if (exitCode) mergeTiming.mark('repair-request');
  onProgress(`Saved the ${suite.name} output.\n`);
  await delay(5);
  return { ...suite, startedAt, output, file };
}

function installExecutor(service, attempts) {
  const original = service.flows.executor.run;
  service.flows.executor.run = async (ctx) => {
    if (ctx.issue.id !== issueId) return original.call(service.flows.executor, ctx);
    assert.equal(ctx.block.kind, 'merge');
    assert.equal(ctx.continuing, attempts.length > 0);
    const { suites, status, summary } = runPlans[attempts.length];
    const folder = join(service.root, '.issues/factory-ui/flow-evidence', ctx.attempt.id);
    const recorded = [];
    for (const [index, suite] of suites.entries()) recorded.push(await runFixtureSuite(ctx, folder, suite, index));
    attempts.push(recorded);
    const evidence = recorded.map(({ file }) => file);
    if (ctx.continuing) {
      const path = join(folder, 'repair-result.json');
      writeFileSync(path, JSON.stringify({ status: 'failed', message: stopReason }, null, 2) + '\n');
      evidence.push({ path, label: 'Merge repair result' });
      throw Object.assign(Error(summary), { evidence });
    }
    return { status, summary, evidence };
  };
}

async function verifySuite(page, suite, expected) {
  await suite.getByRole('heading', { name: expected.name, exact: true }).waitFor();
  const time = suite.locator('time');
  assert.equal(await time.getAttribute('datetime'), expected.startedAt);
  assert.ok((await time.innerText()).trim(), 'The suite start time must also be readable.');
  for (const name of expected.failedTests) await suite.getByText(name, { exact: true }).waitFor();
  await suite.getByRole('button', { name: 'Run output' }).click();
  const viewer = page.locator('#file-dialog');
  await viewer.waitFor();
  await viewer.locator('#file-content').getByText(expected.output, { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
}

async function verifyRound({ page, menu, toggle }, round, number, expected) {
  await round.getByRole('heading', { name: 'Round ' + number, exact: true }).waitFor();
  const suites = round.locator('[data-merge-repair-suite]');
  assert.equal(await suites.count(), expected.length);
  for (const [position, suite] of expected.entries()) {
    await verifySuite(page, suites.nth(position), suite);
    if (!(await menu.isVisible())) await toggle.click();
  }
}

async function verifyAttempt(view, section, number, previousRounds, expected) {
  await section.getByRole('heading', { name: 'Merge attempt ' + number, exact: true }).waitFor();
  const rounds = section.locator('[data-merge-repair-round]');
  assert.equal(await rounds.count(), expected.length);
  for (const [offset, round] of expected.entries())
    await verifyRound(view, rounds.nth(offset), previousRounds + offset + 1, round);
}

async function verifyHistory(page, expected, screenshot) {
  const count = expected.reduce((sum, attempt) => sum + attempt.length, 0);
  const toggle = page.locator('[data-merge-repair-count]');
  const menu = page.locator('[data-merge-repair-history]');
  await toggle.click();
  await menu.locator('[data-merge-repair-attempt]').last().waitFor();
  assert.match(await toggle.innerText(), new RegExp(count + ' repair rounds'));
  const attempts = menu.locator('[data-merge-repair-attempt]');
  assert.equal(await attempts.count(), expected.length);
  let previousRounds = 0;
  for (const [index, attempt] of expected.entries()) {
    await verifyAttempt({ page, menu, toggle }, attempts.nth(index), index + 1, previousRounds, attempt);
    previousRounds += attempt.length;
  }
  await screenshot('merge-repair-rounds-' + count);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  return count;
}

async function verifyDeferredHistory(page, flows, selectMerge) {
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  let requests = 0;
  const readHistory = flows.mergeRepairHistory;
  flows.mergeRepairHistory = async (id) => {
    requests++;
    started.resolve();
    await release.promise;
    return readHistory.call(flows, id);
  };
  try {
    await page.reload();
    const snapshot = await page.request.get('/api/flow?issue=' + issueId, { maxRetries: 1 });
    assert.equal(snapshot.status(), 200);
    const data = await snapshot.json();
    assert.ok(data.flow.blocks.every((block) => !Object.hasOwn(block, 'repairHistory')));
    await selectMerge();
    assert.equal(requests, 0);
    const historyResponse = page.waitForResponse('**/api/merge-repair-history?*');
    await page.locator('[data-merge-repair-count]').click();
    await page.getByText('Loading Merge repair history…').waitFor();
    await started.promise;
    assert.equal(requests, 1);
    assert.equal(await page.locator('#run-block').textContent(), 'Retry');
    await page.keyboard.press('Escape');
    await page.locator('[data-merge-repair-history]').waitFor({ state: 'hidden' });
    release.resolve();
    assert.ok((await historyResponse).ok());
  } finally {
    release.resolve();
    flows.mergeRepairHistory = readHistory;
  }
}

async function verifyBlockedRetry(page, { id, status, summary }, original) {
  assert.equal(status, 'blocked');
  assert.doesNotMatch(summary, /html_url|Result confirmation failed/);
  await page.getByRole('tab', { name: 'Full output', exact: true }).click();
  const attempt = page.getByRole('tabpanel', { name: 'Full output', exact: true }).locator(`[data-attempt-id="${id}"]`);
  await attempt.getByText(runPlans[1].summary, { exact: true }).waitFor();

  const check = attempt.getByRole('region', { name: original.file.label });
  const opened = page.waitForEvent('popup');
  await check.getByRole('link', { name: 'Open full log' }).click();
  const log = await opened;
  const checkOutput = await log.locator('pre').textContent();
  assert.ok(checkOutput.includes(original.output));
  await log.close();

  await attempt.getByRole('button', { name: 'Merge repair result' }).click();
  const viewer = page.locator('#file-dialog');
  await viewer.waitFor();
  const content = viewer.locator('#file-content');
  await content.getByText(stopReason, { exact: false }).waitFor();
  const repairOutput = await content.textContent();
  assert.equal(JSON.parse(repairOutput).message, stopReason);
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'hidden' });
  return { status, summary, checkOutput, repairOutput };
}

export async function mergeRepairRoundsBrowserCheck(harness) {
  const { page, project, service, output, poll, screenshot, selectBlock, clickAction, candidate, sourceEnvironment } =
    harness;
  const recorded = [];
  return withBrowserScenarioFixture({ project, service }, async () => {
    await writeBrowserIssue(service, { id: issueId, title, body: 'Keep failed verification rounds.' });
    installExecutor(service, recorded);
    try {
      const savedMerge = () =>
        service.flows.read(service.flows.selected(issueId)).blocks.find(({ kind }) => kind === 'merge');
      await page.goto('/?issue=' + issueId);
      await selectBlock(savedMerge().id);
      const run = page.locator('#run-block');
      await clickAction(run);
      await poll(
        () => savedMerge().attempts,
        (attempts) => attempts.length === 1 && attempts[0].status === 'blocked' && !service.flows.active.has(issueId),
        'The first Merge did not finish its verification.'
      );
      await verifyDeferredHistory(page, service.flows, () => selectBlock(savedMerge().id));
      const [smoke, initialFailure, failedRerun] = recorded[0];
      const firstAttempt = [[smoke, initialFailure], [failedRerun]];
      const firstCount = await verifyHistory(page, [firstAttempt], screenshot);

      assert.equal(await run.textContent(), 'Retry');
      await clickAction(run);
      await poll(
        () => savedMerge().attempts,
        (attempts) => attempts.length === 2 && attempts[1].status === 'blocked' && !service.flows.active.has(issueId),
        'The Merge retry did not retain its blocked attempt.'
      );
      await page.reload();
      await selectBlock(savedMerge().id);
      const [retryFailure] = recorded[1];
      const retryCount = await verifyHistory(page, [firstAttempt, [[retryFailure]]], screenshot);
      const retry = await verifyBlockedRetry(page, savedMerge().attempts[1], retryFailure);
      await screenshot('merge-retry-blocked');
      const observed = recorded.map((suites) =>
        suites.map(({ name, startedAt, failedTests }) => ({ name, startedAt, failedTests }))
      );
      writeFileSync(
        join(output, 'merge-repair-rounds.json'),
        JSON.stringify(
          {
            sourceCommit: candidate.revision,
            sourceTree: candidate.tree,
            sourceEnvironment,
            firstCount,
            retryCount,
            observed,
            retry,
          },
          null,
          2
        ) + '\n'
      );
    } finally {
      await removeBrowserIssue(project, issueId);
    }
  });
}
