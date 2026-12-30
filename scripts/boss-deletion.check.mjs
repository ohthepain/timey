import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture } from './store-deletion-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';

const members = ['issue-608', 'issue-593', 'issue-609', 'issue-610'];
const groupId = 'shared-628';

function open(project) {
  return new BossDelivery(project.coordination, 'fixture/timey', 'number_2');
}

async function save(store, key, value) {
  const revision = (await store.get(key))?.revision ?? null;
  await store.commit(randomUUID(), [{ key, revision }], [{ key, value }]);
}

async function seed(t) {
  const f = await fixture(t);
  const boss = open(f.project);
  const selected = members.map((issue) => ({
    issue,
    queuedAt: boss.store.now(),
    candidate: { commit: 'commit-' + issue },
  }));
  const group = {
    ...boss.scope,
    id: groupId,
    leader: members[0],
    members,
    selected,
    publicationPending: true,
    pr: { pr: 628, head: 'published' },
  };
  const deliveries = selected.map((row, index) => ({
    ...row,
    groupId,
    attempt: 'publish-' + row.issue,
    state: index ? 'member' : 'paused',
  }));
  await save(boss.store, boss.key, {
    ...boss.scope,
    managed: true,
    holder: null,
    active: [],
    queue: [],
    writes: {},
    deliveries,
    deliveryGroups: { [groupId]: group },
  });
  return { ...f, boss, group };
}

async function pass(project, boss = open(project)) {
  const errors = [];
  const before = (await boss.store.get(boss.key)).value;
  await reconcileBossQueue(boss, before, project, {}, (error) => errors.push(error.code));
  const after = (await boss.store.get(boss.key)).value;
  console.log(JSON.stringify({ errors, releases: before.deliveries.length - after.deliveries.length }));
  return { errors, after };
}

async function deleted(t) {
  const f = await seed(t);
  for (const id of members)
    await save(f.boss.store, 'catalog/' + id, {
      id,
      number: Number(id.slice(6)),
      state: 'deleted',
      deletionOperation: 'delete-' + id,
      deletedAt: f.boss.store.now(),
    });
  return f;
}

test('PR 628 tombstones retire the paused leader and members once across restart', async (t) => {
  const f = await deleted(t);
  for (const project of [f.project, f.project, f.create(f.root, 'restart')]) {
    const { errors, after } = await pass(project);
    assert.deepEqual(errors, []);
    assert.deepEqual(after.deliveries, []);
    assert.deepEqual(after.deliveryGroups, {});
    const history = await project.coordination.list('boss/retired-deliveries/');
    assert.equal(history.length, 1);
    assert.deepEqual(history[0].value.group, f.group);
    assert.deepEqual(
      history[0].value.deliveries.map((row) => row.attempt),
      members.map((id) => 'publish-' + id)
    );
    assert.equal(after.deliveryArchive, undefined);
  }
});

test('Permanent Delete preserves the shared PR for survivors until the last deletion', async (t) => {
  const f = await seed(t);
  for (const id of members) await f.add(id);
  for (const id of members) {
    assert.equal((await f.del(id)).deleted, true);
    await assert.rejects(f.project.readIssue(id), { code: 'STORE_DELETED' });
    const { errors, after } = await pass(f.project);
    assert.deepEqual(errors, []);
    if (id !== members.at(-1)) {
      const shared = after.deliveryGroups[groupId];
      assert.equal(shared.leader, f.group.leader);
      assert.deepEqual(shared.selected, f.group.selected);
      assert.deepEqual(shared.members, f.group.members);
      assert.deepEqual(shared.pr, f.group.pr);
      assert.equal(after.deliveries.at(-1).state, 'member');
    } else assert.deepEqual(after.deliveries, []);
  }
});

test('creation, migration, missing records and outages keep reservations and report their own errors', async (t) => {
  const { boss, project } = await seed(t);
  const target = (await boss.store.get(boss.key)).value;
  target.deliveryGroups = {};
  for (const row of target.deliveries) {
    delete row.groupId;
    row.state = 'waiting';
  }
  await save(boss.store, boss.key, target);
  for (const [id, state] of [
    ['issue-608', 'creating'],
    ['issue-593', 'migrating'],
  ])
    await save(boss.store, 'catalog/' + id, { id, state });
  const read = project.readIssue.bind(project);
  project.readIssue = async (id) => {
    if (id === 'issue-610') throw Object.assign(Error('offline'), { code: 'STORE_UNAVAILABLE' });
    return read(id);
  };
  const { errors, after } = await pass(project);
  assert.deepEqual(errors, ['STORE_MIGRATING', 'STORE_MIGRATING', 'STORE_ISSUE_MISSING', 'STORE_UNAVAILABLE']);
  assert.deepEqual(after.deliveries, target.deliveries);
});

test('a member claim racing retirement fences the entire group and independent work can proceed', async (t) => {
  const { boss, project } = await deleted(t);
  const commit = boss.save.bind(boss);
  boss.save = async (...args) => {
    await save(boss.store, 'claims/issue-609', { runnerId: 'peer', attemptId: 'publish-issue-609' });
    return commit(...args);
  };
  for (const runner of [boss, open(project)]) {
    const { after, errors } = await pass(project, runner);
    assert.deepEqual(errors, []);
    assert.equal(after.deliveries.length, 4);
  }
  assert.equal(await boss.store.get('boss/deliveries/' + groupId), null);
  assert.equal(await open(project).admission('independent', 'another-merge'), true);
});

test('ownership and unresolved GitHub operations survive deletion until reconciled', async (t) => {
  const { boss, project } = await deleted(t);
  const target = (await boss.store.get(boss.key)).value;
  for (const patch of [
    { owner: { issue: 'issue-608', attempt: 'merge' } },
    { writes: { merge: { operation: 'push' } } },
    { incident: { attempt: 'merge' } },
  ]) {
    const protectedTarget = { ...target, ...patch };
    await save(boss.store, boss.key, protectedTarget);
    assert.deepEqual((await pass(project)).after, protectedTarget);
  }
  for (const patch of [
    { draft: 'pending' },
    { publicationPending: true, pr: null },
    { mergeIntent: { attempt: 'merge' } },
  ]) {
    const protectedTarget = structuredClone(target);
    Object.assign(protectedTarget.deliveryGroups[groupId], patch);
    await save(boss.store, boss.key, protectedTarget);
    assert.deepEqual((await pass(project)).after, protectedTarget);
  }
  await save(boss.store, boss.key, target);
  assert.deepEqual((await pass(project)).after.deliveries, []);
});

test('a standalone reservation retires only after the catalog confirms deletion', async (t) => {
  const { boss, project } = await deleted(t);
  const target = (await boss.store.get(boss.key)).value;
  const [row] = target.deliveries;
  delete row.groupId;
  target.deliveries = [row];
  target.deliveryGroups = {};
  await save(boss.store, boss.key, target);
  const original = boss.save.bind(boss);
  boss.save = async (...args) => {
    await save(boss.store, 'catalog/' + row.issue, { id: row.issue, state: 'migrating' });
    return original(...args);
  };
  assert.deepEqual((await pass(project, boss)).after.deliveries, [row]);
  assert.deepEqual((await pass(project)).errors, ['STORE_MIGRATING']);
  await save(boss.store, 'catalog/' + row.issue, { id: row.issue, state: 'deleted' });
  assert.deepEqual((await pass(project)).after.deliveries, []);
});

test('a new holder winning the target revision prevents retirement even without a claim', async (t) => {
  const { boss, project } = await deleted(t);
  const commit = boss.save.bind(boss);
  const target = (await boss.store.get(boss.key)).value;
  target.deliveries[0].state = 'held';
  boss.save = async (...args) => {
    await save(boss.store, boss.key, target);
    return commit(...args);
  };
  assert.deepEqual((await pass(project, boss)).after, target);
  assert.deepEqual((await pass(project)).after, target);
  assert.deepEqual(await boss.store.list('boss/retired-deliveries/'), []);
});
