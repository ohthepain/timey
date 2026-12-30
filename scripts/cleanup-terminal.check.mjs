import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { withCleanupLock } from './factory-ui/cleanup-safety.mjs';
import { git } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { issueCleanupRecord, previewIssueCleanup } from './factory-ui/issue-cleanup.mjs';
import { moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { FactoryUI } from './factory-ui/service.mjs';

async function cleanupFixture(t, interruptRelease = false) {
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
  if (interruptRelease) {
    service.store.runs.push({ issueId: id, threadId: 'fixture-thread', kind: 'issue-work', status: 'completed' });
    service.codex.ready = async () => {};
    service.codex.call = async (method) => {
      if (method === 'thread/archive')
        writeFileSync(join(root, '.git/factory-cleanup.lock/interrupt'), 'prevent lock release');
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
  return { root, checkout, run, assertStopped };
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
  assert.equal(retry.result.results[0].status, 'preserved');
  assert.doesNotMatch(retry.result.results[0].reason, /cleanup lock/);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
});

test('Flow preserves completed workspace results when releasing the lock throws before chat processing', async (t) => {
  const { checkout, run, assertStopped } = await cleanupFixture(t, true);
  const results = assertStopped(await run('interrupted'), /ENOTEMPTY/);
  assert.equal(existsSync(checkout), false);
  assert.equal(results.find((item) => item.kind === 'workspace').status, 'complete');
  const chat = results.find((item) => item.kind === 'chat');
  assert.equal(chat.status, 'preserved');
  assert.match(chat.reason, /ENOTEMPTY/);
});
