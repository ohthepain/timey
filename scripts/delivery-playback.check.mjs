import { deliveryDispatch } from './factory-ui/route-playback.mjs';
import { destination, runner } from './delivery-fixture.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { assembleDelivery } from './factory-ui/shared-delivery.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { openPostgresRecords } from './factory-ui/stores/providers/postgres.mjs';

async function setup(t, connectionString) {
  await mkdir('.issues/evidence', { recursive: true });
  const root = await mkdtemp('.issues/evidence/playback-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { root, projectId: randomUUID() };
  const records = connectionString
    ? await openPostgresRecords({ kind: 'postgres', id: 'coordination', connectionString }, options)
    : await openFilesRecords({ id: 'coordination' }, options);
  if (connectionString) t.after(() => records.close());
  const store = createCoordination(recordStore(records, null), { now: () => '2026-12-29T00:00:00.000Z' });
  const boss = new BossDelivery(store, 'example/project', 'dev');
  await boss.setMaxIssuesPerPr(2);
  const requests = Array.from('ABCDE', (issueId) => ({
    issueId,
    attempt: 'publish-' + issueId,
    candidate: { branch: issueId, commit: issueId, tree: issueId },
    playbackGeneration: 1,
  }));
  async function decide(issueId, action, generation) {
    const key = 'route-playback/' + issueId;
    const revision = (await store.get(key))?.revision ?? null;
    await store.commit(randomUUID(), [{ key, revision }], [{ key, value: { issueId, generation, action } }]);
  }
  for (const request of requests) await decide(request.issueId, 'play', 1);
  return { boss, requests, decide };
}

for (const [id, action] of [
  ['A', 'pause'],
  ['B', 'stop'],
]) {
  test(action + ' ' + id + ' before publication reselects eligible work and retires the old assembly', async (t) => {
    const { boss, requests, decide } = await setup(t);
    const [a, b, c, d, e] = requests;
    for (const item of [a, b, c, d]) await boss.requestDelivery(item);
    const independent = new BossDelivery(boss.store, 'example/project', 'other');
    assert.ok(await independent.requestDelivery({ ...e, solo: true }));
    const { id: groupId } = await boss.deliveryGroup(a);
    await boss.updateDelivery(a, { assembly: { commit: 'AB', tree: 'AB' }, verificationMs: 150 });
    await decide(id, action, 2);
    const held = id === 'A' ? a : b;
    await assert.rejects(boss.requestDelivery(held), { code: 'BOSS_NOT_OWNER' });
    await boss.holdMember(id);
    await boss.holdMember(id);
    const lead = id === 'A' ? b : a;
    await boss.requestDelivery(lead);
    const group = await boss.deliveryGroup(lead);
    assert.notEqual(group.id, groupId);
    assert.deepEqual(group.members, [lead.issueId, 'C']);
    assert.equal(group.assembly, undefined);
    assert.equal(group.verificationMs, undefined);
    await assert.rejects(boss.updateDelivery({ ...a, groupId }, { pr: { pr: 628 } }), { code: 'BOSS_NOT_OWNER' });
    const saved = (await boss.store.get(boss.key)).value.deliveries;
    assert.deepEqual(saved.find((item) => item.issue === id).candidate, held.candidate);
    assert.equal(saved.find((item) => item.issue === 'D').state, 'waiting');
    await independent.assertDelivery(e);
    await decide(id, 'play', 3);
    await assert.rejects(boss.requestDelivery(held), { code: 'BOSS_NOT_OWNER' });
  });
}

test('pending creation and published PR retain credit while both members are held', async (t) => {
  const {
    boss,
    requests: [a, b],
    decide,
  } = await setup(t);
  await boss.requestDelivery(a);
  await boss.requestDelivery(b);
  const group = await boss.deliveryGroup(a);
  await boss.updateDelivery(a, { publicationPending: true });
  await decide('B', 'pause', 2);
  await boss.holdMember('B');
  const pr = { pr: 628, head: 'AB', sharedDelivery: { members: ['A', 'B'] } };
  await boss.updateDelivery(a, { pr });
  await decide('A', 'stop', 2);
  await boss.holdMember('A');
  const frozen = await boss.deliveryGroup(b);
  assert.equal(frozen.id, group.id);
  assert.equal(frozen.leader, 'A');
  assert.deepEqual(frozen.pr, pr);
  assert.deepEqual(frozen.selected, group.selected);
  await decide('B', 'play', 3);
  await assert.rejects(boss.requestDelivery(a), { code: 'BOSS_NOT_OWNER' });
});

test(
  'losing B after assembly reruns Publish with A+C and preserves the original work',
  { timeout: 20000 },
  async (t) => {
    const shared = destination(t);
    const [a, b, c] = await Promise.all([1, 2, 3].map((id) => runner(t, shared, id)));
    const { boss, ctx, workspace, options, service } = a;
    await boss.setMaxIssuesPerPr(2);
    for (const actor of [b, c]) a.git('fetch', actor.root, 'HEAD');
    const checks = [];
    let third;
    const run = withDeliverySlot(service, ctx, workspace, options, async (opts) => {
      const { group } = opts.shared;
      const result = await assembleDelivery(service, ctx, workspace, opts, shared.root);
      assert.deepEqual(result, []);
      const head = a.git('rev-parse', 'HEAD');
      checks.push({ head, members: group.members });
      if (checks.length === 1) {
        third = c.run();
        await c.waiting;
        await boss.holdMember(b.branch);
      }
      await opts.deliverySlot();
      return { result: { pr: 628, head } };
    });
    await a.waiting;
    const stopped = assert.rejects(b.run(), { code: 'BOSS_NOT_OWNER' });
    const outcome = await run;
    await Promise.all([third, stopped]);
    assert.deepEqual(
      checks.map((row) => row.members),
      [
        [a.branch, b.branch],
        [a.branch, c.branch],
      ]
    );
    assert.equal(outcome.result.head, checks[1].head);
    assert.notEqual(checks[0].head, checks[1].head);
    assert.equal(a.git('merge-base', b.head, 'HEAD'), workspace.base);
    assert.equal(a.git('merge-base', c.head, 'HEAD'), c.head);
    assert.equal(b.git('rev-parse', 'HEAD'), b.head);
  }
);

test('a Pause racing dispatch wins the transaction and a later Play cannot recycle its authorization', async (t) => {
  const {
    boss,
    requests: [a, b],
    decide,
  } = await setup(t);
  await boss.requestDelivery(a);
  await boss.requestDelivery(b);
  const group = await boss.deliveryGroup(a);
  const ctx = { attempt: { id: a.attempt }, signal: new AbortController().signal };
  const dispatch = await deliveryDispatch(ctx, group, a, boss);
  const writes = [];
  const send = () => writes.push('write');
  const commit = boss.store.commit.bind(boss.store);
  let race = true;
  t.mock.method(boss.store, 'commit', async (id, expected, changes) => {
    if (race && changes.some((c) => c.key.startsWith('delivery-dispatch/'))) {
      race = false;
      await decide('B', 'pause', 2);
    }
    return commit(id, expected, changes);
  });
  await assert.rejects(dispatch(send, 'Git push'), { code: 'STORE_CONFLICT' });
  await decide('B', 'play', 3);
  await assert.rejects(dispatch(send, 'Git push'), { code: 'BOSS_RUN_CANCELLED' });
  assert.deepEqual(writes, []);
  t.diagnostic('Same candidate, stale dispatches issued 0 writes');
});

test('an issued creation can record its result after Stop without authorizing the next write', async (t) => {
  const {
    boss,
    requests: [a, b],
    decide,
  } = await setup(t);
  await boss.requestDelivery(a);
  await boss.requestDelivery(b);
  const group = await boss.deliveryGroup(a);
  const ctx = { attempt: { id: a.attempt }, signal: new AbortController().signal };
  const dispatch = await deliveryDispatch(ctx, group, a, boss);
  const writes = [];
  const pr = await dispatch(async () => {
    writes.push('create');
    await decide('A', 'stop', 2);
    await boss.holdMember('A');
    return { pr: 628, head: 'AB' };
  }, 'GitHub PR creation');
  await boss.updateDelivery(a, { pr });
  await assert.rejects(dispatch(() => writes.push('merge'), 'GitHub merge'));
  const current = await boss.deliveryGroup(b);
  assert.deepEqual(current.pr, pr);
  assert.deepEqual(current.selected, group.selected);
  assert.deepEqual(current.members, group.members);
  assert.deepEqual(writes, ['create']);
});

test('a published group issues one eligible Merge and no retry after the follower pauses during confirmation', async (t) => {
  const {
    boss,
    requests: [a, b],
    decide,
  } = await setup(t);
  await boss.requestDelivery(a);
  await boss.requestDelivery(b);
  const selected = await boss.deliveryGroup(a);
  const sharedDelivery = {
    id: selected.id,
    members: selected.members,
    leader: selected.leader,
    selected: selected.selected,
  };
  const pr = { pr: 628, head: 'AB', sharedDelivery };
  await boss.updateDelivery(a, { pr });
  const merge = { ...a, attempt: 'merge-A', merging: true };
  assert.ok(await boss.requestDelivery(merge));
  const group = await boss.deliveryGroup(merge);
  const ctx = {
    attempt: { id: merge.attempt },
    signal: new AbortController().signal,
    flow: { blocks: [{ kind: 'publish', attempts: [{ result: pr, status: 'completed' }] }] },
  };
  const dispatch = await deliveryDispatch(ctx, group, merge, boss);
  const calls = [];
  const result = await dispatch(async () => {
    calls.push('merge');
    await decide('B', 'pause', 2);
    return { revision: 'landed', pr: 628, sharedDelivery };
  }, 'GitHub merge');
  await assert.rejects(
    dispatch(() => calls.push('retry'), 'GitHub merge'),
    { code: 'BOSS_RUN_CANCELLED' }
  );
  await boss.updateDelivery(merge, { receipt: result });
  assert.deepEqual((await boss.deliveryGroup(b)).receipt, result);
  assert.deepEqual(calls, ['merge']);
});

const creation = 'GitHub PR creation';

async function claimDelivery(store, request) {
  const key = 'claims/' + request.issueId;
  const token = randomUUID();
  const value = { token, attemptId: request.attempt, runnerId: store.runnerId };
  await store.commit(randomUUID(), [{ key, revision: null }], [{ key, value }]);
  request.claim = inputDigest(token);
}

async function pushedGroup(t, connectionString, claimed = false) {
  const fixture = await setup(t, connectionString);
  const {
    boss,
    requests: [a, b],
  } = fixture;
  if (claimed) {
    await claimDelivery(boss.store, a);
    await claimDelivery(boss.store, b);
  }
  await boss.requestDelivery(a);
  await boss.requestDelivery(b);
  await boss.updateDelivery(a, { assembly: { commit: 'AB', tree: 'AB' } });
  const group = await boss.deliveryGroup(a);
  const ctx = { attempt: { id: a.attempt }, signal: new AbortController().signal };
  const dispatch = await deliveryDispatch(ctx, group, a, boss);
  const effects = [];
  await dispatch(() => effects.push('push'), 'Git push');
  const create = () =>
    dispatch(() => {
      effects.push('create');
      return { pr: 637, head: 'AB' };
    }, creation);
  return { ...fixture, group, effects, create };
}

function raceCreation(t, boss, interleave) {
  const commit = boss.store.commit.bind(boss.store);
  t.mock.method(boss.store, 'commit', async (id, expected, writes) => {
    if (writes.some((row) => row.value?.operation === creation)) await interleave(expected);
    return commit(id, expected, writes);
  });
}

async function checkDispatches(boss, group, operations) {
  const rows = await boss.store.list('delivery-dispatch/');
  assert.deepEqual(rows.map((row) => row.value.operation).sort(), operations);
  for (const { value } of rows) {
    assert.equal(value.groupId, group.id);
    assert.equal(value.attempt, 'publish-A');
    assert.deepEqual(
      value.checks.map((c) => c.generation),
      [1, 1]
    );
  }
}

async function registerDuringCreation(t, connectionString, count) {
  const { boss, requests, group, effects, create } = await pushedGroup(t, connectionString);
  const [a, , ...waiting] = requests;
  let attempts = 0;
  raceCreation(t, boss, async (expected) => {
    const index = attempts++;
    if (index >= count) return;
    assert.deepEqual(effects, ['push']);
    const before = expected.find((row) => row.key === boss.key);
    assert.equal((await boss.store.get(boss.key)).revision, before.revision);
    await boss.requestDelivery(waiting[index]);
    const records = await boss.store.getMany(expected.map((row) => row.key));
    const conflicts = expected.filter((row, i) => row.revision !== (records[i]?.revision ?? null));
    assert.deepEqual(conflicts, [before]);
    const after = records[expected.indexOf(before)];
    assert.notEqual(after.revision, before.revision);
    assert.deepEqual(after.value.deliveryGroups[group.id].selected, group.selected);
    t.diagnostic('Only mismatched key ' + before.key + ' ' + before.revision + ' -> ' + after.revision);
  });
  if (count === 3) {
    await assert.rejects(create(), /retry|review/i);
    assert.equal(attempts, 3);
    assert.deepEqual(effects, ['push']);
    await checkDispatches(boss, group, ['Git push']);
  } else {
    const pr = await create();
    await boss.updateDelivery(a, { pr });
    effects.push('confirmed');
    assert.equal(attempts, count + 1);
    assert.deepEqual(effects, ['push', 'create', 'confirmed']);
    await checkDispatches(boss, group, ['Git push', creation]);
  }
  const { deliveries, deliveryGroups } = (await boss.store.get(boss.key)).value;
  const saved = deliveryGroups[group.id];
  assert.deepEqual(saved.pr, count === 3 ? undefined : { pr: 637, head: 'AB' });
  assert.deepEqual(saved.selected, group.selected);
  const arrivals = waiting.slice(0, count).map((row) => row.issueId);
  assert.deepEqual(
    deliveries.filter((row) => row.state === 'waiting').map((row) => row.issue),
    arrivals
  );
  assert.deepEqual(
    saved.selection.arrivals,
    arrivals.map((issue) => ({ issue, reason: 'registered' }))
  );
}

async function changeRecord(store, key, change) {
  const { value, revision } = await store.get(key);
  change(value);
  await store.commit(randomUUID(), [{ key, revision }], [{ key, value }]);
}

async function staleDispatch(t, connectionString, change, code = 'BOSS_RUN_CANCELLED') {
  const fixture = await pushedGroup(t, connectionString, true);
  const { boss, group, create, effects } = fixture;
  let raced = false;
  raceCreation(t, boss, async () => {
    if (raced) return;
    raced = true;
    await change(fixture);
  });
  await assert.rejects(create(), { code });
  assert.equal(raced, true);
  assert.deepEqual(effects, ['push']);
  await checkDispatches(boss, group, ['Git push']);
  return fixture;
}

async function operatorRace(t, connectionString, id, action) {
  const { boss, decide, create, effects } = await staleDispatch(t, connectionString, ({ decide }) =>
    decide(id, action, 2)
  );
  const key = 'route-playback/' + id;
  assert.deepEqual((await boss.store.get(key)).value, { action, issueId: id, generation: 2 });
  await decide(id, 'play', 3);
  await assert.rejects(create(), { code: 'BOSS_RUN_CANCELLED' });
  assert.deepEqual(effects, ['push']);
}

const targetChanges = {
  membership: (_, group) => group.members.pop(),
  assembly: (_, group) => (group.assembly.commit = 'AC'),
  destination: (target) => (target.branch = 'other'),
  ownership: (_, group, follower) => (follower.attempt = 'replaced'),
  candidate: (_, group, follower) => (follower.candidate.commit = 'new'),
  slot: (target) => (target.deliveries[0].state = 'waiting'),
  hold: (target) => (target.hold = true),
  incident: (target) => (target.incident = true),
};

async function changedAuthorization(t, connectionString) {
  for (const id of ['A', 'B'])
    for (const action of ['pause', 'stop']) {
      await t.test(action + ' ' + id + ' then Play', (child) => operatorRace(child, connectionString, id, action));
    }
  for (const [name, change] of Object.entries(targetChanges)) {
    await t.test('changed ' + name, (child) =>
      staleDispatch(child, connectionString, ({ boss, group }) =>
        changeRecord(boss.store, boss.key, (target) =>
          change(
            target,
            target.deliveryGroups[group.id],
            target.deliveries.find((e) => e.issue === 'B')
          )
        )
      )
    );
  }
  for (const id of ['A', 'B']) {
    await t.test('revoked claim ' + id, (child) =>
      staleDispatch(
        child,
        connectionString,
        ({ boss }) => changeRecord(boss.store, 'claims/' + id, (value) => (value.stopRequested = true)),
        id === 'A' ? 'BOSS_NOT_OWNER' : 'BOSS_RUN_CANCELLED'
      )
    );
  }
  for (const patch of [{ action: 'pause' }, { route: 'changed' }]) {
    await t.test('same generation with ' + JSON.stringify(patch), (child) =>
      staleDispatch(child, connectionString, ({ boss }) =>
        changeRecord(boss.store, 'route-playback/B', (value) => Object.assign(value, patch))
      )
    );
  }
}

for (const kind of ['files', 'postgres']) {
  test(kind + ' Boss arrivals race PR creation after push', { timeout: 60000 }, async (t) => {
    await mkdir('.issues/evidence', { recursive: true });
    const root = await mkdtemp('.issues/evidence/arrival-');
    const cleanup = [() => rm(root, { recursive: true, force: true })];
    t.after(async () => {
      for (const close of cleanup) await close();
    });
    const connectionString = kind === 'postgres' ? await postgresFixture(cleanup, root) : undefined;
    for (const count of [1, 2, 3])
      await t.test(count + ' concurrent registrations', (child) =>
        registerDuringCreation(child, connectionString, count)
      );
    await changedAuthorization(t, connectionString);
  });
}

for (const change of ['arrival', 'confirmation', 'verification', 'destination']) {
  test('Publish after push with a concurrent ' + change, async (t) => {
    const actor = await runner(t, destination(t), 637);
    const { boss, ctx, events, head } = actor;
    await boss.setMaxIssuesPerPr(1);
    const work = ctx.flow.blocks[0].attempts;
    let registrations = 0;
    raceCreation(t, boss, async () => {
      if (registrations++) return;
      assert.deepEqual(
        events.map(([name]) => name),
        ['push']
      );
      await boss.requestDelivery({
        issueId: '619',
        attempt: 'publish-619',
        candidate: { branch: 'queued', commit: 'C', tree: 'T' },
      });
      if (change === 'confirmation') ctx.flow.blocks.splice(1, 0, { kind: 'close', id: 'confirm-close', attempts: [] });
      if (change === 'verification') work[0].confirmationFailure = 'Review verification';
      if (change === 'destination') actor.advance();
    });
    const outcome = await actor.run();
    assert.equal(work.length, 1);
    assert.equal(work[0].result.head, head);
    t.diagnostic(outcome.summary);
    const saved = (await boss.store.get(boss.key)).value;
    const group = Object.values(saved.deliveryGroups).find((row) => row.leader === actor.branch);
    if (change === 'arrival') {
      assert.equal(outcome.result.pr, 637);
      assert.equal(group.pr.head, head);
      assert.deepEqual(group.selection.arrivals, [{ issue: '619', reason: 'registered' }]);
      assert.equal(saved.deliveries.find((row) => row.issue === '619').state, 'waiting');
      assert.deepEqual(
        events.map(([name]) => name),
        ['push', 'publish']
      );
    } else {
      assert.equal(outcome.status, 'blocked');
      assert.match(outcome.summary, /approval|review|destination/i);
      assert.deepEqual(
        events.map(([name]) => name),
        ['push']
      );
      assert.ok(!group?.pr);
    }
  });
}
