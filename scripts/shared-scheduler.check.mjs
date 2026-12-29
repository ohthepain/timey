import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import test from 'node:test';

const historical = (name) => import(resolve('scripts/factory-ui', name + '.mjs'));
const { BossDelivery } = await historical('boss-delivery');
const { bossRunQueue } = await historical('boss-run-queue');
const { createCoordination, inputDigest } = await historical('stores/coordination');
const { openFilesRecords } = await historical('stores/providers/files');
const { recordStore } = await historical('stores/providers/records');
const { deliveryExplanation } = await historical('delivery-explanation');

function candidate(issue) {
  return { branch: issue, workAttempt: 'work-' + issue, commit: issue, tree: issue, checkpoint: 'saved-' + issue };
}

const leader = { issueId: '601', attempt: 'publish-601', blockId: 'publish', candidate: candidate('601') };

async function scheduler(t, limit) {
  const evidence = resolve('.issues/evidence');
  await mkdir(evidence, { recursive: true });
  const root = await mkdtemp(join(evidence, 'scheduler-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let elapsed = 0;
  const now = () => new Date(Date.UTC(2026, 11, 29) + elapsed).toISOString();
  const scope = { repository: 'example/timey', branch: 'number_2' };
  async function runner() {
    const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'replay' });
    const store = createCoordination(recordStore(records, null), { now });
    const checkReady = async (ticket) => assert.deepEqual(ticket.delivery.candidate, candidate(ticket.issueId));
    return new BossDelivery(store, scope.repository, scope.branch, undefined, checkReady);
  }
  const boss = await runner();
  const other = await runner();
  assert.notEqual(boss.store.runnerId, other.store.runnerId);
  await boss.setMaxIssuesPerPr(limit);
  const queue = bossRunQueue(other.store);
  await queue.configure(1);
  const busy = await queue.request({ kind: 'action', issueId: 'busy' });
  assert.ok(await queue.grant(busy, 'busy'));
  const arrive = async (issueId, ms) => {
    elapsed = ms;
    const ticket = await queue.request({
      kind: 'route',
      issueId,
      blockId: 'publish',
      title: issueId,
      delivery: { ...scope, candidate: candidate(issueId) },
    });
    assert.equal(await queue.grant(ticket, 'waiting'), undefined);
  };
  const poll = async (ms) => {
    elapsed = ms;
    return boss.requestDelivery(leader);
  };
  const visible = async () => (await boss.readyDeliveries()).map((row) => row.issue);
  assert.equal(await poll(0), false);
  return { boss, other, queue, arrive, poll, visible, now };
}

test('the last millisecond counts and a late queued Work result remains available', async (t) => {
  const { boss, arrive, poll, visible, now } = await scheduler(t, 4);
  await arrive('600', 29999);
  assert.deepEqual(await visible(), ['600']);
  assert.deepEqual(await boss.pollDelivery(leader), { admitted: false, retryMs: 1 });
  await arrive('602', 30001);
  assert.ok(await poll(30001));
  const group = await boss.deliveryGroup(leader);
  assert.deepEqual(group.members, ['601', '600']);
  assert.equal(group.admittedAt, now());
  assert.deepEqual(await visible(), ['602']);
});

test('two runners fill early before individual Publish grants and preserve overflow order', async (t) => {
  const { boss, other, arrive, visible, poll, now } = await scheduler(t, 3);
  for (const [i, id] of ['600', '602', '604', '603'].entries()) await arrive(id, i + 1);
  assert.deepEqual(await visible(), ['600', '602', '604', '603']);
  assert.ok(await poll(5));
  const group = await other.deliveryGroup(leader);
  assert.equal(group.admittedAt, now());
  assert.deepEqual(deliveryExplanation(group).members, ['601', '600', '602']);
  assert.deepEqual(await visible(), ['604', '603']);
  await boss.checkQueuedMembers(group);
  await boss.updateDelivery(leader, { members: ['601', '602'], conflicts: { 600: 'Decision pending' } });
  await boss.updateDelivery(leader, { pr: { pr: 617 } });
  await boss.updateDelivery(leader, { receipt: { pr: 617, revision: 'merged' } });
  const history = deliveryExplanation(await other.deliveryGroup(leader));
  assert.deepEqual(history.selected, ['601', '600', '602']);
  assert.deepEqual(history.members, ['601', '602']);
  assert.deepEqual(
    history.omissions.filter((row) => row.phase === 'Assembly'),
    [{ issue: '600', phase: 'Assembly', reason: 'Selected then deferred by conflict' }]
  );
  t.diagnostic(JSON.stringify(history));
});

test('stale Publish claims cannot fill a group, cancelled queued Work cannot publish', async (t) => {
  const { boss, other, queue, arrive, poll, visible } = await scheduler(t, 3);
  const owner = { runnerId: other.store.runnerId, issueId: 'stale', attemptId: 'old', token: 'stale-token' };
  await other.store.acquire(owner, 'claim');
  await other.requestDelivery({
    issueId: owner.issueId,
    attempt: owner.attemptId,
    claim: inputDigest(owner.token),
    blockId: 'publish',
    candidate: candidate('stale'),
  });
  await other.store.release(owner, 'released');
  await arrive('600', 1000);
  assert.equal(await poll(2000), false);
  assert.deepEqual(await visible(), ['600']);
  assert.ok(await poll(30000));
  const group = await boss.deliveryGroup(leader);
  assert.deepEqual(group.members, ['601', '600']);
  assert.ok(await queue.cancel('600'));
  await assert.rejects(boss.checkQueuedMembers(group), { code: 'BOSS_NOT_OWNER' });
});
