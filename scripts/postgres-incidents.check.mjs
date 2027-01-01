import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deliveryGrantChecks } from './factory-ui/boss-ready-delivery.mjs';
import { withPostgresAttempt } from './factory-ui/stores/postgres-context.mjs';
import { fixture, incident } from './postgres-incidents-fixture.mjs';

function publish(store, id) {
  const ticket = {
    id,
    state: 'queued',
    delivery: { repository: 'fixture/private-repository', branch: 'private-branch' },
  };
  return withPostgresAttempt(id, 'publish', 'execution', () => deliveryGrantChecks(store, ticket));
}
function merge(store, id) {
  return withPostgresAttempt(id, 'merge', 'boss-slot-wait', () => store.get('claims/private-claim'));
}

async function until(read) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(30);
  }
  assert.fail('Timed out waiting for pool evidence');
}

async function saturate({ admin, store }, prefix) {
  await admin.query('BEGIN; LOCK TABLE factory.store_records IN ACCESS EXCLUSIVE MODE');
  const reads = Promise.all(
    Array.from({ length: 10 }, (_, i) => (i % 2 ? publish(store, prefix + i) : merge(store, prefix + i)))
  );
  const pids = await until(async () => {
    const { rows } = await admin.query('SELECT pid FROM pg_locks WHERE relation=$1::regclass AND NOT granted', [
      'factory.store_records',
    ]);
    if (rows.length === 10) return rows.map((row) => row.pid);
  });
  return { reads, pids };
}

function assertWindow(record) {
  const samples = record.history.filter((e) => e.type === 'sample');
  const span = record.at - samples[0].at;
  assert.ok(span > 29000 && span <= 30000, String(span));
  assert.ok(record.history.every((e) => record.at - e.at <= 30000));
  assert.ok(record.holders.every((h) => h.ageMs > 30000 && h.checkoutId));
  console.log({
    oldestSampleMs: span,
    samples: samples.length,
    oldestHolderMs: Math.max(...record.holders.map((h) => h.ageMs)),
  });
}

function assertLock(record, pids, blocker) {
  const observation = record.observations.find((o) => o.status === 'ok');
  assert.deepEqual(new Set(record.holders.map((h) => h.pid)), new Set(pids));
  assert.deepEqual(new Set(observation.backends.map((b) => b.pid)), new Set(pids));
  for (const b of observation.backends) {
    assert.ok(b.transactionAgeMs >= 30000);
    assert.equal(b.waitEventType, 'Lock');
    assert.equal(b.waitEvent, 'relation');
    assert.ok(b.blockingPids.includes(blocker));
  }
  console.log({ blocker, pids, example: observation.backends[0] });
}

function assertWaiting(record, attemptId, block, phase, recordCategory) {
  assert.equal(record.attemptId, attemptId);
  assert.equal(record.block, block);
  assert.equal(record.phase, phase);
  assert.equal(record.recordCategory, recordCategory);
  assert.equal(record.operation, 'Read Factory store record');
  assert.ok(record.poolId);
  assert.equal(record.limit, 10);
  assert.equal(record.totalCount, 10);
  assert.equal(record.idleCount, 0);
  assert.ok(record.waitingCount >= 1);
  assert.equal(record.outcome, 'pending');
}

async function checkTimeout({ root, admin, store }, pids) {
  const failed = assert.rejects(merge(store, 'timeout'), { postgresReason: 'pool-timeout' });
  const pending = await until(
    () => incident(root, 'timeout')?.observations.find((o) => o.status === 'ok') && incident(root, 'timeout')
  );
  assertWaiting(pending, 'timeout', 'merge', 'boss-slot-wait', 'claim');
  assertWindow(pending);
  assertLock(pending, pids, admin.processID);
  await failed;
  const result = incident(root, 'timeout');
  assert.equal(result.waitId, pending.waitId);
  assert.equal(result.outcome, 'pool-timeout');
  assert.ok(result.waitMs >= 4990);
  console.log({ timeoutMs: result.waitMs, thresholdMs: pending.at - pending.startedAt, waiting: pending.waitingCount });
}

async function checkRelease({ root, admin, store }, reads) {
  const requests = Promise.all([publish(store, 'slow'), publish(store, 'second'), merge(store, 'poll')]);
  const pending = await until(() => incident(root, 'poll') && incident(root, 'second') && incident(root, 'slow'));
  assertWaiting(pending, 'slow', 'publish', 'execution', 'target');
  assert.ok(pending.at - pending.startedAt >= 249);
  assert.ok(pending.holders.every((h) => !h.releasedAt));
  await delay(20);
  await admin.query('COMMIT');
  await Promise.all([reads, requests]);
  const result = await until(() => {
    const current = incident(root, 'slow');
    return current.holders.every((h) => h.releasedAt > pending.at) && current;
  });
  assert.equal(result.waitId, pending.waitId);
  assert.equal(result.outcome, 'acquired');
  assert.ok(result.waitMs >= 250);
  assert.equal(incident(root, 'timeout').poolId, result.poolId);
  assert.equal(incident(root, 'second').outcome, 'acquired');
  assert.equal(incident(root, 'poll').recordCategory, 'claim');
  assert.doesNotMatch(JSON.stringify(result), /private-|postgresql:|SELECT |store_records/i);
  console.log({
    acquiredMs: result.waitMs,
    thresholdAt: pending.at,
    firstRelease: Math.min(...result.holders.map((h) => h.releasedAt)),
  });
}

async function checkStall({ root, store }) {
  const pending = merge(store, 'loop');
  await Promise.resolve();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 430);
  await pending;
  const result = incident(root, 'loop');
  assert.equal(result.outcome, 'acquired');
  assert.ok(result.waitMs >= 420);
  assert.equal(result.holders.length, 0);
  const releases = result.history.filter((e) => e.type === 'release' && e.ageMs > 30000);
  assert.equal(releases.length, 10);
  assert.ok(releases.every((e) => e.pid && e.attemptId.startsWith('held-')));
  for (const type of ['wait', 'acquire', 'query', 'release'])
    assert.ok(result.history.some((event) => event.type === type));
  const delayMs = Math.max(...result.history.filter((e) => e.type === 'sample').map((e) => e.loopDelayMs));
  assert.ok(delayMs >= 200);
  console.log({ stalledMs: result.waitMs, delayMs, holders: result.holders.length });
}

async function checkObserver(db, status) {
  const { admin, root, store } = db;

  const { reads } = await saturate(db, status + '-');
  const pending = publish(store, status);
  await until(() => incident(root, status)?.observations.some((o) => o.status === status));
  await admin.query('COMMIT');
  await Promise.all([reads, pending]);
  assert.equal(incident(root, status).outcome, 'acquired');
}

test('queued publication and Merge polling retain a lock timeline across timeout and recovery', async (t) => {
  const db = await fixture(t);
  const { store, root } = db;
  const start = performance.now();
  await Promise.all([publish(store, 'a'), publish(store, 'b'), merge(store, 'c')]);
  const fastMs = performance.now() - start;
  assert.ok(fastMs < 250);
  for (const id of ['a', 'b', 'c']) assert.equal(incident(root, id), undefined);
  console.log({ fastMs });
  const { reads, pids } = await saturate(db, 'held-');
  await delay(31000);
  await checkTimeout(db, pids);
  await checkRelease(db, reads);
  await checkStall(db);
  await db.admin.query('ALTER ROLE runner CONNECTION LIMIT 10');
  await checkObserver(db, 'unavailable');
  await db.admin.query('ALTER ROLE runner CONNECTION LIMIT -1');
  await db.admin.query('REVOKE SELECT ON pg_stat_activity FROM PUBLIC');
  await checkObserver(db, 'restricted');
});
