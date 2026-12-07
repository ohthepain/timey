import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const stableRun = 'batch-run-stable';
const changingRun = 'batch-run-changing';
const otherRun = 'other-batch-run';
const stableDelivery = 'batch-delivery-stable';
const changingDelivery = 'batch-delivery-changing';
const otherDelivery = 'other-batch-delivery';
const queued = 'Queued · Waiting for Run capacity.';

async function prepareBatches(boss) {
  await boss.enable();
  const other = await boss.reserveWorkBatch(otherRun, otherRun);
  assert.equal(await boss.admission('other-batch-landed', 'other-batch-landed'), true);
  await boss.finish('other-batch-landed', { result: { revision: 'other-batch-tip' } });
  const affected = await boss.reserveWorkBatch(stableRun, stableRun);
  assert.notEqual(affected.id, other.id);
  for (const issue of [changingRun, stableDelivery, changingDelivery]) {
    assert.equal((await boss.reserveWorkBatch(issue, issue)).id, affected.id);
  }
  const {
    value: {
      batches: [sealedBatch, openBatch],
    },
  } = await boss.store.get(boss.key);
  assert.equal(await boss.admission(sealedBatch.issue, otherDelivery, undefined, other.id), true);
  await boss.finish(otherDelivery, { paused: true });
  assert.equal(await boss.admission(stableDelivery, stableDelivery), true);
  return { affected: openBatch.issue, other: sealedBatch.issue };
}

function visibleQueues(page, batches) {
  return page.locator('#boss-batches').evaluate((targets, batchIssues) => {
    function queue(batchIssue, name) {
      const batch = targets.querySelector('#boss-batch-' + batchIssue);
      const section = batch?.querySelector(`section[aria-label="${name} queue"]`);
      if (!section?.getClientRects().length) return null;
      return [...section.querySelectorAll('li')].map((row) => {
        const link = row.querySelector('a');
        const issue = new URL(link.href).searchParams.get('issue');
        const status = row.innerText
          .slice(link.innerText.length)
          .replace(/^\s*·\s*/, '')
          .replace(/\s*×$/, '');
        return [issue, status];
      });
    }
    return Object.fromEntries(
      Object.entries(batchIssues).map(([name, issue]) => [
        name,
        { run: queue(issue, 'Run'), delivery: queue(issue, 'Delivery') },
      ])
    );
  }, batches);
}

async function assertBatchStrip(page, batches) {
  const strip = page.getByRole('region', { name: 'Boss batches' });
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 600, height: viewport.height });
  try {
    await strip.waitFor();
    const layout = await strip.evaluate((element) => {
      const [first, second] = element.children;
      const bounds = element.getBoundingClientRect();
      const startsAtLeft = first.getBoundingClientRect().left < second.getBoundingClientRect().left;
      const aboveQueues = bounds.bottom <= document.querySelector('#project-boss').getBoundingClientRect().top;
      element.scrollLeft = element.scrollWidth;
      return { ids: [first.id, second.id], startsAtLeft, aboveQueues, scrollLeft: element.scrollLeft };
    });
    assert.deepEqual(
      layout.ids,
      [batches.affected, batches.other].map((issue) => 'boss-batch-' + issue)
    );
    assert.ok(layout.startsAtLeft && layout.aboveQueues && layout.scrollLeft > 0, JSON.stringify(layout));
  } finally {
    await page.setViewportSize(viewport);
  }
}

async function observeUpdates({ boss, run, request, session, page, poll, screenshot, batches }) {
  const observed = [];
  const steadyRun = [[stableRun, queued]];
  const steadyDelivery = [[stableDelivery, 'active']];
  const other = { run: [[otherRun, queued]], delivery: [[batches.other, 'paused']] };
  const observe = async (event, run, delivery) => {
    const expected = { affected: { run, delivery }, other };
    const queues = await poll(
      () => visibleQueues(page, batches),
      (visible) => isDeepStrictEqual(visible, expected),
      `Boss did not refresh both batch queues after ${event}. Expected ${JSON.stringify(expected)}`
    );
    observed.push({ event, ...queues });
  };

  await observe('initial state', steadyRun, steadyDelivery);
  const ticket = await request(changingRun);
  await observe('Run join', [...steadyRun, [changingRun, queued]], steadyDelivery);
  const slot = await run.grant(ticket, session);
  assert.ok(slot);
  await observe('Run status change', [...steadyRun, [changingRun, 'Run slot granted']], steadyDelivery);
  assert.equal(await run.transition(slot), true);
  await observe('Run leave', steadyRun, steadyDelivery);

  assert.equal(await boss.admission(changingDelivery, changingDelivery), false);
  await observe('Delivery join', steadyRun, [...steadyDelivery, [changingDelivery, 'waiting']]);
  await boss.finish(changingDelivery, { paused: true });
  await observe('Delivery status change', steadyRun, [...steadyDelivery, [changingDelivery, 'paused']]);
  await screenshot('boss-batch-queues');
  await boss.finish(changingDelivery);
  await observe('Delivery leave', steadyRun, steadyDelivery);
  return observed;
}

export async function bossBatchQueueBrowserChecks({ page, service, poll, screenshot, output, candidate }) {
  const { coordination } = await ensureProjectStores(service);
  const boss = new BossDelivery(coordination, 'test/boss-batch-queues', bossBatchTarget);
  const run = bossRunQueue(coordination);
  const { session } = service.flows.runCapacity;
  const request = (issueId) => run.request({ issueId, title: issueId, createdBy: session });
  try {
    const batches = await prepareBatches(boss);
    await request(stableRun);
    await request(otherRun);
    await page.goto('/?projectTab=boss');
    await assertBatchStrip(page, batches);
    const observed = await observeUpdates({ boss, run, request, session, page, poll, screenshot, batches });
    writeFileSync(
      join(output, 'boss-batch-queues.json'),
      JSON.stringify({ candidate, batches, observed }, null, 2) + '\n'
    );
  } finally {
    for (const issue of [stableRun, changingRun, otherRun]) await run.cancel(issue);
    for (const attempt of [stableDelivery, changingDelivery, otherDelivery]) await boss.finish(attempt);
    await boss.update((target) => (target.managed = false));
  }
}
