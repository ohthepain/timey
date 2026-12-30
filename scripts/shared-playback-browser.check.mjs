import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { until } from './run-queue-fixture.mjs';

test('Pause on a shared follower allows Publish to finish without starting Merge', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { flows } = service;
  const issue = await savedIssue(service, 'shared-follower', { count: 10 });
  const flow = flows.read(flows.selected(issue.id));
  flow.blocks = flow.blocks.filter((b) => ['request', 'work', 'publish', 'merge'].includes(b.kind));
  flow.blocks[0].data.fields = { type: 'feature', goal: 'Check the shared pull request' };
  for (let i = 1; i < flow.blocks.length; i++) flow.blocks[i].after = [flow.blocks[i - 1].id];
  await flows.store.save(flow, flow.revision);
  const release = Promise.withResolvers();
  const calls = [];
  flows.executor.run = async ({ block }) => {
    calls.push(block.kind);
    if (block.kind === 'publish') {
      await release.promise;
      return {
        summary: 'Shared PR published',
        result: { pr: 628, sharedDelivery: { leader: 'sample-lead', members: ['sample-lead', issue.id] } },
      };
    }
    return { summary: 'Done' };
  };
  await flows.action({ action: 'play', issueId: issue.id });
  await until(
    () => calls.at(-1),
    (k) => k === 'publish'
  );
  const task = flows.active.get(issue.id).task;
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issue.id);
  const control = page.getByRole('button', { name: 'Pause issue', exact: true });
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      control,
      screen: page.locator('body'),
      instruction: 'Pause a member of the shared pull request during Publish.',
      expected: 'Publish finishes and Merge waits for you to resume the issue.',
      async act() {
        await control.click();
        await until(
          () => flows.autoplay.get(issue.id),
          (state) => state?.userPaused
        );
        release.resolve();
        await task;
        await page.getByRole('button', { name: 'Resume issue', exact: true }).waitFor();
        assert.deepEqual(calls, ['work', 'publish']);
        assert.equal(flows.read(flows.selected(issue.id)).blocks[2].attempts.at(-1).status, 'completed');
      },
    },
  ]);
});
