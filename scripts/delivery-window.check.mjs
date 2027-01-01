import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { raceSelection, assertWinner } from './delivery-race-fixture.mjs';
import { beforePublish, deliveryExplanation } from './factory-ui/delivery-explanation.mjs';
import { scheduleMorning } from './factory-ui/boss-handoff.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

async function fixture(t, branch = 'dev') {
  const evidence = join(process.cwd(), '.issues/evidence');
  await mkdir(evidence, { recursive: true });
  const root = await mkdtemp(join(evidence, 'fill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let elapsed = 0;
  const now = () => new Date(Date.UTC(2026, 11, 28) + elapsed).toISOString();
  async function restart() {
    const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'fill' });
    return new BossDelivery(createCoordination(recordStore(records, null), { now }), 'example/project', branch);
  }
  return { boss: await restart(), restart, at: (ms) => (elapsed = ms), now };
}

function publish(issueId) {
  return {
    issueId,
    attempt: issueId,
    blockId: 'publish',
    candidate: { branch: issueId, commit: issueId, tree: issueId },
  };
}

async function releaseAfterCutoff(t, branch) {
  const { boss, at, now } = await fixture(t, branch);
  await boss.enable({ batching: branch === 'number_2' });
  await scheduleMorning(boss, {
    id: '12345678-1234-1234-1234-123456789012',
    local: '2026-12-28T00:01',
    timeZone: 'UTC',
    fullSuite: false,
  });
  const holder = { ...publish('A'), solo: true };
  const waiting = publish('B');
  assert.ok(await boss.requestDelivery(holder));
  assert.equal(await boss.requestDelivery(waiting), false);
  const deadline = async () => (await boss.store.get(boss.key)).value.fillDeadline;
  assert.equal(await deadline(), undefined);
  at(61000);
  await boss.updateDelivery(holder, { receipt: { revision: 'done' } });
  return { boss, waiting, at, now, deadline: await deadline() };
}

test('a batch target starts a 30-second fill window when the slot opens after cutoff', async (t) => {
  const { boss, waiting, at, now, deadline } = await releaseAfterCutoff(t, 'number_2');
  assert.equal(deadline, Date.parse(now()) + 30000);
  at(90999);
  assert.deepEqual(await boss.pollDelivery(waiting), { admitted: false, retryMs: 1 });
  at(91000);
  assert.ok(await boss.requestDelivery(waiting));
  const group = await boss.deliveryGroup(waiting);
  assert.deepEqual(group.members, ['B']);
  assert.equal(group.admittedAt, now());
});

test('ordinary targets release the slot without starting a fill window after cutoff', async (t) => {
  const { boss, waiting, deadline } = await releaseAfterCutoff(t, 'dev');
  assert.equal(deadline, undefined);
  await assert.rejects(boss.requestDelivery(waiting), { code: 'BOSS_CUTOFF' });
});

test('arrival, leader exit, retry, restart and polls preserve the first deadline', async (t) => {
  const { boss, restart, at, now } = await fixture(t);
  const [a, b, c] = Array.from('ABC', publish);
  assert.equal(await boss.requestDelivery(a), false);
  at(4100);
  assert.equal(await boss.requestDelivery(b), false);
  at(9000);
  await boss.releaseDelivery(a.attempt);
  at(13000);
  const next = await restart();
  b.attempt = 'retry';
  assert.equal(await next.requestDelivery(b), false);
  at(20000);
  assert.equal(await next.requestDelivery(c), false);
  at(29999);
  assert.deepEqual(await next.pollDelivery(b), { admitted: false, retryMs: 1 });
  at(30000);
  assert.ok(await next.requestDelivery(b));
  const group = await next.deliveryGroup(b);
  assert.deepEqual(group.members, ['B', 'C']);
  assert.equal(group.admittedAt, now());
});

const blocked = { issue: 'X', phase: 'Selection', reason: 'Waiting for a dependency' };

async function verifySelection(boss, restart, leader, expected) {
  const group = await boss.deliveryGroup(leader);
  assert.deepEqual(deliveryExplanation(group).omissions, expected);
  boss.observeCandidates = () => [{ issue: 'X', reason: 'paused' }];
  assert.ok(await boss.requestDelivery({ ...leader, title: 'poll' }));
  for (const runner of [boss, await restart()]) {
    const saved = await runner.deliveryGroup(leader);
    assert.equal(saved.id, group.id);
    assert.deepEqual(deliveryExplanation(saved).omissions, expected);
  }
}

test('a resumed holder captures completed candidates when its first group forms', async (t) => {
  const { boss, restart } = await fixture(t);
  const a = publish('A');
  assert.ok(await boss.requestDelivery({ ...a, candidate: undefined }));
  assert.equal(await boss.deliveryGroup(a), undefined);
  boss.observeCandidates = () => [{ issue: 'X', reason: 'dependency' }];
  assert.ok(await boss.requestDelivery(a));
  await verifySelection(boss, restart, a, [blocked]);
});

for (const arrival of [29999, 30000]) {
  test(`arrival at ${arrival} ms joins the group through the fill deadline`, async (t) => {
    const { boss, at, restart } = await fixture(t);
    const [a, b] = Array.from('AB', publish);
    await boss.requestDelivery(a);
    boss.observeCandidates = () => [{ issue: 'X', reason: 'dependency' }];
    at(arrival);
    assert.equal(await boss.requestDelivery(b), arrival === 30000);
    if (arrival === 30000) await verifySelection(boss, restart, a, [blocked]);
    at(30000);
    assert.ok(await boss.requestDelivery(a));
    const record = deliveryExplanation(await boss.deliveryGroup(a));
    assert.deepEqual(record.members, ['A', 'B']);
    assert.deepEqual(record.omissions, [blocked]);
  });
}

test('a candidate queued at the deadline behind a solo issue still reports the queue barrier', async (t) => {
  const { boss, at } = await fixture(t);
  const [a, b, c] = Array.from('ABC', publish);
  await boss.requestDelivery(a);
  await boss.requestDelivery({ ...b, solo: true });
  at(30000);
  assert.equal(await boss.requestDelivery(c), false);
  const record = deliveryExplanation(await boss.deliveryGroup(a));
  assert.deepEqual(record.members, ['A']);
  assert.deepEqual(record.omissions, [
    { issue: 'B', phase: 'Selection', reason: 'Solo required' },
    { issue: 'C', phase: 'Selection', reason: 'Queue order behind an earlier barrier' },
  ]);
});

test('empty queue cancels the wait and a post-expiry arrival misses the singleton even before a poll', async (t) => {
  const { boss, at, restart } = await fixture(t);
  const [a, b, c] = Array.from('ABC', publish);
  await boss.requestDelivery(a);
  at(19000);
  await boss.releaseDelivery(a.attempt);
  at(20000);
  await boss.requestDelivery(b);
  at(49999);
  assert.equal(await boss.requestDelivery(b), false);
  boss.observeCandidates = () => [{ issue: 'X', reason: 'dependency' }];
  at(50001);
  assert.equal(await boss.requestDelivery(c), false);
  const group = await boss.deliveryGroup(b);
  assert.deepEqual(group.members, ['B']);
  await verifySelection(boss, restart, b, [
    { issue: 'C', phase: 'Selection', reason: 'Arrived after the fill deadline' },
    blocked,
  ]);
  assert.equal(group.selection.fillDeadline, Date.parse('2026-12-28T00:00:50Z'));
  assert.equal(await boss.deliveryGroup(c), undefined);
  await boss.updateDelivery(b, { receipt: { revision: 'done' } });
  at(80001);
  assert.ok(await boss.requestDelivery(c));
});

test('two runners filling the last place freeze one group under its oldest owner', async (t) => {
  const { boss, at, restart, now } = await fixture(t);
  const other = await restart();
  await boss.setMaxIssuesPerPr(2);
  const [a, b, c] = Array.from('ABC', publish);
  assert.equal(await boss.requestDelivery(a), false);
  at(4000);
  const results = await Promise.all([boss.requestDelivery(b), other.requestDelivery(c)]);
  assert.equal(results.filter(Boolean).length, 1);
  const group = await boss.deliveryGroup(a);
  assert.equal(group.admittedAt, now());
  assert.deepEqual(group.members, ['A', results[0] ? 'B' : 'C']);
  await boss.assertDelivery(a);
  for (const request of [b, c]) await assert.rejects(other.assertDelivery(request), { code: 'BOSS_NOT_OWNER' });
});

const arrivals = [
  ['564', 0],
  ['578', 4000],
  ['580', 9000],
  ['579', 14000],
];

async function replay(t, immediate, excluded, conflict) {
  const { boss, at } = await fixture(t);
  const eligible = arrivals.filter(([id]) => id !== excluded).map(([id, ms]) => ({ request: publish(id), ms }));
  const first = eligible[0].request;
  if (immediate) first.solo = true;
  for (const { request, ms } of eligible) {
    at(ms);
    await boss.requestDelivery(request);
  }
  const groups = [];
  const firstDelayMs = async () => Date.parse((await boss.deliveryGroup(first)).admittedAt) - Date.UTC(2026, 11, 28);
  if (immediate) {
    groups.push((await boss.deliveryGroup(first)).members);
    at(60000);
    await boss.updateDelivery(first, { receipt: { revision: 'first' } });
    await boss.setMaxIssuesPerPr(eligible.length - 1);
  } else at(30000);
  const leader = eligible[Number(immediate)].request;
  assert.ok(await boss.requestDelivery(leader));
  const group = await boss.deliveryGroup(leader);
  const members = group.members.filter((id) => id !== conflict);
  if (conflict) await boss.updateDelivery(leader, { members, conflicts: { [conflict]: 'fixture conflict' } });
  groups.push((await boss.deliveryGroup(leader)).members);
  assert.equal(await firstDelayMs(), immediate ? 0 : 30000);
  return groups;
}

test('December 28 replay compares immediate and default admission under explicit assembly assumptions', async (t) => {
  for (const [excluded, conflict, joined] of [
    [null, null, ['578', '580', '579']],
    ['580', null, ['578', '579']],
    [null, '579', ['578', '580']],
  ]) {
    const immediate = await replay(t, true, excluded, conflict);
    const fill = await replay(t, false, excluded, conflict);
    assert.deepEqual(immediate, [['564'], joined]);
    assert.deepEqual(fill, [['564', ...joined]]);
    t.diagnostic(JSON.stringify({ arrivals, excluded, conflict, immediate, fill }));
  }
});

test('a last-second arrival retains its place while stale claims are discarded', async (t) => {
  const { boss, at } = await fixture(t);
  const [a, b, c] = Array.from('ABC', publish);
  const owner = { runnerId: boss.store.runnerId, issueId: a.issueId, attemptId: a.attempt, token: 'fixture' };
  await boss.store.acquire(owner, 'claim');
  await boss.requestDelivery({ ...a, claim: inputDigest(owner.token) });
  at(9000);
  await boss.requestDelivery(b);
  await boss.store.release(owner, 'stop');
  at(29999);
  assert.equal(await boss.requestDelivery(c), false);
  at(30000);
  assert.ok(await boss.requestDelivery(b));
  assert.deepEqual((await boss.deliveryGroup(b)).members, ['B', 'C']);
});

for (const scenario of ['unchanged', 'changed', 'leader wins', 'last place', 'late singleton']) {
  test('selection conflict preserves the winning observation - ' + scenario, async (t) => {
    const { boss, at, restart } = await fixture(t);
    const peer = await restart();
    const [a, b, c] = Array.from('ABC', publish);
    const last = scenario === 'last place';
    const late = scenario === 'late singleton';
    if (last) await boss.setMaxIssuesPerPr(2);
    assert.equal(await boss.requestDelivery(a), false);
    if (!last && !late) assert.equal(await peer.requestDelivery(b), false);
    at(last ? 4000 : late ? 30001 : 30000);
    const leader = [boss, scenario === 'changed' ? { ...a, title: 'edited' } : a];
    const pair = scenario === 'leader wins' ? [[peer, b], leader] : [last ? [boss, c] : leader, [peer, b]];
    const members = late ? ['A'] : ['A', 'B'];
    const id = await raceSelection(t, ...pair, members, () => at(40000));
    for (const title of ['poll', 'again']) {
      assert.ok(await boss.requestDelivery({ ...a, title }));
      assertWinner(await boss.deliveryGroup(a), id, members);
    }
    const group = await boss.deliveryGroup(a);
    if (late) assert.equal(deliveryExplanation(group).omissions[0].reason, 'Arrived after the fill deadline');
    await boss.updateDelivery(a, { pr: { pr: 1 }, beforePublish: await beforePublish(boss, group) });
    assertWinner(await (await restart()).deliveryGroup(a), id, members);
  });
}

for (const mode of ['failed', 'historical']) {
  test(mode + ' selection coverage stays unknown through polling and Publish', async (t) => {
    const { boss, at, restart } = await fixture(t);
    const a = publish('A');
    boss.observeCandidates = () => {
      throw Error('unavailable');
    };
    await boss.requestDelivery(a);
    at(30000);
    await boss.requestDelivery(a);
    if (mode === 'historical')
      await boss.update((target) => {
        delete Object.values(target.deliveryGroups)[0].selection.observed;
      });
    boss.observeCandidates = () => [{ issue: 'X', reason: 'paused' }];
    await boss.requestDelivery({ ...a, title: 'poll' });
    const group = await boss.deliveryGroup(a);
    await boss.updateDelivery(a, { pr: { pr: 1 }, beforePublish: await beforePublish(boss, group) });
    const record = deliveryExplanation(await (await restart()).deliveryGroup(a));
    assert.match(record.summary, /Completed candidate coverage unknown/);
    assert.deepEqual(record.omissions, [
      { issue: 'X', phase: 'After selection', reason: 'First visible before Publish, earlier eligibility unknown' },
    ]);
  });
}
