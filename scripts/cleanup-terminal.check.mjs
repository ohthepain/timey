import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { withCleanupLock } from './factory-ui/cleanup-safety.mjs';
import { git, writeJson } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { issueCleanupRecord, previewIssueCleanup } from './factory-ui/issue-cleanup.mjs';
import { moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { FactoryUI } from './factory-ui/service.mjs';

async function cleanupFixture(t, onArchive) {
  const {
    queue: { root },
  } = deliveryFixture(t);
  const service = new FactoryUI(root);
  t.after(() => service.close());
  service.ownServer = () => {};
  const { id } = readQueue(root).issues[0];
  const report = join(root, '.issues', id + '.md');
  writeFileSync(report, readFileSync(report, 'utf8').replace('state: verify', 'state: closed'));
  moveStoredIssue(root, id, 'open', 'closed');
  const closedIssue = () => readQueue(root, { location: 'closed', issueId: id }).issues[0];
  const checkout = join(realpathSync(root), '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  git(root, 'worktree', 'add', '-b', branch, checkout, 'HEAD');
  service.lifecycleRuns[id] = { issueId: id, work: { checkout, branch } };
  if (onArchive) {
    service.store.runs.push({ issueId: id, threadId: 'fixture-thread', kind: 'issue-work', status: 'completed' });
    service.codex.ready = async () => {};
    service.codex.call = async (method) => {
      if (method === 'thread/archive') await onArchive(root);
      return { thread: { status: { type: 'idle' } } };
    };
  }
  const { resources } = await previewIssueCleanup(service, id, 'obsolete');
  const branches = resources.filter((item) => ['workspace', 'chat'].includes(item.kind));
  const executor = createFlowExecutor(service);
  const run = (attemptId) =>
    executor.run({
      issue: closedIssue(),
      block: { kind: 'cleanup', id: 'cleanup' },
      flow: { issueId: id, closing: { resolution: 'obsolete', branches } },
      input: {},
      attempt: { id: attemptId },
    });
  const control = serverControl(service, null);
  t.after(() => control.close());
  function assertStopped(outcome, reason) {
    const saved = issueCleanupRecord(root, id);
    assert.equal(saved.status, 'incomplete');
    assert.match(saved.reason, reason);
    assert.equal(outcome.status, 'blocked');
    assert.match(outcome.summary, reason);
    assert.deepEqual(
      JSON.parse(readFileSync(outcome.evidence.find((item) => item.key === 'result').path, 'utf8')),
      saved
    );
    assert.equal(closedIssue().state, 'closed');
    assert.equal(
      control.actions().some((item) => item.kind === 'cleanup'),
      false
    );
    return saved.results;
  }
  return { root, id, service, checkout, run, assertStopped };
}

test('Flow records lock contention and rechecks a changed worktree on retry', async (t) => {
  const { root, checkout, run, assertStopped } = await cleanupFixture(t);
  const blocked = await withCleanupLock(root, () => run('contended'));
  const [workspace] = assertStopped(blocked, /Another cleanup is in progress/);
  assert.equal(workspace.status, 'preserved');
  assert.match(workspace.reason, /cleanup lock/);
  const file = join(checkout, 'new-work');
  writeFileSync(file, 'keep');
  const retry = await run('retry');
  assert.equal(retry.status, 'blocked');
  assert.equal(retry.result.attemptId, 'retry');
  assert.equal(retry.result.results[0].status, 'preserved');
  assert.doesNotMatch(retry.result.results[0].reason, /cleanup lock/);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
});

test('Flow preserves completed workspace results when releasing the lock throws before chat processing', async (t) => {
  const { checkout, run, assertStopped } = await cleanupFixture(t, (root) =>
    writeFileSync(join(root, '.git/factory-cleanup.lock/interrupt'), 'prevent lock release')
  );
  const results = assertStopped(await run('interrupted'), /ENOTEMPTY/);
  assert.equal(existsSync(checkout), false);
  assert.equal(results.find((item) => item.kind === 'workspace').status, 'complete');
  const chat = results.find((item) => item.kind === 'chat');
  assert.equal(chat.status, 'preserved');
  assert.match(chat.reason, /ENOTEMPTY/);
});

async function orphanFixture(t, start, end) {
  const { root, id, service, checkout } = await cleanupFixture(t);
  const time = (value) => '2026-12-30T' + value + '.000Z';
  const reason = 'Another cleanup is in progress. Check the repository cleanup lock.';
  const attempt = {
    id: 'ended',
    closureId: 'close',
    startedAt: time('01:59:48'),
    endedAt: time(end),
    status: 'blocked',
    summary: reason,
  };
  const flow = {
    version: 1,
    issueId: id,
    closing: { id: 'close' },
    blocks: [{ kind: 'cleanup', attempts: [attempt] }],
  };
  const path = join(root, '.issues/factory-ui/cleanup', id + '.json');
  mkdirSync(join(root, '.issues/factory-ui/cleanup'), { recursive: true });
  mkdirSync(join(root, '.issues/flows', id), { recursive: true });
  const saveFlow = () => writeJson(join(root, '.issues/flows', id, 'flow.json'), flow);
  saveFlow();
  const done = { id: 'chat-finished', status: 'complete', reason: 'Archived' };
  const record = {
    version: 1,
    issueId: id,
    created: time(start),
    updated: time(start),
    selected: ['workspace-test'],
    status: 'running',
    results: [done, { id: 'workspace-test', status: 'checking' }],
  };
  writeJson(path, record);
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  function assertRecovered() {
    const saved = read();
    assert.equal(saved.status, 'incomplete');
    assert.equal(saved.reason, reason);
    assert.equal(saved.updated, attempt.endedAt);
    assert.equal(saved.attemptId, attempt.id);
    assert.deepEqual(saved.results[0], done);
    assert.equal(saved.results[1].status, 'preserved');
    assert.equal(existsSync(checkout), true);
    assert.equal(readQueue(root, { location: 'closed', issueId: id }).issues[0].state, 'closed');
    return saved;
  }
  return { service, id, record, path, read, saveFlow, attempt, assertRecovered };
}

test('#600 Actions stops the timer only for a matching ended Cleanup and leaves newer retries alone', async (t) => {
  const { service, id, record, path, read, saveFlow, attempt, assertRecovered } = await orphanFixture(
    t,
    '01:59:49',
    '02:12:19'
  );
  const control = serverControl(service, null);
  t.after(() => control.close());
  attempt.status = 'uncertain';
  saveFlow();
  assert.equal(control.actions().find((item) => item.kind === 'cleanup').startedAt, record.created);
  attempt.status = 'blocked';
  saveFlow();
  assert.equal(
    control.actions().some((item) => item.kind === 'cleanup'),
    false
  );
  const saved = assertRecovered();
  assert.equal(control.status().actions, 0);
  assert.deepEqual(read(), saved);
  for (const newer of [
    { ...record, attemptId: 'retry' },
    { ...record, created: '2026-12-30T02:15:00Z', updated: '2026-12-30T02:15:00Z' },
  ]) {
    writeJson(path, newer);
    assert.equal(control.status().actions, 1);
    assert.deepEqual(read(), newer);
  }
});

test('#572 restart drains an orphan once the live Cleanup owner releases it', async (t) => {
  const { service, id, record, read, assertRecovered } = await orphanFixture(t, '01:59:50', '02:13:40');
  service.issueCleanupTasks.set(id, Promise.resolve());
  let restarted = false;
  const control = serverControl(service, async () => {
    restarted = true;
  });
  t.after(() => control.close());
  assert.equal(control.request().actions, 1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(restarted, false);
  assert.equal(control.status().phase, 'draining');
  assert.deepEqual(read(), record);
  service.issueCleanupTasks.delete(id);
  await t.waitFor(() => restarted, { timeout: 3000 });
  assert.equal(control.status().actions, 0);
  assertRecovered();
});

test('restart waits for live workspace cleanup to finish archiving its chat', async (t) => {
  const archive = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { service, run, checkout } = await cleanupFixture(t, () => {
    entered.resolve();
    return archive.promise;
  });
  let restarted = false;
  const control = serverControl(service, async () => {
    restarted = true;
  });
  t.after(() => control.close());
  const pending = run('live');
  await Promise.race([entered.promise, pending]);
  try {
    assert.equal(control.request().actions, 1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(restarted, false);
    assert.equal(existsSync(checkout), true);
  } finally {
    archive.resolve();
  }
  assert.equal((await pending).status, 'completed');
  await t.waitFor(() => restarted, { timeout: 3000 });
  assert.equal(existsSync(checkout), false);
});

test('a completed Flow needs matching resource results to settle a running action', async (t) => {
  const { service, id, record, attempt, saveFlow, read } = await orphanFixture(t, '01:59:49', '02:12:19');
  attempt.status = 'completed';
  attempt.summary = 'Cleanup complete.';
  saveFlow();
  const inspect = () => issueCleanupRecord(service.root, id, service);
  assert.deepEqual(inspect(), record);
  attempt.result = {
    ...record,
    status: 'complete',
    updated: attempt.endedAt,
    results: [record.results[0], { id: 'workspace-test', status: 'complete' }],
  };
  saveFlow();
  assert.deepEqual(inspect(), attempt.result);
  assert.deepEqual(read(), attempt.result);
});
