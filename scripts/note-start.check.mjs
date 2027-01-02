import assert from 'node:assert/strict';
import test from 'node:test';
import { factoryGitFixture } from './git-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { startNoteIssue } from './factory-ui/note-start.mjs';

async function fixture(t) {
  const { root, git } = factoryGitFixture(t, 'note-admission-');
  git('commit', '-qm', 'Fixture');
  git('branch', '-M', 'dev');
  const service = new FactoryUI(root);
  t.after(() => service.close());
  const flows = createIssueFlows(service);
  await ensureProjectStores(service);
  const { issueId } = await createProjectDiscussTools(service).invoke('issue_create', {
    description: 'Test note Start',
  });
  const controller = new AbortController();
  const read = () => flows.read(flows.selected(issueId));
  let state;
  const start = (options) =>
    startNoteIssue(
      service,
      issueId,
      state,
      (value) => {
        state = value;
      },
      controller.signal,
      options
    );
  return { flows, issueId, read, start, controller };
}

test('Start rejects preview, stale revisions and cancellation before admission', async (t) => {
  const { start, read, flows, controller } = await fixture(t);
  await assert.rejects(start({ readOnly: true }), /preview/);
  await assert.rejects(
    start({
      admitMutation: async () => {
        const flow = read();
        await flows.store.save(flow, flow.revision);
      },
    }),
    /flow changed/
  );
  controller.abort();
  await assert.rejects(start(), /aborted/);
  assert.equal(read().blocks.flatMap((b) => b.attempts).length, 0);
});

for (const action of ['pause', 'stop']) {
  test('A saved ' + action + ' before admission prevents Start and retries', async (t) => {
    const { start, read, flows, issueId } = await fixture(t);
    await flows.holdPlayback(read(), { action, issueId });
    await assert.rejects(start(), /paused or stopped/);
    await assert.rejects(start(), /paused or stopped/);
    assert.equal(await flows.runCapacity.queue().find(issueId), undefined);
  });
}

test('Approval before admission and a cancelled pending Start never authorize follow-up', async (t) => {
  const { start, flows, issueId } = await fixture(t);
  const next = t.mock.method(flows, 'nextAutoplayBlock', async () => ({
    id: 'confirm',
    kind: 'delete-worktree',
    attempts: [],
  }));
  await assert.rejects(start(), /Approval required/);
  await assert.rejects(start(), /Approval required/);
  flows.autoplay.delete(issueId);
  await assert.rejects(start(), /unconfirmed or cancelled/);
  assert.equal(next.mock.callCount(), 1);
});

test('Lost Start response reconciles a saved Request attempt even with later approval pending', async (t) => {
  const { start, flows, issueId, read } = await fixture(t);
  const run = Promise.withResolvers();
  flows.clarify = () => run.promise;
  const action = flows.action.bind(flows);
  const calls = t.mock.method(flows, 'action', async (...args) => {
    await action(...args);
    throw Error('Lost Start response');
  });
  try {
    const result = await start();
    assert.ok(result.attemptId);
    const playback = flows.autoplay.get(issueId);
    playback.mode = 'waiting';
    assert.deepEqual(await start(), result);
    assert.equal(calls.mock.callCount(), 1);
    assert.deepEqual(
      read().blocks.flatMap((b) => b.attempts.map((a) => a.id)),
      [result.attemptId]
    );
  } finally {
    run.resolve({ artifacts: { values: { type: 'feature', goal: 'Test' } } });
    await flows.active.get(issueId)?.task;
  }
});
