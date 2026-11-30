import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createArtifactRouter } from './factory-ui/stores/coordination.mjs';
import { discardStoredWork } from './factory-ui/stores/discard-work.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { openIssueStore, openRecordStore } from './factory-ui/stores/providers.mjs';

test('Discard work waits for the queue and preserves the report, shared evidence and final receipt', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'discard-work-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { root, projectId: 'discard-work' };
  const registry = await openRecordStore({ kind: 'files', id: 'asset-registry' }, options);
  const objects = new Map();
  const s3Client = {
    async send(command) {
      const { Key, Body } = command.input;
      if (command.constructor.name === 'PutObjectCommand') {
        objects.set(Key, Buffer.from(Body));
        return {};
      }
      if (command.constructor.name === 'GetObjectCommand' && objects.has(Key)) {
        return { Body: { transformToByteArray: async () => objects.get(Key) } };
      }
      assert.fail('Unexpected S3 request ' + command.constructor.name);
    },
  };
  const store = await openArtifactStore(
    { id: 'artifacts', kind: 's3', bucket: 'disposable-fixture', region: 'us-east-1' },
    { ...options, s3Client, registerUpload: (upload) => registry.registerArtifactUpload(upload) }
  );
  let records;
  const artifacts = createArtifactRouter({ active: store, records: () => records });
  const config = { kind: 'files', id: 'files' };
  records = await openRecordStore(config, { ...options, artifacts });
  const issues = await openIssueStore(config, { ...options, artifacts });
  const projectForRunner = () => {
    const project = createProjectStores({
      ...options,
      records,
      artifacts,
      issueStores: new Map([[issues.id, issues]]),
      recordStores: new Map([[records.id, records]]),
      artifactStores: new Map([[store.id, store]]),
    });
    project.assetUploadRegistry = () => registry;
    return project;
  };
  const project = projectForRunner();
  const report =
    '---\nid: a\ntitle: Keep this report\nstate: backlog\n---\n## Original request\n\nKeep this wording.\n';
  await project.importIssue({
    id: 'a',
    number: 1,
    report,
    location: 'open',
    storeId: issues.id,
    operationId: 'import-a',
  });
  const shared = await store.put({ body: 'shared evidence' });
  const exclusive = await store.put({ body: 'exclusive work evidence' });
  const nested = await store.put({ body: 'exclusive intermediate receipt evidence' });
  const path = join(root, 'work.md');
  const next = {
    version: 1,
    issueId: 'a',
    revision: 0,
    routeType: 'feature',
    target: { branch: 'main' },
    blocks: [
      { id: 'request', kind: 'request', attempts: [] },
      { id: 'work', kind: 'work', attempts: [] },
    ],
  };
  const admitted = await project.beginAttempt({
    issueId: 'a',
    blockId: 'work',
    expectedRevision: 0,
    flow: next,
    attempt: { id: 'work-attempt' },
    operationId: 'start-work',
  });
  const evidence = { path, sha256: exclusive.sha256, bytes: exclusive.bytes, ref: exclusive };
  await project.coordination.commit(
    'work-evidence',
    [{ key: 'evidence/a', revision: null }],
    [
      {
        key: 'evidence/a',
        value: {
          root,
          files: [evidence, { path: join(root, 'nested.md'), ref: nested, attemptIds: ['work-attempt'] }],
        },
      },
    ]
  );
  const manifest = await project.coordination.get('evidence/a');
  await project.coordination.commit(
    'work-cleanup',
    [{ key: manifest.key, revision: manifest.revision }],
    [{ key: manifest.key, value: { root, files: [evidence] } }]
  );
  await project.coordination.commit(
    'keep-shared-artifact',
    [{ key: 'retained/other-run', revision: null }],
    [{ key: 'retained/other-run', value: { artifact: shared } }]
  );
  const paused = await project.finishAttempt(admitted.owner, {
    operationId: 'finish-work',
    result: { status: 'stopped', artifacts: { shared, exclusive }, evidence: [evidence] },
  });
  const register = registry.registerArtifactUpload.bind(registry);
  registry.registerArtifactUpload = async (upload, options) => {
    if (options?.released) throw Error('Simulated queue interruption');
    return register(upload, options);
  };
  const input = { issueId: 'a', expectedRevision: paused.revision };
  await assert.rejects(discardStoredWork(project, input), /Simulated queue interruption/);
  const during = await project.readIssue('a');
  assert.equal(during.flow.revision, paused.revision);
  assert.equal(during.flow.blocks[1].attempts[0].id, 'work-attempt');
  registry.registerArtifactUpload = register;
  const restarted = projectForRunner();
  const discarded = await discardStoredWork(restarted, input);
  assert.equal(discarded.queued, 2);
  assert.deepEqual(await discardStoredWork(restarted, input), discarded);
  const after = await restarted.readIssue('a');
  assert.equal(after.report, report);
  assert.deepEqual(
    after.flow.blocks.flatMap(({ attempts }) => attempts),
    []
  );
  assert.equal(await records.get('claims/a'), null);
  assert.equal(await records.get('project/migration'), null);
  assert.deepEqual(
    (await registry.list('artifact-uploads/'))
      .filter(({ value }) => value.released)
      .map(({ value }) => value.sha256)
      .sort(),
    [exclusive.sha256, nested.sha256].sort()
  );
  assert.equal((await store.get(shared)).toString(), 'shared evidence');
  assert.equal(await records.retainedReceipt('finish-work/open'), null);
  assert.equal(await records.retainedReceipt('work-evidence'), null);
  assert.equal(await records.retainedReceipt(discarded.id + '/plan'), null);
  const final = await records.retainedReceipt(discarded.id + '/confirm');
  assert.deepEqual(final.records.find(({ value }) => value.kind === 'discard-work').value.result, discarded);
  t.diagnostic(
    'The interrupted discard kept the attempt and its claim until retry. Retry queued the exclusive work and cleanup keys, preserved shared bytes, and left a readable final receipt.'
  );
});
