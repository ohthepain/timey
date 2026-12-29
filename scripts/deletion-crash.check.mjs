import { FactoryUI } from './factory-ui/service.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { gitFixture } from './git-fixture.mjs';
import { controlBackgroundJob, listBackgroundJobs } from './factory-ui/background-jobs.mjs';
import * as deletion from './factory-ui/project-issue-deletion.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { readStoreConfig, writeStoreConfig } from './factory-ui/stores/config.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';

const cloud = { id: 'assets', label: 'S3 fixture', kind: 's3', bucket: 'disposable-fixture', region: 'us-east-1' };
const selected = ['first', 'second'].map((id) => ({ id, location: 'archive' }));
const boundary = process.argv[2];
const kill = (point) => {
  if (boundary === 'hold' && point === 'receipt') {
    process.send('held');
    process.kill(process.pid, 'SIGSTOP');
  }
  if (boundary === point) process.kill(process.pid, 'SIGKILL');
};

function s3Fixture(root) {
  const path = (key) => join(root, encodeURIComponent(key));
  return {
    async send(command) {
      const { Key, Body, Bucket, Delete } = command.input;
      assert.equal(Bucket, cloud.bucket);
      switch (command.constructor.name) {
        case 'PutObjectCommand':
          writeFileSync(path(Key), Body);
          return {};
        case 'HeadObjectCommand':
          if (!existsSync(path(Key))) throw Object.assign(Error('Missing'), { name: 'NotFound' });
          return { ContentLength: readFileSync(path(Key)).length, ETag: '"ok"' };
        case 'GetObjectCommand':
          if (!existsSync(path(Key))) throw Object.assign(Error('Missing'), { name: 'NoSuchKey' });
          return { Body: { transformToByteArray: async () => readFileSync(path(Key)) } };
        case 'GetBucketVersioningCommand':
          return {};
        case 'DeleteObjectsCommand':
          for (const { Key: key } of Delete.Objects) {
            if (!existsSync(path(key))) continue;
            unlinkSync(path(key));
            appendFileSync(join(root, 'removed'), key + '\n');
          }
          kill('s3');
          return { Errors: [] };
        default:
          assert.fail(command.constructor.name);
      }
    },
  };
}

function after(target, name, observe) {
  const run = target[name].bind(target);
  target[name] = async (...args) => {
    const result = await run(...args);
    observe(...args);
    return result;
  };
}

async function open(root) {
  const service = {
    root,
    ownServer() {},
    lifecycleTasks: new Map(),
    store: { runs: [] },
    flows: { active: new Map() },
  };
  const project = await ensureProjectStores(service, { allowPending: true });
  const remote = await openArtifactStore(cloud, { root, projectId: project.projectId, s3Client: s3Fixture(root) });
  project.artifactStores.set(cloud.id, remote);
  project.artifacts.stores.set(cloud.id, remote);
  const local = project.artifactStores.get('files');
  after(project.coordination, 'commit', (_id, _expected, writes) => {
    for (const { key, value } of writes) {
      if (key === 'catalog/first' && value?.state === 'deleted') kill('tombstone');
      if (value?.kind === 'delete-issue' && value.status === 'confirmed') kill('receipt');
    }
  });
  after(project, 'resumeDelete', ({ operationId }) => {
    appendFileSync(join(root, 'resumed'), operationId + '\n');
  });
  after(local, 'remove', () => kill('physical'));
  after(project.assetUploadRegistry(), 'registerArtifactUpload', (_upload, options) => {
    if (options?.released) kill('queued');
  });
  return { service, project, local, remote };
}

async function seed(root) {
  const { revision, ...config } = readStoreConfig(root);
  writeStoreConfig(root, { ...config, stores: [...config.stores, cloud] }, { expectedRevision: revision });
  const fixture = await open(root);
  const { project, local, remote } = fixture;
  for (const id of ['first', 'second', 'peer'])
    await project.importIssue({
      id,
      report: '---\nid: ' + id + '\ntitle: ' + id + '\nstate: complete\n---\nbody',
      flow: null,
      location: 'archive',
      storeId: 'files',
      operationId: 'import-' + id,
    });
  const shared = await local.put({ body: 'shared' });
  const only = await local.put({ body: 'exclusive' });
  const uploaded = await remote.put({ body: 'uploaded' });
  const protectedRef = await local.put({ body: 'protect on restart' });
  await evidence(project, 'first', [only, shared, uploaded]);
  await evidence(project, 'second', [protectedRef]);
  await evidence(project, 'peer', [shared]);
  await project.refresh();
  return { ...fixture, shared, only, uploaded, protectedRef };
}

async function evidence(project, id, refs) {
  const key = 'evidence/' + id;
  await project.records.commit({
    operationId: 'save-' + id,
    expected: [{ key, revision: null }],
    writes: [{ key, value: { refs } }],
  });
}

async function execute(root) {
  const { service, project } = await open(root);
  if (boundary === 'peer') {
    project.runnerId = 'competing-runner';
    process.send('ready');
    await once(process, 'message');
    const stop = deletion.startDeletionJobs(service, service.flows);
    await once(process, 'message');
    stop();
    return;
  }
  const writer = acquireProjectWriter(root);
  process.once('exit', () => writer.close());
  const owner = new FactoryUI(root);
  service.ownServer = () => owner.ownServer();
  const { basis } = await deletion.deleteProjectIssues(service, null, { action: 'preview', selected });
  const result = await deletion.deleteProjectIssues(service, null, {
    action: 'delete',
    selected,
    basis,
    background: true,
  });
  assert.deepEqual(result.accepted, ['first', 'second']);
  writeFileSync(join(root, 'accepted'), JSON.stringify({ basis, id: result.actionId }));
  deletion.startDeletionJobs(service, service.flows);
  await wait(15000);
  assert.fail(JSON.stringify(await listBackgroundJobs(service)));
}

async function expire(records, id, pid) {
  const key = 'background-jobs/' + id;
  const { value, revision } = await records.get(key);
  const owner = { ...value.owner, pid, until: 1 };
  await records.commit({
    operationId: 'expire-' + pid,
    expected: [{ key, revision }],
    writes: [{ key, value: { ...value, owner } }],
  });
  return owner;
}

async function compete(service, t) {
  const peer = fork(new URL(import.meta.url), ['peer', service.root]);
  t.after(() => peer.kill());
  assert.equal((await once(peer, 'message'))[0], 'ready');
  peer.send('start');
  const stop = deletion.startDeletionJobs(service, service.flows);
  t.after(stop);
  return async () => {
    stop();
    assert.equal(peer.exitCode, null);
    peer.send('done');
    assert.deepEqual(await once(peer, 'exit'), [0, null]);
  };
}

async function replaceOwner(t, fixture, child) {
  const { service, project } = fixture;
  const [{ id }] = await listBackgroundJobs(service);
  const owner = await expire(project.records, id, child.pid);
  const finish = await compete(service, t);
  await wait(950);
  assert.deepEqual((await project.records.get('background-jobs/' + id)).value.owner, owner);
  assert.equal(existsSync(join(service.root, 'resumed')), false);
  await finish();
  child.kill('SIGKILL');
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  const unrelated = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  t.after(() => unrelated.kill());
  await once(unrelated, 'spawn');
  await expire(project.records, id, unrelated.pid);
  return unrelated;
}

async function verify(fixture, t) {
  const { service, project, only, shared, uploaded, protectedRef, local, remote } = fixture;
  const { root } = service;
  const { id } = JSON.parse(readFileSync(join(root, 'accepted')));
  const [before] = await listBackgroundJobs(service);
  assert.equal(before.id, id);
  assert.equal(before.completed, 0);
  assert.equal(before.currentId, 'first');
  assert.deepEqual(
    before.results.map((row) => row.id),
    selected.map((row) => row.id)
  );
  assert.equal((await project.records.get('catalog/second')).value.state, 'active');
  await evidence(project, 'late', [protectedRef]);
  project.runnerId = 'replacement-runner';
  const finish = await compete(service, t);
  let job;
  for (let i = 0; i < 250; i++) {
    [job] = await listBackgroundJobs(service);
    if (job.status === 'completed') break;
    await wait(100);
  }
  assert.equal(job.completed, 2, JSON.stringify(job));
  assert.equal(job.remaining, 0);
  await finish();
  for (const { id } of selected) {
    const { value } = await project.records.get('catalog/' + id);
    assert.equal(value.state, 'deleted');
    assert.equal(
      (await project.records.get('operations/' + encodeURIComponent(value.deletionOperation))).value.status,
      'confirmed'
    );
  }
  const operations = await project.records.list('operations/', ({ value }) =>
    value.kind === 'delete-issue' ? value.input.issueId : undefined
  );
  assert.deepEqual((await project.records.get('background-active')).value, {});
  assert.deepEqual(operations.sort(), ['first', 'second']);
  assert.equal(await project.records.get('project/migration'), null);
  assert.equal(await local.inspect(only), null);
  assert.ok(await local.inspect(shared));
  assert.ok(await local.inspect(protectedRef));
  assert.equal(await remote.inspect(uploaded), null);
  assert.equal(readFileSync(join(root, 'removed'), 'utf8').trim().split('\n').length, 1);
  assert.equal((await project.assetUploadRegistry().list('asset-deletions/')).length, 1);
  assert.equal((await project.readIssue('peer')).location, 'archive');
  t.diagnostic(JSON.stringify({ before, job }));
}

async function interrupted(t) {
  const { root } = gitFixture(t, 'deletion-owner-');
  const seeded = await seed(root);
  await seeded.service.closeProjectStores();
  const child = fork(new URL(import.meta.url), ['hold', root]);
  t.after(() => child.kill('SIGKILL'));
  assert.equal((await once(child, 'message'))[0], 'held');
  const fixture = { ...seeded, ...(await open(root)) };
  t.after(() => fixture.service.closeProjectStores());
  const unrelated = await replaceOwner(t, fixture, child);
  return { fixture, unrelated, root };
}

if (process.send) await execute(process.argv[3]);
else {
  test('An expired lease protects a live deletion runner and allows recovery after PID reuse', async (t) => {
    const { fixture, unrelated, root } = await interrupted(t);
    await verify(fixture, t);
    assert.equal(unrelated.exitCode, null);
    const { id } = JSON.parse(readFileSync(join(root, 'accepted')));
    const resumed = readFileSync(join(root, 'resumed'), 'utf8').trim().split('\n');
    assert.deepEqual(
      resumed,
      [0, 1].map((index) => 'background-delete-' + id + '-' + index)
    );
  });
  test('Recovery respects a manual pause after the first deletion receipt', async (t) => {
    const {
      fixture: { service, project },
    } = await interrupted(t);
    const [{ id }] = await listBackgroundJobs(service);
    await controlBackgroundJob(service, { id, action: 'pause' });
    const finish = await compete(service, t);
    await wait(1200);
    const [job] = await listBackgroundJobs(service);
    assert.equal(job.status, 'paused');
    assert.equal(job.remaining, 1);
    assert.equal((await project.records.get('catalog/second')).value.state, 'active');
    await finish();
  });
  for (const point of ['tombstone', 'physical', 'queued', 's3', 'receipt']) {
    test('Permanent Delete recovers after SIGKILL at ' + point, async (t) => {
      const { root } = gitFixture(t, 'permanent-delete-');
      const seeded = await seed(root);
      await seeded.service.closeProjectStores();
      const child = fork(new URL(import.meta.url), [point, root]);
      assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
      const writer = acquireProjectWriter(root);
      t.after(() => writer.close());
      const fixture = { ...seeded, ...(await open(root)) };
      t.after(() => fixture.service.closeProjectStores());
      await verify(fixture, t);
    });
  }
}
