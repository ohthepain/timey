import { deliveryDispatch } from './factory-ui/route-playback.mjs';
import { destination, runner } from './delivery-fixture.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { assembleDelivery } from './factory-ui/shared-delivery.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';

async function setup(t) {
  await mkdir('.issues/evidence', { recursive: true });
  const root = await mkdtemp('.issues/evidence/playback-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'group' });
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
