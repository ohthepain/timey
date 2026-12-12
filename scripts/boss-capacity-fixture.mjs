import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { FlowRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { runRequestKey } from './factory-ui/boss-chat.mjs';

async function retain(store, key, value) {
  await store.commit(randomUUID(), [{ key, revision: null }], [{ key, value }]);
  return value;
}

async function observe(store, key) {
  const end = Date.now() + 120_000;
  do {
    const record = await store.get(key);
    if (record) return record.value;
    await delay(100);
  } while (Date.now() < end);
  throw Error('Timed out waiting for fixture record ' + key);
}

async function bind(queue, slot) {
  const owner = { issueId: slot.issueId, runnerId: slot.runnerId, attemptId: randomUUID(), token: randomUUID() };
  const binding = await queue.bind(slot, owner);
  const key = 'claims/' + owner.issueId;
  await queue.store.commit(
    randomUUID(),
    [binding.expected, { key, revision: null }],
    [binding.write, { key, value: owner }]
  );
  return owner;
}

async function checkpoint(queue, slot, session, ci) {
  const { store } = queue;
  const owner = await bind(queue, slot);
  const key = 'proof/checkpoint';
  const evidence = {
    owner,
    pendingJob: ci.pending,
    ticket: slot.id,
    grant: (await store.get(runRequestKey(slot))).value,
  };
  const capacity = new FlowRunCapacity({
    active: new Map([[slot.issueId, { storeOwner: owner }]]),
    service: {
      projectStores: { coordination: store, flushProgress: async (current) => assert.deepEqual(current, owner) },
    },
    store: { flush: async () => retain(store, key, evidence) },
  });
  capacity.session = session;
  await capacity.checkpoint(slot, new AbortController().signal, 'Waiting for fixture CI', async () => {
    const waiting = await queue.find(slot.issueId);
    assert.equal(waiting.state, 'waiting');
    assert.deepEqual((await store.get(key)).value, evidence);
    await retain(store, 'proof/released', waiting);
    await observe(store, 'proof/used-slot');
    await retain(store, 'proof/completed-job', await ci.wait());
  });
  const resumed = await queue.find(slot.issueId);
  assert.equal(resumed.state, 'granted');
  assert.equal(resumed.owner.attemptId, owner.attemptId);
  assert.deepEqual((await store.get(key)).value, evidence);
  await retain(store, 'proof/resumed', resumed);
  // Leave the bound claim behind as an interrupted runner would.
}

async function queuedStop(queue, ticket, session) {
  const stopped = await queue.request({ issueId: 'stopped' });
  assert.equal(await queue.grant(stopped, session), undefined);
  assert.equal(await queue.cancel(stopped.issueId, stopped.id), true);
  await retain(queue.store, 'proof/stopped', stopped);
  await observe(queue.store, 'proof/released');
  const slot = await queue.grant(ticket, session);
  assert.equal(slot.id, ticket.id);
  assert.equal(await queue.transition(slot), true);
  await retain(queue.store, 'proof/used-slot', slot);
}

export async function contend(store, role, identity, pendingCheck) {
  assert.ok(['a', 'b'].includes(role));
  const other = role === 'a' ? 'b' : 'a';
  const queue = bossRunQueue(store);
  const session = randomUUID();
  await retain(store, 'runner/' + role, { ...identity, session });
  if (role === 'a') await retain(store, 'proof/limit', await queue.configure(1));
  await observe(store, 'proof/limit');
  const ticket = await queue.request({ issueId: 'runner-' + role });
  await retain(store, 'ready/' + role, ticket);
  await observe(store, 'ready/' + other);
  const peer = await observe(store, 'runner/' + other);
  assert.notEqual(peer.task, identity.task);
  assert.deepEqual(peer.candidate, identity.candidate);
  const slot = await queue.grant(ticket, session);
  await retain(store, 'race/' + role, { granted: Boolean(slot), ticket: ticket.id });
  assert.notEqual((await observe(store, 'race/' + other)).granted, Boolean(slot));
  const saved = await queue.read();
  assert.equal(saved.limit, 1);
  assert.equal(saved.entries.filter(({ state }) => state === 'granted').length, 1);
  if (!slot) return queuedStop(queue, ticket, session);
  await observe(store, 'proof/stopped');
  return checkpoint(queue, slot, session, pendingCheck());
}

export async function afterRestart(store, role, identity) {
  const runner = await observe(store, 'runner/' + role);
  assert.deepEqual(identity.candidate, runner.candidate);
  const resumed = await observe(store, 'proof/resumed');
  assert.equal(resumed.runnerId, store.runnerId, 'Restart the winning fixture runner');
  const queue = bossRunQueue(store);
  assert.equal((await queue.find(resumed.issueId)).id, resumed.id);
  const { entries } = await queue.reconcile(randomUUID(), () => false);
  assert.deepEqual(entries, []);
  const stopped = await observe(store, 'proof/stopped');
  assert.equal((await store.get(runRequestKey(stopped))).value.outcome, undefined);
  assert.deepEqual((await store.get('claims/' + resumed.issueId)).value, resumed.owner);
  return retain(store, 'proof/restart', { ...identity, entries, staleTicket: resumed.id, stoppedTicket: stopped.id });
}

export async function mergeOrder(store, repository, branch) {
  const boss = new BossDelivery(store, repository, branch);
  await boss.enable();
  assert.equal(await boss.admission('first', 'first-merge'), true);
  assert.equal(await boss.admission('second', 'second-merge'), false);
  const before = (await store.get(boss.key)).value.holder;
  await boss.finish('first-merge');
  assert.equal(await boss.admission('second', 'second-merge'), true);
  const after = (await store.get(boss.key)).value.holder;
  assert.deepEqual([before, after], ['first-merge', 'second-merge']);
  await boss.finish('second-merge');
  return retain(store, 'proof/merge-order', { before, after });
}
