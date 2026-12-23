import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closureReviewFixtures,
  reviewFixtureEvidence,
  seedClosureReview,
  withEarlierClosureDate,
} from './flow-browser-closure-review-fixture.mjs';
import { removeBrowserIssue, submitClose } from './flow-browser-fixture.mjs';
import { confirmPermanentDelete, permanentDeleteAction } from './flow-browser-permanent-delete.mjs';
import { prepareClosureReview, retainClosureReviews } from './factory-ui/closure-review.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

const noEvidence = 'No verified behaviors were recorded for this closure.';
const comment = 'Please check whether the shortcut also resumes playback.';
const bossReason = 'The earlier contribution is already tracked in the original issue.';
const { repeat, earlier, historical, boss } = closureReviewFixtures;
const fixtureIds = Object.values(closureReviewFixtures).map(({ id }) => id);
const closurePanel = (page) => page.locator('#project-review');
const entries = (page, { id }) => closurePanel(page).locator(`[data-closure-entry][data-issue-id="${id}"]`);
const status = (entry) => entry.locator('[data-closure-status]');
const report = (entry) => entry.locator('[data-closure-report]');
const original = (entry) => entry.getByRole('link', { name: 'Open original issue' });

async function openReview(page) {
  await page.getByRole('tab', { name: 'Review', exact: true }).click();
  await page.locator('#closure-review-today').click();
}

async function checkOutstandingProof(dialog) {
  const checkbox = dialog.getByLabel('Close with outstanding child proof');
  const { gap, verticalOffset } = await checkbox.evaluate((input) => {
    const box = input.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(input.nextSibling);
    const text = range.getBoundingClientRect();
    return {
      gap: text.left - box.right,
      verticalOffset: Math.abs((text.top + text.bottom - box.top - box.bottom) / 2),
    };
  });
  assert.ok(gap > 0 && verticalOffset <= 2, `Checkbox label gap ${gap}px, vertical offset ${verticalOffset}px`);
  await checkbox.check();
}

async function closeIssue(page, poll, flows, { id, title, closeWithOutstandingProof }, previousDay = false) {
  await page.goto('/?issue=' + id);
  await page.locator('#issue-title').filter({ hasText: title }).waitFor();
  if (id === boss.id) {
    const delivery = page.locator('#issue-pr-menu');
    await delivery.locator('summary').click();
    const deliveryLink = delivery.getByRole('link', { name: 'Open', exact: true });
    await deliveryLink.click({ trial: true, timeout: 3000 });
    assert.equal(await deliveryLink.getAttribute('href'), 'https://github.com/test/fixture/pull/2');
    const label = page.getByText('Issue #9001 PR #1', { exact: true });
    const menu = page.locator('.issue-pr-menu').filter({ has: label });
    await label.click();
    const open = menu.getByRole('link', { name: 'Open', exact: true });
    await open.click({ trial: true, timeout: 3000 });
    assert.equal(await open.getAttribute('href'), 'https://github.com/test/fixture/pull/1');
    assert.equal(
      await menu.getByRole('link', { name: 'View files' }).getAttribute('href'),
      'https://github.com/test/fixture/pull/1/files'
    );
  }
  await page.locator('#close-with-reason').click();
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  await dialog.getByLabel('Reason', { exact: true }).selectOption('duplicate');
  if (closeWithOutstandingProof) {
    await checkOutstandingProof(dialog);
    const reason = dialog.getByLabel('Reason for closing with outstanding proof (required)');
    const close = dialog.getByRole('button', { name: 'Close issue', exact: true });
    assert.equal(await close.isDisabled(), true);
    await reason.fill('   ');
    assert.equal(await close.isDisabled(), true);
    await reason.fill(bossReason);
    assert.equal(await close.isEnabled(), true);
  }
  if (previousDay) await withEarlierClosureDate(() => submitClose(dialog));
  else await submitClose(dialog);
  assert.equal(flows.selected(id).closed, true);
  return poll(() => !flows.closureBusy(id), Boolean, title + ' did not finish closure.');
}

async function readOriginal(page, entry, issue) {
  await original(entry).click();
  await page.waitForURL((url) => url.searchParams.get('issue') === issue.id);
  await page.locator('#issue-title').filter({ hasText: issue.title }).waitFor();
}

async function firstReview(page) {
  const entry = entries(page, repeat);
  await entry.waitFor();
  assert.equal(await entry.count(), 1);
  assert.equal(await report(entry).count(), 1);
  const text = await report(entry).innerText();
  assert.ok(text.includes(reviewFixtureEvidence.passed), text);
  for (const kind of ['failed', 'judgment']) assert.ok(!text.includes(reviewFixtureEvidence[kind]), text);
  assert.equal(await status(entry).innerText(), 'Unreviewed');
  await entry.getByRole('button', { name: 'Mark reviewed' }).click();
  await entry.getByText('Reviewed', { exact: true }).waitFor();
  await page.reload();
  await page.locator('#closure-review-today').click();
  await entry.getByText('Reviewed', { exact: true }).waitFor();
  await readOriginal(page, entry, repeat);
  await page.locator('#closed-issue-indicator').waitFor();
  await openReview(page);
  return text;
}

async function reopenAndConfirmComment(page) {
  const entry = entries(page, repeat);
  await entry.locator('[data-review-guide]').click();
  const dialog = page.locator('dialog.design-tutorial');
  await dialog.getByText('Inspect saved result').click();
  await dialog.getByText(reviewFixtureEvidence.passed).waitFor();
  await dialog.getByText('Reopen with feedback').click();
  await dialog.getByLabel('Feedback').fill(comment);
  await dialog.getByRole('button', { name: 'Reopen issue' }).click();
  await closurePanel(page).getByText('Issue reopened.', { exact: true }).waitFor();
  await entry.getByText('Reopen', { exact: true }).waitFor({ state: 'detached' });
  const response = await page.request.get('/api/issue-report?issue=' + repeat.id);
  assert.equal(response.status(), 200);
  assert.ok((await response.json()).content.includes(comment));
}

async function archiveAndDelete(page, issue) {
  await page.getByRole('tab', { name: 'Issues', exact: true }).click();
  const frame = page.frameLocator('#project-issues iframe');
  const row = frame.locator(`[data-select-issue="${issue.id}"]`);
  await frame.getByRole('button', { name: 'Closed', exact: true }).click();
  await row.check();
  const [archive] = await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/api/issue-storage-move'),
      { timeout: 60_000 }
    ),
    frame.getByRole('button', { name: 'Archive selected', exact: true }).click(),
  ]);
  assert.ok(archive.ok(), await archive.text());
  await frame.getByText('Issue archived.', { exact: true }).waitFor();
  await row.waitFor({ state: 'detached' });
  await frame.getByRole('button', { name: 'Archived', exact: true }).click();
  await row.check();
  await frame.getByRole('button', { name: 'Delete selected', exact: true }).click();
  const deletion = frame.getByRole('dialog', { name: 'Permanently delete selected issues' });
  await confirmPermanentDelete(page, deletion);
  const action = await permanentDeleteAction(page, issue.title, 'completed');
  await action.card.getByText('Deleted 1 issue.', { exact: true }).waitFor();
  await action.close();
  await row.waitFor({ state: 'detached' });
}

async function reviewObservations(page) {
  return closurePanel(page)
    .locator('[data-closure-day]')
    .evaluateAll((days, fixtureIds) => {
      return days
        .map((day) => ({
          date: day.dataset.closureDay,
          entries: [...day.querySelectorAll('[data-closure-entry]')]
            .filter((entry) => fixtureIds.includes(entry.dataset.issueId))
            .map((entry) => ({
              id: entry.dataset.closureEntry,
              issue: entry.dataset.issueId,
              status: entry.querySelector('[data-closure-status]').textContent.trim(),
              report: entry.querySelector('[data-closure-report]').innerText,
              originalLink: entry.querySelector('[data-closure-original]')?.getAttribute('href') ?? null,
              reopenAvailable: Boolean(entry.querySelector('[data-closure-reopen]')),
            })),
        }))
        .filter(({ entries }) => entries.length > 0);
    }, fixtureIds);
}

async function checkGroupedReview(page, root, date, screenshot) {
  const at = date + 'T10:00:00.000Z';
  const save = (issue, closure) => {
    prepareClosureReview(root, issue, closure);
    retainClosureReviews(root, { ...issue, closure });
    return closure.review_id;
  };
  const master = save(repeat, { reason: 'duplicate', at });
  const child = save(earlier, { reason: 'duplicate', at, closed_by: repeat.id });
  const later = save(repeat, { reason: 'duplicate', at: date + 'T11:00:00.000Z' });
  await page.locator('#closure-review-date').fill(date);
  const nested = page.locator(`[data-closure-parent="${master}"]`);
  await nested.waitFor();
  const rows = closurePanel(page).locator('[data-closure-entry]');
  assert.deepEqual(await rows.evaluateAll((nodes) => nodes.map((node) => node.dataset.closureEntry)), [
    later,
    master,
    child,
  ]);
  assert.ok((await nested.boundingBox()).x > (await rows.nth(1).boundingBox()).x);
  await nested.getByRole('button', { name: 'Mark reviewed' }).click();
  await nested.getByText('Reviewed', { exact: true }).waitFor();
  assert.equal(await status(rows.nth(1)).innerText(), 'Unreviewed');
  await screenshot('closure-review-group');
  return [master, child, later];
}

async function exerciseReview({ page, service, output, candidate, runner, command, poll, screenshot }) {
  const { flows } = service;
  await page.goto('/');
  await page.getByRole('link', { name: 'Daily closure review' }).click();
  const calendar = page.locator('#closure-review-date');
  const date = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
  await page.locator(`[data-closure-day="${date(1)}"]`).waitFor();
  assert.equal(await calendar.inputValue(), date(1));
  const initial = await page.request.get('/api/closure-review');
  assert.equal(initial.status(), 200);
  assert.ok(
    (await initial.json()).days.every(({ entries }) => entries.every(({ issueId }) => !fixtureIds.includes(issueId)))
  );

  await closeIssue(page, poll, flows, earlier, true);
  await closeIssue(page, poll, flows, repeat);
  await openReview(page);
  const firstReport = await firstReview(page);
  await reopenAndConfirmComment(page);
  await closeIssue(page, poll, flows, repeat);
  await closeIssue(page, poll, flows, boss);
  const { groupProof } = flows.read(flows.selected(boss.id)).closing;
  assert.deepEqual(groupProof.proofDecision, { resolution: 'duplicate', reason: bossReason });
  assert.equal(groupProof.children[0].id, earlier.id);
  assert.equal(groupProof.children[0].requirements[0].status, 'unresolved');
  await openReview(page);
  await entries(page, repeat).nth(1).waitFor();
  assert.equal(await entries(page, historical).count(), 0);
  assert.equal(await entries(page, boss).count(), 0);
  const current = await reviewObservations(page);
  assert.deepEqual(
    current.map((day) => day.date),
    [date(0)]
  );
  await closurePanel(page)
    .getByText(/Today so far/)
    .waitFor();
  const groupIds = await checkGroupedReview(page, service.root, date(2), screenshot);
  await calendar.fill(date(5));
  await closurePanel(page).getByText('No closures for this day.').waitFor();
  assert.equal(await closurePanel(page).locator('[data-closure-entry]').count(), 0);
  await calendar.fill(date(1));
  await entries(page, earlier).waitFor();
  assert.equal(await entries(page, repeat).count(), 0);
  const grouped = [...current, ...(await reviewObservations(page))];
  await page.locator('#closure-review-today').click();
  await entries(page, repeat).nth(1).waitFor();
  assert.equal(grouped.length, 2);
  assert.ok(grouped[0].date > grouped[1].date);
  assert.deepEqual(
    grouped.map(({ entries }) => entries.map(({ issue }) => issue)),
    [[repeat.id, repeat.id], [earlier.id]]
  );
  const [second, first] = grouped[0].entries;
  assert.notEqual(first.id, second.id);
  assert.equal(first.status, 'Reviewed');
  assert.equal(second.status, 'Unreviewed');
  assert.equal(first.report, firstReport);
  assert.ok(second.report.includes(noEvidence));
  await screenshot('closure-review');

  await archiveAndDelete(page, repeat);
  await openReview(page);
  const retainedEntries = entries(page, repeat);
  await retainedEntries.nth(1).waitFor();
  await original(retainedEntries).first().waitFor({ state: 'detached' });
  const retained = (await reviewObservations(page))[0].entries;
  assert.deepEqual(
    retained,
    [second, first].map((entry) => ({ ...entry, originalLink: null, reopenAvailable: false }))
  );
  await screenshot('closure-review-after-deletion');
  writeFileSync(
    join(output, 'closure-review.json'),
    JSON.stringify(
      {
        candidate,
        sourceCommit: candidate.revision,
        sourceTree: candidate.tree,
        sourceClean: candidate.clean,
        sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
        command,
        fixture:
          'Factory in a disposable local project, with saved verification observations and one closure date set to yesterday.',
        historicalExcluded: historical.id,
        bossExcluded: boss.id,
        bossProofDecision: groupProof.proofDecision,
        reopenedWithComment: comment,
        grouped,
        retainedAfterArchiveAndDeletion: retained,
      },
      null,
      2
    ) + '\n'
  );
  return groupIds.concat(grouped.flatMap(({ entries }) => entries.map(({ id }) => id)));
}

async function clearReviewFixture(project, closureIds) {
  for (const { id } of [historical, earlier, boss]) await removeBrowserIssue(project, id);
  for (const id of closureIds) rmSync(join(project, '.issues/closure-review', id + '.json'));
}

export async function closureReviewBrowserChecks(options) {
  const { service, project, page } = options;
  await withBrowserScenarioFixture(options, async () => {
    await seedClosureReview(options);
    service.flows.deliveryOptions.provider.inspect = async () => null;
    service.flows.executor = {
      async run() {
        return { summary: 'Finished fixture cleanup.' };
      },
      close() {},
    };
    const closureIds = await exerciseReview(options);
    await page.goto('about:blank', { waitUntil: 'commit' });
    await clearReviewFixture(project, closureIds);
  });
}
