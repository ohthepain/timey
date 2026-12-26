import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Resume updates the branch and retries Work once', { timeout: 30000 }, async (t) => {
  const app = await flowChromeFixture(t);
  const { flows, root } = app.service;
  const issue = await savedIssue(app.service, 'retry', { blocked: true });
  const selected = flows.selected(issue.id);
  const flow = flows.read(selected);
  flow.workspace = { checkout: root, branch: 'fixture' };
  await flows.store.save(flow, flow.revision);
  const observe = flows.observer.observe.bind(flows.observer);
  flows.observer.observe = async (...args) => ({
    ...(await observe(...args)),
    startingBranchBehind: 1,
    startingBranchRevision: 'base',
  });
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id);
  const control = page.getByRole('button', { name: 'Resume issue', exact: true });
  await control.waitFor().catch(async (error) => {
    t.diagnostic(JSON.stringify(errors));
    t.diagnostic((await page.locator('body').innerText()).slice(-800));
    throw error;
  });
  const tutorial = await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Resume the blocked issue.',
      expected: 'Update Branch completes and Work retries once.',
      async act() {
        await control.click();
        for (let i = 0; i < 50 && app.executions.length < 2; i++)
          await new Promise((resolve) => setTimeout(resolve, 100));
        await flows.active.get(issue.id)?.task;
        assert.deepEqual(
          app.executions.map((e) => e.block),
          ['target-base', 'work']
        );
        assert.deepEqual(
          flows
            .read(selected)
            .blocks.at(-1)
            .attempts.map((a) => a.status),
          ['blocked', 'completed']
        );
        assert.deepEqual(errors, []);
      },
    },
  ]);
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/play-browser.json',
    JSON.stringify({
      executions: app.executions,
      walkthroughs: [{ ...tutorial, command: ['node', '--test', 'scripts/flow-play-retry-browser.check.mjs'] }],
    })
  );
});
