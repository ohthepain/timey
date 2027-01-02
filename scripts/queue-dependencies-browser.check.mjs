import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

async function deliver(flows, issue) {
  const flow = flows.read(flows.selected(issue.id));
  flow.merged = { pr: 42, revision: 'confirmed-merge', branch: 'dev', mergedAt: new Date().toISOString() };
  await flows.store.save(flow, flow.revision);
}

async function follow(page, control, issue) {
  return captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Open ' + issue.title + ' from the queue.',
      expected: 'The selected issue opens.',
      async act() {
        await control.click();
        await page.locator('#graph:not([inert])[data-issue="' + issue.id + '"]').waitFor();
        assert.equal(await page.locator('#rename-issue').innerText(), issue.title);
      },
    },
  ]);
}

async function checkOrder(t, first) {
  const app = await flowChromeFixture(t);
  const { service } = app;
  const prerequisites = [
    await savedIssue(service, 'design', { number: 748 }),
    await savedIssue(service, 'review', { number: 749 }),
  ];
  const dependent = await savedIssue(service, 'delivery', { number: 750, prerequisites });
  const { flows } = service;
  const { session } = flows.runCapacity;
  const queue = flows.runCapacity.queue();
  await queue.configure(1);
  const { page, errors } = await issuePage(app, dependent);
  page.setDefaultTimeout(14000);
  await page.locator('#graph [data-block="' + dependent.blocks[1] + '"]').click();
  await page.locator('#run-block').click();
  const tile = page.locator('[data-queue-issue="' + dependent.id + '"]');
  const status = tile.locator('[data-queue-status]');
  await status.filter({ hasText: 'Waiting for #' }).waitFor();
  assert.equal(await tile.locator('[data-queue-number]').innerText(), '#750');
  const initial = await status.innerText();
  assert.equal(initial, 'Waiting for #748 and #749');
  assert.ok(
    await status.evaluate(
      (node) =>
        node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight && node.clientWidth <= 100
    )
  );
  const walkthroughs = [];
  if (first === 0) {
    for (const issue of prerequisites) {
      const link = tile.locator('..').locator('[data-prerequisite="' + issue.id + '"]');
      walkthroughs.push(await follow(page, link, issue));
    }
    walkthroughs.push(await follow(page, tile, dependent));
  }
  const holder = await queue.grant(await queue.request({ issueId: 'holder', createdBy: session }), session);
  assert.equal(holder.state, 'granted');
  await deliver(flows, prerequisites[first]);
  await page.reload();
  const remaining = 'Waiting for #' + (749 - first);
  await tile.getByText(remaining, { exact: true }).waitFor();
  assert.equal(await status.innerText(), remaining);
  await deliver(flows, prerequisites[1 - first]);
  await page.reload();
  await status.filter({ hasText: 'Waiting for Run capacity' }).waitFor();
  assert.equal(await tile.locator('..').locator('[data-prerequisite]').count(), 0);
  assert.deepEqual(app.executions, []);
  assert.deepEqual(errors, []);
  const labels = [initial, remaining, await status.innerText()];
  t.diagnostic(labels.join(' → '));
  await queue.transition(holder);
  return { labels, walkthroughs, slot: holder.state };
}

test('Queue shows every outstanding prerequisite in either delivery order', async (t) => {
  const a = await checkOrder(t, 0);
  const b = await checkOrder(t, 1);
  const command = ['node', '--test', 'scripts/queue-dependencies-browser.check.mjs'];
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/queue-dependencies.json',
    JSON.stringify({
      orders: [a.labels, b.labels],
      singleSlotGrantedToOtherRequest: [a.slot, b.slot],
      walkthroughs: a.walkthroughs.map((w) => ({ ...w, command })),
    })
  );
});
