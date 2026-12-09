import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runClosureReviewTutorial } from './closure-review-tutorial.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';

const guide = '#closure-tutorial';
const at = (page, step) => page.locator(`${guide}[data-step="${step}"]:popover-open`).waitFor();
const control = (page, action) => page.locator(`${guide} [data-tutorial-action="${action}"]`);
const listing = async (page) => {
  const result = await page.request.get(new URL('/api/closure-review', page.url()).href);
  assert.equal(result.ok(), true, await result.text());
  return result.json();
};

async function checkControls(page, output) {
  await at(page, 'summary');
  const before = await listing(page);
  await page.screenshot({ path: join(output, 'tutorial-introduction.png') });
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.locator(guide).waitFor({ state: 'hidden' });
  assert.deepEqual(await listing(page), before);
  await page.getByRole('button', { name: 'Reopen guide' }).click();
  await control(page, 'go').press('Enter');
  await at(page, 'reach-review');
  await page.locator(guide + ' .tutorial-target').waitFor();
  await page.locator(guide + ' .tutorial-arrow').waitFor();
  const panel = await page.locator(guide).boundingBox();
  await page.locator('#project-tab-review').hover();
  assert.deepEqual(await page.locator(guide).boundingBox(), panel);
  await control(page, 'next').click();
  await at(page, 'historical');
  await control(page, 'skip').click();
  await at(page, 'open-filed');
  await control(page, 'fail').click();
  await at(page, 'first-close-open');
  await page
    .locator(guide + ' .tutorial-recovery')
    .filter({ hasText: 'This control is unavailable' })
    .waitFor();
  await control(page, 'back').click();
  await at(page, 'open-filed');
  await page
    .locator(guide + ' .tutorial-recovery')
    .filter({ hasText: 'Recorded as failed' })
    .waitFor();
  await control(page, 'back').click();
  await at(page, 'historical');
  await page
    .locator(guide + ' .tutorial-recovery')
    .filter({ hasText: 'Recorded as skipped' })
    .waitFor();
  await control(page, 'close').click();
  await page.getByRole('button', { name: 'Reopen guide' }).click();
  await at(page, 'historical');
  await control(page, 'restart').click();
  await at(page, 'summary');
  assert.equal((await listing(page)).days.flatMap(({ entries }) => entries).length, 1);
}

async function delayedReview(page, output) {
  const intercepted = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    '**/api/closure-review',
    async (route) => {
      intercepted.resolve();
      await release.promise;
      await route.continue();
    },
    { times: 1 }
  );
  await page.locator('#project-tab-review').click();
  try {
    await intercepted.promise;
    await at(page, 'reach-review');
    await page.setViewportSize({ width: 680, height: 900 });
    await page.locator('#project-review').waitFor();
    assert.equal(await page.locator(guide).getAttribute('data-step'), 'reach-review');
  } finally {
    release.resolve();
  }
  await at(page, 'historical');
  await page.screenshot({ path: join(output, 'tutorial-review-tab.png') });
  await page.setViewportSize({ width: 1440, height: 960 });
}

async function fillComment(page, target) {
  await target.fill('Please');
  await target.press('Enter');
  await at(page, 'comment');
  await target.fill('Please check the saved result again.');
  await at(page, 'comment');
  await target.press('Enter');
}

async function perform(page, step) {
  const scope = step.frame ? page.frameLocator('#project-issues iframe') : page;
  const target = scope.locator(step.target).first();
  if (step.id === 'boss-close-proof-details') {
    await target.fill('The original issue still tracks the outstanding proof.');
    return target.press('Enter');
  }
  if (step.event === 'value') return fillComment(page, target);
  if (step.id.endsWith('-reason')) {
    return target.selectOption(step.id.startsWith('first-close') ? 'duplicate' : 'cannot-reproduce');
  }
  if (step.event === 'change') return target.check();
  if (step.event === 'click') return target.click();
  return control(page, 'confirm').click();
}

async function checkClosureReviewTutorial({ page, steps, output, root }) {
  await checkControls(page, output);
  await control(page, 'go').click();
  await at(page, 'reach-review');
  await delayedReview(page, output);
  for (const step of steps.slice(1)) {
    await at(page, step.id);
    console.log('Tutorial step ' + step.id);
    await perform(page, step);
  }
  await at(page, 'complete');
  const results = await page.locator(guide + ' .tutorial-results li').allTextContents();
  assert.equal(results.length, steps.length);
  assert.ok(
    results.every((line) => line.endsWith('Observed.')),
    results.join('\n')
  );
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await control(page, 'copy').click();
  await page
    .locator(guide + ' .tutorial-recovery')
    .filter({ hasText: 'Report copied.' })
    .waitFor();
  const report = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(report, /Real local Factory app with disposable issues/);
  assert.match(report, /Both reports remain visible/);
  await page.screenshot({ path: join(output, 'tutorial-results.png') });
  writeFileSync(
    join(output, 'closure-review-tutorial.json'),
    JSON.stringify(
      {
        sourceCommit: git(root, 'rev-parse', 'HEAD'),
        checks: [
          'Cancel did not change the issue list.',
          'Keyboard start, Back, Next, Skip, Not working, Close, Reopen, and Restart worked.',
          'Hover kept the guide panel fixed.',
          'The first navigation waited for a delayed review response across a viewport resize.',
          'An incomplete comment stayed on the input step and the complete comment advanced on Enter.',
        ],
        report,
      },
      null,
      2
    )
  );
}

test('walk through the daily closure review on a disposable Factory project', async () => {
  await runClosureReviewTutorial(checkClosureReviewTutorial);
});
