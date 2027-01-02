import assert from 'node:assert/strict';
import test from 'node:test';
import { issueActivity, trackChildren, activityContext } from './factory-ui/issue-activity.mjs';

function fixture() {
  const issue = { id: 'example', issueNumber: 12 };
  const claim = { issueId: issue.id, attemptId: 'a', runnerId: 'remote', acquiredAt: 'yesterday', token: 'one' };
  const phase = {
    code: 'verification',
    startedAt: '2000-01-01T00:00:00.000Z',
    attemptId: 'a',
    owner: claim.runnerId,
    acquiredAt: claim.acquiredAt,
  };
  const attempt = { id: 'a', status: 'running', phase };
  const block = { id: 'merge', kind: 'merge', attempts: [attempt] };
  const flow = { blocks: [block] };
  const queues = activityContext({ runRequests: new Map() }, [issue, { id: 'other', issueNumber: 7 }], {
    claims: [claim],
  });
  const row = { activeBlock: { id: block.id } };
  const merge = {
    deliveries: [{ issue: issue.id, attempt: 'a', state: 'held' }],
    queue: [{ issue: 'other', attempt: 'b', state: 'active' }],
    holder: 'b',
  };
  const ctx = { issue, flow, row, queues, merge };
  return { ctx, read: () => issueActivity(ctx), row, attempt, claim, phase, queues, merge };
}

test('A restarted observer reconstructs long verification, pause, interruption and recovery without expiring a claim', () => {
  const { ctx, read, phase, queues, row, claim } = fixture();
  const initial = read();
  assert.equal(initial.code, 'verification');
  assert.deepEqual(initial.resources, ['Merge slot']);
  assert.deepEqual(issueActivity(structuredClone(ctx)), initial);
  row.paused = true;
  assert.equal(read().code, 'pausing');
  row.paused = false;
  queues.stops.set(claim.token, claim.attemptId);
  assert.equal(read().code, 'pausing');
  queues.stops.clear();
  queues.unavailable = true;
  assert.equal(read().freshness, 'unavailable');
  queues.unavailable = false;
  assert.deepEqual(read(), initial);
  row.disconnected = true;
  assert.equal(read().code, 'interrupted');
  row.disconnected = false;
  delete phase.code;
  assert.equal(read().freshness, 'unconfirmed');
});

test('A failed attempt, retry, ownership transfer and late old checkpoint cannot resurrect an operation', () => {
  const { ctx, read, attempt, row, claim, phase } = fixture();
  attempt.status = 'failed';
  delete row.activeBlock;
  assert.equal(read().code, 'failed');
  ctx.retrying = true;
  assert.equal(read().code, 'retrying');
  ctx.retrying = false;
  row.activeBlock = { id: 'merge' };
  claim.attemptId = 'next';
  assert.equal(read().code, 'unconfirmed');
  attempt.id = 'next';
  attempt.status = 'running';
  assert.equal(read().freshness, 'unconfirmed');
  claim.runnerId = 'replacement';
  phase.attemptId = 'next';
  assert.equal(read().freshness, 'unconfirmed');
  phase.owner = 'replacement';
  const active = { attemptId: 'next', phase: { ...phase, code: 'repair' } };
  ctx.active = active;
  assert.equal(read().code, 'repair');
  claim.acquiredAt = 'today';
  assert.equal(read().freshness, 'unconfirmed');
  row.paused = true;
  delete row.activeBlock;
  assert.equal(read().code, 'paused');
});

test('Only exclusive admission or a proven dependency identifies a blocking issue', () => {
  const { ctx, read, merge, phase, queues } = fixture();
  merge.queue.push({ issue: 'example', attempt: 'a', state: 'waiting' });
  assert.equal(read().code, 'verification');
  phase.code = 'ci';
  assert.equal(read().blocker, undefined);
  phase.code = 'merge-capacity';
  assert.equal(read().label, 'Waiting for #7');
  merge.holder = 'unconfirmed';
  assert.equal(read().blocker, undefined);
  queues.runRequests.set('example', { state: 'queued', dependencies: [{ id: 'other' }] });
  assert.equal(read().label, 'Waiting for #7');
  ctx.integrated = true;
  queues.runRequests.clear();
  delete ctx.row.activeBlock;
  assert.equal(read().code, 'integrated');
  ctx.delivered = true;
  assert.equal(read().code, 'delivered');
  ctx.issue.closed = true;
  assert.equal(read().code, 'closed');
});

test('Dependency activity lists each prerequisite once and gives restart waits priority', () => {
  const { queues, read } = fixture();
  queues.numbers.set('design', 748);
  queues.numbers.set('review', 749);
  const run = { state: 'queued', dependencies: [{ id: 'design' }, 'review', 'design', 'other'] };
  queues.runRequests.set('example', run);
  assert.equal(read().label, 'Waiting for #748, #749, and #7');
  run.reason = 'Restart or deployment required';
  assert.equal(read().label, 'Waiting for restart');
});

test('A sequential master tracks one child and a single run tracks all attached children', () => {
  const master = {
    id: 'master',
    isMaster: true,
    activity: { code: 'implementation' },
    activeBlock: { sequentialChildId: 'first' },
  };
  const rows = [master, { id: 'first', masterId: master.id }, { id: 'next', masterId: master.id }];
  const issue = { id: 'master', issue_group: { sequential: true } };
  trackChildren(rows, [issue], { masterId: master.id, activity: master.activity });
  assert.equal(rows[1].activity.trackingIssueId, master.id);
  assert.equal(rows[2].activity, undefined);
  issue.issue_group.sequential = false;
  trackChildren(rows, [issue]);
  assert.deepEqual(rows[1].activity, rows[2].activity);
});
