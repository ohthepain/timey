import { captureTutorial } from './capture-tutorial.mjs';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closureReviewEntry, prepareClosureReview, retainClosureReviews } from './factory-ui/closure-review.mjs';
import { deliveryBehaviors, designBehavior } from './factory-ui/tutorials.mjs';

const { steps } = designBehavior;
const button = (root, name) => root.getByRole('button', { name, exact: true });
const target = (entry, index) => entry.locator(steps[index].target + '[data-guide-target]');
const issue = { id: '20261222-tutorial', issueNumber: 9002, title: 'Improve the practice page layout' };

function deliveredClosure(project) {
  const closure = { reason: 'fixed', at: new Date().toISOString() };
  const artifact = deliveryBehaviors({ scenarios: [{ passed: true, name: designBehavior.name }] });
  prepareClosureReview(project, issue, closure, artifact);
  retainClosureReviews(project, { ...issue, closure });
  return closure.review_id;
}

async function begin({ entry, panel, page, output }) {
  await button(entry, 'Verify this').click();
  await target(entry, 0).waitFor();
  await button(panel, 'Exit tutorial').click();
  await panel.waitFor({ state: 'hidden' });
  assert.doesNotMatch(await entry.innerText(), /Walkthrough complete/);
  const control = button(entry, 'Show me');
  await control.scrollIntoViewIfNeeded();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Choose Show me on the design comment guide.',
        expected: 'The floating guide points to Design mode on the closure.',
        async act() {
          await control.click();
          await target(entry, 0).waitFor();
          await page.locator('[data-guide-arrow]').waitFor();
          assert.ok(await panel.isVisible());
        },
      },
    ],
    '20261227T235556230-529381538d0430a8',
    process.env.TIMEY_FOCUSED_TEST_OUTPUT ?? output
  );
}

async function retrySave({ entry, page, read, screenshot }) {
  const path = '**/api/closure-review';
  const unconfirmed = (route) => (route.request().method() === 'POST' ? route.fulfill({ json: {} }) : route.continue());
  await page.route(path, unconfirmed);
  try {
    await target(entry, 3).click();
    await entry.getByText(/Could not confirm/).waitFor();
    assert.ok(await target(entry, 3).isEnabled());
    assert.equal(read().designComments, undefined);
    await screenshot('design-save-failed');
  } finally {
    await page.unroute(path, unconfirmed);
  }
}

async function comment(ctx, text, retry = false) {
  const { entry, panel } = ctx;
  await target(entry, 0).click();
  await target(entry, 1).press('Enter');
  await target(entry, 2).fill('   ');
  await target(entry, 2).fill(text);
  if (retry) await retrySave(ctx);
  await target(entry, 3).click();
  await panel.getByText(/Walkthrough complete/).waitFor();
  await entry.locator('[data-design-saved]').filter({ hasText: text }).waitFor();
}

async function detour({ entry, panel, page, read, screenshot }) {
  const saved = read();
  assert.deepEqual(saved.designComments, [{ target: saved.id, text: 'Move the title up.' }]);
  assert.equal(saved.reviewedAt, null);
  for (let i = 0; i < steps.length; i++) await button(panel, 'Back').click();
  await target(entry, 0).click();
  await target(entry, 1).waitFor();
  await page.locator('#project-tab-home').press('Enter');
  await panel.getByText(/Return to Review/).waitFor();
  await page.getByRole('link', { name: 'View reports' }).click();
  await page.locator('.reports-heading h1').waitFor();
  assert.equal(await button(panel, 'Skip step').isVisible(), false);
  await screenshot('design-detour');
  await page.reload();
  await panel.getByText(/Return to Review/).waitFor();
  await page.locator('#project-tab-review').click();
  await target(entry, 1).waitFor();
  await button(panel, 'Back').click();
  await target(entry, 0).waitFor();
  await button(panel, 'Next').click();
  await target(entry, 1).waitFor();
  assert.ok(await entry.locator('[data-editor]').isHidden());
  await button(panel, 'Exit tutorial').click();
  await panel.waitFor({ state: 'hidden' });
  await page.locator('#closure-review-today').click();
  await entry.locator('[data-design-saved]').waitFor();
  assert.deepEqual(read(), saved);
  return saved.designComments;
}

async function verdicts(ctx) {
  const { entry, panel, read, screenshot } = ctx;
  const results = [];
  for (const choice of ['Defer', 'Unclear', 'Clear']) {
    await button(entry, 'Verify this').click();
    await comment(ctx, 'Check alignment for ' + choice + '.');
    await screenshot('design-question-' + choice);
    await button(panel, choice).click();
    await panel.waitFor({ state: 'hidden' });
    await entry
      .locator('[data-guide-status]')
      .filter({ hasText: choice === 'Defer' ? 'Deferred' : choice })
      .waitFor();
    assert.equal(read().reviewedAt, null);
    results.push(read().tutorials[0].verdict);
  }
  assert.deepEqual(results, ['Deferred', 'Unclear', 'Clear']);
  await button(entry, 'Review').click();
  await comment(ctx, 'Adjust title spacing.');
  await button(panel, 'Mark reviewed').click();
  await entry.getByText('Reviewed', { exact: true }).waitFor();
  assert.ok(read().reviewedAt);
  return results;
}

export async function designTutorialChecks(options) {
  const { page, project, output, screenshot } = options;
  const id = deliveredClosure(project);
  try {
    await page.goto('/');
    await page.getByRole('tab', { name: 'Review', exact: true }).click();
    await page.locator('#closure-review-today').click();
    const entry = page.locator('[data-closure-entry="' + id + '"]');
    const ctx = {
      ...options,
      entry,
      panel: page.locator('[data-live-guide]'),
      read: () => closureReviewEntry(project, id),
    };
    await entry.waitFor();
    await screenshot('design-review');
    await begin(ctx);
    await comment(ctx, 'Move the title up.', true);
    await screenshot('design-project-comment');
    const comments = await detour(ctx);
    const decisions = await verdicts(ctx);

    writeFileSync(
      join(output, 'design-tutorial.json'),
      JSON.stringify({ steps, decisions, commentsAfterDetour: comments, reviewedAt: ctx.read().reviewedAt }, null, 2)
    );
  } finally {
    await page.goto('about:blank', { waitUntil: 'commit' });
    rmSync(join(project, '.issues/closure-review', id + '.json'));
  }
}
