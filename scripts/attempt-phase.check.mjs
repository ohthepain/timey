import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { projectFlowFixture } from './project-flow-fixture.mjs';
import { phaseReporter, reportPhase, checkpointPhase } from './factory-ui/attempt-phase.mjs';

test('Only current operation changes notify and failed attempts lose the phase', () => {
  const active = { attemptId: 'one', storeOwner: { runnerId: 'a', acquiredAt: 'start' } };
  const events = [];
  const flows = {
    active: new Map([['issue', active]]),
    service: { flowChanges: { notify: (...args) => events.push(args) } },
  };
  const phase = phaseReporter(flows, 'issue', 'one');
  phase('ci', { pendingChecks: ['Build', 'Browser'], pr: 9 });
  const startedAt = active.phase.startedAt;
  for (let i = 0; i < 10; i++) phase('ci', { pendingChecks: ['Build', 'Browser'], pr: 9 });
  assert.deepEqual(events, [['inbox']]);
  phase('ci', { pendingChecks: ['Browser'] });
  assert.equal(active.phase.startedAt, startedAt);
  assert.deepEqual(active.phase.pendingChecks, ['Browser']);
  assert.equal(events.length, 2);
  const attempt = { id: 'one', status: 'running' };
  checkpointPhase(active, attempt);
  assert.equal(attempt.phase.owner, 'a');
  assert.equal(attempt.phase.acquiredAt, 'start');
  assert.equal(attempt.phase.pr, 9);
  attempt.status = 'failed';
  checkpointPhase(active, attempt);
  assert.equal(attempt.phase, undefined);
  const replacement = { attemptId: 'two', storeOwner: { runnerId: 'b' } };
  flows.active.set('issue', replacement);
  phase('merging');
  assert.equal(events.length, 2);
  assert.equal(reportPhase(replacement, 'one', 'merging'), false);
  assert.equal(replacement.phase, undefined);
});

for (const [kind, ticks] of [
  ['files', 6],
  ['s3', 36],
]) {
  test(kind + ' retains five-second Stop checks and publishes activity only at the existing interval', async (t) => {
    const f = await projectFlowFixture(t);
    const issue = f.flows.selected(f.id);
    const owner = { attemptId: 'check', runnerId: 'runner-a' };
    const controller = new AbortController();
    const observed = [];
    f.service.projectStores = {
      artifacts: { kind },
      artifactStores: new Map(),
      commands: async () => {
        observed.push('stop');
        return [];
      },
      flushProgress: async () => observed.push('progress'),
    };
    t.mock.method(f.flows.store, 'flush', async () => observed.push('flow'));
    t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
    const stop = f.flows.attemptCheckpoints(issue, owner, controller, { onError: assert.fail });
    t.mock.timers.tick(4999);
    assert.deepEqual(observed, []);
    t.mock.timers.tick(1);
    await setImmediate();
    for (let i = 1; i < ticks; i++) {
      assert.equal(observed.length, i);
      t.mock.timers.tick(5000);
      await setImmediate();
    }
    await stop();
    assert.deepEqual(observed, [...Array(ticks).fill('stop'), 'progress', 'flow']);
  });
}

test('A waiting attempt publishes the phase before yielding Run capacity and clears it on failure', async (t) => {
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const f = await projectFlowFixture(t, async ({ onPhase, onProgress, waitAtCheckpoint }) => {
    onPhase('ci', { pr: 42, pendingChecks: ['Build'] });
    onProgress('Waiting for checks');
    await waitAtCheckpoint('CI', () => {
      waiting.resolve();
      return resume.promise;
    });
    throw Error('Fixture failed');
  });
  const issue = f.flows.selected(f.id);
  await f.flows.start(
    issue,
    f.flows.read(issue),
    { blockId: f.blockId, action: 'start' },
    f.flows.catalog.read().entries
  );
  const active = f.flows.active.get(f.id);
  const saved = async () =>
    (await f.project.readIssue(f.id)).flow.blocks.find((block) => block.id === f.blockId).attempts.at(-1);
  try {
    await Promise.race([waiting.promise, active.task]);
    const attempt = await saved();
    assert.equal(attempt.phase?.code, 'ci');
    assert.equal(attempt.phase.attemptId, active.attemptId);
    assert.deepEqual(attempt.phase.pendingChecks, ['Build']);
  } finally {
    resume.resolve();
    await active.task;
  }
  const failed = await saved();
  assert.equal(failed.phase, undefined);
  assert.ok(['failed', 'blocked'].includes(failed.status));
});
