import { integrationBundle } from './design-integration.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { InvestigationReports } from './factory-ui/investigation-reports.mjs';
import { git } from './factory-ui/common.mjs';
import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { factoryTutorial, timeyTutorial, tempoBundle } from './tutorial-fixtures.mjs';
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

async function legacyReports(page) {
  const screen = page.locator('body');
  const open = page.getByRole('link', { name: 'View reports' });
  const back = page.getByRole('link', { name: 'Back to Home' });
  await open.scrollIntoViewIfNeeded();
  const recording = await captureTutorial(
    'Factory',
    [
      {
        screen,
        control: open,
        instruction: 'Choose View reports on Project Home.',
        expected: 'Reports opens with Home selected.',
        async act() {
          await open.click();
          await back.waitFor();
        },
      },
      {
        screen,
        control: back,
        instruction: 'Choose Back to Home.',
        expected: 'The project cards return.',
        async act() {
          await back.click();
          await open.waitFor();
        },
      },
    ],
    undefined,
    null
  );
  for (const step of recording.steps) delete step.live;
  return recording;
}

async function capture(root, page) {
  const folder = join(root, '.issues/evidence/recordings');
  mkdirSync(folder, { recursive: true });
  const timey = { ...(await timeyTutorial(page)), issueId: child };
  const factory = await factoryTutorial(page);
  for (const recording of [timey, factory])
    writeFileSync(join(folder, 'tutorial-' + recording.surface + '.json'), JSON.stringify(recording));
  const legacy = await legacyReports(page);
  const old = save(
    root,
    { id: '20261223-old', issueNumber: 20, title: 'Previously recorded guide' },
    { walkthroughs: [legacy] }
  );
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
  return { old, parent, standalone, bug, backend, missing };
}

async function moveGuide(page, panel) {
  const handle = panel.getByRole('button', { name: 'Move tutorial' });
  const start = await handle.boundingBox();
  await page.mouse.move(start.x + 10, start.y + 10);
  await page.mouse.down();
  await page.mouse.move(start.x - 80, start.y + 80, { steps: 4 });
  await page.mouse.up();
  const end = await handle.boundingBox();
  assert.ok(Math.abs(end.y - start.y) > 60);
  await handle.press('ArrowLeft');
  assert.ok((await handle.boundingBox()).x < end.x);
}

async function today(page, panel) {
  const target = page.locator('#closure-review-today[data-guide-target]');
  await target.waitFor();
  const arrow = await page.locator('[data-guide-arrow]').boundingBox();
  const box = await target.boundingBox();
  assert.ok(Math.abs(arrow.y + arrow.height / 2 - box.y - box.height / 2) < 3);
  assert.ok(Math.abs(arrow.x + arrow.width - box.x) < 10);
  await target.press('Enter');
  await panel.getByRole('button', { name: 'Back' }).click();
  await target.waitFor();
  await panel.getByRole('button', { name: 'Next' }).click();
}

async function factoryGuides(page, previous, generated) {
  const panel = page.locator('[data-live-guide]');
  const start = (entry) => entry.locator('[data-review-guide]').click();
  await start(previous);
  await moveGuide(page, panel);
  await panel.getByText(/Return to Home/).waitFor();
  await page.locator('#project-tab-home').click();
  const target = page.locator('[data-guide-target]');
  await target.filter({ hasText: 'View reports' }).click();
  await target.filter({ hasText: 'Back to Home' }).waitFor();
  await panel.getByRole('button', { name: 'Back' }).click();
  await panel.getByText(/Return to Home/).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('projectTab'), 'reports');
  await panel.getByRole('button', { name: 'Next' }).click();
  await target.filter({ hasText: 'Back to Home' }).press('Enter');
  await panel.getByText('Review later').click();
  await page.locator('#project-tab-review').click();
  await start(generated);
  const unavailable = panel.getByText(/Reopen.*site may have changed/);
  await unavailable.waitFor();
  await page.locator('#closure-review-date').focus();
  await page.keyboard.press('Tab');
  await page.locator('#closure-review-today').click();
  await unavailable.waitFor();
  await panel.getByText('Exit tutorial').click();
  await panel.waitFor({ state: 'hidden' });
  await start(generated);
  await unavailable.waitFor();
  await moveGuide(page, panel);
  const control = panel.getByText('Skip step');
  await captureTutorial(
    'Factory',
    [
      {
        screen: panel,
        control,
        instruction: 'Choose Skip step when the control is unavailable.',
        expected: 'The guide points to Today without performing the missing action.',
        async act() {
          await control.click();
          await page.locator('#closure-review-today[data-guide-target]').waitFor();
        },
      },
    ],
    '20261227T235556230-529381538d0430a8'
  );
  await today(page, panel);
  await panel.getByText(/not performed/).waitFor();
  assert.doesNotMatch(await panel.innerText(), /Walkthrough complete|Mark reviewed/);
  await panel.getByText('Exit tutorial').click();
}

async function timeyGuide(page, root, entry) {
  const origin = 'https://tempo.example.test';
  const script = await integrationBundle(new URL(page.url()).origin, origin, 'development', 'example');
  const tempo = await tempoBundle();
  await page.context().route(origin + '/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<main></main><script>' + script + '</script><script>' + tempo + '</script>',
    })
  );
  writeFileSync(join(root, '.issues/factory-ui/project-app.json'), JSON.stringify({ url: origin }));
  await entry.locator('[data-review-guide]').click();
  const opened = page.waitForEvent('popup');
  await page.getByText('Open Timey', { exact: true }).click();
  const app = await opened;
  app.setDefaultTimeout(7500);
  const target = app.locator('[data-guide-target]');
  await target.waitFor();
  assert.equal(await target.getAttribute('aria-label'), 'Increase tempo');
  await app.reload();
  await target.waitFor();
  await target.click();
  assert.equal(await app.getByLabel('Tempo in BPM').inputValue(), '91');
  await app.close();
}

test('Daily review guides live Factory and Timey control captures, preserves child status and exposes backend observations', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(7500);
  const root = service.root;
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=home');
  const { old, parent, standalone, bug, backend, missing } = await capture(root, page);
  const report = publishReport(root);
  const row = (id) => page.locator(`[data-closure-entry="${id}"]`);
  const read = (id) => closureReviewEntry(root, id);
  const original = read(parent);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=review');
  await page.locator('#closure-review-today').click();
  await row(bug).waitFor();
  assert.equal(await row(bug).getAttribute('data-closure-parent'), parent);
  assert.equal(await page.locator('[data-review-guide]').count(), 3);
  assert.equal(await row(parent).getByRole('button').count(), 0);
  await factoryGuides(page, row(old), row(standalone));
  assert.equal(read(standalone).reviewedAt, null);
  assert.deepEqual(read(parent), original);
  await timeyGuide(page, root, row(bug));
  const dialog = page.locator('[data-live-guide]');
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
      '/?issue=' + issue.issueNumber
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
