import { createIssueFlows } from './factory-ui/flow-service.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureProject } from './fixer-fixture.mjs';
import { git } from './factory-ui/common.mjs';
import { withCleanupLock, withQueuedCleanupLock } from './factory-ui/cleanup-safety.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { issueCleanupRecord } from './factory-ui/issue-cleanup.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

test('linked worktrees share FIFO admission, other repositories run independently and failures release ownership', async (t) => {
  const { root } = fixtureProject(t, []);
  const other = fixtureProject(t, []).root;
  const linked = join(root, 'linked');
  git(root, 'worktree', 'add', '-qb', 'linked', linked);
  const gate = Promise.withResolvers();
  const log = [];
  const first = withQueuedCleanupLock(root, async () => {
    log.push('first');
    await gate.promise;
    assert.throws(() => withCleanupLock(linked, () => {}), /in progress/);
    log.push('release');
    throw Error('cleanup failed');
  });
  const run = (path, name, signal) =>
    withQueuedCleanupLock(path, () => log.push(name), { signal, onWaiting: () => log.push('waiting ' + name) });
  const second = run(linked, 'second');
  const controller = new AbortController();
  const cancelled = run(root, 'cancelled', controller.signal);
  const third = run(root, 'third');
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await run(other, 'other');
  gate.resolve();
  await assert.rejects(first, /cleanup failed/);
  await Promise.all([second, third]);
  assert.deepEqual(log, [
    'first',
    'waiting second',
    'waiting cancelled',
    'waiting third',
    'other',
    'release',
    'second',
    'third',
  ]);
  assert.equal(existsSync(join(root, '.git/factory-cleanup.lock')), false);
});

async function open(t, root) {
  const service = new FactoryUI(root);
  const flows = createIssueFlows(service, { observer: { observe: async () => ({}) } });
  await ensureProjectStores(service, { fresh: true });
  t.after(async () => {
    service.close();
    await closeProjectStores(service);
  });
  return flows;
}

async function queueJob(t, flows, id) {
  const { root } = flows.service;
  const checkout = join(root, '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  git(root, 'worktree', 'add', '-q', checkout, branch);
  const flow = flows.read(flows.selected(id));
  flow.workspace = { checkout, branch, config: { target: 'dev', remote: 'origin' } };
  const saved = await flows.store.save(flow, flow.revision);
  const queue = readQueue(root, { issueId: id });
  const issue = queue.issues.find((row) => row.id === id);
  await flows.closeWithReason({
    issueId: id,
    flowRevision: saved.revision,
    state: issue.state,
    basis: decisionBasis(queue, issue),
    resolution: 'obsolete',
    reason: 'Fixture',
    runClosureRetro: false,
  });
  await flows.closureTasks.get(id);
  await t
    .waitFor(() => assert.equal(issueCleanupRecord(root, id)?.status, 'waiting'), { timeout: 6000 })
    .catch((error) => assert.fail(error.message + JSON.stringify(flows.read(flows.selected(id)).blocks.at(-1))));
  return checkout;
}

async function finish(flows, id) {
  for (let n = 0; n < 3; n++) {
    await flows.closureTasks.get(id);
    await flows.active.get(id)?.task;
  }
  return flows.read(flows.selected(id));
}

function project(t, ids) {
  const { root } = fixtureProject(
    t,
    ids.map((id, i) => ({ id, title: id, number: i + 1 }))
  );
  configureFixtureBranch(root);
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  for (const id of ids) git(root, 'branch', 'codex/issue-' + id);
  const lock = join(root, '.git/factory-cleanup.lock');
  mkdirSync(lock);
  return { root, lock };
}

test('three eligible automatic jobs drain behind an external owner and a fourth preserves a late edit', async (t) => {
  const ids = ['20261230-one', '20261230-two', '20261230-three', '20261230-four'];
  const { root, lock } = project(t, ids);
  const owner = statSync(lock).ino;
  const flows = await open(t, root);
  const paths = [];
  for (const id of ids) paths.push(await queueJob(t, flows, id));
  let restarted = false;
  const control = serverControl(flows.service, () => {
    restarted = true;
  });
  t.after(() => control.close());
  assert.equal(control.request().phase, 'draining');
  assert.throws(() => control.allowNewBlock(), /paused/);
  control.allow('/api/flow-action', { action: 'stop', issueId: ids[0] });
  await delay(350);
  assert.equal(restarted, false);
  assert.equal(statSync(lock).ino, owner);
  assert.ok(paths.every((path) => existsSync(path)));
  const file = join(paths[1], 'late');
  writeFileSync(file, 'keep');
  rmdirSync(lock);
  const results = await Promise.all(ids.map((id) => finish(flows, id)));
  assert.deepEqual(
    results.map((flow) => flow.blocks.find((b) => b.kind === 'cleanup').attempts.map((a) => a.status)),
    [['completed'], ['blocked'], ['completed'], ['completed']],
    JSON.stringify(ids.map((id) => issueCleanupRecord(root, id).results))
  );
  await t.waitFor(() => assert.ok(restarted), { timeout: 5000 });
  const read = t.mock.method(flows, 'read');
  await flows.recoverClosures();
  assert.ok(!read.mock.calls.some(({ arguments: [issue] }) => issue.id === ids[1]));
  assert.equal(readFileSync(file, 'utf8'), 'keep');
  assert.deepEqual(
    paths.map((path) => existsSync(path)),
    [false, true, false, false]
  );
});

test('replacement resumes an outstanding wait once and keeps the original selection', async (t) => {
  const id = '20261230-restart';
  const { root, lock } = project(t, [id]);
  const before = await open(t, root);
  const path = await queueJob(t, before, id);
  const active = before.active.get(id);
  assert.equal(issueCleanupRecord(root, id).waitingAttemptId, active.attemptId);
  const original = issueCleanupRecord(root, id).selectedResources;
  before.close();
  await active.task;
  await closeProjectStores(before.service);
  assert.equal(issueCleanupRecord(root, id).status, 'waiting', JSON.stringify(issueCleanupRecord(root, id).results));
  const after = await open(t, root);
  await Promise.all([after.recoverClosures(), after.recoverClosures()]);
  await after.closureTasks.get(id);
  await t.waitFor(
    () => {
      const saved = issueCleanupRecord(root, id);
      assert.equal(saved.status, 'waiting');
      assert.notEqual(saved.waitingAttemptId, active.attemptId);
      assert.deepEqual(saved.selectedResources, original);
    },
    { timeout: 5000 }
  );
  assert.ok(existsSync(path));
  rmdirSync(lock);
  await finish(after, id);
  await after.recoverClosures();
  const result = await finish(after, id);
  assert.deepEqual(
    result.blocks.find((b) => b.kind === 'cleanup').attempts.map((a) => a.status),
    ['stopped', 'completed']
  );
  assert.equal(result.closing.complete, true);
  assert.equal(existsSync(path), false);
});

test('the queue head backs off between external lock attempts', async (t) => {
  const { root, lock } = project(t, []);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = [];
  const job = withQueuedCleanupLock(root, () => log.push('entered'), { onWaiting: () => log.push('waiting') });
  t.mock.timers.tick(250);
  await Promise.resolve();
  rmdirSync(lock);
  t.mock.timers.tick(499);
  await Promise.resolve();
  assert.deepEqual(log, ['waiting']);
  t.mock.timers.tick(1);
  await job;
  assert.deepEqual(log, ['waiting', 'entered']);
});
