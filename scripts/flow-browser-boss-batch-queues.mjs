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
const nextDelivery = 'batch-delivery-next';
const otherDelivery = 'other-batch-delivery';
const queued = 'Queued · Waiting for Run capacity.';

async function prepareBatches(boss) {
  await boss.enable({ batching: true });
  const other = await boss.reserveWorkBatch(otherRun, otherRun);
  assert.equal(await boss.admission('other-batch-landed', 'other-batch-landed'), true);
  await boss.finish('other-batch-landed', { result: { revision: 'other-batch-tip' } });
  const [delivering] = (await boss.store.get(boss.key)).value.batches;
  assert.equal(delivering.sealedAt, undefined);
  assert.equal(await boss.admission(delivering.issue, otherDelivery, undefined, other.id), true);
  const affected = await boss.reserveWorkBatch(stableRun, stableRun);
  assert.notEqual(affected.id, other.id);
  for (const issue of [changingRun, stableDelivery, nextDelivery, changingDelivery]) {
    assert.equal((await boss.reserveWorkBatch(issue, issue)).id, affected.id);
  }
  const {
    value: {
      batches: [sealedBatch, openBatch],
    },
  } = await boss.store.get(boss.key);
  assert.ok(sealedBatch.sealedAt);
  assert.equal(openBatch.sealedAt, undefined);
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
        const status = [...row.childNodes]
          .filter((child) => child.nodeType === Node.TEXT_NODE)
          .map((child) => child.textContent)
          .join('')
          .replace(/^\s*·\s*/, '');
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
    return layout;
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

  const deliveryWait = await observeDelivery({ boss, page, poll, screenshot, batch: batches.affected }, (event, rows) =>
    observe(event, steadyRun, rows)
  );
  return { observed, deliveryWait };
}

function visibleDeliveryWait(row) {
  return row.evaluate((node) => {
    const details = node.querySelector('[data-boss-wait]');
    if (!details?.getClientRects().length) return null;
    const elapsed = details.querySelector('[data-boss-queued-at]');
    return {
      text: details.innerText,
      queuedAt: elapsed.dataset.bossQueuedAt,
      elapsed: elapsed.innerText,
      changedAt: details.querySelector('time')?.dateTime,
    };
  });
}

async function observeOwner(row, poll, owner) {
  const wait = await poll(
    () => visibleDeliveryWait(row),
    (current) => current?.text.includes('Slot owner ' + owner),
    'The queued contribution did not show slot owner ' + owner
  );
  assert.match(wait.text, /Blocking operation another Merge/);
  assert.match(wait.text, /Queued for .*\d+ s/);
  assert.match(wait.text, /Last state change \d/);
  assert.ok(Date.parse(wait.changedAt) >= Date.parse(wait.queuedAt));
  return wait;
}

async function observeDelivery({ boss, page, poll, screenshot, batch }, observe) {
  const row = page
    .locator('#boss-batch-' + batch)
    .getByRole('region', { name: 'Delivery queue' })
    .getByRole('link', { name: changingDelivery, exact: true })
    .locator('..');
  const active = [
    [stableDelivery, 'active'],
    [nextDelivery, 'waiting'],
  ];
  const waiting = [changingDelivery, 'waiting'];
  assert.equal(await boss.admission(nextDelivery, nextDelivery), false);
  assert.equal(await boss.admission(changingDelivery, changingDelivery), false);
  await observe('Delivery join', [...active, waiting]);
  await boss.finish(changingDelivery, { paused: true });
  await observe('Delivery status change', [...active, [changingDelivery, 'paused']]);
  await screenshot('boss-batch-queues');
  assert.equal(await boss.admission(changingDelivery, changingDelivery), false);
  await observe('Delivery resumed', [...active, waiting]);
  const before = await observeOwner(row, poll, stableDelivery);
  await row.scrollIntoViewIfNeeded();
  await screenshot('boss-delivery-wait-first-owner');

  assert.equal(await boss.admission(changingDelivery, changingDelivery), false);
  const ticked = await poll(
    () => visibleDeliveryWait(row),
    (current) => current?.elapsed && current.elapsed !== before.elapsed,
    'The displayed queue time did not advance while the same owner held the slot.'
  );
  assert.equal(ticked.changedAt, before.changedAt);

  await boss.finish(stableDelivery);
  assert.equal(await boss.admission(nextDelivery, nextDelivery), true);
  await observe('Slot handoff', [[nextDelivery, 'active'], waiting]);
  const after = await observeOwner(row, poll, nextDelivery);
  assert.equal(after.queuedAt, before.queuedAt);
  assert.ok(Date.parse(after.changedAt) > Date.parse(before.changedAt));
  await row.scrollIntoViewIfNeeded();
  await screenshot('boss-delivery-wait-after-handoff');

  await boss.finish(nextDelivery);
  assert.equal(await boss.admission(changingDelivery, changingDelivery), true);
  await observe('Delivery grant', [[changingDelivery, 'active']]);
  const granted = await row.innerText();
  assert.doesNotMatch(granted, /Queued for|Slot owner|Last state change/);
  await boss.finish(changingDelivery);
  await observe('Delivery leave', []);
  return { before, ticked, after, granted };
}

export async function bossBatchQueueBrowserChecks({
  page,
  service,
  poll,
  screenshot,
  output,
  candidate,
  sourceEnvironment,
}) {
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
    const layout = await assertBatchStrip(page, batches);
    const proof = await observeUpdates({ boss, run, request, session, page, poll, screenshot, batches });
    writeFileSync(
      join(output, 'boss-batch-queues.json'),
      JSON.stringify({ candidate, sourceEnvironment, batches, layout, ...proof }, null, 2) + '\n'
    );
  } finally {
    for (const issue of [stableRun, changingRun, otherRun]) await run.cancel(issue);
    for (const attempt of [stableDelivery, nextDelivery, changingDelivery, otherDelivery]) await boss.finish(attempt);
    await boss.update((target) => (target.managed = false));
  }
}
