import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { openRecordStore } from './factory-ui/stores/providers.mjs';
import { gitFixture } from './git-fixture.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';

const claim = { issueId: 'example', runnerId: 'owner', attemptId: 'latest', token: 'disposable' };
const phase = { attemptId: claim.attemptId, owner: claim.runnerId, code: 'verification' };
const current = { id: 'latest', status: 'running', phase };
const flow = {
  revision: 2,
  issueId: 'example',
  blocks: [{ id: 'work', kind: 'work', attempts: [{ id: 'old', status: 'failed' }, current] }],
};
const keys = ['flows/example', 'claims/example', 'flows/missing', 'flows/short'];

for (const kind of ['files', 'git']) {
  test(kind + ' reads only current activity from large and inline records without fetching artifacts', async (t) => {
    const { root, git } = gitFixture(t, 'activity-records-');
    git('commit', '--allow-empty', '-qm', 'Disposable base');
    git('remote', 'add', 'origin', root);
    const options = { root, projectId: 'activity' };
    const artifacts = await openArtifactStore({ id: 'files', kind: 'files' }, options);
    const records = await openRecordStore({ id: 'activity', kind, branch: 'queue' }, { ...options, artifacts });
    const writes = [
      { key: keys[0], value: { ...flow, extra: 'x'.repeat(50_000) } },
      { key: keys[1], value: claim },
      { key: keys[3], value: flow },
    ];
    const request = { operationId: 'write', expected: writes.map(({ key }) => ({ key, revision: null })), writes };
    const saved = await records.commit(request);
    assert.deepEqual((await records.commit(request)).records, saved.records);
    const reads = t.mock.method(artifacts, 'get');
    const direct = await records.activityRecords(keys);
    const pinned = await records.readSnapshot((reader) => reader.activityRecords(keys));
    assert.deepEqual(direct, pinned);
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(direct[0].value.revision, 2);
    assert.deepEqual(direct[0].value.blocks[0].attempts, [current]);
    assert.deepEqual(direct[0].value, direct[3].value);
    assert.equal(direct[0].value.extra, undefined);
    assert.deepEqual(direct[1].value, claim);
    assert.equal(direct[2], null);
    assert.equal((await records.get(keys[0])).value.extra.length, 50_000);
  });
}

test('Dynamo reads unordered activity batches, retries only outstanding keys and skips old artifact pointers', async (t) => {
  const { root } = gitFixture(t, 'activity-dynamo-');
  const store = await openRecordStore(
    { kind: 'dynamodb', id: 'coord', table: 'fixture', region: 'us-east-1' },
    { root, projectId: 'activity' }
  );
  const batches = [];
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async ({ input }) => {
    const request = input.RequestItems.fixture;
    assert.equal(request.ConsistentRead, true);
    batches.push(request.Keys.map((key) => key.SK));
    if (batches.length === 1)
      return {
        Responses: {
          fixture: [
            { key: keys[3], value: { encoding: 'json', value: flow } },
            { key: keys[0], value: { encoding: 'artifact', ref: {} } },
          ],
        },
        UnprocessedKeys: { fixture: { Keys: [request.Keys[1]] } },
      };
    return { Responses: { fixture: [{ key: keys[1], value: { encoding: 'json', value: claim } }] } };
  });
  const result = await store.activityRecords(keys);
  assert.deepEqual(batches, [keys.map((key) => 'R#' + key), ['R#claims/example']]);
  assert.equal(result[0], null);
  assert.deepEqual(result[1].value, claim);
  assert.equal(result[2], null);
  assert.deepEqual(result[3].value.blocks[0].attempts, [current]);
});
