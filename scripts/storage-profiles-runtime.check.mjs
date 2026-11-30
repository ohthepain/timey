import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { gitFixture } from './git-fixture.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';
import { createArtifactRouter } from './factory-ui/stores/coordination.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { activateStorageProfiles } from './factory-ui/stores/profile-activation.mjs';

const report = (id, children = []) =>
  `---\nid: ${id}\ntitle: ${id}\nstate: backlog\n${children.length ? 'issue_group:\n  children:\n' + children.map((child) => '    - id: ' + child + '\n').join('') : ''}---\n\nRequest\n`;
async function fixture(t, s3Client) {
  const { root } = gitFixture(t, 'profile-runtime-');
  const options = { root, projectId: 'profiles' };
  const artifactStores = new Map();
  for (const id of ['system', 'a', 'b']) {
    const config =
      s3Client && id !== 'system' ? { id, kind: 's3', bucket: id, region: 'us-east-1' } : { id, kind: 'files' };
    artifactStores.set(id, await openArtifactStore(config, { ...options, s3Client }));
  }
  let project;
  const artifacts = createArtifactRouter({
    active: artifactStores.get('system'),
    stores: artifactStores,
    records: () => project?.records,
  });
  const records = await openRecordStore({ id: 'coordination', kind: 'files' }, { ...options, artifacts });
  const issueStores = new Map();
  for (const id of ['issues', 'other'])
    issueStores.set(id, await openIssueStore({ id, kind: 'files' }, { ...options, artifacts }));
  project = createProjectStores({ ...options, artifacts, records, issueStores, artifactStores });
  const create = (id, artifactStoreId = 'a', children = []) =>
    project.createIssue({
      id,
      report: report(id, children),
      storeId: 'issues',
      artifactStoreId,
      operationId: 'create-' + id,
    });
  return { project, records, artifacts, artifactStores, create };
}

test('concurrent issue writes stay pinned while provider overflow uses coordination artifacts', async (t) => {
  const f = await fixture(t);
  await f.create('one');
  await f.create('two', 'b');
  await f.project.coordination.commit(
    'roles',
    [{ key: 'project/store-roles', revision: null }],
    [{ key: 'project/store-roles', value: { artifacts: 'system' } }]
  );
  const [one, two] = await Promise.all(
    ['one', 'two'].map(async (id) => (await f.project.issueArtifacts(id)).put({ body: 'same bytes' }))
  );
  assert.equal(one.storeId, 'a');
  assert.equal(two.storeId, 'b');
  await f.records.commit({
    operationId: 'overflow',
    expected: [{ key: 'project/large', revision: null }],
    writes: [{ key: 'project/large', value: { text: 'large'.repeat(8000) } }],
  });
  assert.ok((await f.artifactStores.get('system').list()).length > 0);
  assert.equal(f.artifacts.id, 'system');
  assert.equal((await f.project.readIssue('one')).artifactStoreId, 'a');
});

test('artifact-only mismatch blocks grouping and master creation', async (t) => {
  const f = await fixture(t);
  await f.create('one');
  await f.create('two', 'b');
  await assert.rejects(f.project.assertSameStorage(['one', 'two']), /same Issue and Artifact/);
  await assert.rejects(f.create('master', 'a', ['one', 'two']), /same Issue and Artifact/);
});

test('failed artifact copy preserves source destinations and resumes without rerouting shared bytes', async (t) => {
  const f = await fixture(t);
  await f.create('one');
  await f.create('two');
  const shared = await (await f.project.issueArtifacts('one')).put({ body: 'shared proof' });
  for (const id of ['one', 'two'])
    await f.project.coordination.commit(
      'evidence-' + id,
      [{ key: 'evidence/' + id, revision: null }],
      [{ key: 'evidence/' + id, value: { files: [{ artifact: shared }] } }]
    );
  const target = f.artifactStores.get('b');
  const put = target.put.bind(target);
  target.put = async () => {
    throw Error('Target unavailable');
  };
  const move = { issueId: 'one', storeId: 'other', artifactStoreId: 'b', operationId: 'move-one' };
  await assert.rejects(f.project.moveIssue(move), /Target unavailable/);
  const source = (await f.records.get('catalog/one')).value;
  assert.equal(source.storeId, 'issues');
  assert.equal(source.artifactStoreId, 'a');
  target.put = put;
  await f.project.moveIssue(move);
  await f.project.moveIssue(move);
  const moved = await f.project.readIssue('one');
  assert.equal(moved.storeId, 'other');
  assert.equal(moved.artifactStoreId, 'b');
  assert.equal((await f.records.get('evidence/one')).value.files[0].artifact.storeId, 'a');
  assert.equal((await (await f.project.issueArtifacts('one')).get(shared)).toString(), 'shared proof');
  assert.equal((await f.records.get('evidence/two')).value.files[0].artifact.storeId, 'a');
  assert.equal(await f.records.get('artifact-locations/' + shared.sha256), null);
  assert.equal((await f.artifacts.get(shared)).toString(), 'shared proof');
});

function instrumentS3() {
  const objects = new Map();
  const transfers = [];
  const fixture = { transfers, failure: null, sourceUnavailable: false };
  fixture.client = {
    async send({ constructor, input: { Bucket, Key, Body, IfNoneMatch } }) {
      const object = Bucket + '/' + Key;
      if (constructor.name === 'PutObjectCommand') {
        assert.equal(IfNoneMatch, '*');
        const transfer = { request: `${Bucket} PUT`, key: Key, bytes: Body.length };
        transfers.push(transfer);
        if (Bucket === 'b' && fixture.failure === 'copy') {
          transfer.rejected = 'injected failure';
          throw Error('Injected PUT failure');
        }
        if (objects.has(object)) {
          transfer.rejected = 412;
          throw Object.assign(Error('Precondition Failed'), { $metadata: { httpStatusCode: 412 } });
        }
        objects.set(object, Buffer.from(Body));
        return {};
      }
      assert.equal(constructor.name, 'GetObjectCommand');
      await setImmediate();
      assert.ok(Bucket !== 'a' || !fixture.sourceUnavailable, 'The move must read back from the destination.');
      const body =
        Bucket === 'b' && fixture.failure === 'verification' ? Buffer.from('Corrupt readback') : objects.get(object);
      assert.ok(body, `Missing fixture object ${object}`);
      return {
        Body: {
          async transformToByteArray() {
            transfers.push({ request: `${Bucket} GET`, key: Key, bytes: body.length });
            return body;
          },
        },
      };
    },
  };
  return fixture;
}

async function sharedS3Move(t) {
  const s3 = instrumentS3();
  const f = await fixture(t, s3.client);
  await f.create('child');
  await f.create('master', 'a', ['child']);
  const source = await f.project.issueArtifacts('master');
  const attachment = await source.put({ body: 'Shared proof', mediaType: 'text/plain' });
  const snapshot = await source.put({ body: JSON.stringify({ attachment }), mediaType: 'application/json' });
  const opaqueSnapshot = { ...snapshot, mediaType: 'application/octet-stream' };
  const issueIds = ['master', 'child'];
  for (const id of issueIds) {
    const key = 'evidence/' + id;
    await f.records.commit({
      operationId: 'evidence-' + id,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { snapshots: [opaqueSnapshot, snapshot] } }],
    });
  }
  s3.transfers.length = 0;
  const input = { issueIds, storeId: 'other', artifactStoreId: 'b', operationId: 'move-shared-s3' };
  return { ...f, s3, input, snapshot, attachment };
}

async function verifySharedS3Move(f) {
  const receipt = (await f.records.get('operations/' + f.input.operationId)).value;
  assert.equal(receipt.status, 'confirmed');
  assert.equal(receipt.artifactsVerified, true);
  const expected = [f.snapshot.key, f.attachment.key].sort();
  assert.deepEqual(receipt.sources.map(({ id }) => id).sort(), [...f.input.issueIds].sort());
  f.s3.sourceUnavailable = true;
  for (const { id, artifactCopies } of receipt.sources) {
    assert.deepEqual(artifactCopies.map(({ key }) => key).sort(), expected);
    assert.ok(artifactCopies.every(({ storeId }) => storeId === 'b'));
    const issue = await f.project.readIssue(id);
    assert.equal(issue.storeId, 'other');
    assert.equal(issue.artifactStoreId, 'b');
    const router = await f.project.issueArtifacts(id);
    const evidence = (await f.records.get('evidence/' + id)).value;
    const nested = JSON.parse((await router.get(evidence.snapshots[1])).toString());
    assert.deepEqual(nested.attachment, f.attachment);
    assert.equal((await router.get(nested.attachment)).toString(), 'Shared proof');
  }
}

function verifyS3Transfers({ s3, snapshot, attachment }, { reusedSnapshot = false } = {}) {
  assert.equal(s3.transfers.length, 6);
  for (const ref of [snapshot, attachment]) {
    const key = `factory/artifacts/${ref.key}`;
    const { bytes } = ref;
    assert.deepEqual(
      s3.transfers.filter((transfer) => transfer.key === key),
      [
        { request: 'a GET', key, bytes },
        { request: 'b PUT', key, bytes, ...(reusedSnapshot && ref === snapshot && { rejected: 412 }) },
        { request: 'b GET', key, bytes },
      ]
    );
  }
}

test('checked S3 issue moves share verified copies across concurrent references and owners', async (t) => {
  const f = await sharedS3Move(t);
  assert.equal((await f.project.moveIssue(f.input)).status, 'confirmed');
  verifyS3Transfers(f);
  t.diagnostic(`Move body transfers ${JSON.stringify(f.s3.transfers)}`);
  await verifySharedS3Move(f);
  t.diagnostic(
    'Both owners retained the snapshot and nested attachment and read back from the destination with the source unavailable.'
  );
});

for (const [failure, code] of [
  ['copy', 'STORE_UNAVAILABLE'],
  ['verification', 'ARTIFACT_CORRUPT'],
]) {
  test(`checked S3 issue moves retry safely after ${failure} failure`, async (t) => {
    const f = await sharedS3Move(t);
    f.s3.failure = failure;
    await assert.rejects(f.project.moveIssue(f.input), { code, pending: true });
    const receipt = (await f.records.get('operations/' + f.input.operationId)).value;
    assert.equal(receipt.status, 'pending');
    assert.ok(!receipt.artifactsVerified);
    for (const id of f.input.issueIds) {
      const { value } = await f.records.get('catalog/' + id);
      assert.equal(value.state, 'moving');
      assert.equal(value.storeId, 'issues');
      assert.equal(value.artifactStoreId, 'a');
      await assert.rejects(f.project.readIssue(id), { code: 'STORE_MIGRATING' });
    }
    t.diagnostic(
      `${failure} failure kept both issues pending on their source destinations. Body transfers ${JSON.stringify(f.s3.transfers)}`
    );
    f.s3.failure = null;
    f.s3.transfers.length = 0;
    assert.equal((await f.project.moveIssue(f.input)).status, 'confirmed');
    verifyS3Transfers(f, { reusedSnapshot: failure === 'verification' });
    t.diagnostic(`Retry body transfers ${JSON.stringify(f.s3.transfers)}`);
    await verifySharedS3Move(f);
    t.diagnostic('Retry verified ownership and destination readback for both issues.');
  });
}

test('an Issue-store-only move preserves artifact homes without reading unrelated retained payloads', async (t) => {
  const f = await fixture(t);
  await f.create('one');
  const source = f.artifactStores.get('a');
  const proof = await source.put({ body: 'retained issue proof' });
  await f.project.coordination.commit(
    'evidence-one',
    [{ key: 'evidence/one', revision: null }],
    [{ key: 'evidence/one', value: { artifact: proof } }]
  );
  await f.records.commit({
    operationId: 'unrelated-overflow',
    expected: [{ key: 'project/unrelated-history', revision: null }],
    writes: [{ key: 'project/unrelated-history', value: { text: 'unrelated'.repeat(8000) } }],
  });
  const system = f.artifactStores.get('system');
  const unrelated = new Set((await system.list()).map(({ sha256 }) => sha256));
  const readSystem = system.get.bind(system);
  system.get = async (ref) => {
    assert.ok(!unrelated.has(ref.sha256), 'An Issue-store-only move must not read unrelated retained payloads.');
    return readSystem(ref);
  };
  const readProof = source.get.bind(source);
  source.get = source.put = async () => {
    assert.fail('An unchanged Artifact store must not copy or reread its existing artifacts.');
  };
  const move = { issueId: 'one', storeId: 'other', artifactStoreId: 'a', operationId: 'move-records-only' };
  assert.equal((await f.project.moveIssue(move)).status, 'confirmed');
  assert.equal((await f.project.moveIssue(move)).status, 'confirmed');
  const moved = await f.project.readIssue('one');
  assert.equal(moved.storeId, 'other');
  assert.equal(moved.artifactStoreId, 'a');
  assert.equal((await f.records.get('evidence/one')).value.artifact.storeId, 'a');
  assert.equal((await readProof(proof)).toString(), 'retained issue proof');
  assert.equal(await f.records.get('claims/one'), null);
  assert.equal((await f.records.get('issue-history/one/move-records-only')).value.entries.length, 1);
});

test('a master group moves both destinations atomically and refuses partial selections', async (t) => {
  const f = await fixture(t);
  await f.create('child');
  await f.create('master', 'a', ['child']);
  await assert.rejects(
    f.project.moveIssue({ issueId: 'child', storeId: 'other', artifactStoreId: 'b', operationId: 'partial' }),
    /together/
  );
  await f.project.moveIssue({
    issueIds: ['master', 'child'],
    storeId: 'other',
    artifactStoreId: 'b',
    operationId: 'group',
  });
  assert.deepEqual(await f.project.assertSameStorage(['master', 'child']), { storeId: 'other', artifactStoreId: 'b' });
});

test('profile activation backfills concrete artifact homes once without moving bytes', async (t) => {
  const f = await fixture(t);
  await f.create('old', 'system');
  const catalog = await f.records.get('catalog/old');
  const { artifactStoreId: _old, ...value } = catalog.value;
  await f.records.commit({
    operationId: 'legacy-catalog',
    expected: [{ key: catalog.key, revision: catalog.revision }],
    writes: [{ key: catalog.key, value }],
  });
  const config = {
    mode: 'local',
    artifacts: 'system',
    stores: ['issues', 'system'].map((id) => ({ id, kind: 'files', roles: ['issue', 'artifact'] })),
  };
  const before = await f.artifactStores.get('system').list();
  await activateStorageProfiles(f.project, config);
  config.artifacts = 'b';
  await activateStorageProfiles(f.project, config);
  assert.equal((await f.project.readIssue('old')).artifactStoreId, 'system');
  assert.deepEqual(await f.artifactStores.get('system').list(), before);
  assert.equal((await f.records.get('project/storage-profiles')).value.version, 2);
});

test('moved immutable nested snapshots read from the selected store when the old store is unavailable', async (t) => {
  const f = await fixture(t);
  await f.create('one');
  const original = await f.project.issueArtifacts('one');
  const attachment = await original.put({ body: 'nested proof' });
  const snapshot = await original.put({ body: JSON.stringify({ attachment }), mediaType: 'application/json' });
  await f.project.coordination.commit(
    'classic-one',
    [{ key: 'classic/one', revision: null }],
    [{ key: 'classic/one', value: { artifact: snapshot } }]
  );
  await f.project.moveIssue({ issueId: 'one', storeId: 'other', artifactStoreId: 'b', operationId: 'move-nested' });
  f.artifactStores.get('a').get = async () => {
    throw Error('Old store unavailable');
  };
  const current = await f.project.issueArtifacts('one');
  const copied = JSON.parse((await current.get(snapshot)).toString());
  assert.equal(copied.attachment.storeId, 'a');
  assert.equal((await current.get(copied.attachment)).toString(), 'nested proof');
});

test('large histories do not expand the atomic catalog cutover transaction', async (t) => {
  const f = await fixture(t);
  await f.create('one');
  const ref = await (await f.project.issueArtifacts('one')).put({ body: 'proof' });
  for (let index = 0; index < 110; index++) {
    const key = 'progress/one/attempt-' + index;
    await f.records.commit({
      operationId: 'history-' + index,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { artifact: ref } }],
    });
  }
  const commit = f.records.commit.bind(f.records);
  f.records.commit = (input) => {
    assert.ok(input.writes.length <= 99 && input.expected.length <= 99);
    return commit(input);
  };
  await f.project.moveIssue({ issueId: 'one', storeId: 'other', artifactStoreId: 'b', operationId: 'move-history' });
  assert.equal((await f.project.readIssue('one')).artifactStoreId, 'b');
});

test('deleting a moved child drops its exclusive copy provenance while preserving shared proof', async (t) => {
  const { redactDeletedMove } = await import('./factory-ui/stores/deletion-retention.mjs');
  const f = await fixture(t);
  await f.create('child');
  await f.create('master', 'a', ['child']);
  const childProof = await (await f.project.issueArtifacts('child')).put({ body: 'child-only private evidence' });
  const sharedProof = await (await f.project.issueArtifacts('master')).put({ body: 'shared evidence' });
  for (const id of ['master', 'child']) {
    const key = 'evidence/' + id;
    await f.records.commit({
      operationId: 'evidence-' + id,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { files: id === 'child' ? [childProof, sharedProof] : [sharedProof] } }],
    });
  }
  await f.project.moveIssue({
    issueIds: ['master', 'child'],
    storeId: 'other',
    artifactStoreId: 'b',
    operationId: 'move-group',
  });
  const record = await f.records.get('operations/move-group');
  const retained = redactDeletedMove(record, 'child');
  assert.equal(retained.sources.length, 1);
  assert.equal(JSON.stringify(retained).includes(childProof.sha256), false);
  assert.equal(JSON.stringify(retained).includes(sharedProof.sha256), true);
});
