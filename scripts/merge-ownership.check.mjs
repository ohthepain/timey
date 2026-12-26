import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { assignmentFor, BossDelivery } from './factory-ui/boss-delivery.mjs';
import { FlowRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

const repository = 'ohthepain/timey';
const branch = 'number_2';
const initial = '0'.repeat(40);
const reported = [
  [497, 'bc0f14a7-c639-4ed5-ba84-73b090e03f56'],
  [492, '2fbe8a4a-6ec8-4dca-b2a5-1bfc6a7fc915'],
  [494, '28f95f56-db5d-4982-9dd6-1bd576eacfe0'],
  [498, 'd7d1f52b-d1b9-40d4-bcfc-97e58609ec40'],
  [499, '087aac6d-9817-40fc-980c-28e01a3b0273'],
];

async function client(root, [pr, attempt]) {
  const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'replay' });
  const coordination = createCoordination(recordStore(records, null));
  const projectStores = { coordination, flushProgress() {} };
  const capacity = new FlowRunCapacity({ service: { projectStores }, active: new Map(), store: { flush() {} } });
  const boss = new BossDelivery(coordination, repository, branch);
  const request = { issueId: 'issue-' + pr, attempt, directMaster: pr === 499, blockId: 'merge' };
  return { boss, capacity, queue: capacity.queue(), request, pr };
}

async function reserve(actor) {
  const { queue, capacity, request } = actor;
  const ticket = await queue.request(request);
  const slot = await queue.grant(ticket, capacity.session);
  assert.ok(slot);
  const owner = {
    runnerId: queue.store.runnerId,
    token: randomUUID(),
    attemptId: request.attempt,
    issueId: request.issueId,
  };
  const { expected, write } = await queue.bind(slot, owner);
  const key = 'claims/' + owner.issueId;
  await queue.store.commit(randomUUID(), [expected, { key, revision: null }], [write, { key, value: owner }]);
  capacity.flows.active.set(owner.issueId, { storeOwner: owner });
  actor.slot = slot;
}

async function enter(actor) {
  const { boss, request, capacity, slot } = actor;
  actor.admitted = await boss.requestSlot(request);
  const held = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const reason = actor.admitted ? 'CI' : 'Merge slot';
  const pending = capacity.checkpoint(slot, new AbortController().signal, reason, () => {
    held.resolve();
    return resume.promise;
  });
  actor.resume = () => {
    resume.resolve();
    return pending;
  };
  await Promise.race([held.promise, pending]);
}

const read = async (boss) => (await boss.store.get(boss.key)).value;

async function start(actors, { limit, ordered }) {
  const width = limit ?? actors.length;
  for (let index = 0; index < actors.length; index += width) {
    const wave = actors.slice(index, index + width);
    for (const actor of wave) await reserve(actor);
    const { entries } = await wave[0].queue.read();
    assert.equal(entries.filter((entry) => entry.state === 'granted').length, wave.length);
    if (ordered) {
      for (const actor of wave) await enter(actor);
    } else await Promise.all(wave.map(enter));
  }
}

async function verifyAndMark(actor, deliveries) {
  const { boss, request, pr } = actor;
  const { attempt, directMaster } = request;
  await actor.resume();
  if (!actor.admitted) assert.ok(await boss.requestSlot(request));
  const batch = await assignmentFor(boss, attempt);
  if (directMaster) assert.equal(batch, undefined);
  const destination = batch?.batch.branch ?? branch;
  const target = deliveries.findLast((event) => event.branch === destination)?.head ?? initial;
  const identity = {
    head: inputDigest({ pr, target }).slice(0, 40),
    target,
    pr,
    branch: destination,
  };
  const updates = [];
  const checks = [inputDigest({ pr, target: initial }).slice(0, 40)];
  if (target !== initial) {
    await boss.beginUpdate(attempt, { operation: 'push', ...identity, before: checks[0] });
    updates.push(identity.head);
    await boss.endUpdate(attempt);
    checks.push(identity.head);
  }
  await boss.grant(attempt, identity);
  await boss.markWrite(attempt, identity);
  const state = await read(boss);
  assert.deepEqual(state.writes[attempt], identity);
  assert.equal(state.writes[attempt].head, checks.at(-1));
  return { ...identity, attempt, updates, checks, holder: state.holder, writes: Object.keys(state.writes).length };
}

async function independentWork({ boss, queue }) {
  const other = new BossDelivery(boss.store, repository, 'release');
  assert.ok(await other.admission('other', 'independent'));
  const work = await queue.request({ issueId: 'work', blockId: 'work' });
  const granted = await queue.grant(work, 'worker');
  assert.ok(granted);
  assert.equal((await read(other)).holder, 'independent');
  await queue.transition(granted);
  await other.finish('independent');
}

async function replay(actors, options) {
  const [{ boss, queue }] = actors;
  await queue.configure(options.limit);
  if (options.existing)
    await boss.save(null, { ...boss.scope, managed: false, active: [], queue: [], holder: null, writes: {} });
  if (options.batching) await boss.enable({ batching: true });
  await start(actors, options);
  const { active, holder, queue: entries } = await read(boss);
  const waiting = entries.filter((entry) => entry.state === 'waiting').map((entry) => entry.attempt);
  const events = [];
  for (const actor of actors.filter((actor) => actor.admitted)) {
    events.push(await verifyAndMark(actor, []));
    await actor.queue.transition(actor.slot);
  }
  const held = { active, holder, waiting, writes: Object.keys((await read(boss)).writes).length };
  console.log(JSON.stringify({ options, held, events }));
  assert.equal(held.writes, 1);
  assert.deepEqual(active, [holder]);
  assert.equal(waiting.length, actors.length - 1);
  await independentWork(actors[0]);
  await actors
    .find((actor) => actor.admitted)
    .boss.finish(holder, { result: { ...events[0], revision: events[0].head } });
  for (const attempt of waiting) {
    const actor = actors.find((row) => row.request.attempt === attempt);
    const event = await verifyAndMark(actor, events);
    events.push(event);
    await actor.boss.finish(attempt, { result: { ...event, revision: event.head } });
    await actor.queue.transition(actor.slot);
  }
  assert.deepEqual((await read(boss)).active, []);
  assert.deepEqual((await read(boss)).queue, []);
  assert.equal(new Set(events.map((event) => event.attempt)).size, actors.length);
  assert.ok(events.every((event) => event.holder === event.attempt && event.writes === 1));
  assert.equal(events[0].updates.length, 0);
  assert.ok(events.every((event) => event.updates.length <= 1 && event.checks.length === event.updates.length + 1));
  assert.equal(
    events.some((event) => event.branch !== branch),
    Boolean(options.batching)
  );
  console.log(JSON.stringify({ options, handoffs: events }));
}

for (const options of [
  { limit: null, existing: true, ordered: true },
  { limit: null, existing: true },
  { limit: 1 },
  { limit: 2 },
  { limit: 5 },
  { limit: 5, batching: true, ordered: true },
  { limit: null, stress: true },
]) {
  test('Merge ownership replay ' + JSON.stringify(options), async (t) => {
    const evidence = join(process.cwd(), '.issues/evidence');
    await mkdir(evidence, { recursive: true });
    const root = await mkdtemp(join(evidence, 'merge-replay-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const attempts = [...reported];
    if (options.stress) while (attempts.length < 20) attempts.push([500 + attempts.length, randomUUID()]);
    const actors = await Promise.all(attempts.map((row) => client(root, row)));
    await replay(actors, options);
  });
}
