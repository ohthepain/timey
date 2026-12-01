import { scheduleMorning, runMorningHandoff } from './factory-ui/boss-handoff.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { answerBoss, bossMessages, mirroredBossMessages } from './factory-ui/boss-chat.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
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

test('activation drains a live merge and serializes two Night Runs and a standalone issue by target', async (t) => {
  const open = await fixture(t);
  const first = new BossDelivery(await open(), 'fixture/timey', 'dev');
  const second = new BossDelivery(await open(), 'Fixture/Timey', 'dev');
  const independent = new BossDelivery(await open(), 'fixture/timey', 'release');
  assert.equal(await first.admission('prior-issue', 'prior'), true);
  await second.enable();
  await independent.enable();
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
  assert.match(transcript[1].text, /operation=/);
  await answerBoss(
    store,
    { kind: 'project', conversation: 'project-discussion' },
    { ...message, id: 'project-request' }
  );
  assert.equal((await mirroredBossMessages(store, { id: 'project-discussion' })).length, 2);
  assert.equal((await bossMessages(store)).length, 2);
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
