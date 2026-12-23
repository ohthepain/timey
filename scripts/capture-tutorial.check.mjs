import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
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
const at = new Date().toISOString();
function save(root, issue, artifact, fixed_by) {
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
  const parent = save(root, { id: master, title: 'Review Factory reopening controls' }, { walkthroughs });
  const scoped = childWalkthroughs(root, parent, child, [command]);
  assert.equal(scoped.length, 1);
  const bug = save(
    root,
    { id: child, title: 'Fix tempo increment', request_type: 'bug' },
    { walkthroughs: scoped },
    master
  );
  const backend = save(
    root,
    { id: '20261223-backend', title: 'Deduplicate retries' },
    { reviewBehaviors: ['Two identical requests produced one record.'] }
  );
  const missing = save(root, { id: '20261223-no-proof', title: 'No evidence' }, {});
  return { parent, bug, backend, missing };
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
  await control.click();
  await dialog.getByText('Continue').first().waitFor();
  await before.evaluate((img) => img.decode());
  assert.notEqual(await before.getAttribute('src'), previous);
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
  const { parent, bug, backend, missing } = await capture(root, page);
  const row = (id) => page.locator(`[data-closure-entry="${id}"]`);
  const read = (id) => closureReviewEntry(root, id);
  const original = read(parent);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=review');
  await page.locator('#closure-review-today').click();
  await row(bug).waitFor();
  assert.equal(await row(bug).getAttribute('data-closure-parent'), parent);
  assert.equal(await page.locator('[data-review-guide]').count(), 4);
  await row(parent).locator('[data-review-guide]').click();
  await page.getByText('Exit tutorial', { exact: true }).click();
  assert.deepEqual(read(parent), original);
  const dialog = await exercise(page, row(parent), 'Factory');
  await dialog.locator('[data-guide-target]').click();
  await dialog.getByText('Continue').last().click();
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
  await row(backend).locator('[data-review-guide]').click();
  await dialog.getByText('Inspect saved result').click();
  await dialog.getByText('Two identical requests produced one record.').waitFor();
  await inboxScreenshot(dialog, 'backend');
  await dialog.getByText('Review later').click();
  assert.equal(read(backend).reviewedAt, null);
  await row(missing).locator('[data-review-guide]').click();
  await dialog.getByText('Inspect saved result').click();
  await dialog.getByText(/No verified outcome/).waitFor();
  await dialog.getByText('Review later').click();
  assert.equal(read(missing).reviewedAt, null);
});
