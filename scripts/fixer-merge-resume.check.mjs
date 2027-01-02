import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureProject, startFactory, waitFor } from './fixer-fixture.mjs';

const issue = {
  id: '20270101T160702569-74e2f34cba7785bb',
  number: 742,
  title: 'Recover stranded device reservations',
  block: 'merge',
};
const workId = '47223a58-7b0f-4c0c-ade4-79d5551bbd80';
const mergeId = 'a420972e-8e5b-4112-8514-2009e94293be';
const approval = { mergeConfirmation: { pr: 693, head: 'verified', target: 'number_2' } };

async function interruptedResume(t, scenario) {
  const policy = {
    id: 'approval-policy',
    number: 743,
    title: 'Approval',
    block: 'merge',
    approval: { status: 'blocked', id: 'approval', result: approval },
  };
  const fixture = fixtureProject(t, scenario === 'approval' ? [issue, policy] : [issue]);
  const path = join(fixture.root, '.issues/flows', issue.id, 'flow.json');
  const flow = JSON.parse(readFileSync(path, 'utf8'));
  flow.revision = 22;
  writeFileSync(path, JSON.stringify(flow));
  const calls = [];
  const result = {
    status: 'blocked',
    endedAt: '2027-01-01T19:27:35.895Z',
    operationalBlocker: 'STORE_UNAVAILABLE',
    summary: 'Factory timed out waiting for a free database connection while running "Read Factory store record".',
    ...(scenario === 'approval' && { result: approval }),
  };
  const { service, stores } = await startFactory(
    fixture,
    async ({ block, continuing }) => {
      calls.push([block.kind, continuing]);
      return result;
    },
    { fixer: { manual: true, advise: () => ({ action: 'wait', findings: 'No change.', next: 'another observation' }) } }
  );
  const { fixer, flows } = service;
  const issueId = issue.id;
  const blockId = flow.blocks[1].id;
  const blocker = {
    issueId,
    issueNumber: 742,
    issueTitle: issue.title,
    blockId,
    blockKind: 'merge',
    runId: 'run-742',
    code: result.operationalBlocker,
    message: result.summary,
  };
  flows.autoplay.set(issueId, { mode: 'paused', runId: blocker.runId });
  const id = fixer.report({ ...blocker, attemptId: scenario === 'unchanged' ? mergeId : workId });
  const assignment = () => fixer.assignments().find((row) => row.id === id);
  const before = await flows.fixerState(assignment());
  assert.equal(before.status, 'retryable');
  t.mock.method(
    flows,
    'fixerResume',
    () => {
      throw Object.assign(Error('Interrupted'), { code: 'BOSS_RUN_REQUESTED' });
    },
    { times: 1 }
  );
  await fixer.tick();
  assert.equal(assignment().operations[0].status, 'pending');
  const { owner } = await stores.beginAttempt({
    issueId,
    blockId,
    flow,
    expectedRevision: flow.revision,
    operationId: 'attempt-' + mergeId,
    attempt: { id: mergeId, startedAt: '2027-01-01T19:05:44.124Z' },
  });
  fixer.report({ ...blocker, attemptId: mergeId });
  const play = t.mock.method(flows, 'fixerPlay');
  await fixer.tick();
  assert.equal(play.mock.callCount(), 0);
  assert.equal(calls.length, 0);
  assert.equal((await stores.readIssue(issueId)).flow.blocks[1].attempts[0].status, 'running');
  const [interrupted] = assignment().operations;
  assert.equal(interrupted.status, 'reconciled');
  assert.equal(interrupted.receipt, undefined);
  await stores.finishAttempt(owner, {
    operationId: (scenario === 'missing confirmation' ? 'other-' : 'finish-') + mergeId,
    result: { ...result, id: mergeId },
  });
  await stores.refresh({ issueIds: [issueId] });
  const current = await flows.fixerState(assignment());
  assert.equal(current.revision, 24);
  assert.equal(current.confirmation, scenario === 'missing confirmation' ? undefined : 'finish-' + mergeId);
  if (scenario === 'approval') assert.match(current.reason, /existing approval/);
  else assert.equal(current.condition, before.condition);
  if (['pause', 'stop'].includes(scenario)) fixer.control(issueId, scenario);
  return { fixer, flows, stores, calls, play, interrupted, assignment };
}

for (const scenario of ['resume', 'unchanged', 'missing confirmation', 'pause', 'stop', 'approval']) {
  test('Fixer #742 revision 24 after an interrupted resume / ' + scenario, async (t) => {
    const { fixer, flows, stores, calls, play, interrupted, assignment } = await interruptedResume(t, scenario);
    await fixer.tick();
    const expected = scenario === 'resume' ? 1 : 0;
    if (expected) {
      assert.equal(play.mock.callCount(), 1);
      await waitFor(() => calls.length === 1 && !flows.active.has(issue.id), 'one Merge continuation');
      assert.deepEqual(calls, [['merge', true]]);
    }
    await fixer.tick();
    await fixer.tick();
    const { flow } = await stores.readIssue(issue.id);
    const attempts = flow.blocks.find((b) => b.kind === 'merge').attempts;
    assert.equal(attempts[0].id, mergeId);
    assert.equal(attempts.length, 1 + expected);
    assert.equal(calls.length, expected);
    assert.equal(play.mock.callCount(), expected);
    assert.equal(
      assignment().operations.filter((op) => op.kind === 'resume' && op.condition === interrupted.condition).length,
      1 + expected
    );
  });
}
