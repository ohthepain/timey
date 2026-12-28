import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

test('Close shows the failed and repaired runs before accepting a delivered issue', async (t) => {
  const app = await flowChromeFixture(t);
  const issue = await savedIssue(app.service, 'verified-repair');
  const { flows } = app.service;
  const runLink = (pr, run) => ({ pr, run, url: 'https://github.com/example/fixture/actions/runs/' + run });
  const original = runLink(12, 123);
  const repair = runLink(13, 456);
  flows.closurePreview = async () => ({
    issueId: issue.id,
    resolved: true,
    closureReasons: [
      { id: 'fixed', label: 'Fixed', description: 'Accept the delivered change' },
      { id: 'duplicate', label: 'Duplicate', description: 'Track in another issue' },
    ],
  });
  const requests = [];
  flows.reviewRequiredRepair = async (id) => {
    requests.push(id);
    return { repairReview: { original, repair, matched: 17 } };
  };
  const { page, errors } = await issuePage(app, issue);
  page.setDefaultTimeout(30000);
  const control = page.locator('#close-with-reason');
  await control.waitFor();
  assert.deepEqual(requests, []);
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Select Close on a delivered issue.',
        expected: 'Review both GitHub runs and the number of tests that passed after repair before accepting Fixed.',
        async act() {
          await control.click();
          const dialog = page.locator('#issue-closure-dialog');
          await dialog.locator('#closure-reason').waitFor();
          assert.match(await dialog.innerText(), /17\/17 previously failing tests passed\./);
          assert.match(
            await dialog.innerText(),
            /Required check failed on PR #12 run 123\. Repair passed on PR #13 run 456\./
          );
          for (const { pr, run, url } of [original, repair]) {
            assert.equal(
              await dialog.getByRole('link', { name: 'PR #' + pr + ' run ' + run }).getAttribute('href'),
              url
            );
          }
          assert.equal(await dialog.locator('#closure-reason').inputValue(), 'fixed');
          assert.equal(await dialog.getByRole('button', { name: 'Close issue', exact: true }).isEnabled(), true);
        },
      },
    ],
    '20261227T143044104-b6ff0ee06ac22b30'
  );
  assert.deepEqual(requests, [issue.id]);
  const dialog = page.locator('#issue-closure-dialog');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.route(/\/api\/issue-closure\?kind=repair/, (route) =>
    route.fulfill({ status: 503, json: { error: 'GitHub history unavailable.' } })
  );
  await control.click();
  await dialog.getByText(/GitHub history unavailable/).waitFor();
  assert.equal(await dialog.getByRole('link').count(), 0);
  await dialog.getByLabel('Reason', { exact: true }).selectOption('duplicate');
  assert.equal(await dialog.getByRole('button', { name: 'Close issue', exact: true }).isEnabled(), true);
  assert.deepEqual(errors, []);
  assert.deepEqual(app.executions, []);
  assert.ok(!flows.selected(issue.id).closed);
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/repair-review-browser.check.mjs'];
  writeFileSync('.issues/evidence/repair-review.json', JSON.stringify({ walkthroughs: [{ ...tutorial, command }] }));
});
