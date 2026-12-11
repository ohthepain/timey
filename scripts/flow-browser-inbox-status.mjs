import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { bossDeliveryConfig } from './factory-ui/boss-checkpoint.mjs';
import { BossDelivery, deliverBatch } from './factory-ui/boss-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

const fixtures = [
  { name: 'work', status: 'implemented', label: 'Implemented', completedWork: true },
  { name: 'run', status: 'waiting-run', label: 'Waiting for Run slot' },
  { name: 'merge', status: 'waiting-merge', label: 'Waiting for Merge slot' },
  {
    name: 'implemented-merge',
    status: 'implemented-waiting-merge',
    label: 'Implemented · waiting for Merge slot.',
    completedWork: true,
  },
  { name: 'boss', status: 'implemented', label: 'Implemented', completedWork: true },
].map((fixture) => ({
  ...fixture,
  id: '20261204-inbox-status-' + fixture.name,
  title: 'Inbox status ' + fixture.name,
}));

async function seedFlow({ id, title, name, completedWork }, service, batch) {
  await writeBrowserIssue(service.root, { id, title, body: 'Check the saved execution and delivery status.' });
  const { flows } = service;
  const flow = flows.read(flows.selected(id));
  const startedAt = '2026-12-04T09:00:00.000Z';
  const started = (kind, status, result) => ({ id: id + '-' + kind, status, startedAt, result });
  if (completedWork) flow.blocks.find(({ kind }) => kind === 'work').attempts.push(started('work', 'completed', {}));
  if (name.includes('merge')) {
    flow.destination = { branch: 'dev' };
    flow.blocks.find(({ kind }) => kind === 'merge').attempts.push(started('merge', 'running', {}));
  }
  if (name === 'boss') {
    flow.destination = { branch: bossBatchTarget };
    flow.blocks
      .find(({ kind }) => kind === 'merge')
      .attempts.push(
        started('merge', 'completed', {
          pr: 114,
          revision: 'integrated-contribution',
          mergedAt: startedAt,
          branch: batch.branch,
          batch: { issue: batch.issue },
        })
      );
  }
  await flows.store.save(flow, flow.revision);
}

function rowSelector({ id }) {
  return '#open-issues [data-issue="' + id + '"]';
}

async function revealInboxRow(page, fixture) {
  const row = page.locator(rowSelector(fixture));
  await row.waitFor({ state: 'attached' });
  if (!(await row.isVisible())) {
    const list = page
      .locator('#open-issues [data-sidebar-list-region]')
      .filter({ has: page.locator(`[data-issue="${fixture.id}"]`) });
    await list.getByRole('button', { name: 'Show more…', exact: true }).click();
  }
  await row.waitFor();
  return row;
}

async function readIcon(page, scope, status) {
  const selector = scope + ' [data-execution-status="' + status + '"] svg';
  const observation = await page.waitForFunction(
    (selector) => {
      const svg = document.querySelector(selector);
      return svg && { shape: svg.innerHTML, color: getComputedStyle(svg).color };
    },
    selector,
    { timeout: 5000 }
  );
  try {
    return await observation.jsonValue();
  } finally {
    await observation.dispose();
  }
}

async function checkPair(page, fixture) {
  const heading = '#issue-execution-status';
  await page.locator(heading).getByText(fixture.label, { exact: true }).waitFor();
  const selector = rowSelector(fixture);
  const row = await revealInboxRow(page, fixture);
  const icon = await readIcon(page, selector, fixture.status);
  assert.equal(await row.getByRole('tooltip', { includeHidden: true }).textContent(), fixture.label);
  assert.deepEqual(await readIcon(page, heading, fixture.status), icon);
  return icon;
}

async function checkHoverAndFocus(page, row, { status, label }) {
  const tip = row.getByRole('tooltip', { includeHidden: true });
  assert.equal(await tip.textContent(), label);
  assert.ok((await row.getAttribute('aria-describedby'))?.split(' ').includes(await tip.getAttribute('id')));
  await row.locator('[data-execution-status="' + status + '"]').hover();
  await tip.waitFor({ state: 'visible' });
  await page.locator('#connection-status').hover();
  await tip.waitFor({ state: 'hidden' });
  await page.keyboard.press('Tab');
  await row.focus();
  assert.equal(await row.evaluate((link) => link.matches(':focus-visible')), true);
  await tip.waitFor({ state: 'visible' });
}

async function checkSelection(page, fixture) {
  await page.goto('/');
  const selector = rowSelector(fixture);
  const row = await revealInboxRow(page, fixture);
  const before = await readIcon(page, selector, fixture.status);
  const queueTile = page.locator(`#factory-queue-strip [data-queue-issue="${fixture.id}"]`);
  const queued = ['run', 'merge', 'implemented-merge'].includes(fixture.name);
  assert.equal(await queueTile.count(), Number(queued));
  assert.match(await row.ariaSnapshot(), new RegExp('link ".*' + fixture.title + '"'));
  assert.equal(await row.getAttribute('href'), '?issue=' + encodeURIComponent(fixture.id));
  await checkHoverAndFocus(page, row, fixture);
  await page.keyboard.press('Enter');
  await page.locator('#issue-title').getByText(fixture.title).waitFor();
  assert.deepEqual(await checkPair(page, fixture), before);
  await page.reload();
  await page.locator('#issue-title').getByText(fixture.title).waitFor();
  assert.deepEqual(await checkPair(page, fixture), before);
  return { status: fixture.status, label: fixture.label, ...before };
}

async function setUpQueues({ run, mergeBoss, batchBoss, service, hold }) {
  const [work, runFixture, merge, implementedMerge, contribution] = fixtures;
  await run.request({ issueId: runFixture.id, title: runFixture.title, createdBy: service.flows.runCapacity.session });
  await mergeBoss.enable();
  assert.equal(await mergeBoss.admission(hold, hold), true);
  for (const { id } of [merge, implementedMerge]) assert.equal(await mergeBoss.admission(id, id + '-merge'), false);
  await batchBoss.enable();
  assert.equal(await batchBoss.admission(contribution.id, contribution.id + '-merge'), true);
  await batchBoss.finish(contribution.id + '-merge', {
    result: { pr: 114, head: 'contribution-head', revision: 'integrated-contribution' },
  });
  const receipt = await batchBoss.contribution(contribution.id);
  assert.equal(receipt.status, 'Integrated');
  for (const fixture of [work, runFixture, merge, implementedMerge, contribution])
    await seedFlow(fixture, service, receipt);
  return receipt;
}

async function restoreTarget(boss, previous) {
  const current = await boss.store.get(boss.key);
  if (current)
    await boss.store.commit(
      'restore-fixture/' + randomUUID(),
      [{ key: boss.key, revision: current.revision }],
      [{ key: boss.key, value: previous?.value ?? null }]
    );
}

export async function inboxStatusBrowserChecks({ page, service, screenshot, output, candidate, sourceEnvironment }) {
  const { coordination } = await ensureProjectStores(service);
  const { repository } = bossDeliveryConfig(service.root);
  const run = bossRunQueue(coordination);
  const mergeBoss = new BossDelivery(coordination, repository, 'dev');
  const batchBoss = new BossDelivery(coordination, repository, bossBatchTarget);
  const targets = await Promise.all([mergeBoss.store.get(mergeBoss.key), batchBoss.store.get(batchBoss.key)]);
  const hold = 'fixture-inbox-merge-holder';
  service.serverControl.pause();
  try {
    await page.clock.install();
    const contribution = await setUpQueues({ run, mergeBoss, batchBoss, service, hold });
    const observed = {};
    for (const fixture of fixtures) observed[fixture.name] = await checkSelection(page, fixture);
    assert.deepEqual(observed.boss, observed.work);
    assert.equal(observed.run.shape, observed.merge.shape);
    assert.equal(observed.run.shape, observed['implemented-merge'].shape);
    assert.notEqual(observed.run.shape, observed.work.shape);
    await screenshot('inbox-implemented');
    const queuedRow = page.locator(rowSelector(fixtures[1]));
    const queued = queuedRow.locator('[data-execution-status="waiting-run"]');
    await queued.waitFor();
    assert.equal(await service.flows.runCapacity.cancel(fixtures[1].id), true);
    await queued.waitFor({ state: 'detached', timeout: 5000 });
    await queuedRow.locator('.status-icon').waitFor();
    const finalAttempt = 'inbox-fixture-final-merge';
    assert.equal(await batchBoss.admission(contribution.issue, finalAttempt, undefined, true), true);
    await deliverBatch(batchBoss, contribution.issue, {
      pr: 115,
      revision: 'delivered-batch',
      mergedAt: '2026-12-04T09:10:00.000Z',
    });
    await batchBoss.finish(finalAttempt);
    const delivered = { ...fixtures.at(-1), status: 'delivered', label: 'Delivered' };
    await page.clock.fastForward(60_000);
    observed.liveDelivery = await checkPair(page, delivered);
    assert.notEqual(observed.liveDelivery.shape, observed.boss.shape);
    assert.notEqual(observed.liveDelivery.color, observed.boss.color);
    observed.delivered = await checkSelection(page, delivered);
    await screenshot('inbox-delivered');
    writeFileSync(
      join(output, 'inbox-execution-status.json'),
      JSON.stringify({ candidate, sourceEnvironment, observed }, null, 2) + '\n'
    );
  } finally {
    await page.clock.setSystemTime(new Date());
    await run.cancel(fixtures[1].id);
    await restoreTarget(mergeBoss, targets[0]);
    await restoreTarget(batchBoss, targets[1]);
    for (const { id } of fixtures.slice(0, -1))
      if (service.flows.issues(id).length) await removeBrowserIssue(service.root, id);
    service.serverControl.play();
  }
}
