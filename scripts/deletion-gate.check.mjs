import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';
import { requireDeletionGate } from './factory-ui/stores/deletion-gate.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { moveProjectStore } from './factory-ui/stores/migrations.mjs';

async function fixture(t) {
  const { root } = gitFixture(t, 'deletion-gate-');
  return openRecordStore({ id: 'test', kind: 'files' }, { root, projectId: 'demo' });
}

const key = 'project/migration';
const seal = {
  id: 'token',
  token: 'gate',
  role: 'delete-evidence',
  state: 'sealed',
  operationId: 'delete-one',
  issueIds: ['one'],
};
const owner = {
  id: 'delete-one',
  token: 'token',
  kind: 'delete-issue',
  status: 'confirmed',
  input: { issueId: 'one', purpose: 'open', scoped: true },
  result: { issueId: 'one', deleted: true, status: 'confirmed' },
};

async function seed(records, value) {
  await records.commit({
    operationId: 'seed',
    expected: [key, 'operations/delete-one', 'catalog/one'].map((key) => ({ key, revision: null })),
    writes: [
      { key, value },
      { key: 'operations/delete-one', value: owner },
      { key: 'catalog/one', value: { id: 'one', state: 'deleted', deletionOperation: 'delete-one' } },
    ],
  });
  return records.get(key);
}

for (const change of [
  { id: 'different' },
  { issueIds: ['other'] },
  { state: 'redirected' },
  { operationId: 'missing' },
  { token: null },
  { role: 'artifacts' },
]) {
  test('Deletion leaves unverified storage lock intact with ' + JSON.stringify(change), async (t) => {
    const records = await fixture(t);
    const gate = await seed(records, { ...seal, ...change });
    await assert.rejects(requireDeletionGate(records, gate), /unverified ownership/);
    assert.deepEqual(await records.get(key), gate);
  });
}

test('A matching deletion tombstone and completion allow the leftover lock to be released', async (t) => {
  const records = await fixture(t);
  const gate = await seed(records, seal);
  await requireDeletionGate(records, gate);
  assert.equal(await records.get(key), null);
  assert.deepEqual((await records.get('operations/delete-one')).value, owner);
});

test('Recovery cannot clear a replacement lock', async (t) => {
  const records = await fixture(t);
  const gate = await seed(records, seal);
  const replacement = { ...seal, token: 'new-token', id: 'new-owner' };
  await records.commit({
    operationId: 'replace',
    expected: [{ key, revision: gate.revision }],
    writes: [{ key, value: replacement }],
  });
  await assert.rejects(requireDeletionGate(records, gate), { code: 'STORE_CONFLICT' });
  assert.deepEqual((await records.get(key)).value, replacement);
});

test('A stale migration attempt cannot reinstall a seal after another runner confirms it', async (t) => {
  const records = await fixture(t);
  const coordination = createCoordination(records);
  const input = { role: 'artifacts', storeId: 'other' };
  const pending = await coordination.operation('move', 'move-project-store', input);
  const started = await coordination.updateOperation(pending, { sourceStoreId: 'first' }, 'source-home');
  await coordination.updateOperation(started, { status: 'confirmed' }, 'activate');
  coordination.operation = async () => started;
  const project = { coordination, artifactStores: new Map([['other', {}]]) };
  await assert.rejects(moveProjectStore(project, { ...input, operationId: 'move' }), { code: 'STORE_CONFLICT' });
  assert.equal(await records.get(key), null);
});
