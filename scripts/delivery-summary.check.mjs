import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './factory-ui/common.mjs';
import { deliveryFeatureProof } from './factory-ui/flow-repair-evidence.mjs';
import { createRequire } from 'node:module';
import { captureTutorial } from './capture-tutorial.mjs';
import { recordDeliveryVerification } from './factory-ui/flow-merge.mjs';
import { fixtureProject, startFactory } from './fixer-fixture.mjs';

const issue = { id: '20270101-example', number: 49, title: 'Review a delivery check', block: 'merge' };
const command = ['node', '--test', 'scripts/shared-publish-pause.check.mjs'];
const missing = ['node', '--test', 'scripts/verify-ci-timing.check.mjs'];
const candidate = {
  commit: '8cccf9a28fa73f8efed730c83fa7554712bf2a6d',
  tree: '7163affe20aa11f2f136b58d3d42678e5dccd6ae',
};
const delivered = { ...candidate, commit: '9739958735f18e691f8202b2911866c6e4a2d023' };

function replay(root, exit) {
  const path = join(root, exit ? 'focused-1.log' : 'passed.log');
  writeFileSync(path, exit ? 'Two assertion failures in shared Publish checks' : 'Passed');
  return {
    command,
    candidate: { head: candidate.commit, tree: candidate.tree },
    exit,
    log: { path, sha256: digest(readFileSync(path)) },
  };
}

function proof(root, focusedReplays, focusedTests = [command]) {
  return deliveryFeatureProof(root, {
    candidate,
    delivered,
    focusedReplays,
    workProof: { attempts: [{ focusedTests }] },
  });
}

test('PR #668 distinguishes a failed replay from missing and passing delivered checks', (t) => {
  const { root } = fixtureProject(t, [issue]);
  const pass = replay(root, 0);
  const failure = replay(root, 1);
  const earlier = { ...pass, candidate: { head: 'earlier', tree: 'old' } };
  const failed = proof(root, [earlier, failure]).current;
  assert.equal(failed.checks[0].status, 'failed');
  assert.match(failed.reason, /failed.*shared-publish-pause/i);
  assert.doesNotMatch(failed.reason, /missing|no retained|pending/i);
  const absent = proof(root, [earlier]).current;
  assert.equal(absent.checks[0].status, 'missing');
  assert.match(absent.reason, /missing.*shared-publish-pause/i);
  const mixed = proof(root, [pass, failure], [command, missing]).current;
  assert.deepEqual(
    mixed.checks.map((check) => check.status),
    ['failed', 'missing']
  );
  assert.match(mixed.reason, /failed.*shared-publish-pause.*missing.*verify-ci-timing/i);
  assert.match(merge({ current: absent }).summary, /pending.*missing.*shared-publish-pause/i);
  assert.match(merge({ current: mixed }).summary, /failed.*shared-publish-pause.*missing.*verify-ci-timing/i);
  const passed = proof(root, [failure, pass]);
  assert.equal(passed.current.status, 'passed');
  assert.match(merge(passed).summary, /replay passed/i);
});

function merge(featureProof) {
  const outcome = { summary: 'Merged PR #668.', result: {} };
  recordDeliveryVerification(outcome, featureProof);
  return outcome;
}

async function openClose(page, featureProof) {
  await page.evaluate(
    async ({ issueId, featureProof }) => {
      const ui = window.createIssueClosureDialog({
        dialog: document.querySelector('#issue-closure-dialog'),
        panel: document.querySelector('#issue-closure-fields'),
        approve: document.querySelector('#confirm-issue-closure'),
        error: document.querySelector('#issue-closure-error'),
      });
      await ui.open(() => ({
        issueId,
        closureReasons: [{ id: 'fixed', label: 'Fixed', description: 'Verified fix' }],
        acceptance: { state: 'blocked', label: 'Verification required' },
        groupProof: { children: [], featureProof },
      }));
    },
    { issueId: issue.id, featureProof }
  );
}

function logStep(page, control, where, log) {
  return {
    screen: page.locator('body'),
    control,
    instruction: 'In ' + where + ', open the log for the failed Publish check.',
    expected: 'The retained log opens in a new tab and shows the assertion failures.',
    async act() {
      const [tab] = await Promise.all([page.waitForEvent('popup'), control.click()]);
      const params = new URL(tab.url()).searchParams;
      assert.equal(params.get('sha256'), log.sha256);
      assert.equal(params.get('issue'), issue.id);
      assert.equal(params.get('path'), log.path);
      assert.match(await tab.locator('body').innerText(), /Two assertion failures/);
      await tab.close();
    },
  };
}

test('Merge and Close link the failed PR #668 command to its retained log', async (t) => {
  const { fixture, browser } = await browserFixture(t);
  const { root } = fixture;
  const failure = replay(root, 1);
  const featureProof = proof(root, [failure]);
  const outcome = merge(featureProof);
  assert.match(outcome.summary, /failed.*shared-publish-pause/i);
  assert.doesNotMatch(outcome.summary, /pending|missing/i);
  const page = await showMerge(browser, fixture, outcome);
  const link = page.getByRole('link', { name: 'View failure log for ' + command.join(' ') });
  await link.scrollIntoViewIfNeeded();
  const mergeStep = logStep(page, link, 'Merge', failure.log);
  const owner = '20270101T025930940-56cfe14afac54cd1';
  const mergeCapture = await captureTutorial('Factory', [mergeStep], owner);
  await openClose(page, featureProof);
  const panel = page.locator('#issue-closure-fields');
  const row = panel.getByRole('listitem').filter({ hasText: command.join(' ') });
  const closeStep = logStep(page, row.getByRole('link', { name: 'View log' }), 'Close', failure.log);
  const closeCapture = await captureTutorial('Factory', [closeStep], owner);
  assert.match(await row.innerText(), /Failed/);
  assert.doesNotMatch(await panel.innerText(), /pending|missing/i);
  const fixed = panel.locator('option[value="fixed"]');
  assert.equal(
    await fixed.evaluate((option) => option.disabled),
    true,
    await fixed.evaluate((option) => option.outerHTML)
  );
  assert.equal(await page.locator('#confirm-issue-closure').isDisabled(), true);
  const close = await panel.innerText();
  await checkCloseVariants(page, root, failure);
  const check = ['node', '--test', 'scripts/delivery-summary.check.mjs'];
  writeFileSync(
    '.issues/evidence/delivery-summary.json',
    JSON.stringify({
      summary: outcome.summary,
      close,
      walkthroughs: [mergeCapture, closeCapture].map((recording) => ({ ...recording, command: check })),
    })
  );
});

async function checkCloseVariants(page, root, failure) {
  const panel = page.locator('#issue-closure-fields');
  await openClose(page, proof(root, []));
  assert.match(await panel.innerText(), /pending.*missing replay/i);
  assert.equal(await panel.getByRole('link').count(), 0);
  await openClose(page, proof(root, [failure], [command, missing]));
  assert.match(
    await panel.innerText(),
    /Failed · node --test scripts.shared-publish-pause.*Missing · node --test scripts.verify-ci-timing/s
  );
  assert.equal(await panel.getByRole('link').count(), 1);
  await openClose(page, proof(root, [replay(root, 0)]));
  assert.match(await panel.innerText(), /Feature replay passed/);
  assert.equal(await panel.getByRole('link').count(), 0);
}

async function browserFixture(t) {
  const require = createRequire(import.meta.url);
  const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  return { browser, fixture: fixtureProject(t, [issue]) };
}

async function showMerge(browser, fixture, outcome) {
  const { service, url } = await startFactory(fixture);
  const { flows } = service;
  const flow = flows.read(flows.selected(issue.id));
  const block = flow.blocks.find((b) => b.kind === 'merge');
  block.attempts.push({
    ...outcome,
    id: 'merge-example',
    status: 'completed',
    startedAt: '2027-01-01T02:40:00Z',
    endedAt: '2027-01-01T02:44:00Z',
  });
  await flows.store.save(flow, flow.revision);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto(url + '/?issue=' + issue.id);
  await page.locator('#graph [data-block="' + block.id + '"]').click();
  return page;
}

function bossProof(root, focusedReplays, file) {
  const attempt = { focusedTests: [command], head: delivered.commit, tree: delivered.tree, file };
  const workProof = { focusedScopeRecorded: true, attempts: [attempt] };
  return deliveryFeatureProof(root, { candidate, delivered, workProof }, [], {
    checkout: root,
    receipt: { focusedReplays },
  });
}

for (const order of ['pass then failure', 'failure then pass', 'Work then failure']) {
  test('Boss Merge and Close use the last verified replay for ' + order, async (t) => {
    const { fixture, browser } = await browserFixture(t);
    const { root } = fixture;
    const identity = { head: delivered.commit, tree: delivered.tree };
    const pass = { ...replay(root, 0), candidate: identity };
    const failure = { ...replay(root, 1), candidate: identity };
    const other = { ...pass, candidate: { ...identity, tree: 'unrelated' } };
    const work = order === 'Work then failure';
    const passed = order === 'failure then pass';
    const results = passed ? [failure, pass] : [pass, failure];
    const file = work ? pass.log : undefined;
    if (work) assert.equal(bossProof(root, [], file).current.status, 'passed');
    const proof = bossProof(root, [...(work ? [failure] : results), other, { ...other, exit: 1 }], file);
    const outcome = merge(proof);
    if (passed) assert.match(outcome.summary, /replay passed/i);
    else assert.deepEqual(outcome.result.deliveryVerification?.failures, [{ command, log: failure.log }]);
    const page = await showMerge(browser, fixture, outcome);
    await checkBossSummary(page, proof, outcome, passed, failure.log, work);
  });
}

async function checkBossSummary(page, proof, outcome, passed, log, work) {
  const link = page.getByRole('link', { name: 'View failure log for ' + command.join(' ') });
  const panel = page.locator('#issue-closure-fields');
  const closeLink = panel.getByRole('link', { name: 'View log' });
  if (passed) {
    await page
      .getByText(/Feature replay passed/i)
      .first()
      .waitFor();
    assert.equal(await link.count(), 0);
    await openClose(page, proof);
    assert.match(await panel.innerText(), /Feature replay passed/);
    assert.equal(await closeLink.count(), 0);
    return;
  }
  assert.match(outcome.summary, /failed.*shared-publish-pause/i);
  await link.scrollIntoViewIfNeeded();
  const owner = '20270101T063230519-721e347b66dd319f';
  const mergeStep = logStep(page, link, 'Merge', log);
  const recordings = [];
  if (work) await mergeStep.act();
  else recordings.push(await captureTutorial('Factory', [mergeStep], owner));
  await openClose(page, proof);
  assert.match(await panel.innerText(), /Failed · node --test scripts.shared-publish-pause/);
  const closeStep = logStep(page, closeLink, 'Close', log);
  if (work) return closeStep.act();
  recordings.push(await captureTutorial('Factory', [closeStep], owner));
  const check = ['node', '--test', 'scripts/delivery-summary.check.mjs'];
  writeFileSync(
    '.issues/evidence/boss-summary.json',
    JSON.stringify({
      summary: outcome.summary,
      close: await panel.innerText(),
      walkthroughs: recordings.map((recording) => ({ ...recording, command: check })),
    })
  );
}
