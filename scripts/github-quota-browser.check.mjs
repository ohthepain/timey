import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { test } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';
import { inboxRowSelector } from './flow-browser-fixture.mjs';

test('opening an affected issue shows why GitHub checks are waiting and when they retry', async (t) => {
  const app = await flowChromeFixture(t);
  const first = await savedIssue(app.service, 'overview');
  const waiting = await savedIssue(app.service, 'delivery');
  const { flows, root } = app.service;
  const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const flow = flows.read(flows.selected(waiting.id));
  flow.destination = { branch: 'dev', pr: 42 };
  const saved = await flows.store.save(flow, flow.revision);
  const retryAt = Date.now() + 600000;
  const remoteError = 'GitHub core rate limit. Waiting until ' + new Date(retryAt).toISOString() + ' to retry.';
  const provider = {
    config,
    async inspect() {
      throw Object.assign(Error(remoteError), { code: 'GITHUB_QUOTA', retryAt });
    },
  };
  flows.observer = createFlowObserver(app.service, { provider });
  await flows.observer.observe(saved, { refresh: true });
  const { page, errors } = await issuePage(app, first);
  const control = page.locator(inboxRowSelector(waiting));
  await control.waitFor();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Open the delivery issue while GitHub checks are waiting.',
        expected: 'The status shows the GitHub rate limit and automatic retry time.',
        async act() {
          await control.click();
          const chip = page.locator('#environment-status .warning').filter({ hasText: 'GitHub rate limit' });
          await chip.waitFor();
          assert.match(await chip.innerText(), /Retrying .*\d+:\d+/);
          assert.equal(await chip.getAttribute('title'), remoteError);
          assert.deepEqual(errors, []);
        },
      },
    ],
    undefined,
    process.env.TIMEY_FOCUSED_TEST_OUTPUT ?? '.issues/evidence/quota'
  );
});
