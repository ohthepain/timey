import { raceSelection, assertWinner } from './delivery-race-fixture.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import assert from 'node:assert/strict';
import { existsSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { git } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { runFlowCleanup, worktreeCleanupService } from './factory-ui/issue-cleanup.mjs';
import { ensureProjectCoordination } from './factory-ui/stores/runtime.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { mergeDiagnostics } from './factory-ui/merge-diagnostics.mjs';
import { beforePublish, deliveryExplanation } from './factory-ui/delivery-explanation.mjs';

function request(issueId) {
  return {
    issueId,
    attempt: issueId + '-attempt',
    blockId: 'publish',
    candidate: { commit: issueId, tree: issueId, branch: issueId },
  };
}
async function clean(service, issueId) {
  const root = realpathSync(service.root);
  const checkout = join(root, '.issues', 'issue-work', issueId);
  const branch = 'codex/issue-' + issueId;
  git(root, 'worktree', 'add', '-qb', branch, checkout);
  const report = join(root, '.issues', issueId + '.md');
  writeFileSync(report, readFileSync(report, 'utf8').replace('state: verify', 'state: closed'));
  moveStoredIssue(root, issueId, 'open', 'closed');
  const workspace = { branch, checkout };
  const work = worktreeCleanupService(service, issueId, workspace, { issueId, workspace, blocks: [] });
  const cleanup = await runFlowCleanup(work, issueId, 'obsolete', []);
  assert.equal(cleanup.status, 'complete', JSON.stringify(cleanup.results));
  assert.equal(existsSync(checkout), false);
}

function sharedClock(boss, peer = boss) {
  let time = Date.parse('2026-12-28T19:00:00Z');
  const now = () => new Date(time).toISOString();
  boss.store.now = now;
  peer.store.now = now;
  return (elapsed = 30_000) => {
    time += elapsed;
  };
}

async function deliver(boss, leader, pr) {
  assert.equal(await boss.requestDelivery(leader), true);
  const group = await boss.deliveryGroup(leader);
  const visible = await beforePublish(boss, group);
  await boss.updateDelivery(leader, { pr: { pr }, beforePublish: visible });
  return deliveryExplanation(await boss.updateDelivery(leader, { receipt: { pr, revision: 'landed' } }));
}

test('two runners preserve queue order, admission evidence and late Work after cleanup and restart', async (t) => {
  const {
    queue: { root },
  } = deliveryFixture(t);
  const service = new FactoryUI(root);
  service.ownServer = () => {};
  const id = readQueue(root).issues[0].id;
  const store = await ensureProjectCoordination(service);
  const scope = ['example/demo', 'dev'];
  let visible = [];
  const boss = new BossDelivery(store, ...scope, async () => visible);
  const second = new FactoryUI(root);
  const peer = new BossDelivery(
    createCoordination((await ensureProjectCoordination(second)).records),
    ...scope,
    async () => []
  );
  assert.notEqual(peer.store.runnerId, store.runnerId);
  const [a, b, c, d, e, f] = [id, 'B', 'C', 'D', 'E', 'F'].map(request);
  const extra = request('extra');
  const solo = { ...e, solo: true, soloReason: 'existing' };
  const expireWindow = sharedClock(boss, peer);
  await boss.setMaxIssuesPerPr(2);
  assert.equal(await boss.requestDelivery(a), false);
  expireWindow(30_001);
  assert.equal(await peer.requestDelivery(b), false);
  assert.ok(await boss.requestDelivery(a));
  assert.equal(await peer.requestDelivery(c), false);
  assert.equal(await boss.requestDelivery(d), false);
  for (const item of [extra, solo, f]) assert.equal(await peer.requestDelivery(item), false);
  const first = await deliver(boss, a, 1);
  assert.deepEqual(first.omissions[0], { issue: 'B', phase: 'Selection', reason: 'Arrived after the fill deadline' });
  assert.equal(first.fillDeadline, Date.parse('2026-12-28T19:00:30Z'));
  assert.match(first.summary, /Other candidates excluded/);
  assert.deepEqual(first.members, [id]);
  assert.equal(first.omissions.length, 6);
  const full = await deliver(peer, b, 2);
  assert.deepEqual(full.members, ['B', 'C']);
  assert.match(full.summary, /limit reached/);
  assert.match(full.omissions[0].reason, /configured limit/);
  visible = [
    { issue: 'pending', reason: 'registration' },
    { issue: 'blocked', reason: 'dependency' },
  ];
  await boss.setMaxIssuesPerPr(4);
  expireWindow();
  assert.ok(await boss.requestDelivery(d));
  await boss.setMaxIssuesPerPr(1);
  visible = [
    { issue: 'pending', reason: 'paused' },
    { issue: 'new', completedAt: '2099-01-01T00:00:00Z' },
    { issue: 'missing' },
  ];
  const partial = await deliver(boss, d, 3);
  assert.equal(partial.limit, 4);
  assert.deepEqual(partial.members, ['D', 'extra']);
  assert.deepEqual(
    partial.omissions.map((row) => [row.issue, row.reason]),
    [
      ['E', 'Existing PR'],
      ['F', 'Queue order behind an earlier barrier'],
      ['pending', 'Awaiting delivery registration'],
      ['blocked', 'Waiting for a dependency'],
      ['new', 'Work completed after selection'],
      ['missing', 'First visible before Publish, earlier eligibility unknown'],
    ]
  );
  assert.equal(partial.metrics.batchSize, 2);
  assert.equal((await deliver(peer, solo, 4)).trigger, 'Existing PR');
  second.close();
  await clean(service, id);
  service.close();
  const restarted = new FactoryUI(root);
  t.after(() => restarted.close());
  const { deliveries } = await mergeDiagnostics(restarted, new URLSearchParams('deliveries'));
  for (const record of [first, full, partial])
    assert.deepEqual(
      deliveries.find((item) => item.pr === record.pr),
      record
    );
});

test('a lost peer claim remains visible even when completed Work is unavailable', async (t) => {
  const {
    queue: { root },
  } = deliveryFixture(t);
  const service = new FactoryUI(root);
  t.after(() => service.close());
  const store = await ensureProjectCoordination(service);
  const boss = new BossDelivery(store, 'example/demo', 'dev', async () => {
    throw Error('private failure');
  });
  const peer = new BossDelivery(createCoordination(store.records), 'example/demo', 'dev');
  const [a, b, c] = ['a', 'b', 'c'].map(request);
  const owner = { issueId: 'c', attemptId: c.attempt, runnerId: peer.store.runnerId, token: 'secret' };
  await peer.store.acquire(owner, 'acquire');
  c.claim = inputDigest(owner.token);
  const expireWindow = sharedClock(boss, peer);
  assert.equal(await boss.requestDelivery(a), false);
  expireWindow();
  assert.ok(await boss.requestDelivery(a));
  await boss.requestDelivery(b);
  await peer.requestDelivery(c);
  await peer.store.release(owner, 'release');
  await deliver(boss, a, 1);
  expireWindow();
  assert.equal(await boss.requestDelivery(b), false);
  const record = await deliver(boss, b, 2);
  assert.match(record.summary, /coverage unknown/);
  assert.deepEqual(record.omissions, [{ issue: 'c', phase: 'Selection', reason: 'Ownership uncertain' }]);
  assert.doesNotMatch(JSON.stringify(record), /secret|private/);
});

test('queued tickets hit the transaction limit at 24 of 48 members and retain the explanation after cleanup and restart', async (t) => {
  await transactionHistory(t, false);
});

test('a rejected competing trigger preserves transaction and candidate evidence after cleanup and restart', async (t) => {
  await transactionHistory(t, true);
});

async function transactionHistory(t, compete) {
  const {
    queue: { root },
  } = deliveryFixture(t);
  const service = new FactoryUI(root);
  service.ownServer = () => {};
  const leader = request(readQueue(root).issues[0].id);
  const store = await ensureProjectCoordination(service);
  const scope = { repository: 'example/demo', branch: 'dev' };
  const boss = new BossDelivery(store, scope.repository, scope.branch, undefined, async (ticket) => {
    assert.equal(ticket.delivery.candidate.commit, ticket.issueId);
  });
  const peer = new BossDelivery(
    createCoordination(store.records),
    scope.repository,
    scope.branch,
    undefined,
    boss.checkReady
  );
  const advance = sharedClock(boss, peer);
  await boss.setMaxIssuesPerPr(48);
  assert.equal(await boss.requestDelivery(leader), false);
  const queue = bossRunQueue(store);
  const ids = Array.from({ length: 24 }, (_, i) => 'queued-' + (i + 1));
  for (const issueId of [...ids, 'late']) {
    advance(issueId === 'late' ? 30000 : 1);
    const candidate = { ...request(issueId).candidate, workAttempt: 'work-' + issueId };
    if (compete) candidate.checkpoint = { head: issueId };
    await queue.request({ kind: 'route', blockId: 'publish', issueId, delivery: { ...scope, candidate } });
  }
  assert.deepEqual(
    (await boss.readyDeliveries()).map((item) => item.issue),
    [...ids, 'late']
  );
  const members = [leader.issueId, ...ids.slice(0, 23)];
  if (compete) {
    advance(1);
    const id = await raceSelection(t, [boss, leader], [peer, request('trigger')], members, () => advance(10000));
    assertWinner(await boss.deliveryGroup(leader), id, members);
  }
  const record = await deliver(boss, leader, 48);
  assert.equal(record.limit, 48);
  assert.deepEqual(record.members, members);
  await clean(service, leader.issueId);
  service.close();
  const restarted = new FactoryUI(root);
  t.after(() => restarted.close());
  const { deliveries } = await mergeDiagnostics(restarted, new URLSearchParams('deliveries'));
  assert.deepEqual(
    deliveries.find((item) => item.pr === 48),
    record
  );
  t.diagnostic(JSON.stringify({ size: record.members.length, limit: record.limit, omissions: record.omissions }));
  assert.deepEqual(record.omissions, [
    { issue: 'queued-24', phase: 'Selection', reason: 'Queue order beyond the transaction limit' },
    { issue: 'late', phase: 'Selection', reason: 'Arrived after the fill deadline' },
    ...(compete
      ? [
          { issue: 'trigger', phase: 'Selection', reason: 'Arrived after the fill deadline' },
          { issue: 'X', phase: 'Selection', reason: 'Approval required' },
        ]
      : []),
  ]);
}
