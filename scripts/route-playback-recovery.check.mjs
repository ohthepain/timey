import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { createBossAutoRestart } from './factory-ui/boss-auto-restart.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { readJson, writeJson } from './factory-ui/common.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { fixture, until } from './run-queue-fixture.mjs';

async function recoveryFixture(t) {
  const { stores, queue, open, seed } = await fixture(t);
  const old = bossRunQueue(createCoordination(queue.store.records, { runnerId: 'original' }));
  const { blockId } = await seed('A', 'backlog', undefined, { merge: true });
  await stores.refresh();
  const flows = open();
  const { revision } = flows.read(flows.selected('A'));
  const decision = { issueId: 'A', action: 'play', generation: 'first', runId: 'play-A', runnerId: 'original' };
  const save = async (generation) => {
    const key = 'route-playback/A';
    const prior = await queue.store.get(key);
    await queue.store.commit(
      'play-' + generation,
      [{ key, revision: prior?.revision ?? null }],
      [{ key, value: { ...decision, generation } }]
    );
  };
  await save('first');
  const ticket = await old.request({
    issueId: 'A',
    kind: 'route',
    blockId,
    revision,
    runId: decision.runId,
    playbackGeneration: decision.generation,
  });
  const dispatched = [];
  flows.resumeRunRequest = async (slot) => dispatched.push(slot.id);
  return { flows, queue, old, ticket, save, dispatched, pump: () => pumpRunCapacity(flows.runCapacity) };
}

test('replacement rediscovers an unowned Merge ticket once through concurrent recovery and a second pump', async (t) => {
  const { queue, ticket, dispatched, pump } = await recoveryFixture(t);
  await Promise.all([pump(), pump()]);
  if (dispatched.length)
    await until(
      () => queue.find('A'),
      (slot) => !slot
    );
  await pump();
  assert.deepEqual(dispatched, [ticket.id]);
  assert.equal(await queue.find('A'), undefined);
});

test('a saved owner or a later Play blocks a foreign ticket on the same flow revision', async (t) => {
  const { queue, ticket, save, dispatched, pump } = await recoveryFixture(t);
  const owner = { issueId: 'A', attemptId: 'current', runnerId: 'original', token: 'owned' };
  await queue.store.acquire(owner, 'acquire-A');
  await pump();
  assert.equal((await queue.find('A')).id, ticket.id);
  await save('second');
  await queue.store.release(owner, 'release-A');
  await pump();
  assert.deepEqual(dispatched, []);
  assert.equal(await queue.find('A'), undefined);
});

test('a timed out foreign Merge reservation alone never authorizes replacement', async (t) => {
  const { old, queue, ticket, dispatched, pump } = await recoveryFixture(t);
  const grant = await old.grant(ticket, 'original-session');
  t.mock.method(Date, 'now', () => grant.reservedUntil + 1);
  await pump();
  assert.deepEqual(dispatched, []);
  assert.equal((await queue.find('A')).reservation, grant.reservation);
});

test('Update retains failed restoration reads and Boss retries without duplicating accepted playback after a second crash', async (t) => {
  const { service, open } = await fixture(t);
  const flows = open();
  service.store.directory = join(service.root, '.issues');
  service.runtimeIdentity = { checkout: service.root, revision: 'updated' };
  service.serverControl = { phase: () => 'idle', status: () => ({ phase: 'idle' }) };
  const path = join(service.store.directory, 'boss-auto-restart.json');
  const playbacks = [['A', { mode: 'playing', runId: 'play-A' }]];
  writeJson(path, [{ id: 'update', source: 'update', phase: 'completed', playbacks }]);
  const accepted = [];
  const restore = async (saved) => accepted.push(...saved);
  service.autoRestart = createBossAutoRestart(service);
  let unavailable = true;
  await assert.rejects(
    service.autoRestart.ready(async (saved) => {
      if (unavailable) throw Object.assign(Error('failed restoration read'), { code: 'STORE_UNAVAILABLE' });
      await restore(saved);
    }),
    /failed restoration read/
  );
  assert.deepEqual(readJson(path)[0].playbacks, playbacks);
  unavailable = false;
  const stop = startBossRuntime(service, () => flows, true);
  try {
    await until(
      () => readJson(path)[0].playbacks,
      (list) => !list.length
    );
    await until(
      () => service.bossBusy(),
      (busy) => !busy
    );
  } finally {
    stop();
  }
  await createBossAutoRestart(service).ready(restore);
  assert.deepEqual(accepted, playbacks);
});

test('a failed restoration read after grant keeps the exact ticket until retry', async (t) => {
  const { flows, queue, ticket, dispatched, pump } = await recoveryFixture(t);
  const resume = flows.resumeRunRequest;
  flows.resumeRunRequest = async () => {
    throw Object.assign(Error('database offline'), { code: 'STORE_UNAVAILABLE' });
  };
  await pump();
  await until(
    () => queue.find('A'),
    (entry) => entry?.state === 'queued' && !flows.runCapacity.slots.has('A')
  );
  assert.equal((await queue.find('A')).id, ticket.id);
  flows.resumeRunRequest = resume;
  await pump();
  await until(
    () => queue.find('A'),
    (entry) => !entry
  );
  assert.deepEqual(dispatched, [ticket.id]);
});
