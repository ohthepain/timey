import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closureReviewEntry, prepareClosureReview, retainClosureReviews } from './factory-ui/closure-review.mjs';
import { deliveryBehaviors, designBehavior } from './factory-ui/tutorials.mjs';

const { steps } = designBehavior;
const button = (root, name) => root.getByRole('button', { name, exact: true });
const arrow = (dialog) => dialog.locator('[data-guide-arrow]');
const issue = { id: '20261222-tutorial', issueNumber: 9002, title: 'Improve the practice page layout' };

function deliveredClosure(project) {
  const closure = { reason: 'fixed', at: new Date().toISOString() };
  const artifact = deliveryBehaviors({ scenarios: [{ passed: true, name: designBehavior.name }] });
  prepareClosureReview(project, issue, closure, artifact);
  retainClosureReviews(project, { ...issue, closure });
  return closure.review_id;
}

async function guidePosition({ dialog, poll }, step) {
  const target = dialog.locator(step.target + '[data-guide-target]');
  await target.waitFor();
  await button(dialog, 'Exit tutorial').waitFor();
  const progress = dialog.locator('progress');
  assert.ok((await button(dialog, 'Exit tutorial').boundingBox()).y >= 0);
  assert.ok((await progress.boundingBox()).y > 0);
  await progress.waitFor();
  assert.deepEqual(await progress.evaluate((el) => [el.value, el.max]), [steps.indexOf(step), steps.length]);
  assert.ok((await dialog.innerText()).includes(step.instruction));
  return poll(
    () =>
      target.evaluate((node) => {
        const guide = node.closest('dialog');
        const pointer = guide.querySelector('[data-guide-arrow]');

        const rect = node.getBoundingClientRect();
        const box = pointer.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return {
          side: pointer.dataset.side,
          target: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          clickable: node.contains(hit),
          x: box.x,
          y: box.y,
          visible: Math.min(box.width - 1, box.left, box.top, innerWidth - box.right, innerHeight - box.bottom) >= 0,
          scroll: Math.max(guide.scrollTop, ...Array.from(guide.querySelectorAll('*'), (el) => el.scrollTop)),
        };
      }),
    (value) => value?.side && value.clickable && value.visible,
    step.instruction
  );
}

async function exitEarly({ page, entry, dialog, read }) {
  const before = read();
  await button(entry, 'Verify this').click();
  await arrow(dialog).waitFor();
  assert.notEqual(await arrow(dialog).evaluate((el) => getComputedStyle(el).animationName), 'none');
  await page.keyboard.press('Tab');
  assert.equal(await dialog.getAttribute('data-outcome'), 'initial');
  await button(dialog, 'Exit tutorial').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await arrow(page).isVisible(), false);
  assert.doesNotMatch(await entry.innerText(), /Walkthrough complete/);
  assert.deepEqual(read(), before);
}

async function simulateFailure({ dialog, screenshot }) {
  const failure = dialog.getByLabel('Simulate save failure');
  await failure.check();
  await dialog.locator(steps.at(-1).target).click();
  await dialog
    .getByText(/Save failed/)
    .first()
    .waitFor();
  assert.equal(await dialog.getAttribute('data-outcome'), 'draft');
  assert.equal(await dialog.locator('[data-design-saved]').count(), 0);
  await screenshot('design-save-failed');
  await failure.uncheck();
}

async function typeDraft(dialog, target, comment) {
  await target.fill('   ');
  assert.equal(await dialog.getAttribute('data-outcome'), 'selected');
  await target.fill(comment);
  assert.equal(await arrow(dialog).evaluate((el) => getComputedStyle(el).animationPlayState), 'paused');
}

async function captureStep(ctx, step) {
  await ctx.screenshot('design-guide-' + step.outcome);
  if (step.outcome === 'saved') await simulateFailure(ctx);
}

async function walkthrough(ctx, mode, comment, retry = false) {
  const { entry, dialog, page } = ctx;
  await button(entry, mode).click();
  await dialog.waitFor();
  const positions = [];
  for (const step of steps) {
    positions.push(await guidePosition(ctx, step));
    if (retry) await captureStep(ctx, step);
    const target = dialog.locator(step.target);
    if (step.event === 'input') await typeDraft(dialog, target, comment);
    else await target.click();
    await page.locator('dialog[data-outcome="' + step.outcome + '"]').waitFor();
  }
  assert.equal(await arrow(dialog).isVisible(), false);
  await dialog.locator('[data-design-target] [data-design-saved]').filter({ hasText: comment }).waitFor();
  return positions;
}

async function disposable(ctx) {
  const { entry, read, page, dialog, screenshot } = ctx;
  const before = read();
  await page.setViewportSize({ width: 900, height: 520 });
  const positions = await walkthrough(ctx, 'Show me', 'Space the notes evenly.', true);
  assert.ok(new Set(positions.map(({ side }) => side)).size > 1, JSON.stringify(positions));
  assert.ok(
    positions.some(({ scroll }) => scroll > 0),
    JSON.stringify(positions)
  );
  await button(dialog, 'Return to review').click();
  await entry
    .getByText(/Walkthrough complete/)
    .first()
    .waitFor();
  assert.deepEqual(read(), before);
  await screenshot('design-walkthrough-complete');
  return positions;
}

async function verdicts(ctx) {
  const { page, dialog, entry, read, screenshot } = ctx;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await button(entry, 'Verify this').click();
  await arrow(dialog).waitFor();
  assert.equal(await arrow(dialog).evaluate((el) => getComputedStyle(el).animationName), 'none');
  await button(dialog, 'Exit tutorial').click();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const results = [];
  for (const choice of ['Defer', 'Unclear', 'Clear']) {
    await walkthrough(ctx, 'Verify this', 'Align the waveform.');
    assert.match(await dialog.innerText(), /clear which div/i);
    if (choice === 'Defer') await screenshot('design-question');
    await button(dialog, choice).click();
    await dialog.waitFor({ state: 'hidden' });
    await entry
      .getByText(new RegExp(choice === 'Defer' ? 'Deferred' : choice))
      .first()
      .waitFor();
    const saved = read();
    assert.equal(saved.reviewedAt, null);
    assert.equal(saved.designComments, undefined);
    results.push(saved.tutorials[0].verdict);
    await screenshot('design-verdict-' + choice);
  }
  assert.deepEqual(results, ['Deferred', 'Unclear', 'Clear']);
  return results;
}

async function projectComment(ctx) {
  const { entry, dialog, read, screenshot } = ctx;
  const comment = 'Move the title up.';
  await entry.getByLabel('Use project data').check();
  await walkthrough(ctx, 'Show me', comment);
  assert.ok((await dialog.locator('[data-design-target]').innerText()).includes(issue.title));
  const saved = read();
  assert.deepEqual(saved.designComments, [{ target: saved.id, text: comment }]);
  assert.equal(saved.reviewedAt, null);
  await screenshot('design-project-comment');
  await button(dialog, 'Return to review').click();
  await entry.getByLabel('Use project data').check();
  await walkthrough(ctx, 'Review', 'Disposable review comment');
  assert.deepEqual(read(), saved);
  await button(dialog, 'Mark reviewed').click();
  await entry.getByText('Reviewed', { exact: true }).waitFor();
  assert.ok(read().reviewedAt);
  assert.deepEqual(read().tutorials, saved.tutorials);
  return saved.designComments;
}

export async function designTutorialChecks(options) {
  const { page, project, output, screenshot } = options;
  const viewport = page.viewportSize();
  const id = deliveredClosure(project);
  try {
    await page.goto('/');
    await page.getByRole('tab', { name: 'Review', exact: true }).click();
    await page.locator('#closure-review-today').click();
    const entry = page.locator('[data-closure-entry="' + id + '"]');
    const ctx = {
      ...options,
      entry,
      dialog: page.locator('dialog[open][data-outcome]'),
      read: () => closureReviewEntry(project, id),
    };
    await entry.waitFor();
    await screenshot('design-review');
    await exitEarly(ctx);
    const positions = await disposable(ctx);
    await page.setViewportSize(viewport);
    const decisions = await verdicts(ctx);
    const comments = await projectComment(ctx);
    writeFileSync(
      join(output, 'design-tutorial.json'),
      JSON.stringify({ steps, positions, decisions, comments, reviewedAt: ctx.read().reviewedAt }, null, 2)
    );
  } finally {
    await page.goto('about:blank', { waitUntil: 'commit' });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize(viewport);
    rmSync(join(project, '.issues/closure-review', id + '.json'));
  }
}
