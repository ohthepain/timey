import test from 'node:test';
import { pullRequest, review } from './boss-merge-order-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

async function fixture(t) {
  await mkdir('.issues/evidence', { recursive: true });
  const root = await mkdtemp('.issues/evidence/order-');
  t.after(() => rm(root, { recursive: true, force: true }));
  return async (time, runnerId) => {
    const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'order' });
    const store = createCoordination(recordStore(records, null), { runnerId });
    store.now = () => '2026-12-31T03:' + time + 'Z';
    return new BossDelivery(store, 'fixture/timey', 'dev');
  };
}

function request(issueId, attempt) {
  return {
    issueId,
    attempt,
    blockId: 'merge',
    candidate: { branch: 'issue-' + issueId, commit: issueId, tree: issueId },
  };
}

async function publish(boss, issues, pr) {
  await boss.setMaxIssuesPerPr(issues.length);
  const entries = issues.map((id) => request(id, 'initial-' + id));
  for (const entry of entries) await boss.requestDelivery(entry);
  const [lead] = entries;
  const group = await boss.deliveryGroup(lead);
  assert.deepEqual(group.members, issues);
  await boss.updateDelivery(lead, { pr: pullRequest(boss.scope.repository, pr) });
  return lead;
}

test('Dec 31 restart keeps PR 649 ahead of faster PR 650 across repeated drains', async (t) => {
  const open = await fixture(t);
  const first = await open('45:00');
  const later = await publish(first, ['626', '623', '655'], 650);
  await first.releaseDelivery(later.attempt);
  await review(first, later, 650);
  const original = await publish(first, ['638', '654'], 649);
  assert.ok(await first.admission('638', original.attempt));
  const drain = await open('47:25', first.store.runnerId);
  await drain.finish(original.attempt, { paused: true, restart: true });
  await drain.releaseDelivery(original.attempt, { restart: true });
  const fast = request('626', 'fast');
  const worker = await open('48:38');
  assert.equal(await worker.requestDelivery(fast), false);
  const slow = await open('48:46');
  await slow.recover(original.attempt);
  const decision = await open('49:08', worker.store.runnerId);
  assert.equal(await decision.requestDelivery(fast), false);
  const state = async () => (await decision.store.get(decision.key)).value;
  assert.equal((await state()).deliveries.find((row) => row.issue === '638').state, 'paused');
  const resumed = await open('49:32');
  const lead = request('638', 'resuming');
  assert.ok(await resumed.requestDelivery(lead));
  assert.ok(await resumed.admission('638', lead.attempt));
  await assert.rejects(decision.requestDelivery(request('638', 'competing')), { code: 'BOSS_NOT_OWNER' });
  assert.deepEqual((await state()).active, [lead.attempt]);
  await resumed.finish(lead.attempt, { paused: true, restart: true });
  await resumed.releaseDelivery(lead.attempt, { restart: true });
  assert.equal(await decision.requestDelivery(fast), false);
  await deliverAgain(resumed, request('638', 'last'), ['638', '654']);
  await deliverAgain(decision, fast, ['626', '623', '655']);
  assert.deepEqual((await state()).active, []);
});

async function deliverAgain(boss, entry, members) {
  assert.ok(await boss.requestDelivery(entry));
  assert.deepEqual((await boss.deliveryGroup(entry)).members, members);
  assert.ok(await boss.admission(entry.issueId, entry.attempt));
  await boss.updateDelivery(entry, { receipt: { revision: entry.issueId } });
  await boss.finish(entry.attempt);
}

test('deliberate pause, cancellation and blocked final skip ahead to one valid owner', async (t) => {
  const open = await fixture(t);
  const boss = await open('47:25');
  assert.ok(await boss.admission('638', 'original'));
  await boss.finish('original', { paused: true });
  assert.equal(await boss.admission('blocked', 'final', undefined, 'missing'), false);
  assert.ok(await boss.admission('626', 'next'));
  assert.equal(await boss.admission('638', 'old'), false);
  assert.equal(await boss.admission('638', 'duplicate'), false);
  assert.equal(await boss.admission('cancelled', 'cancel'), false);
  await boss.remove('cancelled', 'cancel');
  const read = async () => (await boss.store.get(boss.key)).value;
  assert.deepEqual((await read()).active, ['next']);
  await boss.finish('next');
  assert.ok(await boss.admission('638', 'old'));
  assert.equal(await boss.admission('638', 'duplicate'), false);
  assert.deepEqual((await read()).active, ['old']);
});

test('waiting workers keep relative priority while reconnecting in reverse order', async (t) => {
  const open = await fixture(t);
  const boss = await open('47:25');
  await boss.admission('638', 'owner');
  for (const id of ['626', 'later']) {
    assert.equal(await boss.admission(id, id), false);
    await boss.finish(id, { paused: true, restart: true });
  }
  await boss.finish('owner');
  const restarted = await open('48:38');
  assert.equal(await restarted.admission('later', 'fast'), false);
  assert.ok(await restarted.admission('626', 'slow'));
  await restarted.finish('slow');
  assert.ok(await restarted.admission('later', 'fast'));
});

for (const action of ['stop', 'remove'])
  test(action + ' cancels restart priority without reviving the retired attempt', async (t) => {
    const boss = await (await fixture(t))('47:25');
    const lead = await publish(boss, ['638', '654'], 649);
    await boss.admission('638', lead.attempt);
    await boss.finish(lead.attempt, { paused: true, restart: true });
    await boss.releaseDelivery(lead.attempt, { restart: true });
    const next = { ...request('626', 'new'), solo: true };
    assert.equal(await boss.requestDelivery(next), false);
    if (action === 'remove') await boss.remove('638', lead.attempt);
    else await boss.holdMember('638');
    assert.ok(await boss.requestDelivery(next));
    assert.ok(await boss.admission('626', 'new'));
    await assert.rejects(boss.requestDelivery(lead), { code: 'BOSS_NOT_OWNER' });
    assert.deepEqual((await boss.store.get(boss.key)).value.active, ['new']);
  });
