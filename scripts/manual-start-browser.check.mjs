import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function exercise(app, action) {
  const { flows, root } = app.service;
  const retry = action === 'Resume';
  const single = action === 'Run';
  const issue = await savedIssue(app.service, action.toLowerCase(), { blocked: retry });
  const selected = () => flows.selected(issue.id);
  await updateStoredIssueMetadata(root, selected(), { state: 'needs-approval' });
  assert.equal(selected().state, 'needs-approval');
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', async (dialog) => {
    errors.push(dialog.message());
    await dialog.dismiss();
  });
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id);
  const approval = page.locator('#approve-issue');
  await approval.waitFor();
  const work = page.locator('#graph [data-block="work"]');
  if (single) await work.click();
  const control = single
    ? page.locator('#run-block[data-action="start"]')
    : page.getByRole('button', { name: action + ' issue', exact: true });
  await control.scrollIntoViewIfNeeded();
  const before = app.executions.length;
  const tutorial = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: single ? 'Choose Run on the Work block.' : 'Choose ' + action + ' on the issue awaiting approval.',
      expected: 'Factory approves the selected issue and runs Work once. The Approve button disappears.',
      async act() {
        const response = page.waitForResponse(
          (r) =>
            new URL(r.url()).pathname === '/api/flow-action' &&
            r.request().postDataJSON().action === (single ? 'start' : 'play')
        );
        await control.click();
        const result = await response;
        assert.equal(result.status(), 200, (await result.json()).error);
        await approval.waitFor({ state: 'hidden' });
        await work.locator('.block-status').filter({ hasText: 'Finished in' }).waitFor();
        assert.equal(selected().state, 'backlog');
        assert.deepEqual(
          app.executions.slice(before).map((run) => run.block),
          ['work']
        );
        const attempts = flows.read(selected()).blocks.find((block) => block.id === 'work').attempts;
        assert.deepEqual(
          attempts.map((attempt) => attempt.status),
          retry ? ['blocked', 'completed'] : ['completed']
        );
        assert.deepEqual(errors, []);
      },
    },
  ]);
  await page.close();
  return { ...tutorial, command: ['node', '--test', 'scripts/manual-start-browser.check.mjs'] };
}

test('Start, Resume and Run each approve the selected issue and launch Work once', { timeout: 60000 }, async (t) => {
  const app = await flowChromeFixture(t);
  const walkthroughs = [];
  for (const action of ['Start', 'Resume', 'Run']) walkthroughs.push(await exercise(app, action));
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/manual-start-browser.json',
    JSON.stringify({ walkthroughs, executions: app.executions })
  );
});
