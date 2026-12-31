import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function checkQueued(page, queue, id) {
  for (const selector of ['#issue-heading', `#open-issues [data-issue="${id}"]`]) {
    const surface = page.locator(selector);
    await surface.filter({ hasText: 'Backlog' }).waitFor();
    const status = selector === '#issue-heading' ? surface.locator('#playback-status') : surface;
    const wait = status.locator('[data-activity="run-capacity"]');
    assert.ok(await wait.count(), id + ' on ' + selector + ': ' + (await surface.textContent()));
    assert.match(await wait.textContent(), /Waiting for Run capacity.*Position 1/);
    assert.equal(await surface.locator('[data-issue-badge="needs-approval"]').count(), 0);
  }
  const requests = (await queue.read()).entries.filter((entry) => entry.issueId === id);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].state, 'queued');
  assert.equal(requests[0].reason, 'Waiting for Run capacity.');
  return requests[0].id;
}

async function exercise(app, action) {
  const { flows, root } = app.service;
  const retry = action === 'Resume';
  const single = action === 'Run';
  const issue = await savedIssue(app.service, action.toLowerCase(), { blocked: retry });
  const queue = flows.runCapacity.queue();
  await queue.configure(1);
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  assert.ok(holder);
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
      expected: 'The issue moves to Backlog and waits for a Run slot. The Approve button disappears.',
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
        const ticket = await checkQueued(page, queue, issue.id);
        await page.reload();
        assert.equal(await checkQueued(page, queue, issue.id), ticket);
        assert.equal(await approval.isVisible(), false);
        assert.equal(selected().state, 'backlog');
        assert.equal(app.executions.length, before);
        assert.equal(flows.read(selected()).blocks.find((block) => block.id === 'work').attempts.length, retry ? 1 : 0);
      },
    },
  ]);
  await queue.transition(holder);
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
  await page.close();
  return { ...tutorial, command: ['node', '--test', 'scripts/manual-start-browser.check.mjs'] };
}

test(
  'Start, Resume and Run approve before capacity and launch Work once after release',
  { timeout: 90000 },
  async (t) => {
    const app = await flowChromeFixture(t);
    const walkthroughs = [];
    for (const action of ['Start', 'Resume', 'Run']) walkthroughs.push(await exercise(app, action));
    mkdirSync('.issues/evidence', { recursive: true });
    writeFileSync(
      '.issues/evidence/manual-start-browser.json',
      JSON.stringify({ walkthroughs, executions: app.executions })
    );
  }
);
