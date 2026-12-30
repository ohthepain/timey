import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { sharedQueue } from './factory-ui/shared-queue.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

test('A member can inspect the failed checkpoint and open the paused lead', async (t) => {
  const base = await flowChromeFixture(t);
  const { flows } = base.service;
  const lead = await savedIssue(base.service, 'shared-lead');
  const member = await savedIssue(base.service, 'formatter');
  const members = [lead.id, member.id];
  const pendingAssembly = {
    attempt: 'upload',
    message:
      'Artifact upload failed (PutObject, full source checkpoint, 8192 bytes, EPIPE, 2026-12-28T23:22:00Z, attempt 3/3). Check connectivity to the artifact store and retry.',
  };
  const group = {
    id: 'delivery',
    leader: lead.id,
    members,
    selected: members.map((issue) => ({ issue })),
    pendingAssembly,
  };
  const target = {
    deliveryGroups: { delivery: group },
    deliveries: [{ issue: lead.id, state: 'paused', attempt: 'upload' }],
  };
  const queues = {
    headerFlows: new Map([
      [lead.id, { blocks: [{ kind: 'publish', attempts: [{ id: 'upload', status: 'blocked' }] }] }],
    ]),
    mergeTargets: new Map([['dev', target]]),
  };
  const view = flows.view.bind(flows);
  t.mock.method(flows, 'view', async (...args) => {
    const result = await view(...args);
    if (result.issues.length === 2) result.sharedGroups = await sharedQueue(flows, queues, result.issues);
    return result;
  });
  const { page, errors } = await issuePage(base, member);
  const card = page.locator('[data-shared-group="delivery"]');
  await card.getByText('Publish paused · Resume the lead').waitFor();
  const screen = page.locator('body');
  const why = card.getByText('Why?');
  const open = card.getByRole('link', { name: 'Open lead #1' });
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: why,
      instruction: 'Open Why? on the paused shared PR.',
      expected: 'The upload error identifies the checkpoint and the last retry.',
      async act() {
        await why.click();
        await card.getByText(/EPIPE.*attempt 3\/3/).waitFor();
      },
    },
    {
      screen,
      control: open,
      instruction: 'Open the lead issue to resume the group after restoring storage.',
      expected: 'Factory opens the lead issue. The member needs no separate restart.',
      async act() {
        await open.click();
        await page.waitForURL((url) => url.searchParams.get('issue') === '1');
        await page.locator('#request-form').waitFor();
      },
    },
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(base.executions, []);
  const command = ['node', '--test', 'scripts/shared-upload-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync('.issues/evidence/shared-upload.json', JSON.stringify({ walkthroughs: [{ ...tutorial, command }] }));
});
