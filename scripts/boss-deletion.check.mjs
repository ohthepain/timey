import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture } from './store-deletion-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';

const members = ['608', '593', '609', '610'];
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
    active: [],
    queue: [],
    writes: {},
    deliveries,
    deliveryGroups: { [groupId]: group },
  });
  return { ...f, boss, group };
}

async function pass(project) {
  const boss = open(project);
  const errors = [];
  const before = (await boss.store.get(boss.key)).value;
  await reconcileBossQueue(boss, before, project, {}, (error) => errors.push(error.code));
  const after = (await boss.store.get(boss.key)).value;
  console.log(JSON.stringify({ errors, releases: before.deliveries.length - after.deliveries.length }));
  return { errors, after };
}

test('PR 628 tombstones retire the paused leader and members once across restart', async (t) => {
  const f = await seed(t);
  for (const id of members)
    await save(f.boss.store, 'catalog/' + id, {
      id,
      number: Number(id),
      state: 'deleted',
      deletionOperation: 'delete-' + id,
      deletedAt: f.boss.store.now(),
    });
  for (const project of [f.project, f.project, f.create(f.root, 'restart')]) {
    const { errors, after } = await pass(project);
    assert.deepEqual(errors, []);
    assert.deepEqual(after.deliveries, []);
    assert.deepEqual(after.deliveryGroups, {});
  }
});
