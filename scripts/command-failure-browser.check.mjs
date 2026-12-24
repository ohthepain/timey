import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { fixture, writeAudit } from './command-failure-fixture.mjs';
import { commandFailureMessage } from './factory-ui/flow-command-error.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Publish PR shows the local audit rejection on the issue page', async (t) => {
  const app = await flowChromeFixture(t);
  const { flows } = app.service;
  const issue = await savedIssue(app.service, 'publication');
  const flow = flows.read(flows.selected(issue.id));
  const publish = makeBlock('publish');
  const failure = fixture(t);
  writeAudit(failure);
  const summary = commandFailureMessage({ ...failure.command, log: 'publish.log' });
  publish.after = [flow.blocks.at(-1).id];
  publish.attempts.push({
    id: 'failed-push',
    status: 'blocked',
    startedAt: '2026-12-23T21:02:57Z',
    endedAt: '2026-12-23T21:03:10Z',
    summary,
  });
  flow.blocks.push(publish);
  await flows.store.save(flow, flow.revision);
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + issue.id);
  await page.locator('.block-card').filter({ hasText: 'Request' }).first().click();
  const control = page.locator('.block-card').filter({ hasText: 'Publish PR' });
  await control.scrollIntoViewIfNeeded();
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Open the blocked Publish PR step.',
        expected: 'The summary identifies the local pre-push audit, comparison base and introduced styling findings.',
        async act() {
          await control.click();
          const detail = page
            .locator('#inspector-body .detail-copy:visible')
            .filter({ hasText: '130 introduced styling findings' })
            .first();
          await detail.waitFor();
          await detail.scrollIntoViewIfNeeded();
          const text = await detail.innerText();
          assert.match(
            text,
            /Git push failed \(1\).*Local pre-push Fallow audit.*c8d19ca9.*130 introduced styling findings.*publish.log/s
          );
          assert.doesNotMatch(text, /secret|attribution/);
        },
      },
    ],
    '20261223T210959292-a266596d9d884d52'
  );
  assert.deepEqual(errors, []);
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/command-failure-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/command-browser.json',
    JSON.stringify({ summary, walkthroughs: [{ ...tutorial, command }] })
  );
});
