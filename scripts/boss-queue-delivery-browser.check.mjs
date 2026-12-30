import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { publishBatchIssue } from './factory-ui/boss-batch-flow.mjs';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

function batch(id) {
  return {
    id,
    issue: '20260101-batch-' + id,
    branch: 'boss/batch/' + id,
    openedAt: '2026-01-01T00:00:00Z',
    included: {},
    outlineColor: [66, 149, 189],
  };
}

const receipt = { branch: bossBatchTarget, revision: 'landed', pr: 22, mergedAt: '2026-01-02T00:00:00Z' };

async function queueFixture(t, service) {
  await ensureProjectStores(service);
  const outstanding = ['active', 'waiting', 'children', 'failed', 'paused'].map(batch);
  const [active, waiting, children, failed, paused] = outstanding;
  const fresh = batch('new');
  const old = batch('old');
  const saved = batch('saved');
  const batches = [...outstanding, fresh, old, saved];
  for (const item of batches)
    await publishBatchIssue(service.flows, { target: bossBatchTarget, remote: 'origin' }, item);
  const flow = service.flows.read(service.flows.selected(saved.issue));
  flow.merged = { ...receipt, batchDelivery: receipt };
  await service.flows.store.save(flow, flow.revision);
  const failure = service.flows.read(service.flows.selected(failed.issue));
  failure.blocks
    .find((b) => b.kind === 'merge')
    .attempts.push({ id: 'failed', status: 'failed', startedAt: failed.openedAt });
  await service.flows.store.save(failure, failure.revision);
  old.delivery = receipt;
  waiting.included = { docs: { pr: 12 } };
  children.included = { tests: { pr: 13 } };
  children.workReservations = { child: 'run' };
  const queue = batches.map(({ id, issue }) => ({
    issue,
    attempt: id,
    batchFinal: id,
    state: 'waiting',
  }));
  queue.find((entry) => entry.issue === active.issue).state = 'active';
  for (const entry of queue) if ([failed.issue, paused.issue].includes(entry.issue)) entry.state = 'paused';
  const target = { branch: bossBatchTarget, batches, queue, holder: active.id, active: [active.id], writes: {} };
  const executionQueues = service.flows.executionQueues.bind(service.flows);
  t.mock.method(service.flows, 'executionQueues', async (...args) => ({
    ...(await executionQueues(...args)),
    batchRuns: [{ issueId: 'child', batchTarget: bossBatchTarget, state: 'granted' }],
    mergeTargets: new Map([[bossBatchTarget, target]]),
  }));
  return { outstanding, fresh, history: [old, saved, fresh] };
}

test('Queue hides delivered Boss batches before Close and keeps their folder history', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const { outstanding, fresh, history } = await queueFixture(t, service);
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const strip = page.locator('#factory-queue-strip');
  const tile = ({ issue }) => strip.locator('[data-queue-issue="' + issue + '"]');
  async function verify(expected) {
    for (const item of expected) await tile(item).waitFor();
    const ids = await strip
      .locator('[data-queue-issue]')
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.queueIssue));
    assert.deepEqual(ids.sort(), expected.map((b) => b.issue).sort());
  }
  await verify([...outstanding, fresh]);
  fresh.delivery = { ...receipt, pr: 23, mergedAt: new Date().toISOString() };
  service.flowChanges.notify('flow', fresh.issue);
  await tile(fresh).waitFor({ state: 'detached' });
  await verify(outstanding);
  const delivered = service.flows.read(service.flows.selected(fresh.issue));
  assert.deepEqual(delivered.blocks.find((block) => block.kind === 'close').attempts, []);
  await page.reload();
  await verify(outstanding);
  const control = page.locator('a[data-folder="Boss"]');
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Open the Boss folder to find delivered batches.',
      expected: 'Delivered batches remain in the folder while Queue shows outstanding work.',
      async act() {
        await control.click();
        for (const { issue } of history)
          await page.locator('#folder-member-list [data-open-folder-issue="' + issue + '"]').waitFor();
        await verify(outstanding);
      },
    },
  ]);
});
