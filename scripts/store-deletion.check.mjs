import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { approveBossPolicy, runBossAssetCleanups, scheduleBossAssetCleanup } from './factory-ui/boss-policy.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  S3Client,
  DeleteObjectsCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withProtectedReferences, withProtectedUpload } from './factory-ui/stores/asset-claims.mjs';
import { gitFixture } from './git-fixture.mjs';
import { openRecordStore, openIssueStore } from './factory-ui/stores/providers.mjs';
import { openPostgresRecords } from './factory-ui/stores/providers/postgres.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { deleteArchivedIssueReport } from './factory-ui/issue-report-storage.mjs';
import { registerProjectStores } from './factory-ui/stores/report-access.mjs';
import { deleteProjectIssues } from './factory-ui/project-issue-deletion.mjs';
import { createArtifactRouter } from './factory-ui/stores/coordination.mjs';
import { retireDeletionCleanupReceipt } from './factory-ui/stores/deletion-receipts.mjs';
import { runMetadataOperation } from './factory-ui/stores/metadata-operation.mjs';
import { InvestigationReports } from './factory-ui/investigation-reports.mjs';
import { collectS3Uploads, queueReleasedIssueAssets, stageReportAssets } from './factory-ui/stores/asset-cleanup.mjs';
import { collectAssetReferences } from './factory-ui/stores/asset-references.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { backfillSequentialMemberships } from './factory-ui/stores/sequential-membership.mjs';
import { exactMembershipOrder, planMembershipChanges } from './factory-ui/issue-memberships.mjs';
import { releaseIssueArtifact } from './factory-ui/stores/flow-evidence.mjs';
import { backfillRetentionIndex, retentionIndexPolicyKey } from './factory-ui/stores/reference-backfill.mjs';
import { eraseInventoryObjects } from './factory-archive-s3-cleanup.mjs';
import { inventory } from './factory-s3-orphan-plan.mjs';

async function fixture(t, kind = 'files', s3, connectionString, issueKind = kind) {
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

function referenceInput(issueId, targetIssueId, annotationId) {
  return { action: 'add', type: 'reference', issueId, targetIssueId, annotationId, note: 'Keep the review evidence.' };
}

function annotationRunner(f, project) {
  const annotations = issueAnnotations({ root: f.root, projectStores: project });
  return {
    annotations,
    mutate: (input) => annotations.mutate(input, { id: 'operator', kind: 'user' }),
  };
}

test('Factory version requirements share one counted dependency and retire with its source', async (t) => {
  const f = await fixture(t);
  const left = annotationRunner(f, f.project);
  const right = annotationRunner(f, f.create(f.root, 'annotation-peer'));
  await f.add('dependent');
  await f.add('prerequisite');

  const dependency = { ...referenceInput('dependent', 'prerequisite', 'link'), type: 'dependency' };
  const requirement = {
    action: 'add',
    type: 'factory-version',
    issueId: 'dependent',
    annotationId: 'version',
    dependencyId: dependency.annotationId,
    requiredVersion: 'abc1234',
  };
  const clear = (annotationId) => ({ action: 'clear', issueId: 'dependent', annotationId });
  const incoming = async () => (await right.annotations.view(['prerequisite'])).incoming.get('prerequisite');

  await assert.rejects(left.mutate(requirement), /active dependency/);
  await left.mutate(dependency);
  const [saved, retry] = await Promise.all([left.mutate(requirement), right.mutate(requirement)]);
  assert.deepEqual(retry, saved);
  await assert.rejects(right.mutate({ ...requirement, annotationId: 'another-version' }), /Clear the current/);
  const [reference, ...extra] = await incoming();
  assert.deepEqual(extra, []);
  assert.equal(reference.requirement.requiredVersion, 'abc1234');
  await right.mutate(clear('version'));
  const [retained, ...remaining] = await incoming();
  assert.deepEqual(remaining, []);
  assert.equal(retained.requirement, undefined);
  await left.mutate({ ...requirement, annotationId: 'replacement', requiredVersion: 'v1.2.3' });
  await assert.rejects(f.del('prerequisite'), { code: 'STORE_ISSUE_REFERENCED' });
  assert.equal((await f.del('dependent')).deleted, true);
  assert.deepEqual(await incoming(), []);
  assert.equal(
    (await left.annotations.list('dependent')).find(({ id }) => id === 'replacement'),
    undefined
  );
});

test('annotation references survive archive and release once across two runners', async (t) => {
  const f = await fixture(t);
  const peer = f.create(f.root, 'annotation-peer');
  const left = annotationRunner(f, f.project);
  const right = annotationRunner(f, peer);
  await f.add('holder', { location: 'closed' });
  await f.add('target', { location: 'closed' });
  await f.add('another-target');

  const link = referenceInput('holder', 'target', 'reference-1');
  await assert.rejects(left.mutate({ ...link, targetIssueId: 'unknown' }), /not registered/);
  await assert.rejects(left.mutate({ ...link, targetIssueId: 'holder' }), /another issue/);
  const [saved, retried] = await Promise.all([left.mutate(link), right.mutate(link)]);
  assert.deepEqual(retried, saved);
  await assert.rejects(right.mutate({ ...link, annotationId: 'duplicate' }), /already references/);
  await assert.rejects(right.mutate({ ...link, note: 'Different purpose' }), /already names different input/);
  for (const input of [
    { type: 'comment', text: 'See target' },
    { type: 'label', label: 'blocked' },
  ])
    await left.mutate({ action: 'add', issueId: 'holder', relatedIssueId: 'target', ...input });

  const archive = async (issueId) =>
    peer.archiveIssue({
      issueId,
      expectedRevision: (await peer.readIssue(issueId)).revision,
      operationId: 'archive-' + issueId,
    });
  await archive('holder');
  const archived = await archive('target');
  assert.equal(archived.location, 'archive');
  const originalSnapshot = f.records.readSnapshot.bind(f.records);
  let reads;
  const measuredSnapshot = (read) =>
    originalSnapshot((reader) =>
      read({
        ...reader,
        async list(prefix, select) {
          const rows = await reader.list(prefix, select);
          reads.push({ prefix, rows: rows.length });
          return rows;
        },
      })
    );
  async function scopedReads() {
    reads = [];
    const { records, incoming } = await right.annotations.view(['holder', 'target']);
    assert.equal(records.length, 3);
    assert.deepEqual(incoming.get('holder'), []);
    assert.deepEqual(incoming.get('target'), [{ id: saved.id, type: 'reference', issueId: 'holder', note: link.note }]);
    return reads.sort((a, b) => a.prefix.localeCompare(b.prefix));
  }
  f.records.readSnapshot = measuredSnapshot;
  const before = await scopedReads();
  f.records.readSnapshot = originalSnapshot;
  for (let i = 0; i < 24; i++) {
    const id = 'unrelated-' + i;
    await f.add(id);
    await left.mutate(referenceInput(id, 'another-target', 'extra-' + i));
  }
  f.records.readSnapshot = measuredSnapshot;
  const after = await scopedReads();
  f.records.readSnapshot = originalSnapshot;
  assert.equal(before.length, 4);
  assert.equal(
    before.reduce((total, { rows }) => total + rows, 0),
    4
  );
  assert.deepEqual(after, before);
  t.diagnostic(
    JSON.stringify({ unrelatedIssuesAdded: 24, before, after, measured: 'scoped list calls and decoded records' })
  );

  const deletion = {
    issueId: 'target',
    expectedRevision: archived.revision,
    operationId: 'delete-target',
    purpose: 'archive',
  };
  await assert.rejects(f.project.deleteIssue(deletion), (error) => {
    assert.equal(error.code, 'STORE_ISSUE_REFERENCED');
    assert.match(error.message, /holder.*reference reference-1.*Keep the review evidence/);
    return true;
  });
  const clear = { action: 'clear', issueId: 'holder', annotationId: saved.id };
  const [cleared, clearRetry] = await Promise.all([left.mutate(clear), right.mutate(clear)]);
  assert.deepEqual(clearRetry, cleared);
  assert.deepEqual(await right.mutate(link), cleared);
  assert.deepEqual((await right.annotations.view(['target'])).incoming.get('target'), []);
  assert.equal((await peer.deleteIssue(deletion)).deleted, true);
  assert.deepEqual(await f.project.deleteIssue(deletion), await peer.deleteIssue(deletion));

  const outgoing = referenceInput('holder', 'another-target', 'reference-2');
  await right.mutate(outgoing);
  const holderDeletion = {
    issueId: 'holder',
    expectedRevision: (await peer.readIssue('holder')).revision,
    operationId: 'delete-holder',
    purpose: 'archive',
  };
  const commit = f.records.commit.bind(f.records);
  f.records.commit = (request) => {
    if (request.operationId.startsWith('delete-holder/complete-delete/'))
      throw Error('Interrupted after removing the source annotations.');
    return commit(request);
  };
  try {
    await assert.rejects(peer.deleteIssue(holderDeletion), /Interrupted after removing the source annotations/);
  } finally {
    f.records.commit = commit;
  }
  assert.equal((await f.project.deleteIssue(holderDeletion)).deleted, true);
  assert.deepEqual(await left.annotations.list('holder'), []);
  const remaining = (await left.annotations.view(['another-target'])).incoming.get('another-target');
  assert.equal(remaining.length, 24);
  assert.ok(remaining.every(({ issueId }) => issueId.startsWith('unrelated-')));
  assert.deepEqual(await f.project.deleteIssue(holderDeletion), await peer.deleteIssue(holderDeletion));
  t.diagnostic(
    'Archive preserved the incoming hold. Clearing released it. The other runner resumed an interrupted source deletion and retained all 24 unrelated holds.'
  );
});

test('Sequential membership serializes owners and releases a deleted master’s references', async (t) => {
  const f = await fixture(t);
  const peer = f.create(f.root, 'sequential-peer');
  const { annotations, mutate } = annotationRunner(f, peer);
  for (const id of ['left', 'right', 'first', 'second']) await f.add(id);

  const group = (masterId, ...orderedChildIds) => ({
    masterId,
    orderChildren: () => orderedChildIds,
    storeId: 'files',
    artifactStoreId: 'artifacts',
  });
  const reorder = (masterId, ...orderedChildIds) => ({
    ...group(masterId),
    orderChildren: (currentIds) => exactMembershipOrder(currentIds, orderedChildIds),
  });
  await assert.rejects(planMembershipChanges(f.project, [{ ...group('left', 'first'), artifactStoreId: 'other' }]), {
    code: 'STORE_GROUP_MISMATCH',
  });
  async function commit(project, operation, ...groups) {
    const { expected, writes } = await planMembershipChanges(project, groups);
    return project.coordination.commit(operation, expected, writes);
  }
  const [left, right] = await Promise.all([
    planMembershipChanges(f.project, [group('left', 'first')]),
    planMembershipChanges(peer, [group('right', 'first')]),
  ]);
  await f.project.coordination.commit('attach-left', left.expected, left.writes);
  await assert.rejects(peer.coordination.commit('attach-right', right.expected, right.writes), {
    code: 'STORE_CONFLICT',
  });
  await assert.rejects(commit(peer, 'attach-right-retry', group('right', 'first')), {
    code: 'STORE_GROUP_CONFLICT',
  });
  await commit(f.project, 'attach-second', group('left', 'first', 'second'));
  await assert.rejects(commit(peer, 'reorder-stale-left', reorder('left', 'first')), { code: 'STORE_CONFLICT' });
  await commit(peer, 'reorder-left', reorder('left', 'second', 'first'));
  const positioned = async (id) =>
    (await annotations.list(id))
      .toSorted((a, b) => a.position - b.position)
      .map(({ targetIssueId, position }) => [targetIssueId, position]);
  assert.deepEqual(await positioned('left'), [
    ['second', 0],
    ['first', 1],
  ]);
  const [membership] = await annotations.list('left');
  await assert.rejects(
    mutate({ action: 'clear', issueId: 'left', annotationId: membership.id }),
    /Choose an annotation/
  );

  await commit(peer, 'transfer-first', group('left', 'second'), group('right', 'first'));
  assert.deepEqual(await positioned('left'), [['second', 0]]);
  assert.deepEqual(await positioned('right'), [['first', 0]]);
  const incoming = async (id) =>
    (await annotations.view([id])).incoming.get(id).map(({ issueId, type }) => [issueId, type]);
  assert.deepEqual(await incoming('first'), [['right', 'contains-sub-issue']]);
  await assert.rejects(f.del('first'), { code: 'STORE_ISSUE_REFERENCED' });
  assert.equal((await f.del('right')).deleted, true);
  assert.deepEqual(await incoming('first'), []);
  assert.equal((await f.del('first')).deleted, true);
  assert.deepEqual(await incoming('second'), [['left', 'contains-sub-issue']]);
});

test('Delete selected removes an archived master and its selected sub-issues in one batch', async (t) => {
  const f = await fixture(t);
  t.after(registerProjectStores(f.root, f.project));
  for (const id of ['child', 'master']) await f.add(id);
  const { expected, writes } = await planMembershipChanges(f.project, [
    {
      masterId: 'master',
      orderChildren: () => ['child'],
      storeId: 'files',
      artifactStoreId: 'artifacts',
    },
  ]);
  await f.project.coordination.commit('attach-child', expected, writes);
  await f.project.refresh();

  const service = { root: f.root, ownServer() {}, lifecycleTasks: new Map(), store: { runs: [] } };
  const childOnly = [{ id: 'child', location: 'archive' }];
  const preview = await deleteProjectIssues(service, null, { action: 'preview', selected: childOnly });
  const blocked = await deleteProjectIssues(service, null, {
    action: 'delete',
    selected: childOnly,
    basis: preview.basis,
  });
  assert.equal(blocked.results[0].status, 'kept');
  assert.match(blocked.results[0].reason, /master, Contains sub-issue/);
  assert.ok(existsSync(join(f.root, '.issues/archive/child.md')));

  const selected = ['child', 'master'].map((id) => ({ id, location: 'archive' }));
  const { basis } = await deleteProjectIssues(service, null, { action: 'preview', selected });
  const { results } = await deleteProjectIssues(service, null, { action: 'delete', selected, basis });
  assert.deepEqual(
    results,
    selected.map(({ id }) => ({ id, status: 'deleted' }))
  );
  for (const { id } of selected) assert.equal(existsSync(join(f.root, '.issues/archive', id + '.md')), false);
});

async function createDeletionMaster(f) {
  for (const id of ['child', 'sibling']) await f.add(id, { state: 'backlog', location: 'open' });
  return f.project.createIssue({
    issueId: 'master',
    report:
      '---\nid: master\ntitle: Master\nstate: backlog\nissue_group:\n  sequential: true\n  children:\n    - id: child\n    - id: sibling\n---\nMaster scope.\n',
    storeId: f.issueStoreId,
    artifactStoreId: 'artifacts',
    operationId: 'create-master',
  });
}

async function childDeletionRequest(f) {
  const child = await f.project.readIssue('child');
  return {
    issueId: 'child',
    expectedRevision: child.revision,
    expectedFlowRevision: 0,
    operationId: 'delete-attached-child',
    purpose: 'open',
    masterId: 'master',
  };
}

test('Deleting an open sub-issue removes its Sequential membership but keeps unrelated references protected', async (t) => {
  const f = await fixture(t);
  const master = await createDeletionMaster(f);
  await f.add('holder', { state: 'backlog', location: 'open' });
  const { mutate, annotations } = annotationRunner(f, f.project);
  await mutate(referenceInput('holder', 'child', 'hold-child'));
  const request = await childDeletionRequest(f);
  await assert.rejects(f.project.deleteIssue(request), { code: 'STORE_ISSUE_REFERENCED' });
  assert.equal((await f.project.readIssue('master')).revision, master.revision);
  assert.equal((await f.project.readIssue('child')).catalog.membership.issueId, 'master');
  await mutate({ action: 'clear', issueId: 'holder', annotationId: 'hold-child' });
  assert.equal((await f.project.deleteIssue(request)).deleted, true);
  assert.deepEqual(
    (await annotations.list('master')).map(({ targetIssueId }) => targetIssueId),
    ['sibling']
  );
  assert.match((await f.project.readIssue('master')).report, /deleted: true/);
  assert.equal((await f.project.coordination.get('catalog/child')).value.state, 'deleted');
  assert.equal((await f.project.deleteIssue(request)).deleted, true);
});

test('Deleting an open sub-issue resumes across separate Git Issue and Coordination stores', async (t) => {
  const f = await fixture(t, 'files', undefined, undefined, 'git');
  await createDeletionMaster(f);
  const request = await childDeletionRequest(f);
  const commit = f.issues.commit;
  const hook = t.mock.method(f.issues, 'commit', async (input) => {
    const saved = await commit(input);
    if (input.operationId.endsWith('/master')) throw Error('Lost master report response.');
    return saved;
  });
  await assert.rejects(f.project.deleteIssue(request), /Lost master report response/);
  hook.mock.restore();
  assert.equal((await f.project.readIssue('child')).catalog.membership.issueId, 'master');
  assert.equal((await f.project.deleteIssue(request)).deleted, true);
  const master = await f.project.readIssue('master');
  assert.deepEqual(
    master.memberships.map(({ targetIssueId }) => targetIssueId),
    ['sibling']
  );
  assert.match(master.report, /deleted: true/);
});

test('Scoped Permanent Delete protects the target and master while a peer edits another issue', async (t) => {
  const f = await fixture(t);
  const peer = f.create(f.root, 'peer');
  await createDeletionMaster(f);
  await f.add('other', { state: 'backlog', location: 'open' });
  const { mutate } = annotationRunner(f, peer);
  const request = { ...(await childDeletionRequest(f)), scoped: true };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const commitGroup = f.issues.commitGroup.bind(f.issues);
  t.mock.method(f.issues, 'commitGroup', async (input) => {
    if (input.operationId === request.operationId + '/tombstone') {
      entered.resolve();
      await release.promise;
    }
    return commitGroup(input);
  });
  const deleting = f.project.deleteIssue(request);
  try {
    await Promise.race([entered.promise, deleting.then(() => assert.fail('Deletion did not pause before removal.'))]);
    for (const id of ['child', 'master']) {
      await assert.rejects(mutate(referenceInput('other', id, 'hold-' + id)), { code: 'STORE_MIGRATING' });
    }
    const saved = await peer.readIssue('other');
    const changed = await peer.saveIssue({
      issueId: saved.id,
      expectedRevision: saved.revision,
      report: saved.report.replace('body', 'A peer can save this edit during deletion.'),
      operationId: 'edit-other-during-delete',
    });
    assert.match(changed.report, /A peer can save this edit/);
  } finally {
    release.resolve();
    assert.equal((await deleting).deleted, true);
  }
  assert.equal(await f.project.coordination.get('project/migration'), null);
});

test('Sequential membership creates the full fifty-child group in one confirmed operation', async (t) => {
  const f = await fixture(t);
  const ids = Array.from({ length: 50 }, (_, position) => 'child-' + position);
  for (const id of ids) await f.add(id, { state: 'backlog', location: 'open' });
  const master = await f.project.createIssue({
    issueId: 'master',
    report:
      '---\nid: master\ntitle: Master\nstate: backlog\nissue_group:\n  sequential: true\n  children:\n' +
      ids.map((id) => '    - id: ' + id + '\n').join('') +
      '---\nMaster scope.\n',
    storeId: 'files',
    artifactStoreId: 'artifacts',
    operationId: 'create-master',
  });
  assert.equal(master.status, 'confirmed');
  assert.deepEqual(
    master.memberships.map(({ targetIssueId }) => targetIssueId),
    ids
  );
  const { annotations } = annotationRunner(f, f.project);
  const { incoming } = await annotations.view([ids[0], ids.at(-1)]);
  assert.equal(incoming.size, 2);
  for (const references of incoming.values()) {
    assert.equal(references.length, 1);
    assert.equal(references[0].issueId, 'master');
  }
});

test('Sequential membership backfills existing order and releases non-Fixed closure', async (t) => {
  const f = await fixture(t);
  for (const id of ['first', 'second']) await f.add(id, { state: 'backlog', location: 'open' });
  const report =
    '---\nid: master\ntitle: Master\nstate: backlog\nissue_group:\n  sequential: true\n  children:\n' +
    '    - id: first\n    - id: second\n---\nMaster scope.\n';
  const attempts = [{ id: 'saved-work', workIssueIds: ['first'] }];
  await f.project.importIssue({
    id: 'master',
    report,
    flow: { issueId: 'master', revision: 7, sequentialOrder: ['second', 'first'], blocks: [{ attempts }] },
    storeId: 'files',
    operationId: 'import-master',
  });
  await backfillSequentialMemberships(f.project);
  await backfillSequentialMemberships(f.project);
  const migrated = await f.project.readIssue('master');
  assert.deepEqual(
    migrated.memberships.map(({ targetIssueId }) => targetIssueId),
    ['second', 'first']
  );
  assert.equal(migrated.flow.sequentialOrder, undefined);
  assert.deepEqual(migrated.flow.blocks[0].attempts, attempts);
  const closed = await f.project.saveIssue({
    issueId: 'master',
    report: report.replace('state: backlog', 'state: complete\nclosure:\n  reason: duplicate'),
    location: 'closed',
    expectedRevision: migrated.revision,
    operationId: 'close-master',
    purpose: 'closure',
  });
  assert.deepEqual(closed.memberships, []);
  const { annotations } = annotationRunner(f, f.project);
  const { incoming } = await annotations.view(['first', 'second']);
  assert.deepEqual([...incoming.values()], [[], []]);
});

test('interrupted proposal deletion resumes outgoing annotation cleanup with a new seal', async (t) => {
  const f = await fixture(t);
  const peer = f.create(f.root, 'annotation-peer');
  const right = annotationRunner(f, peer);
  await f.add('proposal', { state: 'needs-approval', location: 'open' });
  await f.add('target');
  await right.mutate(referenceInput('proposal', 'target', 'reference-1'));
  const deletion = {
    issueId: 'proposal',
    expectedRevision: (await f.project.readIssue('proposal')).revision,
    operationId: 'delete-proposal-reference',
    purpose: 'proposal',
  };
  const commit = f.records.commit.bind(f.records);
  f.records.commit = (request) => {
    if (request.operationId.startsWith(deletion.operationId + '/complete-delete/'))
      throw Error('Interrupted after removing the proposal annotations.');
    return commit(request);
  };
  try {
    await assert.rejects(f.project.deleteIssue(deletion), /Interrupted after removing the proposal annotations/);
  } finally {
    f.records.commit = commit;
  }
  assert.equal(await f.project.coordination.get('project/migration'), null);
  assert.equal((await peer.deleteIssue(deletion)).deleted, true);
  assert.deepEqual((await right.annotations.view(['target'])).incoming.get('target'), []);
});

test('concurrent annotation add and Permanent Delete honor the Coordination guard in both orders', async (t) => {
  const f = await fixture(t);
  const peer = f.create(f.root, 'annotation-peer');
  const right = annotationRunner(f, peer);
  await f.add('source');
  for (const addWins of [true, false]) {
    const issueId = addWins ? 'add-wins' : 'delete-wins';
    await f.add(issueId);
    const deletion = {
      issueId,
      expectedRevision: (await f.project.readIssue(issueId)).revision,
      operationId: 'delete-' + issueId,
      purpose: 'archive',
    };
    const link = referenceInput('source', issueId, issueId);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const commit = f.records.commit.bind(f.records);
    f.records.commit = async (request) => {
      const matches = addWins
        ? request.operationId.startsWith(deletion.operationId + '/seal/')
        : request.operationId.startsWith('annotation-add/');
      if (matches) {
        entered.resolve();
        await release.promise;
      }
      return commit(request);
    };
    try {
      const first = addWins
        ? assert.rejects(f.project.deleteIssue(deletion), { code: 'STORE_ISSUE_REFERENCED' })
        : assert.rejects(right.mutate(link), { code: 'STORE_CONFLICT' });
      await entered.promise;
      const second = addWins ? await right.mutate(link) : await f.project.deleteIssue(deletion);
      assert.equal(addWins ? second.id : second.deleted, addWins ? link.annotationId : true);
      release.resolve();
      await first;
      const { incoming } = await right.annotations.view([issueId]);
      assert.equal(incoming.get(issueId).length, addWins ? 1 : 0);
      t.diagnostic(JSON.stringify({ issueId, incoming: incoming.get(issueId).length, deleted: !addWins }));
    } finally {
      release.resolve();
      f.records.commit = commit;
    }
  }
});

test('proposal deletion lets concurrent Git metadata finish after the evidence seal', async (t) => {
  const f = await fixture(t, 'git');
  await f.add('proposal', { state: 'needs-approval', location: 'open' });
  await f.add('other');
  const ref = await f.physical.put({ body: 'Exclusive proposal evidence.' });
  await f.evidence('proposal', [ref]);
  const pending = await f.project.coordination.operation('other-pending', 'save-flow', { issueId: 'other' });
  const { revision } = await f.project.readIssue('proposal');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const remove = f.physical.remove.bind(f.physical);
  f.physical.remove = async (ref) => {
    entered.resolve();
    await release.promise;
    return remove(ref);
  };
  const deleting = f.project.deleteIssue({
    issueId: 'proposal',
    expectedRevision: revision,
    operationId: 'delete-proposal',
    purpose: 'proposal',
  });
  const retried = Promise.withResolvers();
  let attempts = 0;
  try {
    await Promise.race([entered.promise, deleting.then(() => assert.fail('Deletion skipped physical cleanup.'))]);
    const confirming = runMetadataOperation(f.project, async () => {
      attempts++;
      try {
        return await f.project.coordination.updateOperation(pending, { status: 'confirmed' }, 'continued');
      } catch (error) {
        retried.resolve(error.code);
        throw error;
      }
    });
    assert.equal(await retried.promise, 'STORE_PROPOSAL_DELETING');
    release.resolve();
    const [deletion, confirmation] = await Promise.all([deleting, confirming]);
    assert.equal(deletion.deleted, true);
    assert.equal(confirmation.value.status, 'confirmed');
    assert.equal(attempts, 2);
  } finally {
    release.resolve();
    await deleting.catch(() => {});
  }
});

test('proposal deletion releases a failed seal and checks newly shared evidence on resume', async (t) => {
  const f = await fixture(t);
  await f.add('proposal', { state: 'needs-approval', location: 'open' });
  await f.add('other');
  const ref = await f.physical.put({ body: 'Evidence shared while deletion stands interrupted.' });
  await f.evidence('proposal', [ref]);
  const { revision } = await f.project.readIssue('proposal');
  const remove = f.physical.remove.bind(f.physical);
  f.physical.remove = async () => {
    throw Object.assign(Error('offline'), { code: 'STORE_UNAVAILABLE' });
  };
  const operationId = 'delete-interrupted-proposal';
  await assert.rejects(
    f.project.deleteIssue({
      issueId: 'proposal',
      expectedRevision: revision,
      operationId,
      purpose: 'proposal',
    }),
    { code: 'STORE_UNAVAILABLE', pending: true }
  );
  assert.equal(await f.records.get('project/migration'), null);
  await assert.rejects(f.project.pauseProposalDelete({ operationId }), {
    code: 'STORE_DELETE_PAUSE_UNAVAILABLE',
  });
  await f.evidence('other', [ref]);
  f.physical.remove = remove;
  assert.equal((await f.project.resumeDelete({ operationId })).deleted, true);
  assert.equal((await f.physical.get(ref)).toString(), 'Evidence shared while deletion stands interrupted.');
});

void test('pausing proposal deletion releases shared writes and fences the old preparation', async (t) => {
  const f = await fixture(t);
  await f.add('proposal', { state: 'needs-approval', location: 'open' });
  const ref = await f.physical.put({ body: 'Keep this proposal evidence.' });
  await f.evidence('proposal', [ref]);
  const { revision } = await f.project.readIssue('proposal');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const retainedPayloads = f.records.retainedPayloads.bind(f.records);
  f.records.retainedPayloads = (input) => {
    entered.resolve();
    return release.promise.then(() => retainedPayloads(input));
  };
  const operationId = 'delete-paused-proposal';
  const deleting = f.project.deleteIssue({
    issueId: 'proposal',
    expectedRevision: revision,
    operationId,
    purpose: 'proposal',
  });
  try {
    await Promise.race([entered.promise, deleting.then(() => assert.fail('Expected deletion to prepare.'))]);
    assert.deepEqual(await f.project.pauseProposalDelete({ operationId }), { status: 'paused' });
    assert.equal(await f.records.get('project/migration'), null);
    await f.project.coordination.commit(
      'unrelated-shared-change',
      [{ key: 'evidence/other', revision: null }],
      [{ key: 'evidence/other', value: { refs: [ref] } }]
    );
    release.resolve();
    await assert.rejects(deleting, { code: 'STORE_CONFLICT', message: 'The deletion was paused.', pending: true });
    assert.equal((await f.project.readIssue('proposal')).revision, revision);
    assert.equal((await f.physical.get(ref)).toString(), 'Keep this proposal evidence.');
    assert.deepEqual(await f.project.pauseProposalDelete({ operationId }), { status: 'paused' });
    assert.equal((await f.project.resumeDelete({ operationId })).deleted, true);
    assert.equal((await f.physical.get(ref)).toString(), 'Keep this proposal evidence.');
  } finally {
    release.resolve();
    await deleting.catch(() => {});
  }
});

for (const kind of ['files', 'git'])
  test(kind + ' Delete removes exclusive evidence and preserves shared evidence and Archive', async (t) => {
    const f = await fixture(t, kind);
    await f.add('a');
    await f.add('b');
    const only = await f.physical.put({ body: 'only a' });
    const shared = await f.physical.put({ body: 'shared' });
    await f.evidence('a', [only, shared]);
    await f.evidence('b', [shared]);
    assert.equal((await f.physical.get(only)).toString(), 'only a');
    const result = await f.del('a');
    assert.equal(result.deleted, true);
    assert.equal(await f.physical.inspect(only), null);
    assert.equal((await f.physical.get(shared)).toString(), 'shared');
    assert.equal((await f.project.readIssue('b')).location, 'archive');
    assert.equal(await f.issues.read('a'), null);
    assert.equal(await f.records.get('evidence/a'), null);
    assert.equal(await f.records.get('project/migration'), null);
    await assert.rejects(f.evidence('a', [only, shared]), { code: 'STORE_DELETED' });
    assert.equal(await f.physical.inspect(only), null);
    await f.del('b');
    assert.equal(await f.physical.inspect(shared), null);
  });

test('Delete resumes the same durable cleanup after partial physical deletion and restart', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  const refs = await Promise.all(['one', 'two'].map((body) => f.physical.put({ body })));
  await f.evidence('a', refs);
  const remove = f.physical.remove.bind(f.physical);
  let calls = 0;
  f.physical.remove = async (ref) => {
    if (++calls === 2) throw Object.assign(Error('offline'), { code: 'STORE_UNAVAILABLE' });
    return remove(ref);
  };
  await assert.rejects(f.del('a'), { code: 'STORE_UNAVAILABLE', pending: true });
  assert.equal((await f.records.get('catalog/a')).value.state, 'deleted');
  await assert.rejects(f.project.pauseProposalDelete({ operationId: 'delete-a' }), {
    code: 'STORE_DELETE_PAUSE_UNAVAILABLE',
  });
  assert.equal((await f.records.get('project/migration')).value.operationId, 'delete-a');
  f.physical.remove = remove;
  const unavailable = join(f.root, '.issues/factory-ui/project-discuss/unreadable');
  mkdirSync(unavailable, { recursive: true });
  const conversation = join(unavailable, 'conversation.json');
  writeFileSync(conversation, '{');
  await assert.rejects(f.create().resumeDelete({ operationId: 'delete-a' }), {
    code: 'STORE_RETENTION_UNKNOWN',
    pending: true,
  });
  assert.ok(await f.physical.inspect(refs[1]));
  assert.equal((await f.records.get('project/migration')).value.operationId, 'delete-a');
  writeFileSync(conversation, '{"messages":[]}');
  const result = await f.create().resumeDelete({ operationId: 'delete-a' });
  assert.equal(result.deleted, true);
  for (const ref of refs) assert.equal(await f.physical.inspect(ref), null);
  assert.equal(await f.records.get('project/migration'), null);
  assert.deepEqual(await f.create().resumeDelete({ operationId: 'delete-a' }), result);
});

void test('Delete identifies the pending update that blocks cleanup', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  await f.project.coordination.operation('pending-flow', 'save-flow', { issueId: 'b' });
  await assert.rejects(f.del('a'), { code: 'STORE_PENDING', message: /save-flow operation \(pending-flow\)/ });
  assert.equal((await f.project.readIssue('a')).location, 'archive');
});

test('a live private record payload protects identical public evidence', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  await f.add('b');
  const body = JSON.stringify({ text: 'x'.repeat(20000) });
  const ref = await f.physical.put({ body, mediaType: 'application/json' });
  await f.evidence('a', [ref]);
  await f.records.commit({
    operationId: 'private-b',
    expected: [{ key: 'private/b', revision: null }],
    writes: [{ key: 'private/b', value: JSON.parse(body) }],
  });
  const get = f.physical.get.bind(f.physical);
  let retainedReads = 0;
  f.physical.get = (requested) => {
    if (requested.sha256 === ref.sha256) retainedReads++;
    return get(requested);
  };
  await f.del('a');
  assert.equal(retainedReads, 1, 'Deletion reuses the immutable payload across both inventories and receipts');
  assert.equal((await f.records.get('private/b')).value.text.length, 20000);
  assert.equal((await f.physical.get(ref)).toString(), body);
});

function mockS3(beforeDelete) {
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

test('S3 retained receipt metadata limits body GETs to released owners and legacy receipts', async (t) => {
  const client = mockS3();
  const reads = [];
  const unreadable = new Map();
  const f = await fixture(t, 'files', {
    config: { bucket: 'disposable-fixture', prefix: 'receipt-proof', region: 'us-east-1' },
    client: {
      async send(command) {
        if (command instanceof GetObjectCommand) {
          const { Key } = command.input;
          reads.push(Key);
          if (unreadable.get(Key) === 'missing') throw Object.assign(Error('Missing receipt'), { name: 'NoSuchKey' });
          if (unreadable.get(Key) === 'corrupt')
            return { Body: { transformToByteArray: async () => Buffer.from('corrupt') } };
        }
        return client.send(command);
      },
    },
  });
  const registry = f.project.assetUploadRegistry();
  const raw = await openFilesRecords({ id: 'files' }, { root: f.root, projectId: f.project.projectId });
  const compatibility = recordStore(
    {
      ...raw,
      commit(request) {
        const { inputDigest, result } = request.receipt;
        const receipt = { inputDigest, result };
        if (request.operationId === 'incomplete' && request.receipt.resultReferenceIndex) {
          const { records, ...index } = request.receipt.resultReferenceIndex;
          receipt.resultReferenceIndex = { ...index, records: records.slice(1) };
        }
        return raw.commit({ ...request, receipt });
      },
    },
    f.physical,
    { storeId: 'files' }
  );
  f.physical.registerUpload = (upload) => registry.registerArtifactUpload(upload);
  const [shared, released, legacyEvidence, peerEvidence] = await Promise.all(
    ['shared evidence', 'released evidence', 'legacy evidence', 'peer evidence'].map((body) => f.physical.put({ body }))
  );
  const file = (name, ref) => ({ path: '/fixture/' + name, sha256: ref.sha256, ref });
  const padding = 'x'.repeat(20_000);
  const commit = (id, writes, store = f.records) =>
    store.commit({ operationId: id, expected: writes.map(({ key }) => ({ key, revision: null })), writes });
  const mixed = await commit('mixed', [
    { key: 'evidence/released', value: { files: [file('shared', shared), file('released', released)], padding } },
    { key: 'evidence/peer', value: { files: [file('peer', shared)], padding } },
    { key: 'private/mixed/one', value: padding.slice(0, 9_000) },
    { key: 'private/mixed/two', value: padding.slice(0, 9_000) },
  ]);
  const objectKey = (ref) => f.physical.describeUpload(ref).objectKey;
  const [affectedBody, peerBody] = await Promise.all(
    ['evidence/released', 'evidence/peer'].map(async (key) => objectKey((await raw.get(key)).value.ref))
  );
  for (const id of ['packed-a', 'packed-b', 'legacy', 'incomplete']) {
    // Each value fits inline, but together they spill the operation result.
    const value = { ref: id === 'legacy' ? legacyEvidence : peerEvidence, padding: padding.slice(0, 9_000) };
    const saved = await commit(
      id,
      [
        { key: 'private/' + id + '/one', value },
        { key: 'private/' + id + '/two', value },
      ],
      ['legacy', 'incomplete'].includes(id) ? compatibility : f.records
    );
    await f.records.removeRecords({
      operationId: 'remove-' + id,
      expected: saved.records.map(({ key, revision }) => ({ key, revision })),
    });
  }
  const affected = mixed.records.find(({ key }) => key === 'evidence/released');
  await f.records.removeRecords({
    operationId: 'remove-affected',
    expected: [{ key: affected.key, revision: affected.revision }],
  });
  const { path, sha256 } = file('released', released);
  await commit('release-one-owner', [{ key: 'artifact-releases/released/file', value: { path, sha256 } }]);

  const receiptKey = async (id) => {
    const { result } = await raw.receipt(id);
    assert.equal(result.encoding, 'artifact');
    return objectKey(result.ref);
  };
  const [mixedKey, packedA, packedB, legacyKey, incompleteKey] = await Promise.all(
    ['mixed', 'packed-a', 'packed-b', 'legacy', 'incomplete'].map(receiptKey)
  );
  reads.length = 0;
  const edges = await collectAssetReferences(f.project);
  const scanReads = [...reads];
  const owners = (ref) =>
    [...edges.values()].filter(({ object }) => object.sha256 === ref.sha256).map(({ owner }) => owner);
  assert.deepEqual(owners(shared).sort(), [
    ['receipt', 'mixed', 'evidence/peer'],
    ['receipt', 'mixed', 'evidence/released'],
    ['record', 'evidence/peer'],
  ]);
  assert.deepEqual(owners(released), []);
  assert.equal(owners(legacyEvidence).length, 2);
  assert.equal(owners(peerEvidence).length, 6);

  const later = Date.now() + 31 * 60 * 1000;
  for (const [key, fault, code] of [
    [affectedBody, 'missing', 'ARTIFACT_MISSING'],
    [legacyKey, 'missing', 'ARTIFACT_MISSING'],
    [incompleteKey, 'corrupt', 'ARTIFACT_CORRUPT'],
  ]) {
    unreadable.set(key, fault);
    await assert.rejects(collectS3Uploads(f.project, registry, { now: later }), { code });
    assert.ok(await f.physical.inspect(legacyEvidence));
    assert.ok(await f.physical.inspect(peerEvidence));
    assert.ok(await f.physical.inspect(released));
    unreadable.delete(key);
  }
  assert.equal(await collectS3Uploads(f.project, registry, { now: later }), 1);
  assert.ok(await f.physical.inspect(shared));
  assert.ok(await f.physical.inspect(legacyEvidence));
  assert.equal(await f.physical.inspect(released), null);

  t.diagnostic(
    JSON.stringify({
      retained: [...edges.values()].map(({ owner, object }) => [owner, object]).sort(),
      bodyGets: scanReads,
      cleanup: { missing: 'protected', corrupt: 'protected', shared: 'retained', released: 'reclaimed' },
    })
  );
  assert.ok([packedA, packedB, peerBody].every((key) => !scanReads.includes(key)));
  assert.deepEqual(scanReads.sort(), [mixedKey, affectedBody, legacyKey, incompleteKey].sort());
});

test('S3 collection handles deleted reports, abandoned uploads, and non-issue last-reference removal', async (t) => {
  const f = await fixture(t, 'files', {
    config: { bucket: 'disposable-fixture', prefix: 'project-proof', region: 'us-east-1' },
    client: mockS3(),
  });
  const registry = await openRecordStore(
    { id: 'asset-ledger', kind: 'files' },
    { root: f.root, projectId: f.project.projectId }
  );
  t.after(() => registry.close());
  f.physical.registerUpload = (upload) => registry.registerArtifactUpload(upload);
  const shared = await f.physical.put({ body: 'report evidence' });
  const orphan = await f.physical.put({ body: 'upload without an owner' });
  const other = await f.physical.put({ body: 'asset of a non-issue record' });
  const reports = new InvestigationReports(f.root);
  const report = join(f.root, 'report.md');
  const evidence = join(f.root, 'published.bin');
  writeFileSync(report, '# Fixture report\n');
  writeFileSync(evidence, 'report evidence');
  const addReport = (publicationId) =>
    reports.publish({
      source: { issueId: 'fixture', blockId: 'findings', attemptId: 'source', revision: 'a'.repeat(40) },
      attemptId: 'publication',
      publicationId,
      title: 'Fixture',
      report,
      evidence: [evidence],
    });
  const one = addReport('one');
  const two = addReport('two');
  const key = 'private/non-issue';
  const saved = await f.records.commit({
    operationId: 'save-owner',
    expected: [{ key, revision: null }],
    writes: [{ key, value: { artifact: other } }],
  });
  const clean = (now) => collectS3Uploads(f.project, registry, { now });
  assert.equal(await clean(), 0);
  await stageReportAssets(f.project, registry, [one.id]);
  reports.deleteReports([one.id]);
  await clean();
  assert.ok(await f.physical.inspect(shared));
  const edges = await registry.list('asset-references/' + shared.sha256 + ':' + shared.bytes + '/');
  assert.deepEqual(
    edges.map(({ value }) => value.owner),
    [['report', f.project.runnerId, two.id]]
  );
  await stageReportAssets(f.project, registry, [two.id]);
  reports.deleteReports([two.id]);
  await clean();
  assert.equal(await f.physical.inspect(shared), null);
  assert.ok(await f.physical.inspect(orphan));
  const later = Date.now() + 31 * 60 * 1000;
  await f.records.removeRecords({
    operationId: 'remove-owner',
    expected: [{ key, revision: saved.records[0].revision }],
  });
  await clean(later);
  assert.equal(await f.physical.inspect(orphan), null);
  assert.ok(await f.physical.inspect(other));
  const prior = (await f.records.retainedPayloads()).receipts.find(({ id }) => id === 'save-owner');
  await f.records.retireReceipts({
    operationId: 'retire-owner',
    issueId: 'fixture',
    deletionId: 'delete-fixture',
    receipts: [{ id: prior.id, identity: prior.identity, inputDigest: prior.inputDigest }],
  });
  await clean();
  assert.equal(await f.physical.inspect(other), null);
  assert.equal((await registry.list('artifact-uploads/')).length, 0);
  assert.equal((await registry.list('asset-references/')).length, 0);
  assert.equal((await registry.list('asset-deletions/')).length, 4);
  assert.equal(await f.records.get('project/migration'), null);
});

test('Boss cleanup skips a scheduled disposable S3 asset after a new reference', async (t) => {
  const removed = [];
  const f = await fixture(t, 'files', {
    config: { bucket: 'disposable-fixture', prefix: 'boss-cleanup', region: 'us-east-1' },
    client: mockS3((objects) => {
      removed.push(...objects);
      return [];
    }),
    fence: true,
  });
  const registry = f.project.assetUploadRegistry();
  const store = f.project.coordination;
  const boss = new BossDelivery(store, 'fixture/timey', 'dev');
  await boss.enable();
  await approveBossPolicy(boss, { id: randomUUID(), branchAssignments: false, automaticCleanup: true });

  const saved = await f.physical.put({ body: 'Disposable Boss cleanup fixture' });
  await registry.registerArtifactUpload(f.physical.describeUpload(saved), { released: true });
  const id = randomUUID();
  await scheduleBossAssetCleanup(boss, f.project, { id, sha256: saved.sha256, bytes: saved.bytes });
  await f.records.commit({
    operationId: 'new-reference-after-boss-scheduled-cleanup',
    expected: [{ key: 'private/boss-reference', revision: null }],
    writes: [{ key: 'private/boss-reference', value: saved }],
  });
  await runBossAssetCleanups(store, registry, (only, authorize) =>
    collectS3Uploads(f.project, registry, { only, authorize })
  );

  const receipt = await store.get('operations/' + id);
  assert.equal(receipt.value.result.status, 'skipped');
  assert.deepEqual(removed, []);
  assert.equal((await f.physical.get(saved)).toString(), 'Disposable Boss cleanup fixture');
});

test('artifact cleanup fences a delayed S3 batch and resumes only failed keys', async (t) => {
  const batches = [];
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let failedKey;
  const client = mockS3(async (batch) => {
    batches.push(batch.map(({ Key }) => Key));
    if (batches.length !== 1) return [];
    entered.resolve();
    await resume.promise;
    return [{ Key: failedKey, Code: 'InternalError' }];
  });
  const f = await fixture(t, 'files', {
    config: { bucket: 'disposable-fixture', region: 'us-east-1' },
    client,
    fence: true,
  });
  const registry = f.project.assetUploadRegistry();
  const owner = { runnerId: f.project.runnerId, session: 'first' };
  f.physical.withUpload = (upload, work) => withProtectedUpload(registry, owner, upload, work);

  const exclusive = await f.physical.put({ body: 'exclusive run evidence' });
  const failed = await f.physical.put({ body: 'failed receipt payload' });
  const shared = await f.physical.put({ body: 'retained by another issue' });
  const rescued = await f.physical.put({ body: 'retained by a new reference' });
  const keyFor = (ref) => f.physical.describeUpload(ref).objectKey;
  failedKey = keyFor(failed);
  await f.add('unrelated', { state: 'backlog', location: 'open' });
  await f.evidence('unrelated', [shared]);
  for (const ref of [shared, rescued, exclusive, failed])
    await registry.registerArtifactUpload(f.physical.describeUpload(ref), { released: true });

  const beginReference = (ref, tag) =>
    f.records.commit({
      operationId: 'publish-' + tag,
      expected: [{ key: 'private/' + tag, revision: null }],
      writes: [{ key: 'private/' + tag, value: ref }],
    });
  const registryCommit = registry.commit.bind(registry);
  registry.commit = async (input) => {
    if (input.writes.some(({ value }) => value?.deletingBy && value.objectKey === keyFor(rescued))) {
      await beginReference(rescued, 'before-claim');
    }
    return registryCommit(input);
  };

  const sealWrites = [];
  const commit = f.records.commit.bind(f.records);
  f.records.commit = (input) => {
    sealWrites.push(...input.writes.filter(({ key }) => key === 'project/migration'));
    return commit(input);
  };
  const sweep = collectS3Uploads(f.project, registry, { session: owner.session });
  const failedSweep = assert.rejects(sweep, /removed 1 objects.*1 will retry/);
  try {
    await Promise.race([entered.promise, sweep]);
    assert.deepEqual(new Set(batches[0]), new Set([keyFor(exclusive), failedKey]));
    assert.equal(await f.project.coordination.get('project/migration'), null);

    const { owner: attemptOwner } = await f.project.beginAttempt({
      issueId: 'unrelated',
      blockId: 'work',
      expectedRevision: 0,
      operationId: 'start-unrelated',
      attempt: { id: 'unrelated-attempt' },
      flow: { revision: 0, blocks: [{ id: 'work', kind: 'work', attempts: [] }] },
    });
    f.project.recordProgress(attemptOwner, { text: 'saved while S3 deletion waits' });
    assert.ok((await f.project.flushProgress(attemptOwner)).bytes > 0);
    await assert.rejects(beginReference(exclusive, 'during-deletion'), { code: 'ARTIFACT_BUSY' });
    await assert.rejects(f.physical.put({ body: 'exclusive run evidence' }), { code: 'ARTIFACT_BUSY' });
    assert.equal((await f.physical.get(rescued)).toString(), 'retained by a new reference');
  } finally {
    resume.resolve();
  }
  await failedSweep;
  assert.equal(await f.physical.inspect(exclusive), null);
  assert.deepEqual(
    (await registry.list('artifact-uploads/'))
      .filter(({ value }) => value.deletingBy)
      .map(({ value }) => value.objectKey),
    [failedKey]
  );
  const restarted = f.create(f.root, f.project.runnerId);
  const reopenedRegistry = await openRecordStore(
    { id: 'asset-registry', kind: 'files' },
    { root: f.root, projectId: restarted.projectId, inlinePayloads: true }
  );
  t.after(() => reopenedRegistry.close());
  assert.equal(await collectS3Uploads(restarted, reopenedRegistry, { session: 'second' }), 1);
  assert.deepEqual(batches[1], [failedKey]);
  assert.equal(await f.physical.inspect(failed), null);
  await assert.rejects(beginReference(exclusive, 'after-deletion'), { code: 'ARTIFACT_MISSING' });
  const recreated = await f.physical.put({ body: 'exclusive run evidence' });
  await beginReference(recreated, 'after-reupload');
  assert.equal((await f.physical.get(recreated)).toString(), 'exclusive run evidence');
  assert.equal((await f.physical.get(shared)).toString(), 'retained by another issue');
  assert.deepEqual(sealWrites, []);
  t.diagnostic(
    JSON.stringify({
      firstDeleteKeys: batches[0],
      retryKeys: batches[1],
      sealWrites,
      unrelatedIssue: 'started and saved progress before the batch was released',
      racingReferences: ['accepted before claim and readable', 'rejected during deletion', 'accepted after reupload'],
    })
  );
});

test('Archive S3 cleanup lists each version page once and deletes only selected versions in batches', async () => {
  const prefix = 'artifacts/project/sha256/';
  const target = prefix + 'a'.repeat(64);
  const survivor = prefix + 'b'.repeat(64);
  const versions = Array.from({ length: 1000 }, (_, index) => ({ Key: target, VersionId: String(index), Size: 4 }));
  const marker = { Key: target, VersionId: 'marker' };
  const batches = [];
  let listings = 0;
  const store = {
    bucket: 'fixture-archive',
    client: {
      async send(command) {
        if (command instanceof GetBucketVersioningCommand) return { Status: 'Enabled' };
        if (command instanceof ListObjectVersionsCommand) {
          assert.equal(command.input.Prefix, prefix);
          if (++listings === 1)
            return { Versions: versions, IsTruncated: true, NextKeyMarker: target, NextVersionIdMarker: '999' };
          assert.equal(command.input.KeyMarker, target);
          assert.equal(command.input.VersionIdMarker, '999');
          return { Versions: [{ Key: survivor, VersionId: 'keep' }], DeleteMarkers: [marker] };
        }
        assert.ok(command instanceof DeleteObjectsCommand);
        batches.push(command.input.Delete.Objects);
        return {};
      },
    },
  };
  const { objects } = await inventory(store, prefix);
  assert.deepEqual(
    objects.map(({ key }) => key),
    [target, survivor]
  );
  assert.equal(
    await eraseInventoryObjects(
      store,
      objects.filter(({ key }) => key === target),
      true
    ),
    1001
  );
  assert.equal(listings, 2);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [1000, 1]
  );
  assert.deepEqual(batches.flat(), [...versions.map(({ Key, VersionId }) => ({ Key, VersionId })), marker]);
  await assert.rejects(eraseInventoryObjects(store, [{ key: target, entries: [{}] }], false), /ETag/);
  assert.equal(await eraseInventoryObjects(store, [{ key: target, entries: [{ etag: '"fixture"' }] }], false), 1);
  assert.deepEqual(batches.at(-1), [{ Key: target, ETag: '"fixture"' }]);
});

test('moving duplicate records preserves their owner count and deleting issue evidence releases its retained copies', async (t) => {
  const f = await fixture(t, 'files', {
    config: { bucket: 'disposable-fixture', prefix: 'project-proof', region: 'us-east-1' },
    client: mockS3(),
  });
  const registry = f.project.assetUploadRegistry();
  f.physical.registerUpload = (upload) => registry.registerArtifactUpload(upload);
  const artifact = await f.physical.put({ body: 'fixture evidence' });
  const path = join(f.root, '.issues', 'proof.txt');
  const key = 'evidence/a';
  const body = { root: f.root, files: [{ path, sha256: artifact.sha256, ref: artifact }] };
  const request = {
    operationId: 'fixture-evidence',
    expected: [{ key, revision: null }],
    writes: [{ key, value: body }],
  };
  await f.records.commit(request);
  await collectS3Uploads(f.project, registry);
  const prefix = 'asset-references/' + artifact.sha256 + ':' + artifact.bytes + '/';
  assert.equal((await registry.list(prefix)).length, 2);
  const destination = await openRecordStore(
    { id: 'destination', kind: 'files' },
    { root: f.root, projectId: f.project.projectId }
  );
  t.after(() => destination.close());
  f.project.recordStores.set(destination.id, destination);
  await destination.commit(request);
  await f.records.commit({
    operationId: 'fixture-move',
    expected: [{ key: 'operations/fixture-move', revision: null }],
    writes: [
      {
        key: 'operations/fixture-move',
        value: {
          kind: 'move-issue',
          status: 'confirmed',
          input: { issueId: 'a' },
          sources: [{ artifactCopies: [artifact] }],
        },
      },
    ],
  });
  await collectS3Uploads(f.project, registry);
  assert.equal((await registry.list(prefix)).length, 2);
  const peer = gitFixture(t, 'artifact-report-peer-');
  const peerProject = f.create(peer.root, 'report-owner');
  const reports = new InvestigationReports(peer.root);
  const reportPath = join(peer.root, 'report.md');
  const evidencePath = join(peer.root, 'proof.txt');
  writeFileSync(reportPath, '# Peer evidence\n');
  writeFileSync(evidencePath, 'fixture evidence');
  const published = reports.publish({
    source: { issueId: 'b', blockId: 'findings', attemptId: 'source', revision: 'a'.repeat(40) },
    attemptId: 'publication',
    publicationId: 'peer-evidence',
    title: 'Peer evidence',
    report: reportPath,
    evidence: [evidencePath],
  });
  await collectS3Uploads(peerProject, registry);
  assert.equal((await registry.list(prefix)).length, 3);
  await releaseIssueArtifact(f.project, 'a', path, artifact.sha256);
  await collectS3Uploads(f.project, registry);
  assert.equal((await registry.list(prefix)).length, 1);
  assert.ok(await f.physical.inspect(artifact));
  await stageReportAssets(peerProject, registry, [published.id]);
  reports.deleteReports([published.id]);
  await collectS3Uploads(peerProject, registry);
  assert.equal((await registry.list(prefix)).length, 0);
  assert.equal(await f.physical.inspect(artifact), null);
  const status = (await registry.list('asset-deletions/')).find(({ value }) => value.object.sha256 === artifact.sha256);
  assert.equal(status.value.status, 'deleted');
});

async function removeTestVersions(client, bucket, prefix) {
  const stored = await client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix + '/' }));
  const Objects = [...(stored.Versions ?? []), ...(stored.DeleteMarkers ?? [])].map(({ Key, VersionId }) => ({
    Key,
    VersionId,
  }));
  if (Objects.length) {
    const result = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects, Quiet: true } }));
    assert.deepEqual(result.Errors ?? [], []);
  }
}

async function s3Versions(client, bucket, prefix, stores, refs) {
  const versions = await client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix + '/' }));
  return Promise.all(
    refs.map(async (ref) => {
      const Key = stores.objectKey(ref);
      const version = versions.Versions?.find((entry) => entry.Key === Key && entry.IsLatest);
      assert.ok(version?.VersionId && version.VersionId !== 'null');
      const readback = await client.send(new GetObjectCommand({ Bucket: bucket, Key, VersionId: version.VersionId }));
      const body = Buffer.from(await readback.Body.transformToByteArray());
      assert.deepEqual(body, await stores.get(ref));
      return { key: Key, versionId: readback.VersionId, sha256: ref.sha256, bytes: body.length };
    })
  );
}

test('Permanent Delete reclaims exclusive S3 evidence and keeps peer references until the last owner is deleted', async (t) => {
  const liveBucket = process.env.TIMEY_DELETION_TEST_BUCKET;
  if (liveBucket) assert.match(liveBucket, /^timey-store-test-[a-z0-9-]+$/);
  const bucket = liveBucket || 'disposable-fixture';
  const prefix = 'factory-deletion-proof/' + randomUUID();
  const region = liveBucket ? 'eu-central-1' : 'us-east-1';
  const client = liveBucket ? new S3Client({ region }) : mockS3();
  const config = { bucket, prefix, region };
  if (liveBucket) {
    assert.equal((await client.send(new GetBucketVersioningCommand({ Bucket: bucket }))).Status, 'Enabled');
    t.after(async () => {
      await removeTestVersions(client, bucket, prefix);
      client.destroy();
    });
  }
  const f = await fixture(t, 'files', { config, client });
  const other = gitFixture(t, 'store-retaining-runner-');
  const otherRunner = f.create(other.root, 'retaining-runner');
  assert.notEqual(otherRunner.runnerId, f.project.runnerId);
  const otherClient = liveBucket ? new S3Client({ region }) : client;
  if (liveBucket) t.after(() => otherClient.destroy());
  const otherStore = await openArtifactStore(
    { id: f.physical.id, kind: 's3', ...config },
    { root: other.root, projectId: otherRunner.projectId, s3Client: otherClient }
  );
  const local = await openArtifactStore(
    { id: 'private', kind: 'files' },
    { root: f.root, projectId: f.project.projectId }
  );
  f.project.artifactStores.set(local.id, local);
  await f.add('a');
  await f.add('b');
  const exclusive = await f.physical.put({ body: 'exclusive disposable evidence' });
  const published = await f.physical.put({ body: 'published disposable evidence' });
  const chat = await f.physical.put({ body: 'older disposable chat attachment' });
  const unreferenced = await f.physical.put({ body: 'unverified object for review' });
  const localExclusive = await local.put({ body: 'verified exclusive local evidence' });
  const sharedRefs = [exclusive, published, chat, unreferenced];
  const before = liveBucket ? await s3Versions(client, bucket, prefix, f.physical, sharedRefs) : [];
  await f.evidence('a', [exclusive, published, chat, localExclusive]);
  await otherRunner.coordination.commit(
    'peer-evidence',
    [{ key: 'evidence/b', revision: null }],
    [{ key: 'evidence/b', value: { refs: [published] } }]
  );
  const directory = join(other.root, '.issues/factory-ui/project-discuss/closed');
  mkdirSync(join(directory, 'attachments'), { recursive: true });
  writeFileSync(join(directory, 'attachments/older.bin'), await otherStore.get(chat));
  writeFileSync(
    join(directory, 'conversation.json'),
    JSON.stringify({ closedAt: '2026-11-25', messages: [{ attachments: [{ id: 'older', size: chat.bytes }] }, {}] })
  );
  const reports = new InvestigationReports(other.root);
  const report = join(other.root, 'report.md');
  const evidence = join(other.root, 'published.bin');
  writeFileSync(report, '# Retained report\n');
  writeFileSync(evidence, await otherStore.get(published));
  const publication = reports.publish({
    source: { issueId: 'a', blockId: 'findings', attemptId: 'source', revision: 'a'.repeat(40) },
    attemptId: 'publication',
    publicationId: 'fixture',
    title: 'Retained report',
    report,
    evidence: [evidence],
  });
  await f.project.refresh();
  t.after(registerProjectStores(f.root, f.project));
  const issue = await f.project.readIssue('a');
  const registry = f.project.assetUploadRegistry();
  await registry.registerArtifactUpload(await f.physical.describeUpload(published));
  await collectS3Uploads(f.project, registry);
  const remove = local.remove.bind(local);
  local.remove = async () => {
    throw Object.assign(Error('Simulated interruption'), { code: 'STORE_UNAVAILABLE' });
  };
  await assert.rejects(deleteArchivedIssueReport(f.root, 'a', issue.report), { code: 'STORE_UNAVAILABLE' });
  const tombstone = (await f.project.coordination.get('catalog/a')).value;
  assert.equal(tombstone.state, 'deleted');
  local.remove = remove;
  const restartingRunner = f.create(f.root, 'restarted-deleting-runner');
  restartingRunner.artifactStores.set(local.id, local);
  const lookups = [];
  const list = registry.list.bind(registry);
  registry.list = (prefix, ...args) => {
    lookups.push(prefix);
    return list(prefix, ...args);
  };
  const result = await restartingRunner.resumeDelete({ operationId: tombstone.deletionOperation });
  assert.deepEqual(
    { deleted: result.deleted, removed: result.removed, queued: result.queued, retained: result.retained },
    { deleted: true, removed: 1, queued: 2, retained: 1 }
  );
  assert.deepEqual(
    lookups.toSorted(),
    [exclusive, published, chat].map(({ sha256, bytes }) => 'asset-references/' + sha256 + ':' + bytes + '/').sort()
  );
  assert.deepEqual(await restartingRunner.resumeDelete({ operationId: tombstone.deletionOperation }), result);
  assert.equal(await local.inspect(localExclusive), null);
  assert.ok(await otherStore.inspect(exclusive));
  assert.ok(await otherStore.inspect(chat));
  await collectS3Uploads(restartingRunner, registry);
  assert.equal(await otherStore.inspect(exclusive), null);
  assert.equal(await otherStore.inspect(chat), null);
  assert.ok(await otherStore.inspect(published));
  assert.ok(await otherStore.inspect(unreferenced));
  assert.equal(readFileSync(join(directory, 'attachments/older.bin'), 'utf8'), 'older disposable chat attachment');
  assert.equal(reports.read(publication.id).content, '# Retained report\n');
  assert.equal(reports.read(publication.id).evidence[0].status, 'verified');
  if (liveBucket) {
    const after = await s3Versions(otherClient, bucket, prefix, otherStore, [published, unreferenced]);
    assert.deepEqual(after, [before[1], before[3]]);
    t.diagnostic(JSON.stringify({ bucket, prefix, before, after, result }));
  }
  const last = await f.del('b');
  assert.equal(last.queued, 1);
  await collectS3Uploads(f.project, registry);
  assert.equal(await otherStore.inspect(published), null);
  assert.ok(await otherStore.inspect(unreferenced));
  assert.equal(reports.read(publication.id).evidence[0].status, 'verified');
});

test('queuing 200 released issue assets reads only their reference keys and resumes without duplicate uploads', async (t) => {
  const f = await fixture(t, 'files', {
    config: { bucket: 'disposable-fixture', prefix: 'project-proof', region: 'us-east-1' },
    client: mockS3(),
  });
  const registry = f.project.assetUploadRegistry();
  const ref = (n) => ({ sha256: n.toString(16).padStart(64, '0'), bytes: 1 });
  const index = ({ sha256, bytes }) => 'asset-references/' + sha256 + ':' + bytes + '/';
  const removals = Array.from({ length: 200 }, (_, n) => ({ ref: ref(n), stores: [f.physical] }));
  const scopes = [{ records: [{ key: 'evidence/a' }], receipts: [] }];
  const selection = { operationId: 'delete-a', scopes, retained: new Set() };
  const reads = [];
  const list = registry.list.bind(registry);
  registry.list = (prefix, ...args) => {
    reads.push(prefix);
    return list(prefix, ...args);
  };
  const writeRefs = (issueId, objects) => {
    const writes = objects.map((object) => ({
      key: index(object) + issueId,
      value: { object, owner: ['record', 'evidence/' + issueId] },
    }));
    return registry.commit({
      operationId: 'reference-' + objects[0].sha256 + '-' + issueId,
      expected: writes.map(({ key }) => ({ key, revision: null })),
      writes,
    });
  };
  for (let offset = 0; offset < removals.length; offset += 50)
    await writeRefs(
      'a',
      removals.slice(offset, offset + 50).map(({ ref }) => ref)
    );
  await writeRefs('b', [ref(0)]);
  assert.equal(await queueReleasedIssueAssets(registry, selection, removals), 199);
  const baseline = reads.splice(0);
  for (let n = 200; n < 206; n++) await writeRefs('other-' + n, [ref(n)]);
  assert.equal(await queueReleasedIssueAssets(registry, selection, removals), 199);
  assert.deepEqual(reads, baseline);
  assert.deepEqual(
    baseline,
    removals.map(({ ref }) => index(ref))
  );
  assert.deepEqual(
    (await list(index(ref(0)))).map(({ value }) => value.owner),
    [['record', 'evidence/b']]
  );
  assert.equal((await list('artifact-uploads/')).length, 199);
});

const indexedDeleteDatabase = process.env.TIMEY_INDEXED_DELETE_TEST_URL;

async function savePackedHistory({ records, physical }) {
  const writes = [
    { key: 'flows/a', value: { revision: 1, blocks: [], history: 'f'.repeat(7_000) } },
    ...Array.from({ length: 4 }, (_, n) => ({
      key: 'progress/a/packed-history-' + n,
      value: { text: 'x'.repeat(n === 0 ? 6_000 : 2_000) },
    })),
  ];
  await records.commit({
    operationId: 'save-packed-history',
    expected: writes.map(({ key }) => ({ key, revision: null })),
    writes,
  });
  const receipt = await records.retainedReceipt('save-packed-history');
  const payloads = [receipt.payloadRef, ...receipt.records.slice(0, 2).map(({ payloadRef }) => payloadRef)];
  assert.ok(
    payloads.every((ref) => ref?.purpose === 'coordination'),
    'Flow, progress and receipt must live in S3.'
  );
  return new Set(payloads.map((ref) => physical.describeUpload(ref).objectKey));
}

function observeS3BodyBytes(client) {
  const downloads = new Map();
  const send = client.send.bind(client);
  client.send = async (command) => {
    const result = await send(command);
    if (!(command instanceof GetObjectCommand)) return result;
    const { Key } = command.input;
    const read = result.Body.transformToByteArray.bind(result.Body);
    result.Body.transformToByteArray = async () => {
      const body = await read();
      downloads.set(Key, (downloads.get(Key) ?? 0) + body.length);
      return body;
    };
    return result;
  };
  return downloads;
}

test('Postgres scoped deletion and separate S3 receipt retention', { skip: !indexedDeleteDatabase }, async (t) => {
  const client = mockS3();
  const bucket = 'disposable-fixture';
  const f = await fixture(
    t,
    'postgres',
    { config: { bucket, region: 'us-east-1' }, client, inlineLimit: 5_000 },
    indexedDeleteDatabase
  );
  const registry = f.project.assetUploadRegistry();
  f.physical.registerUpload = (upload) => registry.registerArtifactUpload(upload);
  const operationIds = [];
  const commit = f.records.commit.bind(f.records);
  f.records.commit = (input) => {
    operationIds.push(input.operationId);
    return commit(input);
  };

  const shared = await f.physical.put({ body: 'shared evidence' });
  const exclusive = await f.physical.put({ body: 'exclusive evidence' });
  const evidenceBase = 'factory/artifacts/' + f.project.projectId + '/sha256/';
  const evidenceKey = (ref) => evidenceBase + ref.sha256;
  assert.equal((await f.physical.describeUpload(shared)).objectKey, evidenceKey(shared));
  const legacyBytes = Buffer.from('legacy saved payload');
  const legacyDigest = createHash('sha256').update(legacyBytes).digest('hex');
  const legacy = {
    storeId: 'artifacts',
    key: f.project.projectId + '/sha256/' + legacyDigest,
    sha256: legacyDigest,
    mediaType: 'application/octet-stream',
    bytes: legacyBytes.length,
  };
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: evidenceKey(legacy), Body: legacyBytes }));
  await f.add('a');
  await f.add('b');
  await f.evidence('a', [shared, exclusive]);
  await f.evidence('b', [shared]);
  const { revision: expectedRevision } = await f.project.readIssue('a');
  const packedHistory = await savePackedHistory(f);

  // Force an overflow cleanup plan while keeping the two evidence sets small.
  for (let n = 0; n < 65; n++) {
    const key = 'progress/a/receipt-fixture-' + n;
    await f.records.commit({
      operationId: 'receipt-fixture-' + n,
      expected: [{ key, revision: null }],
      writes: [{ key, value: { n } }],
    });
  }
  await backfillRetentionIndex(f.project);
  await assert.rejects(
    retireDeletionCleanupReceipt(f.project, {
      operationId: 'delete-a',
      receiptId: 'delete-a/artifact-cleanup-started',
    }),
    { code: 'STORE_DELETE_NOT_CONFIRMED' }
  );
  const scoped = [];
  const retainedPayloads = f.records.retainedPayloads.bind(f.records);
  f.records.retainedPayloads = (options) => {
    assert.ok(['a', 'b'].includes(options?.issueId));
    scoped.push(options.issueId);
    return retainedPayloads(options);
  };
  f.issues.retainedPayloads = () => assert.fail('Delete must avoid a separate issue store scan.');
  const releasedKeys = async () =>
    (await registry.releasedArtifactUploads(10)).map(({ value }) => value.objectKey).sort();
  const downloads = observeS3BodyBytes(client);
  const first = await f.project.deleteIssue({
    issueId: 'a',
    expectedRevision,
    operationId: 'delete-a',
    purpose: 'archive',
  });
  const firstDeleteBytes = [...downloads.values()].reduce((total, bytes) => total + bytes, 0);
  const historyBytes = [...packedHistory].reduce((total, key) => total + (downloads.get(key) ?? 0), 0);
  t.diagnostic(JSON.stringify({ firstDeleteBytes, historyBytes }));
  assert.equal(historyBytes, 0, 'Indexed Delete must not download packed history covered by reference metadata.');
  assert.equal(first.queued, 1 + packedHistory.size);
  const afterFirst = await releasedKeys();
  assert.deepEqual(afterFirst, [evidenceKey(exclusive), ...packedHistory].sort());
  assert.equal((await f.physical.get(shared)).toString(), 'shared evidence');
  const second = await f.del('b');
  assert.equal(second.queued, 1);
  const afterSecond = await releasedKeys();
  assert.deepEqual(afterSecond, [...afterFirst, evidenceKey(shared)].sort());
  assert.deepEqual(scoped, ['a', 'b']);

  const receiptId = operationIds.find((id) => id.startsWith('delete-a/cleanup-plan/'));
  const intermediate = await f.records.retainedReceipt(receiptId);
  const ref = intermediate.records[0].payloadRef;
  const intermediateKey = (await f.physical.describeUpload(ref)).objectKey;
  assert.equal(intermediateKey, 'factory/coordination-artifacts/' + f.project.projectId + '/sha256/' + ref.sha256);
  assert.ok(await f.physical.inspect(ref));
  const finalId = operationIds.find((id) => id.startsWith('delete-a/complete-delete/'));
  const final = await f.records.retainedReceipt(finalId);
  assert.equal(final.records[0].value.status, 'confirmed');
  await assert.rejects(retireDeletionCleanupReceipt(f.project, { operationId: 'delete-a', receiptId: finalId }), {
    code: 'STORE_INVALID_OPERATION',
  });
  const retirement = { operationId: 'delete-a', receiptId };
  assert.deepEqual((await retireDeletionCleanupReceipt(f.project, retirement)).retired, [receiptId]);
  assert.deepEqual((await retireDeletionCleanupReceipt(f.project, retirement)).retired, []);
  assert.equal(await f.records.retainedReceipt(receiptId), null);
  assert.ok((await releasedKeys()).includes(intermediateKey));

  f.records.retainedPayloads = retainedPayloads;
  await collectS3Uploads(f.project, registry);
  assert.equal(await f.physical.inspect(ref), null);
  assert.deepEqual(await f.records.retainedReceipt(finalId), final);
  assert.deepEqual(await f.project.resumeDelete({ operationId: 'delete-a' }), first);
  assert.deepEqual(await f.physical.get(legacy), legacyBytes);
  t.diagnostic(
    JSON.stringify({
      projectId: f.project.projectId,
      afterFirst,
      afterSecond,
      scoped,
      retiredReceipt: receiptId,
      removedCoordinationObject: intermediateKey,
      readableFinalReceipt: finalId,
      readableLegacyObject: evidenceKey(legacy),
    })
  );
});

test(
  'Postgres indexed deletion reads a packed move shared with another issue',
  { skip: !indexedDeleteDatabase },
  async (t) => {
    const client = mockS3();
    const f = await fixture(
      t,
      'postgres',
      { config: { bucket: 'disposable-fixture', region: 'us-east-1' }, client, inlineLimit: 5_000 },
      indexedDeleteDatabase
    );
    await f.add('a');
    await f.add('b');
    const key = 'operations/completed-move';
    const remaining = { id: 'b', history: 'Keep this history.' };
    await f.records.commit({
      operationId: 'save-completed-move',
      expected: [{ key, revision: null }],
      writes: [
        {
          key,
          value: {
            kind: 'move-issue',
            status: 'confirmed',
            input: { issueIds: ['a', 'b'] },
            sources: [{ id: 'a', history: 'x'.repeat(6_000) }, remaining],
          },
        },
      ],
    });
    const receipt = await f.records.retainedReceipt('save-completed-move');
    const ref = receipt.records[0].payloadRef;
    assert.equal(ref.purpose, 'coordination');
    const downloads = observeS3BodyBytes(client);
    assert.equal((await f.del('a')).deleted, true);
    assert.ok(downloads.get(f.physical.describeUpload(ref).objectKey) > 0);
    const { value } = await f.records.get(key);
    assert.deepEqual(value.sources, [remaining]);
    assert.deepEqual(value.deletedIssueIds, ['a']);
    assert.equal((await f.project.readIssue('b')).location, 'archive');
  }
);

test(
  'Postgres Delete removes only indexed issue references and queues zero counts',
  { skip: !indexedDeleteDatabase },
  async (t) => {
    const f = await fixture(
      t,
      'postgres',
      {
        config: { bucket: 'disposable-fixture', prefix: 'project-proof', region: 'us-east-1' },
        client: mockS3(),
      },
      indexedDeleteDatabase
    );
    const shared = await f.physical.put({ body: 'shared' });
    const exclusive = await Promise.all(
      Array.from({ length: 199 }, (_, n) => f.physical.put({ body: 'exclusive ' + n }))
    );
    await f.add('a');
    await f.add('b');
    await f.evidence('a', [shared, ...exclusive]);
    await f.evidence('b', [shared]);
    for (let n = 0; n < 20; n++) {
      const key = 'progress/a/fixture-' + n;
      await f.records.commit({
        operationId: 'progress-a-' + n,
        expected: [{ key, revision: null }],
        writes: [{ key, value: { n } }],
      });
    }
    const unrelated = await f.physical.put({ body: 'unrelated' });
    for (let n = 0; n < 6; n++) {
      await f.add('other-' + n);
      await f.evidence('other-' + n, [unrelated]);
    }
    const legacy = await f.project.coordination.get('catalog/a');
    const { retentionIndex: _retentionIndex, ...catalog } = legacy.value;
    await f.project.coordination.commit(
      'simulate-legacy-catalog',
      [{ key: legacy.key, revision: legacy.revision }],
      [{ key: legacy.key, value: catalog }]
    );
    assert.deepEqual(await backfillRetentionIndex(f.project), { indexed: 8 });
    assert.equal((await f.project.coordination.get(retentionIndexPolicyKey)).value.required, true);
    assert.ok((await f.project.coordination.get('catalog/a')).value.retentionIndex);
    const unindexed = await f.project.coordination.get('catalog/b');
    await f.project.coordination.commit(
      'invalidate-test-index',
      [{ key: unindexed.key, revision: unindexed.revision }],
      [{ key: unindexed.key, value: { ...unindexed.value, retentionIndex: null } }]
    );
    await assert.rejects(f.del('b'), { code: 'STORE_RETENTION_INDEX_REQUIRED' });
    assert.equal(await f.project.coordination.get('project/migration'), null);
    const reads = [];
    const read = f.records.retainedPayloads.bind(f.records);
    f.records.retainedPayloads = (options) => {
      assert.equal(options?.issueId, 'a', 'Delete must not scan any other issue or all retained records');
      reads.push(options.issueId);
      return read(options);
    };
    f.issues.retainedPayloads = () => assert.fail('Delete must not scan the issue store separately.');
    const result = await f.del('a');
    assert.equal(result.deleted, true);
    assert.equal(result.queued, 199);
    assert.deepEqual(reads, ['a']);
    assert.deepEqual(await f.records.list('progress/a/'), []);
    assert.deepEqual(await f.project.resumeDelete({ operationId: 'delete-a' }), result);
    const identity = ({ sha256, bytes }) => sha256 + ':' + bytes;
    const counts = await f.records.assetCounts([shared, exclusive[0], unrelated].map(identity));
    assert.equal(counts.get(identity(shared)), 2);
    assert.equal(counts.get(identity(exclusive[0])), 0);
    assert.equal(counts.get(identity(unrelated)), 12);
    assert.equal((await f.project.assetUploadRegistry().list('artifact-uploads/')).length, 199);
    await f.records.registerArtifactUpload(f.physical.describeUpload(shared), { released: true });
    await f.records.registerArtifactUpload(f.physical.describeUpload(exclusive[0]), { released: true });
    assert.deepEqual(
      (await f.records.releasedArtifactUploads(64)).map(({ value }) => value.sha256),
      [exclusive[0].sha256]
    );
  }
);

for (const source of ['local content', 'configured store'])
  test('checked deletion keeps evidence when reference verification cannot read ' + source, async (t) => {
    const f = await fixture(t, 'files', {
      config: { bucket: 'disposable-fixture', prefix: 'project-proof', region: 'us-east-1' },
      client: mockS3(),
    });
    await f.add('a');
    const ref = await f.physical.put({ body: 'possibly retained' });
    await f.evidence('a', [ref]);
    if (source === 'local content') {
      const directory = join(f.root, '.issues/factory-ui/project-discuss/unreadable');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'conversation.json'), '{');
    } else {
      f.project.recordStores.set('unreadable', {
        retainedPayloads() {
          throw Error('Reference source unavailable');
        },
      });
    }
    const result = await f.del('a');
    assert.equal(result.deleted, true);
    assert.equal(result.retained, 1);
    assert.ok(await f.physical.inspect(ref));
  });

test('a configured store protects a retained revision when an issue is deleted', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  const ref = await f.physical.put({ body: 'retained elsewhere' });
  await f.evidence('a', [{ ...ref, bytes: ref.bytes + 1 }]);
  const retained = await openRecordStore(
    { id: 'retained', kind: 'files' },
    { root: f.root, projectId: 'delete-test', artifacts: f.project.artifacts }
  );
  f.project.recordStores.set('retained', retained);
  const key = 'private/history';
  const saved = await retained.commit({
    operationId: 'retain-revision',
    expected: [{ key, revision: null }],
    writes: [{ key, value: { ref } }],
  });
  await retained.commit({
    operationId: 'replace-revision',
    expected: [{ key, revision: saved.records[0].revision }],
    writes: [{ key, value: { ref: null } }],
  });
  assert.equal((await f.del('a')).retained, 1);
  assert.ok(await f.physical.inspect(ref));
});

test('completed delete plans do not retain reuploaded identical evidence', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  const original = await f.physical.put({ body: 'reused' });
  await f.evidence('a', [original]);
  await f.del('a');
  assert.equal(await f.physical.inspect(original), null);
  await f.add('b');
  const repeated = await f.physical.put({ body: 'reused' });
  await f.evidence('b', [repeated]);
  await f.del('b');
  assert.equal(await f.physical.inspect(repeated), null);
});

test('confirmed Merge receipts require an archived issue before explicit permanent Delete', async (t) => {
  const f = await fixture(t);
  for (const [id, location] of [
    ['merged-open', 'closed'],
    ['merged-archived', 'archive'],
  ]) {
    await f.project.importIssue({
      id,
      storeId: 'files',
      operationId: 'import-' + id,
      location,
      report: `---\nid: ${id}\ntitle: merged\nstate: complete\n---\nbody`,
      flow: {
        issueId: id,
        revision: 1,
        blocks: [
          {
            id: 'merge',
            kind: 'merge',
            attempts: [{ id: 'merged', status: 'completed', result: { pr: 123, revision: 'confirmed-source' } }],
          },
        ],
      },
    });
  }
  const current = await f.project.readIssue('merged-open');
  await assert.rejects(
    f.project.deleteIssue({
      issueId: current.id,
      expectedRevision: current.revision,
      operationId: 'bad-open-delete',
      purpose: 'pending',
    }),
    { code: 'STORE_MERGED' }
  );
  assert.equal(await f.records.get('project/migration'), null);
  assert.equal((await f.del('merged-archived')).deleted, true);
  assert.equal((await f.project.readIssue('merged-open')).flow.blocks[0].attempts[0].status, 'completed');
});

test('Coordination migration preserves other issues while obsolete mixed receipts release deleted evidence', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  await f.add('b');
  const onlyA = await f.physical.put({ body: 'A proof' });
  const onlyB = await f.physical.put({ body: 'B proof' });
  await f.records.commit({
    operationId: 'mixed-progress',
    expected: [
      { key: 'evidence/a', revision: null },
      { key: 'evidence/b', revision: null },
    ],
    writes: [
      { key: 'evidence/a', value: { ref: onlyA } },
      { key: 'evidence/b', value: { ref: onlyB } },
    ],
  });
  const destination = await openRecordStore(
    { id: 'other', kind: 'files' },
    { root: f.root, projectId: 'delete-test', artifacts: f.project.artifacts }
  );
  f.project.recordStores.set('other', destination);
  await f.project.moveProjectStore({ role: 'coordination', storeId: 'other', operationId: 'move-coordination' });
  await f.del('a');
  assert.equal(await f.physical.inspect(onlyA), null);
  assert.equal((await f.physical.get(onlyB)).toString(), 'B proof');
  assert.equal((await f.project.readIssue('b')).location, 'archive');
  await assert.rejects(
    f.records.commit({
      operationId: 'mixed-progress',
      expected: [
        { key: 'evidence/a', revision: null },
        { key: 'evidence/b', revision: null },
      ],
      writes: [
        { key: 'evidence/a', value: { ref: onlyA } },
        { key: 'evidence/b', value: { ref: onlyB } },
      ],
    }),
    { code: 'STORE_DELETED' }
  );
});

test('a completed group move drops only deleted source payloads and cannot replay them', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  await f.add('b');
  const other = await openIssueStore(
    { id: 'other-issues', kind: 'files' },
    { root: f.root, projectId: 'delete-test', artifacts: f.project.artifacts }
  );
  f.project.issueStores.set('other-issues', other);
  await f.project.moveIssue({ issueIds: ['a', 'b'], storeId: 'other-issues', operationId: 'move-group' });
  const onlyA = await f.physical.put({ body: 'only historical A evidence' });
  const onlyB = await f.physical.put({ body: 'retained historical B evidence' });
  const operation = await f.records.get('operations/move-group');
  const originalHash = operation.value.inputHash;
  await f.records.commit({
    operationId: 'historical-group-evidence',
    expected: [{ key: operation.key, revision: operation.revision }],
    writes: [
      {
        key: operation.key,
        value: {
          ...operation.value,
          sources: operation.value.sources.map((source) => ({
            ...source,
            evidence: source.id === 'a' ? onlyA : onlyB,
          })),
        },
      },
    ],
  });
  await f.del('a');
  assert.equal(await f.physical.inspect(onlyA), null);
  assert.equal((await f.physical.get(onlyB)).toString(), 'retained historical B evidence');
  const retained = (await f.records.get(operation.key)).value;
  assert.equal(retained.inputHash, originalHash);
  assert.equal(retained.status, 'confirmed');
  assert.deepEqual(
    retained.sources.map((source) => source.id),
    ['b']
  );
  assert.deepEqual(retained.deletedIssueIds, ['a']);
  await assert.rejects(
    f.project.moveIssue({ issueIds: ['a', 'b'], storeId: 'other-issues', operationId: 'move-group' }),
    { code: 'STORE_DELETED' }
  );
  await f.del('b');
  assert.equal(await f.physical.inspect(onlyB), null);
});

test('Delete removes exclusive copies from recorded Artifact migrations without sweeping inventories', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  await f.add('b');
  const onlyA = await f.physical.put({ body: 'migrated A' });
  const onlyB = await f.physical.put({ body: 'migrated B' });
  await f.evidence('a', [onlyA]);
  await f.evidence('b', [onlyB]);
  const target = await openArtifactStore(
    { id: 'other-artifacts', kind: 'files' },
    { root: f.root, projectId: 'delete-test' }
  );
  f.project.artifactStores.set(target.id, target);
  f.project.artifacts.stores.set(target.id, target);
  await f.project.moveProjectStore({ role: 'artifacts', storeId: target.id, operationId: 'move-artifacts' });
  target.list = () => {
    throw Error('Deletion must not inventory Artifact objects');
  };
  await f.del('a');
  assert.equal(await f.physical.inspect(onlyA), null);
  assert.equal(await target.inspect({ ...onlyA, storeId: target.id }), null);
  assert.equal(await f.records.get('artifact-locations/' + onlyA.sha256), null);
  assert.equal((await f.project.artifacts.get(onlyB)).toString(), 'migrated B');
});

test('a Merge confirmed between Delete preflight and the project seal is rechecked without deleting data', async (t) => {
  const f = await fixture(t);
  await f.add('a');
  const read = f.project.readIssue.bind(f.project);
  let calls = 0;
  f.project.readIssue = async (id) => {
    const current = await read(id);
    if (++calls === 1)
      await f.records.commit({
        operationId: 'other-runner-confirmed-merge',
        expected: [{ key: 'flows/a', revision: null }],
        writes: [
          {
            key: 'flows/a',
            value: {
              issueId: 'a',
              revision: 1,
              blocks: [
                {
                  id: 'merge',
                  kind: 'merge',
                  attempts: [{ status: 'completed', result: { pr: 193, revision: 'merged' } }],
                },
              ],
            },
          },
        ],
      });
    return current;
  };
  const revision = (await f.issues.read('a')).revision;
  await assert.rejects(
    f.project.deleteIssue({
      issueId: 'a',
      expectedRevision: revision,
      operationId: 'delete-raced',
      purpose: 'pending',
    }),
    { code: 'STORE_MERGED', rejected: true, pending: false }
  );
  assert.equal((await f.records.get('catalog/a')).value.state, 'active');
  assert.equal(await f.records.get('project/migration'), null);
  assert.equal((await f.issues.read('a')).revision, revision);
});

for (const blocker of ['claim', 'pending'])
  test(
    'original archived Delete retries the same operation after a raced ' + blocker + ' prevents sealing',
    async (t) => {
      const f = await fixture(t);
      await f.add('a');
      await f.add('b');
      await f.project.refresh();
      t.after(registerProjectStores(f.root, f.project));
      const original = await f.project.readIssue('a');
      const open = f.project.coordination.operation.bind(f.project.coordination);
      const owner = {
        issueId: 'b',
        attemptId: 'other-attempt',
        runnerId: 'other-runner',
        token: 'other-token',
        acquiredAt: new Date().toISOString(),
      };
      let pending;
      let injected = false;
      f.project.coordination.operation = async (...args) => {
        const result = await open(...args);
        if (args[1] === 'delete-issue' && !injected) {
          injected = true;
          if (blocker === 'claim') await f.project.coordination.acquire(owner, 'other-claim');
          else pending = await open('other-update', 'test-update', { issueId: 'b' });
        }
        return result;
      };
      await assert.rejects(deleteArchivedIssueReport(f.root, 'a', original.report), {
        code: blocker === 'claim' ? 'STORE_BUSY' : 'STORE_PENDING',
      });
      assert.equal((await f.records.get('catalog/a')).value.state, 'active');
      assert.equal((await f.issues.read('a')).revision, original.revision);
      assert.equal(readFileSync(join(f.root, '.issues/archive/a.md'), 'utf8'), original.report);
      assert.equal(await f.records.get('project/migration'), null);
      const deletion = (await f.records.list('operations/')).find((record) => record.value.kind === 'delete-issue');
      assert.equal(deletion.value.status, 'pending');
      if (blocker === 'claim') await f.project.coordination.release(owner, 'other-release');
      else await f.project.coordination.updateOperation(pending, { status: 'confirmed' }, 'other-confirm');
      const result = await deleteArchivedIssueReport(f.root, 'a', original.report);
      assert.equal(result.deleted, true);
      const operations = (await f.records.list('operations/')).filter((record) => record.value.kind === 'delete-issue');
      assert.equal(operations.length, 1);
      assert.equal(operations[0].value.id, deletion.value.id);
      assert.equal(operations[0].value.status, 'confirmed');
      assert.equal(await f.issues.read('a'), null);
      assert.equal(await f.records.get('project/migration'), null);
    }
  );
