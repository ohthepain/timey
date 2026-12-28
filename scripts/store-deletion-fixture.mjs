import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withProtectedReferences } from './factory-ui/stores/asset-claims.mjs';
import { gitFixture } from './git-fixture.mjs';
import { openRecordStore, openIssueStore } from './factory-ui/stores/providers.mjs';
import { openPostgresRecords } from './factory-ui/stores/providers/postgres.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { createArtifactRouter } from './factory-ui/stores/coordination.mjs';
export async function fixture(t, kind = 'files', s3, connectionString, issueKind = kind) {
  const f = gitFixture(t, 'store-delete-');
  if ([kind, issueKind].includes('git')) {
    const remote = join(f.root, 'remote.git');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'pipe' });
    writeFileSync(join(f.root, 'source.txt'), 'base');
    f.git('add', 'source.txt');
    f.git('commit', '-qm', 'base');
    f.git('remote', 'add', 'origin', remote);
  }
  let project;
  const options = {
    root: f.root,
    projectId: connectionString ? 'delete-test-' + randomUUID() : 'delete-test',
    ...(s3?.fence && {
      protectReferences: (refs, work) =>
        withProtectedReferences(project, registry, { runnerId: project.runnerId, session: 'first' }, refs, work),
    }),
  };
  const physical = await openArtifactStore(
    s3 ? { id: 'artifacts', kind: 's3', ...s3.config } : { id: 'artifacts', kind: 'files' },
    { ...options, s3Client: s3?.client }
  );
  const config = {
    id: 'files',
    kind,
    ...(kind === 'git' && { branch: 'issue-queue', remote: 'origin' }),
    ...(connectionString && { connectionString }),
  };
  let records;
  const artifacts = createArtifactRouter({ active: physical, stores: new Map(), records: () => records });
  if (s3?.inlineLimit) {
    const backend = await openPostgresRecords(config, options);
    records = recordStore({ ...backend, inlineLimit: s3.inlineLimit }, artifacts, { storeId: config.id });
  } else records = await openRecordStore(config, { ...options, artifacts });
  const issueStoreId = issueKind === kind ? config.id : 'split-issues';
  const issues = await openIssueStore(
    {
      ...config,
      id: issueStoreId,
      kind: issueKind,
      ...(issueKind === 'git' && { branch: 'issue-queue', remote: 'origin' }),
    },
    { ...options, artifacts }
  );
  if (connectionString) {
    t.after(() => records.close());
    t.after(() => issues.close());
  }
  const registryConfig = s3?.inlineLimit
    ? { ...config, id: 'asset-registry' }
    : { id: 'asset-registry', kind: 'files' };
  const registry = s3 ? await openRecordStore(registryConfig, { ...options, inlinePayloads: true }) : null;
  if (registry) t.after(() => registry.close());
  const create = (root = f.root, runnerId = 'deleting-runner') => {
    const project = createProjectStores({
      ...options,
      root,
      records,
      artifacts,
      runnerId,
      issueStores: new Map([[issueStoreId, issues]]),
      recordStores: new Map([['files', records]]),
      artifactStores: new Map([['artifacts', physical]]),
    });
    if (registry) project.assetUploadRegistry = () => registry;
    return project;
  };
  project = create();
  const add = async (id, { state = 'complete', location = 'archive' } = {}) =>
    project.importIssue({
      id,
      report: `---\nid: ${id}\ntitle: ${id}\nstate: ${state}\n---\nbody`,
      flow: null,
      location,
      storeId: issueStoreId,
      operationId: 'import-' + id,
    });
  const evidence = async (id, refs) =>
    records.commit({
      operationId: 'evidence-' + id,
      expected: [{ key: 'evidence/' + id, revision: null }],
      writes: [{ key: 'evidence/' + id, value: { refs } }],
    });
  const del = async (id, operationId = 'delete-' + id) =>
    project.deleteIssue({
      issueId: id,
      expectedRevision: (await project.readIssue(id)).revision,
      operationId,
      purpose: 'archive',
    });
  return { ...f, records, issues, issueStoreId, physical, project, create, add, evidence, del };
}

export function mockS3(beforeDelete) {
  const objects = new Map();
  return {
    async send(command) {
      const { Key, Body } = command.input;
      assert.equal(command.input.Bucket, 'disposable-fixture');
      switch (command.constructor.name) {
        case 'PutObjectCommand':
          objects.set(Key, Buffer.from(Body));
          return {};
        case 'DeleteObjectCommand':
          objects.delete(Key);
          return {};
        case 'DeleteObjectsCommand': {
          const batch = command.input.Delete.Objects;
          const errors = (await beforeDelete?.(batch)) || [];
          const failed = new Set(errors.map(({ Key }) => Key));
          for (const { Key } of batch) if (!failed.has(Key)) objects.delete(Key);
          return { Errors: errors };
        }
        case 'HeadObjectCommand':
          if (!objects.has(Key)) throw Object.assign(Error('Missing test object'), { name: 'NotFound' });
          return { ContentLength: objects.get(Key).length, ETag: '"fixture"' };
        case 'GetBucketVersioningCommand':
          return {};
        case 'GetObjectCommand':
          if (!objects.has(Key)) throw Object.assign(Error('Missing test object'), { name: 'NoSuchKey' });
          return { Body: { transformToByteArray: async () => objects.get(Key) } };
        default:
          assert.fail('Unexpected S3 command ' + command.constructor.name);
      }
    },
  };
}
