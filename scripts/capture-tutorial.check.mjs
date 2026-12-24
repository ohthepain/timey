import { captureTutorial } from './capture-tutorial.mjs';
import { InvestigationReports } from './factory-ui/investigation-reports.mjs';
import { git } from './factory-ui/common.mjs';
import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { factoryTutorial, timeyTutorial } from './tutorial-fixtures.mjs';
import { focusedTestFiles } from './factory-ui/flow-focused-evidence.mjs';
import { readProofAttachment } from './factory-ui/delivery-proof-revisions.mjs';
import { verifiedWalkthroughs } from './factory-ui/review-walkthrough.mjs';
import {
  childWalkthroughs,
  prepareClosureReview,
  retainClosureReviews,
  closureReviewEntry,
} from './factory-ui/closure-review.mjs';

const command = ['node', '--test', 'scripts/capture-tutorial.check.mjs'];
const child = '20261223-tempo';
const master = '20261223-factory';

function save(root, issue, artifact, fixed_by, at = new Date().toISOString()) {
  const closure = { at, reason: fixed_by ? 'fixed-by' : 'fixed', fixed_by };
  prepareClosureReview(root, issue, closure, artifact);
  retainClosureReviews(root, { ...issue, closure });
  return closure.review_id;
}

async function capture(root, page) {
  const folder = join(root, '.issues/evidence/recordings');
  mkdirSync(folder, { recursive: true });
  const timey = { ...(await timeyTutorial(page)), issueId: child };
  const factory = await factoryTutorial(page);
  for (const recording of [timey, factory])
    writeFileSync(join(folder, 'tutorial-' + recording.surface + '.json'), JSON.stringify(recording));
  const replay = { files: focusedTestFiles(folder) };
  const proof = { status: 'passed', checks: [{ status: 'passed', command, replay }] };
  const read = (file) => readProofAttachment(root, file);
  const walkthroughs = verifiedWalkthroughs(read, proof);
  assert.equal(walkthroughs.length, 2);
  assert.deepEqual(verifiedWalkthroughs(read, { ...proof, status: 'outstanding' }), []);
  assert.deepEqual(
    verifiedWalkthroughs(() => ({ status: 'digest-mismatch' }), proof),
    []
  );
  const at = new Date().toISOString();
  const parent = save(
    root,
    { id: master, issueNumber: 21, title: 'Group improvements' },
    { walkthroughs },
    undefined,
    at
  );
  const standalone = save(
    root,
    { id: '20261223-reopen', issueNumber: 22, title: 'Review Factory reopening controls' },
    { walkthroughs: walkthroughs.filter((item) => item.surface === 'Factory') }
  );
  const scoped = childWalkthroughs(root, parent, child, [command]);
  assert.equal(scoped.length, 1);
  const bug = save(
    root,
    { id: child, issueNumber: 23, title: 'Fix tempo increment', request_type: 'bug' },
    { walkthroughs: scoped },
    master,
    at
  );
  const backend = save(
    root,
    { id: '20261223-backend', issueNumber: 24, title: 'Deduplicate retries' },
    { reviewBehaviors: ['Two identical requests produced one record.'] }
  );
  const missing = save(root, { id: '20261223-no-proof', issueNumber: 25, title: 'No evidence' }, {});
  return { parent, standalone, bug, backend, missing };
}

async function exercise(page, entry, surface) {
  await entry.locator('[data-review-guide]').click();
  const dialog = page.locator('dialog.design-tutorial');
  await dialog.getByText(surface + ' · Recorded practice').waitFor();
  const control = dialog.locator('[data-guide-target]');
  const before = dialog.locator('img:visible');
  await before.evaluate((img) => img.decode());
  await inboxScreenshot(dialog, surface + '-practice');
  const previous = await before.getAttribute('src');
  assert.equal(await control.evaluate((node) => getComputedStyle(node).outlineStyle), 'solid');
  async function act() {
    await control.click();
    await dialog.getByText('Continue').first().waitFor();
    await before.evaluate((img) => img.decode());
    assert.notEqual(await before.getAttribute('src'), previous);
  }
  if (surface === 'Timey')
    await captureTutorial(
      'Factory',
      [
        {
          control,
          screen: dialog,
          instruction: 'Try the highlighted tempo control in the Daily recording.',
          expected: 'The saved result shows 91 BPM and Continue appears.',
          act,
        },
      ],
      '20261224T143256957-b51e9ab63c560dd9'
    );
  else await act();
  await inboxScreenshot(dialog, surface + '-result');
  assert.match(await dialog.innerText(), /Expected/);
  await control.click();
  return dialog;
}

test('Daily review replays verified Factory and Timey control captures, preserves child status and exposes backend observations', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const root = service.root;
  const { parent, standalone, bug, backend, missing } = await capture(root, page);
  const report = publishReport(root);
  const row = (id) => page.locator(`[data-closure-entry="${id}"]`);
  const read = (id) => closureReviewEntry(root, id);
  const original = read(parent);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=review');
  await page.locator('#closure-review-today').click();
  await row(bug).waitFor();
  assert.equal(await row(bug).getAttribute('data-closure-parent'), parent);
  assert.equal(await page.locator('[data-review-guide]').count(), 2);
  assert.equal(await row(parent).getByRole('button').count(), 0);
  await row(standalone).locator('[data-review-guide]').click();
  await page.getByText('Exit tutorial', { exact: true }).click();
  assert.deepEqual(read(parent), original);
  const dialog = await exercise(page, row(standalone), 'Factory');
  await dialog.getByText('Review later').click();
  assert.deepEqual(read(parent), original);
  await exercise(page, row(bug), 'Timey');
  await dialog.getByText('Walkthrough complete').waitFor();
  assert.equal(read(bug).reviewedAt, null);
  assert.equal(await dialog.getByText('Reopen with feedback').count(), 0);
  await dialog.getByText('Mark reviewed').click();
  await row(bug).getByText('Reviewed', { exact: true }).waitFor();
  await page.reload();
  await page.locator('#closure-review-today').click();
  await row(bug).getByText('Reviewed', { exact: true }).waitFor();
  assert.ok(read(bug).reviewedAt);
  assert.deepEqual(read(parent), original);
  await row(backend).getByText('Two identical requests produced one record.').waitFor();
  await inboxScreenshot(row(backend), 'backend');
  assert.equal(read(backend).reviewedAt, null);
  await row(missing)
    .getByText(/No verified behaviors/)
    .waitFor();
  assert.equal(read(missing).reviewedAt, null);
  await row(report).getByRole('link', { name: 'Open investigation report' }).click();
  await page.locator('.report-content').getByText('The retry was safe.').waitFor();
});

function publishReport(root) {
  const issue = {
    id: '20261223-investigate',
    title: 'Investigate retry behavior',
    issueNumber: 26,
    request_type: 'investigation',
  };
  const report = join(root, '.issues', 'retry.md');
  writeFileSync(report, '# Findings\n\nThe retry was safe.');
  new InvestigationReports(root).publish({
    source: {
      issueId: issue.id,
      blockId: 'investigate',
      attemptId: 'retry',
      revision: git(root, 'rev-parse', 'HEAD'),
      evidence: [],
    },
    attemptId: 'publish',
    publicationId: 'retry',
    workspace: root,
    title: issue.title,
    report,
  });
  return save(root, issue, {});
}

test('Daily counts only individual reviews across two closure dates', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const issues = [];
  for (const name of ['group', 'retry', 'storage', 'standalone']) {
    const issue = await savedIssue(service, name);
    issues.push({ ...issue, issueNumber: service.flows.selected(issue.id).issueNumber });
  }
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=review');
  for (const historical of [true, false]) {
    const at = new Date(Date.now() - (historical ? 172800000 : 0)).toISOString();
    const evidence = { reviewBehaviors: ['A second attempt reused the saved response.'] };
    const [group, first, last, single] = issues;
    const parent = save(service.root, group, historical ? evidence : {}, undefined, at);
    const firstId = save(service.root, first, evidence, group.id, at);
    const lastId = save(service.root, last, {}, group.id, at);
    const other = save(service.root, single, {}, undefined, at);
    const saved = closureReviewEntry(service.root, parent);
    const rows = [parent, firstId, lastId, other].map((id) => page.locator(`[data-closure-entry="${id}"]`));
    await page.locator('#closure-review-date').fill(at.slice(0, 10));
    await rows[0].waitFor();
    await verifyHeadings(issues, rows, parent);
    await finishChildren(page, rows, historical);
    await page.reload();
    await page.locator('#closure-review-date').fill(at.slice(0, 10));
    await rows[2].getByText('Reviewed', { exact: true }).waitFor();
    await rows[3].getByText('Unreviewed', { exact: true }).waitFor();
    assert.equal(await page.locator('[data-closure-count]').innerText(), '1 outstanding');
    assert.deepEqual(closureReviewEntry(service.root, parent), saved);
  }
});

async function verifyHeadings(issues, rows, parent) {
  for (const [i, row] of rows.entries()) {
    const issue = issues[i];
    assert.ok(issue.issueNumber);
    assert.equal(await row.getByRole('heading').first().innerText(), '#' + issue.issueNumber + ' ' + issue.title);
    assert.equal(
      await row.getByRole('link', { name: 'Open original issue' }).getAttribute('href'),
      '/?issue=' + issue.id
    );
  }
  assert.equal(await rows[0].locator('[data-closure-status], button, [data-closure-report]').count(), 0);
  for (const childRow of rows.slice(1, 3)) {
    assert.equal(await childRow.getAttribute('data-closure-parent'), parent);
    assert.ok((await childRow.boundingBox()).y > (await rows[0].boundingBox()).y);
  }
  await rows[1].getByText('A second attempt reused the saved response.').waitFor();
  await rows[2].getByText(/No verified behaviors/).waitFor();
}

async function finishChildren(page, rows, historical) {
  const count = page.locator('[data-closure-count]');
  assert.equal(await count.innerText(), '3 outstanding');
  await rows[1].getByRole('button', { name: 'Mark reviewed' }).click();
  await rows[1].getByText('Reviewed', { exact: true }).waitFor();
  assert.equal(await count.innerText(), '2 outstanding');
  const control = rows[2].getByRole('button', { name: 'Mark reviewed' });
  async function act() {
    await control.click();
    await rows[2].getByText('Reviewed', { exact: true }).waitFor();
    assert.equal(await count.innerText(), '1 outstanding');
  }
  if (historical) return act();
  await captureTutorial(
    'Factory',
    [
      {
        control,
        screen: page.locator('[data-closure-day]'),
        instruction: 'Mark the last unreviewed child in the numbered group as reviewed.',
        expected: 'Only the standalone issue remains outstanding. The group needs no separate review.',
        act,
      },
    ],
    '20261224T143504509-51faf39a00948748'
  );
}
