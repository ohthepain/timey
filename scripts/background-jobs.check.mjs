import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gitFixture } from './git-fixture.mjs';
import { controlBackgroundJob, listBackgroundJobs } from './factory-ui/background-jobs.mjs';
import { startDeletionJobs, deleteProjectIssues } from './factory-ui/project-issue-deletion.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { FactoryUI } from './factory-ui/service.mjs';

async function fixture(t, ids) {
  const { root } = gitFixture(t, 'background-jobs-');
  const service = new FactoryUI(root);
  const project = await ensureProjectStores(service);
  const add = (id) =>
    project.importIssue({
      id,
      report: '---\nid: ' + id + '\ntitle: ' + id + '\nstate: complete\n---\nbody',
      flow: null,
      location: 'archive',
      storeId: 'files',
      operationId: 'import-' + id,
    });
  for (const id of ids) await add(id);
  await project.refresh();
  t.after(async () => {
    startDeletionJobs(service, null)();
    await service.closeProjectStores();
    service.close();
  });
  async function submit(...names) {
    const selected = names.map((id) => ({ id, location: 'archive' }));
    const { basis } = await deleteProjectIssues(service, null, { action: 'preview', selected });
    const { actionId, accepted } = await deleteProjectIssues(service, null, {
      action: 'delete',
      selected,
      basis,
      background: true,
    });
    assert.deepEqual(accepted, names);
    return actionId;
  }
  async function waitFor(id, status) {
    let job;
    for (let i = 0; i < 160; i++) {
      job = (await listBackgroundJobs(service)).find((item) => item.id === id);
      if (job?.status === status) return job;
      await delay(75);
    }
    assert.fail(JSON.stringify(job));
  }
  return {
    service,
    project,
    add,
    submit,
    waitFor,
    control: (id, action) => controlBackgroundJob(service, { id, action }),
  };
}

function blockOnce(target, key) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = target[key];
  target[key] = async function (...args) {
    target[key] = original;
    entered.resolve();
    await release.promise;
    return original.apply(this, args);
  };
  return { entered: entered.promise, release: release.resolve };
}

test(
  'Overlapping batches are rejected atomically and disjoint jobs run during an independent cancellation',
  { timeout: 20000 },
  async (t) => {
    const { service, project, submit, control, waitFor } = await fixture(t, ['one', 'two', 'three', 'four']);
    const hold = blockOnce(project, 'deleteIssue');
    const first = await submit('one', 'two');
    await hold.entered;
    await assert.rejects(submit('two', 'three'), /reserved.*two/);
    const other = await submit('three', 'four');
    assert.equal((await waitFor(other, 'completed')).completed, 2);
    await control(first, 'cancel');
    hold.release();
    const cancelled = await waitFor(first, 'cancelled');
    assert.equal(cancelled.retained, 2);
    assert.equal((await project.readIssue('one')).location, 'archive');
    assert.equal((await project.readIssue('two')).location, 'archive');
    assert.equal(await project.records.get('project/migration'), null);
    const receipt = (await project.records.get('catalog/three')).value.deletionOperation;
    startDeletionJobs(service, null)();
    startDeletionJobs(service, null);
    assert.equal((await listBackgroundJobs(service)).length, 2);
    await control(first, 'clear');
    await control(other, 'clear');
    assert.deepEqual(await listBackgroundJobs(service), []);
    assert.equal((await project.records.get('operations/' + receipt)).value.status, 'confirmed');
  }
);

test('Paused selection survives replacement and rechecks the report, holds and ownership before removal', async (t) => {
  const { service, project, submit, control, waitFor, add } = await fixture(t, [
    'changed',
    'held',
    'owned',
    'flow-edited',
    'keep',
  ]);
  service.deploymentDraining = true;
  const id = await submit('changed', 'held', 'owned', 'flow-edited');
  await control(id, 'pause');
  startDeletionJobs(service, null)();
  await add('later');
  const issue = await project.readIssue('changed');
  await project.saveIssue({
    issueId: 'changed',
    expectedRevision: issue.revision,
    report: issue.report + ' edited',
    operationId: 'edit',
  });
  const writes = [
    { key: 'flows/flow-edited', value: { revision: 1 } },
    { key: 'claims/owned', value: { runnerId: 'another' } },
    {
      key: 'issue-incoming/held/keep/ref',
      value: { id: 'ref', type: 'reference', issueId: 'keep', targetIssueId: 'held' },
    },
  ];
  await project.records.commit({
    operationId: 'protect',
    expected: writes.map(({ key }) => ({ key, revision: null })),
    writes,
  });
  service.deploymentDraining = false;
  startDeletionJobs(service, null);
  await delay(550);
  assert.equal((await waitFor(id, 'paused')).remaining, 4);
  await control(id, 'resume');
  const job = await waitFor(id, 'completed');
  t.diagnostic(JSON.stringify(job));
  assert.equal(job.retained, 4);
  assert.match(job.results[3].reason, /changed/);
  assert.match(job.results[0].reason, /changed/);
  assert.match(job.results[1].reason, /keep/);
  assert.match(job.results[2].reason, /claim/);
  assert.equal((await project.readIssue('later')).location, 'archive');
});

test('Unavailable storage retries automatically and manual pause wins over recovery', async (t) => {
  const { project, submit, control, waitFor } = await fixture(t, ['one', 'two']);
  const original = project.deleteIssue;
  let unavailable = true;
  project.deleteIssue = function (input) {
    if (unavailable) throw Object.assign(Error('Temporary store outage'), { code: 'STORE_UNAVAILABLE' });
    return original.call(this, input);
  };
  const id = await submit('one', 'two');
  const job = await waitFor(id, 'outage');
  assert.match(job.error, /outage/);
  await control(id, 'pause');
  unavailable = false;
  await delay(1400);
  assert.equal((await waitFor(id, 'paused')).remaining, 2);
  unavailable = true;
  await control(id, 'resume');
  await waitFor(id, 'outage');
  unavailable = false;
  assert.equal((await waitFor(id, 'completed')).completed, 2);
});

async function measureDrain(service) {
  const restarted = Promise.withResolvers();
  service.projectDiscuss = { active: new Map([['discussion', { title: 'Foreground' }]]), close() {} };
  const control = serverControl(service, () => restarted.resolve(performance.now()));
  service.serverControl = control;
  try {
    const start = performance.now();
    control.request();
    await delay(375);
    assert.equal(control.phase(), 'draining');
    assert.equal(control.status().actions, 1);
    service.projectDiscuss.active.clear();
    const end = await Promise.race([restarted.promise, delay(31000, 0, { ref: false })]);
    assert.ok(end > start);
    return end - start;
  } finally {
    control.close();
  }
}

test('A stalled retention scan adds at most 30 seconds to the same foreground drain', { timeout: 60000 }, async (t) => {
  for (let pair = 0; pair < 5; pair++) {
    const { service, project, submit, waitFor } = await fixture(t, ['one', 'two']);
    const baseline = await measureDrain(service);
    service.serverControl = null;
    const scan = blockOnce(project.records, 'retainedPayloads');
    const id = await submit('one', 'two');
    await scan.entered;
    const background = await measureDrain(service);
    t.diagnostic(JSON.stringify({ pair, baseline, background, additionalMs: background - baseline }));
    assert.ok(background - baseline <= 30000);
    scan.release();
    await delay(350);
    assert.equal((await project.readIssue('one')).location, 'archive');
    assert.equal((await project.readIssue('two')).location, 'archive');
    assert.equal(await project.records.get('project/migration'), null);
    startDeletionJobs(service, null)();
    service.serverControl = null;
    startDeletionJobs(service, null);
    assert.equal((await waitFor(id, 'completed')).completed, 2);
  }
});

test(
  'Disjoint jobs with local evidence finish after contending for the exclusive cleanup check',
  { timeout: 30000 },
  async (t) => {
    const { service, project, submit, waitFor } = await fixture(t, ['left', 'right']);
    for (const id of ['left', 'right']) {
      const ref = await project.artifactStores.get('files').put({ body: id });
      const key = 'evidence/' + id;
      await project.records.commit({
        operationId: 'save-' + id,
        expected: [{ key, revision: null }],
        writes: [{ key, value: { refs: [ref] } }],
      });
    }
    service.deploymentDraining = true;
    const left = await submit('left');
    const right = await submit('right');
    startDeletionJobs(service, null)();
    service.deploymentDraining = false;
    startDeletionJobs(service, null);
    for (const id of [left, right]) {
      const job = await waitFor(id, 'completed');
      assert.equal(job.completed, 1, JSON.stringify(job));
    }
    assert.equal(await project.records.get('project/migration'), null);
  }
);

test(
  'Cancellation during cleanup survives a drain and finishes only the marked issue',
  { timeout: 20000 },
  async (t) => {
    const { service, project, submit, control, waitFor } = await fixture(t, ['done', 'current', 'skip']);
    const store = project.artifactStores.get('files');
    const ref = await store.put({ body: 'only the current issue owns this' });
    const key = 'evidence/current';
    await project.records.commit({
      operationId: 'save',
      expected: [{ key, revision: null }],
      writes: [{ key, value: { refs: [ref] } }],
    });
    const removing = blockOnce(store, 'remove');
    const id = await submit('done', 'current', 'skip');
    await removing.entered;
    const progress = await waitFor(id, 'running');
    assert.equal(progress.completed, 1);
    assert.equal(progress.currentId, 'current');
    assert.match(progress.phase, /cleaning/);
    await control(id, 'cancel');
    service.deploymentDraining = true;
    startDeletionJobs(service, null)();
    removing.release();
    await delay(400);
    service.deploymentDraining = false;
    startDeletionJobs(service, null);
    const job = await waitFor(id, 'cancelled');
    assert.equal(job.completed, 2);
    assert.equal(job.retained, 1);
    assert.equal(job.remaining, 0);
    assert.equal(await store.inspect(ref), null);
    assert.equal((await project.readIssue('skip')).location, 'archive');
  }
);
