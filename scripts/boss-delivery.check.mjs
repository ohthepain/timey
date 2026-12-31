import { reviewPausedSlot } from './factory-ui/delivery-draft.mjs';
import { scheduleMorning, runMorningHandoff } from './factory-ui/boss-handoff.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeWarnings } from './factory-ui/merge-ownership.mjs';
import { waitForBoss, assignmentFor, BossDelivery, deliverBatch } from './factory-ui/boss-delivery.mjs';
import { answerBoss, bossMessages, mirroredBossMessages } from './factory-ui/boss-chat.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

async function fixture(t) {
  const evidence = join(process.cwd(), '.issues/evidence');
  await mkdir(evidence, { recursive: true });
  const root = await mkdtemp(join(evidence, 'boss-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return async () => {
    const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'fixture' });
    return createCoordination(recordStore(records, null));
  };
}

test('Boss automatically serializes two Night Runs and a standalone issue by target', async (t) => {
  const open = await fixture(t);
  const first = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const second = new BossDelivery(await open(), 'Fixture/Timey', 'dev');
  const independent = new BossDelivery(await open(), 'fixture/timey', 'release');
  assert.equal(await first.admission('prior-issue', 'prior'), true);
  assert.equal((await first.store.get(first.key)).value.holder, 'prior');
  assert.equal(await first.admission('night-one-issue', 'night-one'), false);
  assert.equal(await second.admission('night-two-issue', 'night-two'), false);
  assert.equal(await first.admission('standalone-issue', 'standalone'), false);
  assert.equal(await independent.admission('other-issue', 'other'), true);
  await first.finish('prior');

  assert.equal(await second.admission('night-two-issue', 'night-two'), false);
  assert.equal(await first.admission('night-one-issue', 'night-one'), true);
  assert.equal(
    await second.admission('night-two-issue', 'night-two'),
    false,
    'focused checks and repair hold admission'
  );
  await first.finish('night-one', { paused: true });
  assert.equal(await second.admission('night-two-issue', 'night-two'), true);
  assert.equal(await first.admission('night-one-issue', 'night-one-resumed'), false);
  await first.finish('night-one', { paused: true });
  assert.equal(await second.admission('standalone-issue', 'standalone'), false);
  await second.finish('night-two');

  assert.equal(await second.admission('standalone-issue', 'standalone'), false);
  assert.equal(await first.admission('night-one-issue', 'night-one-resumed'), true);
  await first.finish('night-one-resumed');
  assert.equal(await second.admission('standalone-issue', 'standalone'), true);
});

test('legacy simultaneous owners block new slots and writes until each is reconciled', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const value = { ...boss.scope, managed: false, active: ['old-a', 'old-b'], holder: null, queue: [], writes: {} };
  await boss.store.commit('seed-old-target', [{ key: boss.key, revision: null }], [{ key: boss.key, value }]);
  assert.equal(await boss.admission('next', 'new'), false);
  const saved = (await boss.store.get(boss.key)).value;
  assert.equal(saved.managed, true);
  assert.deepEqual(saved.active, ['old-a', 'old-b']);
  await assert.rejects(boss.grant('old-a', {}), { code: 'BOSS_NOT_OWNER' });
  await assert.rejects(boss.markWrite('old-b', {}), { code: 'BOSS_NOT_OWNER' });
  await boss.finish('old-a');
  assert.equal(await boss.admission('next', 'new'), false);
  await boss.finish('old-b');
  assert.equal(await boss.admission('next', 'new'), true);
});

test('publication orders only pending Merge requests and preserves the current slot holder', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const earlier = '2026-11-30T17:00:00.000Z';
  const later = '2026-11-30T17:05:00.000Z';
  await boss.enable();
  assert.equal(await boss.admission('current', 'current-attempt', later), true);
  assert.equal(await boss.admission('later', 'later-attempt', later), false);
  assert.equal(await boss.admission('earlier', 'earlier-attempt'), false);
  assert.deepEqual(
    (await boss.store.get(boss.key)).value.queue.map(({ issue }) => issue),
    ['current', 'later', 'earlier']
  );
  assert.equal(await boss.admission('earlier', 'earlier-attempt', earlier), false);
  assert.deepEqual(
    (await boss.store.get(boss.key)).value.queue.map(({ issue }) => issue),
    ['earlier', 'current', 'later']
  );
  assert.equal(await boss.admission('current', 'current-attempt', later), true);
  assert.equal((await boss.store.get(boss.key)).value.holder, 'current-attempt');
  await boss.finish('current-attempt');

  assert.equal(await boss.admission('later', 'later-attempt', later), false);
  assert.equal(await boss.admission('earlier', 'earlier-attempt', earlier), true);
  await boss.finish('earlier-attempt', { paused: true });
  assert.equal(await boss.admission('later', 'later-attempt', later), true);
});

test('a direct master clears a pending manual assignment and stays direct on retry', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  await boss.enable({ batching: true });
  await boss.reserveWorkBatch('other', 'generation');
  await boss.update(({ batches }) => {
    batches[0].manualAssignments = ['master'];
  });
  const request = { issueId: 'master', blockId: 'merge', directMaster: true };
  assert.equal(await boss.requestSlot({ ...request, attempt: 'first' }), true);
  assert.equal(await assignmentFor(boss, 'first'), undefined);
  assert.deepEqual((await boss.store.get(boss.key)).value.batches[0].manualAssignments, []);
  await boss.finish('first', { paused: true });
  assert.equal(await boss.requestSlot({ ...request, attempt: 'retry' }), true);
  assert.equal(await assignmentFor(boss, 'retry'), undefined);
});

test('a dormant Work reservation saves a stable Boss batch without holding Merge or delaying delivery', async (t) => {
  const open = await fixture(t);
  const first = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  const second = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  assert.equal(await first.reserveWorkBatch('first-issue', 'first-generation'), null);
  await first.enable({ batching: true });
  const batch = await first.reserveWorkBatch('first-issue', 'first-generation');
  assert.match(batch.branch, /^boss\/batch\//);
  await second.checkpoint();
  assert.deepEqual(await second.reserveWorkBatch('first-issue', 'first-generation'), batch);
  assert.deepEqual(await second.reserveWorkBatch('second-issue', 'second-generation'), batch);
  await second.requireWorkBatch('second-issue', 'second-generation', batch.id);
  const { queue, active } = (await second.store.get(second.key)).value;
  assert.deepEqual(queue, []);
  assert.deepEqual(active, []);

  assert.equal(await first.admission('first-issue', 'first-merge'), true);
  const landing = { pr: 1, revision: 'landed-revision', head: 'landed-head' };
  await first.finish('first-merge', { result: landing });
  const [drained] = (await first.store.get(first.key)).value.batches;
  assert.equal(drained.sealedAt, undefined);
  assert.equal(await first.admission(drained.issue, 'final-merge', undefined, drained.id), true);
  assert.ok((await first.batch(drained.issue)).sealedAt);
  const run = bossRunQueue(second.store);
  await run.configure(2);
  const finalWork = await run.request({ issueId: drained.issue });
  assert.ok(await run.grant(finalWork, 'session'));
  const nextWork = await run.request({ issueId: 'second-issue' });
  const nextSlot = await run.grant(nextWork, 'session');
  assert.ok(nextSlot);
  const queuedWork = await run.request({ issueId: 'third-issue' });
  assert.equal(queuedWork.state, 'queued');
  assert.equal(await run.grant(queuedWork, 'session'), undefined);
  await assert.rejects(
    second.requireWorkBatch('second-issue', 'second-generation', batch.id),
    /assigned Boss batch changed/
  );
  const successor = await second.reserveWorkBatch('second-issue', 'second-generation');
  assert.notEqual(successor.id, batch.id);
  assert.equal(successor.base, null);
  assert.deepEqual((await first.batch(drained.issue)).sealedMembers, ['first-issue']);
  await run.transition(nextSlot);
  assert.ok(await run.grant(queuedWork, 'session'));
  assert.deepEqual((await second.store.get(second.key)).value.active, ['final-merge']);
  await first.finish('final-merge');
});

test('a blocked contribution leaves the landed batch deliverable and can retry in the next batch', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  await boss.enable({ batching: true });
  await boss.reserveWorkBatch('blocked', 'blocked-work');
  assert.equal(await boss.admission('blocked', 'blocked-merge'), true);
  await boss.finish('blocked-merge', { paused: true });

  assert.equal(await boss.admission('landed', 'landed-merge'), true);
  await boss.finish('landed-merge', { result: { pr: 11, revision: 'batch-tip', head: 'landed-head' } });
  const [batch] = (await boss.store.get(boss.key)).value.batches;
  await boss.update(({ batches }) => {
    batches[0].manualAssignments = ['assigned', 'waiting-assignment', 'dormant'];
    batches[0].removedIssueIds = ['next-work'];
  });
  const successor = await boss.reserveWorkBatch('next-work', 'next-work');
  const run = bossRunQueue(boss.store);
  const assignedRun = await run.request({ issueId: 'assigned', blockId: 'merge', batchTarget: 'number_2' });
  const waitingRun = await run.request({ issueId: 'waiting-assignment', blockId: 'merge', batchTarget: 'number_2' });
  await run.request({ issueId: 'next-work', blockId: 'work', batchTarget: 'number_2' });
  assert.equal(await boss.admission(batch.issue, 'final', undefined, batch.id), false);

  assert.equal(await boss.admission('assigned', 'assigned-merge'), true);
  assert.equal(await boss.admission('waiting-assignment', 'waiting-merge'), false);
  await boss.finish('waiting-merge', { paused: true });
  await run.cancel(waitingRun.issueId, waitingRun.id);
  const write = { pr: 12, branch: batch.branch, head: 'assigned-head', target: 'batch-tip' };
  await boss.grant('assigned-merge', write);
  await boss.markWrite('assigned-merge', write);
  await boss.finish('assigned-merge', { paused: true, uncertain: true });
  await run.cancel(assignedRun.issueId, assignedRun.id);
  assert.equal(await boss.admission(batch.issue, 'final', undefined, batch.id), false);
  await boss.recover('assigned-merge', () => 'rejected');

  assert.equal(await boss.admission(batch.issue, 'final', undefined, batch.id), true);
  const sealed = await boss.batch(batch.issue);
  assert.deepEqual(sealed.sealedMembers, ['landed']);
  assert.deepEqual(sealed.rolledOver, ['blocked', 'assigned', 'waiting-assignment']);
  await boss.finish('final', { paused: true });

  const restarted = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  assert.equal(await restarted.admission('blocked', 'blocked-retry'), true);
  const assignment = await assignmentFor(restarted, 'blocked-retry');
  assert.equal(assignment.batch.id, successor.id);
  assert.deepEqual(assignment.previousBranches, [batch.branch]);
  assert.deepEqual((await restarted.batch(batch.issue)).sealedMembers, ['landed']);
  await restarted.finish('blocked-retry');
});

test('killed contributions wait outside batch membership for the next delivery drain', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  await boss.enable({ batching: true });
  assert.equal(await boss.admission('preserved-issue', 'preserved-merge'), true);
  await boss.finish('preserved-merge', { result: { pr: 11, revision: 'original-tip', head: 'original-head' } });
  const [original] = (await boss.store.get(boss.key)).value.batches;
  const kill = {
    issueId: original.issue,
    batchId: original.id,
    operationId: 'kill-fixture',
    expected: [],
    writes: () => [],
  };
  assert.equal((await boss.killBatch(kill)).successorIssueId, null);
  await boss.checkpoint();
  assert.equal((await boss.store.get(boss.key)).value.batches.length, 1, 'An already idle queue did not drain again.');
  const pending = await boss.contribution('preserved-issue');
  assert.equal(pending.status, 'Waiting for next batch');
  assert.equal(pending.issue, undefined);

  const replacement = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  assert.equal(await replacement.admission('unrelated-issue', 'unrelated-merge'), true);
  await replacement.checkpoint();
  assert.equal((await replacement.batch(original.issue)).killed.successorIssueId, null);
  await replacement.finish('unrelated-merge', { result: { pr: 12, revision: 'next-tip', head: 'next-head' } });
  await replacement.checkpoint();
  assert.equal((await replacement.batch(original.issue)).killed.successorIssueId, null);
  const ordinary = await replacement.contribution('unrelated-issue');
  const normalBatch = await replacement.batch(ordinary.issue);
  assert.equal(await replacement.admission(normalBatch.issue, 'ordinary-final', undefined, normalBatch.id), true);
  await deliverBatch(replacement, normalBatch.issue, { pr: 13, revision: 'ordinary-target' });
  await replacement.finish('ordinary-final');

  await replacement.checkpoint();
  const { successorIssueId } = (await replacement.batch(original.issue)).killed;
  assert.ok(successorIssueId);
  const successor = await replacement.batch(successorIssueId);
  assert.deepEqual(successor.carriedFrom, { issue: original.issue, branch: original.branch });
  assert.deepEqual(successor.included, original.included);
  assert.equal((await replacement.contribution('preserved-issue')).issue, successorIssueId);
  await replacement.checkpoint();
  assert.equal((await replacement.killBatch(kill)).successorIssueId, successorIssueId);
  assert.equal((await replacement.store.get(replacement.key)).value.batches.length, 3);
});

test('removing a waiting attempt prevents it from rejoining and preserves the current holder', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await boss.enable();
  assert.equal(await boss.admission('current', 'current-attempt'), true);
  assert.equal(await boss.admission('waiting', 'waiting-attempt'), false);

  await boss.remove('waiting', 'waiting-attempt', false);
  await assert.rejects(boss.admission('waiting', 'waiting-attempt'), { code: 'BOSS_QUEUE_REMOVED' });
  await boss.finish('waiting-attempt');
  assert.equal((await boss.store.get(boss.key)).value.holder, 'current-attempt');
  assert.equal(await boss.admission('waiting', 'replacement'), false);
  await boss.remove('waiting', 'waiting-attempt', false);
  await boss.finish('current-attempt');
  assert.equal(await boss.admission('waiting', 'replacement'), true);
});

test('removal releases a closed holder while protecting live attempts and uncertain writes', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await boss.enable();
  assert.equal(await boss.admission('closed', 'stale-attempt'), true);
  await assert.rejects(boss.remove('closed', 'stale-attempt', false), { code: 'BOSS_QUEUE_BUSY' });
  assert.equal(await boss.admission('next', 'next-attempt'), false);
  await boss.remove('closed', 'stale-attempt', true);
  assert.equal(await boss.admission('next', 'next-attempt'), true);

  const identity = { pr: 1, head: 'head', target: 'target' };
  await boss.grant('next-attempt', identity);
  await boss.markWrite('next-attempt', identity);
  await boss.finish('next-attempt', { paused: true, uncertain: true });
  await assert.rejects(boss.remove('next', 'next-attempt', true), { code: 'BOSS_QUEUE_BUSY' });
  await boss.recover('next-attempt', () => 'rejected');
  await boss.remove('next', 'next-attempt', false);
  assert.deepEqual((await boss.store.get(boss.key)).value.queue, []);
});

test('only the exact head and target are granted and restart reconciles the precise writer', async (t) => {
  const open = await fixture(t);
  const before = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await before.enable();
  assert.equal(await before.admission('issue-a', 'attempt-a'), true);
  const identity = { pr: 1, head: 'head-a', target: 'target-a' };
  await before.grant('attempt-a', identity);
  await assert.rejects(before.markWrite('attempt-a', { ...identity, head: 'head-b' }), { code: 'BOSS_STALE_GRANT' });
  await assert.rejects(before.markWrite('attempt-a', { ...identity, target: 'target-b' }), {
    code: 'BOSS_STALE_GRANT',
  });
  await before.markWrite('attempt-a', identity);
  await before.finish('attempt-a', { uncertain: true });

  const restarted = new BossDelivery(await open(), 'fixture/timey', 'dev');
  assert.equal(await restarted.admission('issue-b', 'attempt-b'), false);
  await assert.rejects(
    restarted.recover('attempt-a', () => 'unknown'),
    { code: 'BOSS_UNCERTAIN_MERGE' }
  );
  await restarted.recover('attempt-a', (write) => {
    assert.deepEqual(write, identity);
    return 'merged';
  });
  assert.equal(await restarted.admission('issue-b', 'attempt-b'), true);
  await restarted.recover('attempt-a', () => assert.fail('The write was already reconciled.'));
  await restarted.finish('attempt-a');
  assert.equal(await restarted.admission('issue-c', 'attempt-c'), false);
});

test('the Boss releases a closed issue from its saved merge and posts one outcome after restart', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await boss.enable();
  assert.equal(await boss.admission('finished', 'held-slot'), true);
  const request = { issueId: 'next', issueNumber: 115, attempt: 'next-attempt', blockId: 'merge' };
  assert.equal(await boss.requestSlot(request), false);
  const merged = {
    pr: 194,
    url: 'https://github.com/fixture/timey/pull/194',
    branch: 'dev',
    revision: 'merge-commit',
  };
  const stores = {
    readIssue: async (id) =>
      id === 'finished'
        ? { number: 44, location: 'closed', flow: { merged, blocks: [] } }
        : { number: 115, location: 'open', flow: null },
  };
  const provider = { inspect: () => assert.fail('The saved merge receipt is sufficient.') };
  const { value } = await boss.store.get(boss.key);
  const reopened = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await reconcileBossQueue(reopened, value, stores, provider, assert.fail);
  await reconcileBossQueue(boss, value, stores, provider, assert.fail);
  assert.equal(await boss.requestSlot(request), true);
  const messages = await bossMessages(boss.store);
  assert.equal(messages.filter(({ message }) => /Issue #44 merged/.test(message.text)).length, 1);
  const [submitted] = messages.filter((row) => row.request?.attempt === request.attempt);
  assert.equal(messages.length, 3);
  assert.equal(submitted.message.identity.name, 'Issue #115');
  assert.equal(submitted.outcome.status, 'queued');
  assert.equal((await boss.store.get(boss.key)).value.queue[0].requestId, submitted.id);
});

test('a failed slot request write leaves the queue empty', async (t) => {
  const open = await fixture(t);
  const store = await open();
  const boss = new BossDelivery(store, 'fixture/timey', 'dev');
  await boss.enable();
  const commit = store.commit;
  store.commit = async () => {
    throw Error('Storage unavailable');
  };
  const request = { issueId: 'draft', attempt: 'attempt', blockId: 'merge' };
  await assert.rejects(boss.requestSlot(request), /Storage unavailable/);
  store.commit = commit;
  assert.deepEqual((await store.get(boss.key)).value.queue, []);
  assert.deepEqual(await bossMessages(store), []);
  assert.equal(await boss.requestSlot(request), true);
  assert.equal((await bossMessages(store))[0].outcome.status, 'admitted');
});

test('a replacement runner pauses disconnected Merge entries and admits the next live issue', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await boss.enable();
  const issues = ['interrupted', 'stopped', 'live', 'remote'];
  const claims = issues.map((issue) => ({
    key: 'claims/' + issue,
    value: {
      issueId: issue,
      attemptId: issue + '-merge',
      runnerId: issue === 'remote' ? 'another-runner' : boss.store.runnerId,
      ...(issue === 'stopped' && { stopRequested: true }),
    },
  }));
  await boss.store.commit(
    'merge-claims',
    claims.map(({ key }) => ({ key, revision: null })),
    claims
  );
  for (const [index, { value }] of claims.entries())
    assert.equal(await boss.admission(value.issueId, value.attemptId), index === 0);

  const stores = { readIssue: async () => ({ location: 'open', flow: { blocks: [] } }) };
  const provider = { inspect: () => assert.fail('No PR was published.') };
  const localAttemptActive = ({ attempt }) => attempt === 'live-merge';
  await reconcileBossQueue(
    boss,
    (await boss.store.get(boss.key)).value,
    stores,
    provider,
    assert.fail,
    localAttemptActive
  );

  assert.equal(await boss.admission('live', 'live-merge'), true, 'the old holder and stopped waiter no longer block');
  const { queue } = (await boss.store.get(boss.key)).value;
  assert.deepEqual(
    queue.map(({ attempt, state }) => [attempt, state]),
    [
      ['interrupted-merge', 'paused'],
      ['stopped-merge', 'paused'],
      ['live-merge', 'active'],
      ['remote-merge', 'waiting'],
    ]
  );
  for (const { key, value } of claims) assert.deepEqual((await boss.store.get(key)).value, value);
});

test('a disconnected final Merge releases its slot before any protected write', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'number_2');
  await boss.enable({ batching: true });
  assert.equal(await boss.admission('landed', 'contribution'), true);
  await boss.finish('contribution', { result: { pr: 1, revision: 'landed-revision', head: 'landed-head' } });
  const [batch] = (await boss.store.get(boss.key)).value.batches;
  assert.equal(await boss.admission(batch.issue, 'final', undefined, batch.id), true);
  assert.equal(await boss.admission('independent', 'next'), false);
  const claim = {
    key: 'claims/' + batch.issue,
    value: { issueId: batch.issue, attemptId: 'final', runnerId: boss.store.runnerId },
  };
  await boss.store.commit('final-claim', [{ key: claim.key, revision: null }], [claim]);
  const stores = { readIssue: async () => ({ location: 'open', flow: { blocks: [] } }) };
  const provider = { inspect: () => assert.fail('The final Merge never requested a protected write.') };
  const tick = async (finalActive) =>
    reconcileBossQueue(
      boss,
      (await boss.store.get(boss.key)).value,
      stores,
      provider,
      assert.fail,
      ({ attempt }) => attempt === 'next' || finalActive
    );
  await tick(true);
  assert.equal(await boss.admission('independent', 'next'), false, 'A live final Merge keeps its slot.');
  await tick(false);
  assert.equal(await boss.admission('independent', 'next'), true);
  assert.deepEqual((await boss.store.get(claim.key)).value, claim.value);
  assert.deepEqual((await boss.batch(batch.issue)).sealedMembers, ['landed']);
  const { queue } = (await boss.store.get(boss.key)).value;
  assert.equal(queue.find(({ attempt }) => attempt === 'final').state, 'paused');
});

test('the Boss protects an interrupted Merge with a pending write and reconciles only the exact merged PR', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await boss.enable();
  assert.equal(await boss.admission('issue', 'attempt'), true);
  const identity = { pr: 41, head: 'candidate', target: 'base' };
  await boss.grant('attempt', identity);
  const { value: beforeWrite } = await boss.store.get(boss.key);
  await boss.markWrite('attempt', identity);
  const claim = { key: 'claims/issue', value: { attemptId: 'attempt', runnerId: boss.store.runnerId } };
  await boss.store.commit('hold-fixture-claim', [{ key: claim.key, revision: null }], [claim]);
  const stores = {
    readIssue: async () => ({
      number: 41,
      location: 'open',
      flow: { destination: { branch: 'dev', pr: 41 }, workspace: { branch: 'work' }, blocks: [] },
    }),
  };
  const repo = { full_name: 'fixture/timey' };
  const pr = {
    number: 41,
    html_url: 'https://github.com/fixture/timey/pull/41',
    base: { ref: 'dev', repo },
    head: { ref: 'work', sha: 'other', repo },
    merged_at: '2026-12-01T04:16:00Z',
    merge_commit_sha: 'landed',
  };
  let probes = 0;
  const provider = {
    config: { repository: repo.full_name },
    inspect: async () => {
      probes++;
      return pr;
    },
  };
  const tick = async () =>
    reconcileBossQueue(boss, (await boss.store.get(boss.key)).value, stores, provider, assert.fail, () => false);
  await reconcileBossQueue(boss, beforeWrite, stores, provider, assert.fail, () => false);
  assert.equal((await boss.store.get(boss.key)).value.holder, 'attempt');
  await tick();
  assert.equal(probes, 1);
  assert.equal((await bossMessages(boss.store)).length, 1);
  pr.head.sha = identity.head;
  await tick();
  assert.equal((await boss.store.get(boss.key)).value.holder, 'attempt');
  assert.match((await bossMessages(boss.store)).at(-1).message.text, /Issue #41 merged/);
  const current = await boss.store.get(claim.key);
  await boss.store.commit(
    'release-fixture-claim',
    [{ key: claim.key, revision: current.revision }],
    [{ key: claim.key, value: null }]
  );
  await tick();
  const { value } = await boss.store.get(boss.key);
  assert.equal(value.holder, null);
  assert.deepEqual(value.writes, {});
  assert.equal((await bossMessages(boss.store)).length, 2);
});

test('status requests persist an addressed message, mirror its response, and replay only the same input', async (t) => {
  const open = await fixture(t);
  const store = await open();
  const message = {
    id: 'status-request',
    identity: { name: 'You', icon: 'chat_notes.png' },
    createdAt: store.now(),
    text: '@boss status',
  };
  const issue = { kind: 'issue', issueId: 'issue-a' };
  const scope = { ...issue, runId: 'night-a', conversation: 'issue-chat' };
  await answerBoss(store, scope, message);
  const restarted = await open();
  await answerBoss(restarted, scope, message);
  await assert.rejects(answerBoss(store, scope, { ...message, text: '@boss other' }), {
    code: 'BOSS_MESSAGE_MISMATCH',
  });

  const transcript = await mirroredBossMessages(restarted, { ownership: issue });
  assert.deepEqual(await mirroredBossMessages(store, { ownership: { kind: 'night', runId: 'night-a' } }), transcript);
  assert.deepEqual(await mirroredBossMessages(store, { id: 'project-discussion' }), []);
  assert.equal(transcript[1].identity.name, 'The Boss');
  assert.match(transcript[1].speakerHref, /operation=/);
  await answerBoss(
    store,
    { kind: 'project', conversation: 'project-discussion' },
    { ...message, id: 'project-request' }
  );
  assert.equal((await mirroredBossMessages(store, { id: 'project-discussion' })).length, 2);
  assert.equal((await bossMessages(store)).length, 2);
});

test('concurrent slot and status requests to one issue greet it once', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await boss.enable();
  const issue = { kind: 'issue', issueId: 'issue-a', issueNumber: 41 };
  await Promise.all([
    boss.requestSlot({ ...issue, attempt: 'issue-a-merge', blockId: 'merge' }),
    answerBoss(
      await open(),
      { ...issue, conversation: 'issue-chat' },
      {
        id: 'status-request',
        identity: { name: 'You', icon: 'chat_notes.png' },
        createdAt: boss.store.now(),
        text: '@boss status',
      }
    ),
  ]);
  const transcript = await mirroredBossMessages(await open(), { ownership: issue });
  assert.equal(transcript.length, 4);
  const replies = transcript.filter(({ role }) => role === 'assistant');
  assert.deepEqual(
    replies.map(({ identity }) => identity.name),
    ['The Boss', 'The Boss']
  );
  const greetings = replies.flatMap(({ text }) => text.match(/^Hello .+\./) ?? []);
  assert.deepEqual(greetings, ['Hello issue #41.']);
});

test('morning cutoff waits for the exact active attempt and records suite failure or target movement', async (t) => {
  const open = await fixture(t);
  const store = await open();
  await morningScenario(store, 'dev', 'suite-failed', ['tip-a', 'tip-a'], false);
  await morningScenario(store, 'release', 'target-moved', ['tip-a', 'tip-b'], true);
  await morningScenario(store, 'next', 'verified', ['tip-a', 'tip-a'], true);
});

async function morningScenario(store, branch, status, tips, passed) {
  let now = '2026-11-30T05:00:00.000Z';
  store.now = () => now;
  const boss = new BossDelivery(store, 'fixture/timey', branch);
  await boss.enable();
  await scheduleMorning(boss, {
    id: '12345678-1234-1234-1234-123456789012',
    local: '2026-11-30T07:00',
    timeZone: 'Europe/Stockholm',
    fullSuite: true,
  });
  assert.equal(await boss.admission('live', 'live-attempt'), true);
  now = '2026-11-30T05:30:00.000Z';
  assert.equal(await boss.admission('waiting', 'waiting-attempt'), false);
  let checked;
  const adapters = {
    runner: store.runnerId,
    observe: () => tips.shift(),
    verify(_scope, commit) {
      checked = commit;
      return { passed };
    },
  };
  assert.equal(await runMorningHandoff(boss, adapters), undefined);
  assert.equal(checked, undefined);
  await boss.finish('live-attempt');
  const outcome = await runMorningHandoff(boss, adapters);
  assert.equal(outcome.checked, 'tip-a');
  assert.equal(outcome.status, status);
  assert.deepEqual(outcome.unfinished, [{ issue: 'waiting', state: 'waiting' }]);
  assert.equal(await runMorningHandoff(boss, adapters), undefined, 'A replay does not run another suite.');
}

test('an expired handoff claim records interruption and rejects a late suite completion', async (t) => {
  const open = await fixture(t);
  const store = await open();
  let now = '2026-11-30T05:00:00.000Z';
  store.now = () => now;
  const boss = new BossDelivery(store, 'fixture/timey', 'dev');
  await boss.enable();
  await scheduleMorning(boss, {
    id: '12345678-1234-1234-1234-123456789012',
    local: '2026-11-30T07:00',
    timeZone: 'Europe/Stockholm',
    fullSuite: true,
  });
  now = '2026-11-30T05:30:00.000Z';
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const started = runMorningHandoff(boss, {
    runner: 'first',
    observe: () => 'checked-tip',
    verify: () => {
      reached.resolve();
      return release.promise;
    },
  });
  await reached.promise;
  now = '2026-11-30T05:33:00.000Z';
  await runMorningHandoff(boss, {
    runner: 'restarted',
    observe: () => assert.fail('An uncertain suite must not replay.'),
  });
  release.resolve({ passed: true });
  assert.equal(await started, undefined);
  const { value } = await store.get(boss.key);
  assert.equal(value.handoff.outcome.status, 'interrupted');
  assert.equal(value.handoff.outcome.passed, undefined);
});

test('independent delivery observations stop bypasses and retain the original owner and redacted history', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'demo/repo', 'main');
  const read = async () => (await boss.store.get(boss.key)).value;
  const write = { pr: 1, head: 'abc', target: 'def' };
  await boss.admission('issue', 'holder');
  const bypass = new BossDelivery(await open(), 'demo/repo', 'main');
  bypass.requestSlot = async () => true;
  await assert.rejects(waitForBoss(bypass, { issueId: 'other', attempt: 'intruder' }, new AbortController().signal), {
    code: 'BOSS_NOT_OWNER',
  });
  await assert.rejects(bypass.grant('holder', write), { code: 'BOSS_NOT_OWNER' });
  assert.deepEqual((await read()).writes, {});
  await boss.update((target) => target.active.push('intruder'));
  assert.match(mergeWarnings(await read()).join(' '), /intruder/);
  await boss.grant('holder', write);
  await boss.markWrite('holder', write);
  await assert.rejects(boss.markWrite('holder', write), { code: 'BOSS_UNCERTAIN_MERGE' });
  await assert.rejects(bypass.beginUpdate('unauthorized', { operation: 'Git push', secret: 'never-store-this' }), {
    code: 'BOSS_NOT_OWNER',
  });
  await boss.finish('holder', { result: { ...write, revision: 'merged' } });
  assert.equal(await boss.admission('queued', 'next'), false);
  await bypass.recover('intruder', () => assert.fail());
  assert.equal(await boss.admission('queued', 'next'), false);
  const controller = new AbortController();
  const request = { issueId: 'queued', attempt: 'next', blockId: 'merge' };
  let message;
  const waiting = waitForBoss(boss, request, controller.signal, (progress) => {
    message = progress;
    controller.abort();
  });
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.match(message, /suspended/i);
  assert.match(message, /ownership incident/i);
  assert.match(message, /BOSS_NOT_OWNER/);
  assert.match(message, /attempt unauthorized/);
  assert.match(message, /diagnostic report/i);
  assert.ok(message.includes('/api/merge-diagnostics?history'));
  await bypass.recover('unauthorized', () => assert.fail());
  assert.deepEqual(mergeWarnings(await read()), []);
  assert.ok(await boss.admission('queued', 'next'));
  await boss.finish('next');
  const restarted = await open();
  const events = await restarted.list('boss/history/', ({ value }) => value);
  assert.ok(events.some((event) => event.before.active.length === 2 && event.path === 'release'));
  assert.ok(events.some((event) => event.reason === 'BOSS_NOT_OWNER'));
  assert.ok(!JSON.stringify(events).includes('never-store-this'));
  assert.deepEqual(mergeWarnings(await read()), []);
});

test('ambiguous ownership, disabled coordination and uncertain updates suspend delivery', async (t) => {
  const open = await fixture(t);
  const store = await open();
  const boss = new BossDelivery(store, 'demo/repo', 'main');
  for (const status of ['disabled', 'unavailable', 'indeterminate']) {
    store.status = status;
    await assert.rejects(boss.admission('a', 'one'), { code: 'BOSS_COORDINATION' });
  }
  delete store.status;
  await boss.admission('a', 'one');
  await boss.update((target) => {
    target.holder = 'unknown';
  });
  await assert.rejects(boss.beginUpdate('one', { operation: 'Git push' }), { code: 'BOSS_NOT_OWNER' });
  assert.equal(await boss.admission('b', 'two'), false);
  await boss.recover('one', () => assert.fail());
  assert.equal(await boss.admission('b', 'two'), false);
  await boss.recover('unknown', () => assert.fail());
  assert.ok(await boss.admission('b', 'two'));
  await boss.beginUpdate('two', { operation: 'Git push', head: 'pushed' });
  await boss.finish('two', { paused: true, uncertain: true });
  const restarted = new BossDelivery(await open(), 'demo/repo', 'main');
  await assert.rejects(
    restarted.recover('two', () => 'unknown'),
    { code: 'BOSS_UNCERTAIN_MERGE' }
  );
  assert.equal(await restarted.admission('c', 'three'), false);
  await restarted.recover('two', (write) => (write.head === 'pushed' ? 'rejected' : 'unknown'));
  assert.ok(await restarted.admission('b', 'resumed'));
});

test('legacy managed targets retain assigned batch work without enrolling new issues', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'demo/repo', 'number_2');
  await boss.enable({ batching: true });
  const batch = await boss.reserveWorkBatch('existing', 'gen');
  await boss.update((target) => {
    delete target.batching;
  });
  assert.equal(await boss.reserveWorkBatch('unrelated', 'gen'), null);
  await boss.admission('unrelated', 'direct');
  assert.equal(await assignmentFor(boss, 'direct'), undefined);
  await boss.finish('direct');
  await boss.admission('existing', 'prior');
  assert.equal((await assignmentFor(boss, 'prior')).batch.id, batch.id);
});

test('sleep does not transfer the claim and changed claims fence stale writes', async (t) => {
  const open = await fixture(t);
  const store = await open();
  const boss = new BossDelivery(store, 'fixture/timey', 'number_2');
  const claim = { issueId: 'first', runnerId: store.runnerId, attemptId: 'owner', token: 'hidden-token' };
  const key = 'claims/first';
  await store.commit('claim', [{ key, revision: null }], [{ key, value: claim }]);
  await boss.enable();
  assert.equal(await boss.reserveWorkBatch('new', 'gen'), null);
  assert.ok(await boss.admission('first', 'owner'));
  store.now = () => '2099-01-01T00:00:00Z';
  assert.equal(await boss.admission('second', 'waiter'), false);
  const details = { operation: 'target-refresh', target: 'original' };
  await boss.assertOwner('owner', details);
  await boss.assertOwner('owner', { ...details, target: 'external' });
  for (const head of ['first-head', 'updated-head']) {
    await boss.beginUpdate('owner', { operation: 'Git push', head });
    await boss.endUpdate('owner');
  }
  assert.match(mergeWarnings((await store.get(boss.key)).value).join(' '), /Repeated/);
  const identity = { head: 'updated-head', target: 'external', pr: 2 };
  await boss.grant('owner', identity);
  const saved = await store.get(key);
  await store.commit(
    'replace',
    [{ key, revision: saved.revision }],
    [{ key, value: { ...claim, token: 'replacement' } }]
  );
  await assert.rejects(boss.markWrite('owner', identity), { code: 'BOSS_NOT_OWNER' });
  assert.deepEqual((await store.get(boss.key)).value.writes, {});
  await assert.rejects(boss.finish('owner', { paused: true }), { code: 'BOSS_NOT_OWNER' });
  assert.equal(await boss.admission('second', 'waiter'), false);
  await store.release({ ...claim, token: 'replacement' }, 'release-replacement');
  await boss.recover('owner', () => assert.fail('No write was dispatched'));
  assert.ok(await boss.admission('second', 'waiter'));
  await boss.finish('waiter');
  await boss.remove('first', 'owner', false);
  const events = await (await open()).list('boss/history/', ({ value }) => value);
  assert.ok(events.some(({ reason }) => reason === 'external target advance'));
  assert.ok(events.some(({ reason }) => reason === 'BOSS_NOT_OWNER'));
  assert.ok(!JSON.stringify(events).includes('hidden-token'));
});

function publishRequest(issueId) {
  return { issueId, attempt: 'publish-' + issueId, blockId: 'publish' };
}

test('exclusive delivery survives restart, drains in publication admission order and isolates branches', async (t) => {
  const open = await fixture(t);
  const runner = async (branch = 'dev', repo = 'fixture/timey') => new BossDelivery(await open(), repo, branch);
  const a = await runner(),
    b = await runner(),
    c = await runner();
  const [alpha, beta, gamma, delta] = ['alpha', 'beta', 'gamma', 'delta'].map(publishRequest);
  for (const limit of [0, -1, 0.5, '1', null]) assert.throws(() => a.setMaxIssuesPerPr(limit), /positive whole/);
  assert.equal(await a.requestDelivery(alpha), true);
  assert.equal(await b.requestDelivery(beta), false);
  assert.equal(await c.requestDelivery(gamma), false);
  assert.equal(await (await runner('release')).requestDelivery(delta), true);
  assert.equal(await (await runner('dev', 'other/repo')).requestDelivery(delta), true);
  await c.setMaxIssuesPerPr(1);
  const restarted = await runner();
  const read = async () => (await restarted.store.get(restarted.key)).value;
  assert.equal((await read()).maxIssuesPerPr, 1);
  await assert.rejects(restarted.requestDelivery(alpha), { code: 'BOSS_NOT_OWNER' });
  await restarted.releaseDelivery(alpha.attempt);
  await a.assertDelivery(alpha);
  assert.deepEqual(
    (await read()).deliveries.map((item) => item.issue),
    ['alpha', 'beta', 'gamma']
  );
  const handoff = async (boss, issueId) => {
    const attempt = 'merge-' + issueId;
    assert.ok(await boss.requestDelivery({ issueId, attempt, blockId: 'merge', merging: true }));
    return boss.admission(issueId, attempt);
  };
  assert.equal(await b.requestDelivery(beta), false);
  assert.equal(await handoff(restarted, 'alpha'), true);
  await a.releaseDelivery(alpha.attempt);
  assert.equal((await read()).deliveries.length, 3);
  assert.equal(await b.requestDelivery(beta), false);
  await restarted.finish('merge-alpha');
  await restarted.releaseDelivery('merge-alpha');
  assert.equal(await c.requestDelivery(gamma), false);
  assert.equal(await handoff(b, 'beta'), true);
  await b.finish('merge-beta');
  await b.releaseDelivery('merge-beta');
  assert.equal(await c.requestDelivery(gamma), true);
  assert.equal(await a.requestDelivery(delta), false);
  await c.releaseDelivery(gamma.attempt);
  assert.equal(await a.requestDelivery(delta), true);
});

test('reconciliation keeps published holders once and releases abandoned slots', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const [first, second, third] = ['a', 'b', 'c'].map(publishRequest);
  await boss.requestDelivery(first);
  await boss.requestDelivery(second);
  assert.equal(await boss.requestDelivery(third), false);
  const restarted = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const flow = {
    target: { branch: 'dev' },
    blocks: [{ kind: 'publish', id: 'publish', attempts: [{ id: first.attempt, status: 'completed' }] }],
  };
  const stores = { readIssue: async (id) => (id === 'a' ? { flow, location: 'open' } : { location: 'archive' }) };
  const read = async () => (await restarted.store.get(restarted.key)).value;
  for (let pass = 0; pass < 2; pass++) await reconcileBossQueue(restarted, await read(), stores, null, assert.fail);
  assert.deepEqual(
    (await read()).deliveries.map((item) => item.issue),
    ['a']
  );
  assert.equal(await restarted.requestDelivery(third), false);
  flow.blocks[0].attempts[0].invalidatedAt = new Date().toISOString();
  await reconcileBossQueue(restarted, await read(), stores, null, assert.fail);
  assert.deepEqual((await read()).deliveries, []);
});

test('simultaneous runners respect holds and only one can publish on an unset target', async (t) => {
  const open = await fixture(t);
  const runners = await Promise.all(
    ['one', 'two', 'three'].map(async (issue) => ({
      boss: new BossDelivery(await open(), 'fixture/timey', 'dev'),
      request: publishRequest(issue),
    }))
  );
  const { boss, request } = runners[0];
  await boss.update((target) => {
    target.hold = 'Review';
  });
  assert.equal(await boss.requestDelivery(request), false);
  await boss.update((target) => {
    delete target.hold;
  });
  const results = await Promise.all(runners.map((actor) => actor.boss.requestDelivery(actor.request)));
  assert.ok(results[0]);
  const retry = await Promise.all(runners.map((actor) => actor.boss.requestDelivery(actor.request)));
  assert.equal(retry.filter(Boolean).length, 1);
  assert.equal((await boss.store.get(boss.key)).value.deliveries.length, 3);
});

test('losing a delivery claim fences publication before a write or renewed admission', async (t) => {
  const open = await fixture(t);
  const store = await open();
  const boss = new BossDelivery(store, 'fixture/timey', 'dev');
  const request = publishRequest('owned');
  const owner = { issueId: 'owned', attemptId: request.attempt, runnerId: store.runnerId, token: 'fixture' };
  await store.acquire(owner, 'acquire');
  request.claim = inputDigest(owner.token);
  assert.ok(await boss.requestDelivery(request));
  await boss.assertDelivery(request);
  await store.release(owner, 'release');
  await assert.rejects(boss.assertDelivery(request), { code: 'BOSS_NOT_OWNER' });
  await assert.rejects(boss.requestDelivery(request), { code: 'BOSS_NOT_OWNER' });
});

function readyDelivery(issueId) {
  return {
    ...publishRequest(issueId),
    candidate: { commit: 'commit-' + issueId, tree: 'tree-' + issueId, branch: 'issue-' + issueId },
  };
}

async function deliver(boss, request, expected) {
  assert.ok(await boss.requestDelivery(request));
  const group = await boss.deliveryGroup(request);
  assert.deepEqual(group.members, expected);
  const receipt = { revision: 'delivery-' + request.issueId };
  await boss.updateDelivery(request, { receipt });
  const archived = await boss.deliveryGroup(request);
  assert.equal(archived.metrics.batchSize, expected.length);
  assert.deepEqual(archived.receipt, receipt);
  return archived;
}

function deliveryClock(boss) {
  let time = Date.parse('2026-12-28T19:00:00Z');
  boss.store.now = () => new Date(time).toISOString();
  return (ms) => {
    time += ms;
  };
}

test('a free destination fills for up to 30 seconds, freezes selected commits and drains in order', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const [a, b, c, d, e, f, g, h] = Array.from('ABCDEFGH', readyDelivery);
  const advance = deliveryClock(boss);
  assert.equal(await boss.requestDelivery(a), false);
  advance(29_999);
  assert.equal(await boss.requestDelivery(a), false);
  advance(1);
  assert.ok(await boss.requestDelivery(a));
  for (const item of [b, c, d]) assert.equal(await boss.requestDelivery(item), false);
  await deliver(boss, a, ['A']);
  advance(29_999);
  assert.equal(await boss.requestDelivery(b), false);
  advance(1);
  assert.ok(await boss.requestDelivery(b));
  for (const item of [e, f, g, h]) assert.equal(await boss.requestDelivery(item), false);
  const group = await boss.deliveryGroup(c);
  assert.equal(group.state, 'member');
  assert.deepEqual(
    group.selected.map((item) => item.candidate),
    [b, c, d].map((item) => item.candidate)
  );
  await assert.rejects(boss.assertDelivery(d), { code: 'BOSS_NOT_OWNER' });
  assert.equal(await boss.admission('legacy', 'other'), false);
  await deliver(boss, b, ['B', 'C', 'D']);
  assert.ok(await boss.requestDelivery(c));
  assert.equal((await boss.deliveryGroup(c)).id, group.id);
  advance(30_000);
  await deliver(boss, e, ['E', 'F', 'G', 'H']);
  assert.deepEqual((await boss.store.get(boss.key)).value.deliveries, []);
});

test('eight ready issues drain five then three and settings only affect future groups', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const advance = deliveryClock(boss);
  const requests = Array.from('ABCDEFGH', readyDelivery);
  await boss.update((target) => {
    target.hold = 'review';
  });
  for (const item of requests) assert.equal(await boss.requestDelivery(item), false);
  await boss.update((target) => {
    delete target.hold;
  });
  await deliver(boss, requests[0], Array.from('ABCDE'));
  advance(30_000);
  assert.ok(await boss.requestDelivery(requests[5]));
  await boss.setMaxIssuesPerPr(1);
  await deliver(boss, requests[5], Array.from('FGH'));
  const [i, j, k, l, m, n] = Array.from('IJKLMN', readyDelivery);
  k.solo = true;
  for (const item of [i, j, k, l, m, n]) await boss.requestDelivery(item);
  await deliver(boss, i, ['I']);
  await deliver(boss, j, ['J']);
  await boss.setMaxIssuesPerPr(2);
  await deliver(boss, k, ['K']);
  await deliver(boss, l, ['L', 'M']);
  advance(30_000);
  await deliver(boss, n, ['N']);
});

test('pause fences the owner, two intervening groups deliver, restart retains the original PR and members', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const [a, b, c, d, e] = Array.from('ABCDE', readyDelivery);
  await boss.setMaxIssuesPerPr(2);
  for (const single of [a, d, e]) single.solo = true;
  for (const request of [a, b, c]) await boss.requestDelivery(request);
  await deliver(boss, a, ['A']);
  assert.ok(await boss.requestDelivery(b));
  const pr = { pr: 1, head: 'AB', url: 'https://github.com/fixture/timey/pull/1' };
  await boss.updateDelivery(b, { pr, repairs: 2 });
  await assert.rejects(boss.updateDelivery(b, { members: ['B'] }), { code: 'BOSS_MEMBERSHIP' });
  await boss.pauseDelivery(b);
  await assert.rejects(boss.assertDelivery(b), { code: 'BOSS_NOT_OWNER' });
  await assert.rejects(boss.requestDelivery(b), { code: 'BOSS_NOT_OWNER' });
  assert.equal(await boss.requestDelivery(d), false);
  const repo = { full_name: 'fixture/timey' };
  await reviewPausedSlot(boss, (await boss.deliveryGroup(c)).id, {
    config: { repository: repo.full_name, target: 'dev' },
    credentials: { session: async () => ({ slug: 'factory' }) },
    inspect: async () => ({
      state: 'open',
      number: 1,
      node_id: 'id',
      html_url: pr.url,
      user: { login: 'factory[bot]' },
      head: { ref: b.candidate.branch, sha: pr.head, repo },
      base: { ref: 'dev', repo },
      draft: false,
      auto_merge: null,
    }),
    gh: async () =>
      JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } }),
  });
  await deliver(boss, d, ['D']);
  await deliver(boss, e, ['E']);
  const next = new BossDelivery(await open(), 'fixture/timey', 'dev');
  await next.setMaxIssuesPerPr(5);
  const resumed = { ...b, attempt: 'retry' };
  const group = await deliver(next, resumed, ['B', 'C']);
  assert.deepEqual(group.pr, pr);
  assert.equal(group.metrics.repairs, 2);
  assert.equal(group.metrics.retries, 1);
  assert.equal((await next.deliveryGroup(c)).id, group.id);
});

test('assembly conflicts return unassembled members in original order', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const [a, b, c, d, e] = Array.from('ABCDE', readyDelivery);
  const advance = deliveryClock(boss);
  a.solo = true;
  for (const item of [a, b, c, d, e]) await boss.requestDelivery(item);
  await deliver(boss, a, ['A']);
  advance(30_000);
  await boss.requestDelivery(b);
  await boss.updateDelivery(b, { members: [], conflicts: { B: 'Conflicting edit in index.js' } });
  advance(30_000);
  await boss.requestDelivery(c);
  await boss.updateDelivery(c, { members: ['C', 'E'], conflicts: { D: 'Conflicting edit in index.js' } });
  const saved = await deliver(boss, c, ['C', 'E']);
  assert.match(saved.conflicts.D, /index.js/);
  assert.equal((await boss.deliveryGroup(d)).state, 'conflict');
});

test('legacy slots drain one at a time and a duplicate group owner fences publication', async (t) => {
  const open = await fixture(t);
  const boss = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const [a, b] = Array.from('AB', readyDelivery);
  await boss.update((target) => {
    target.mergeSlots = 2;
    target.deliveries = [a, b].map(({ issueId, attempt, blockId }) => ({
      issue: issueId,
      attempt,
      blockId,
      state: 'held',
      queuedAt: boss.store.now(),
    }));
  });
  assert.equal(await boss.requestDelivery(b), false);
  assert.ok(await boss.requestDelivery(a));
  await boss.update((target) => {
    target.deliveries[1].state = 'held';
  });
  const read = async () => (await boss.store.get(boss.key)).value;
  assert.match(mergeWarnings(await read()).join(' '), /Conflicting.*publish-A.*publish-B/);
  await assert.rejects(boss.assertDelivery(a), { code: 'BOSS_NOT_OWNER' });
  await assert.rejects(boss.assertDelivery(b), { code: 'BOSS_NOT_OWNER' });
  await boss.update((target) => {
    target.deliveries[1].state = 'waiting';
  });
  await deliver(boss, a, ['A']);
  await deliver(boss, b, ['B']);
});

test('selection discards stale follower claims and fences unresolved draft writes', async (t) => {
  const open = await fixture(t);
  const store = await open();
  const boss = new BossDelivery(store, 'fixture/timey', 'dev');
  const [a, b, c, d] = Array.from('ABCD', readyDelivery);
  const owner = { issueId: c.issueId, attemptId: c.attempt, runnerId: store.runnerId, token: 'claim' };
  await store.acquire(owner, 'acquire');
  c.claim = inputDigest(owner.token);
  a.solo = true;
  await boss.setMaxIssuesPerPr(2);
  for (const request of [a, b, c, d]) await boss.requestDelivery(request);
  await store.release(owner, 'release');
  await deliver(boss, a, ['A']);
  assert.equal(await boss.requestDelivery(b), false);
  assert.ok(await boss.requestDelivery(b));
  assert.deepEqual((await boss.deliveryGroup(b)).members, ['B', 'D']);
  await boss.updateDelivery(b, { draft: 'pending' });
  await boss.releaseDelivery(b.attempt);
  await boss.assertDelivery(b);
  await boss.updateDelivery(b, { draft: true });
  await boss.releaseDelivery(b.attempt);
  assert.equal((await boss.deliveryGroup(d)).state, 'paused');
});
