import assert from 'node:assert/strict';
import test from 'node:test';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

test('autoplay alone does not display a running issue before admission', async (t) => {
  const app = await flowChromeFixture(t);
  const issue = await savedIssue(app.service, 'before-admission');
  app.service.flows.autoplay.set(issue.id, { mode: 'playing' });
  const { page, errors } = await issuePage(app, issue);
  await page.getByRole('button', { name: 'Pause issue', exact: true }).waitFor();
  assert.equal(await page.locator('[data-queue-issue="' + issue.id + '"]').count(), 0);
  assert.equal(await page.locator('#playback-status .active-spinner').count(), 0);
  assert.deepEqual(errors, []);
});

test('Queue and the open issue update together when ownership needs review', async (t) => {
  const app = await flowChromeFixture(t);
  const issue = await savedIssue(app.service, 'handoff');
  const { flows } = app.service;
  const playback = { mode: 'playing' };
  flows.autoplay.set(issue.id, playback);
  flows.pendingRoutes.set(issue.id, { playback, starting: true, reason: 'Waiting for admission after Work.' });
  const { page, errors } = await issuePage(app, issue);
  const tile = page.locator('[data-queue-issue="' + issue.id + '"]');
  const status = page.locator('#playback-status');
  await tile.locator('[data-activity="waiting"]').waitFor();
  await status.filter({ hasText: 'Waiting for admission after Work.' }).waitFor();
  assert.equal(await status.locator('.active-spinner').count(), 0);
  flows.pause(issue.id, 'Review the existing issue claim before resuming the route.');
  await tile.waitFor({ state: 'detached' });
  await page
    .getByText('Review the existing issue claim before resuming the route.', { exact: false })
    .first()
    .waitFor();
  assert.deepEqual(errors, []);
});
