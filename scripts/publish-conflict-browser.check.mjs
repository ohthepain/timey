import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

test('Publish PR forwards the conflict decision only after confirmation', async (t) => {
  const app = await flowChromeFixture(t);
  const { flows } = app.service;
  const issue = await savedIssue(app.service, 'calendar-settings');
  const flow = flows.read(flows.selected(issue.id));
  const publish = makeBlock('publish');
  publish.after = [flow.blocks.at(-1).id];
  const humanInput = { kind: 'branch-conflict', token: 'decision', message: 'Which day should the week start on?' };
  publish.attempts.push({ id: 'conflict', status: 'blocked', summary: humanInput.message, result: { humanInput } });
  flow.blocks.push(publish);
  await flows.store.save(flow, flow.revision);
  const view = flows.view.bind(flows);
  flows.view = async (...args) => ({ ...(await view(...args)), humanInput: { ...humanInput, blockId: publish.id } });
  const requests = [];
  flows.reviewPublication = async (_issue, _flow, input) => {
    requests.push(input);
    if (input.action === 'confirm-publish') return { accepted: true };
    return {
      publication: { status: 'confirm', pendingMerge: true, token: 'preview', branch: 'calendar', target: 'dev' },
    };
  };
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + encodeURIComponent(issue.id));
  const text = 'Start the week on Monday.';
  await page.locator('#issue-conflict-answer').fill(text);
  const screen = page.locator('body');
  const proceed = page.locator('#issue-input-continue');
  const confirm = page.locator('#confirm-publish');
  const tutorial = await captureTutorial(
    'Factory',
    [
      {
        screen,
        control: proceed,
        instruction: 'Enter the decision and click Record decision and continue.',
        expected: 'Publish PR asks to resolve the pending merge before reviewing the updated commit.',
        async act() {
          await proceed.click();
          await confirm.waitFor();
          assert.equal(await confirm.innerText(), 'Resolve conflicts');
          assert.equal(requests[0].branchConflictAnswer, undefined);
        },
      },
      {
        screen,
        control: confirm,
        instruction: 'Click Resolve conflicts.',
        expected: 'The dialog closes and Publish PR receives your answer for this conflict.',
        async act() {
          await confirm.click();
          await page.locator('#publish-dialog').waitFor({ state: 'hidden' });
          assert.equal(requests.length, 2);
          assert.equal(requests[1].blockId, publish.id);
          assert.equal(requests[1].previewToken, 'preview');
          assert.deepEqual(requests[1].branchConflictAnswer, { token: humanInput.token, text });
        },
      },
    ],
    '20261228T030838001-6be570f0276e7f43'
  );
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/publish-conflict-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/publish-conflict-browser.json',
    JSON.stringify({ walkthroughs: [{ ...tutorial, command }] })
  );
});
