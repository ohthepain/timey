import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { observeDeliveryProgress } from './factory-ui/delivery-progress.mjs';
import { readinessStep, verificationStep, deliveryWait } from './factory-ui/delivery-signals.mjs';
import { mergeDiagnostics } from './factory-ui/merge-diagnostics.mjs';
import { readinessPoll } from './factory-ui/flow-merge-wait.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { ensureProjectCoordination } from './factory-ui/stores/runtime.mjs';

async function fixture(t) {
  const {
    queue: { root },
  } = deliveryFixture(t);
  let time = Date.parse('2026-12-28T19:00:00Z');
  const now = () => new Date(time).toISOString();
  async function runner(runnerId) {
    const service = new FactoryUI(root);
    t.after(() => service.close());
    const local = await ensureProjectCoordination(service);
    const store = runnerId ? createCoordination(local.records, { runnerId }) : local;
    store.now = now;
    return { service, boss: (branch) => new BossDelivery(store, 'example/demo', branch) };
  }
  const primary = await runner();
  const diagnostics = (params = '') => mergeDiagnostics(primary.service, new URLSearchParams(params));
  return {
    ...primary,
    runner,
    now,
    advance: (minutes) => {
      time += minutes * 60000;
    },
    diagnostics,
  };
}

function request(issueId) {
  return {
    issueId,
    attempt: issueId + '-attempt',
    blockId: 'merge',
    solo: true,
    candidate: { branch: issueId, commit: issueId, tree: issueId },
  };
}

async function start(boss, pr) {
  const leader = request('leader-' + pr);
  const { issueId, attempt } = leader;
  const owner = { issueId, attemptId: attempt, runnerId: boss.store.runnerId, token: randomUUID() };
  await boss.store.acquire(owner, randomUUID());
  leader.claim = inputDigest(owner.token);
  assert.ok(await boss.requestDelivery(leader));
  await boss.updateDelivery(leader, { pr: { pr } });
  assert.ok(await boss.requestSlot(leader));
  const group = await boss.deliveryGroup(leader);
  const update = async (patch) => {
    await boss.updateDelivery(leader, patch);
    Object.assign(group, patch);
  };
  return {
    leader,
    owner,
    interval: readinessPoll(60000),
    shared: { group, update },
    candidate: { head: 'head', target: 'target' },
    read: () => boss.deliveryGroup(leader),
  };
}

async function poll(boss, state) {
  const claim = await boss.store.owned(state.owner);
  const interval = state.interval({ message: 'Checks passed. Waiting for GitHub to clear the merge block.' });
  await boss.store.commit(
    randomUUID(),
    [{ key: claim.key, revision: claim.revision }],
    [
      {
        key: claim.key,
        value: {
          ...claim.value,
          heartbeat: boss.store.now(),
          nextRetryAt: new Date(Date.parse(boss.store.now()) + interval).toISOString(),
        },
      },
    ]
  );
  await readinessStep(state, [
    { name: 'Verify', status: 'COMPLETED', conclusion: 'SUCCESS', updatedAt: boss.store.now() },
  ]);
  assert.ok(await boss.requestSlot(state.leader));
}

async function ownership(boss) {
  const {
    value: { owner, holder, active, writes, deliveries },
  } = await boss.store.get(boss.key);
  return { owner, holder, active, writes, deliveries };
}

test('green polls with ownership and retries survive concurrent observers and restart, then recover once', async (t) => {
  const f = await fixture(t);
  const a = f.boss('dev'),
    b = f.boss('main');
  const first = await start(a, 611),
    second = await start(b, 612);
  await poll(a, first);
  const started = f.now();
  await a.requestDelivery(request('alpha'));
  for (let i = 1; i <= 6; i++) {
    const {
      value: { nextRetryAt },
    } = await a.store.owned(first.owner);
    f.advance((Date.parse(nextRetryAt) - Date.parse(f.now())) / 60000);
    if (i === 3) await a.requestDelivery(request('beta'));
    await poll(a, first);
    await verificationStep(second.shared, 'head', 'suite-' + i);
    await observeDeliveryProgress(b);
    if (i < 5) await observeDeliveryProgress(a);
  }
  const before = await ownership(a);
  assert.equal(before.owner.attempt, first.leader.attempt);
  const { value: claim } = await a.store.owned(first.owner);
  assert.ok(claim.nextRetryAt > f.now());
  assert.equal(claim.heartbeat, f.now());
  const historyBefore = await a.store.list('boss/history/', (row) => row.key);
  const peer = await f.runner(randomUUID());
  const observer = peer.boss('dev');
  assert.notEqual(observer.store.runnerId, a.store.runnerId);
  await Promise.all([a, observer].map(observeDeliveryProgress));
  peer.service.close();
  const restarted = (await f.runner(observer.store.runnerId)).boss('dev');
  await observeDeliveryProgress(restarted);
  assert.deepEqual(await ownership(a), before);
  assert.deepEqual(await a.store.list('boss/history/', (row) => row.key), historyBefore);
  assert.deepEqual((await a.store.owned(first.owner)).value, claim);
  const { measurement } = await restarted.deliveryGroup(first.leader);
  assert.equal(measurement.lastChange, started);
  assert.equal(measurement.open.startedAt, started);
  assert.deepEqual(
    measurement.open.waiting.map((row) => [row.issue, row.ageMs]),
    [
      ['alpha', 360000],
      ['beta', 180000],
    ]
  );
  const { attention, warnings } = await f.diagnostics();
  assert.deepEqual(warnings, []);
  assert.equal(attention.length, 1);
  assert.match(
    attention[0],
    /dev · PR #611 · Merge stalled for 6m.*Members leader-611 · 2 waiting · alpha \(6m\) · beta \(3m\)/
  );
  assert.equal((await second.read()).measurement.lastChange, f.now());
  f.advance(1);
  first.candidate.target = 'advanced';
  await poll(a, first);
  assert.deepEqual((await f.diagnostics()).attention, []);
  const { incidents } = (await first.read()).measurement;
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].durationMs, 420000);
  assert.equal(incidents[0].recoveredAt, f.now());
  await first.shared.update({ receipt: { pr: 611, revision: 'landed' } });
  const { deliveries } = await f.diagnostics('deliveries');
  assert.match(deliveries.find((row) => row.pr === 611).progress[0], /Merge stalled for 7m · Recovered/);
  t.diagnostic(
    JSON.stringify({
      attention,
      incidents,
      heartbeat: claim.heartbeat,
      nextRetryAt: claim.nextRetryAt,
      owner: before.owner.attempt,
      writes: before.writes,
    })
  );
});

test('unchanged CI stalls while a longer suite advances and explicit waits remain explained', async (t) => {
  const f = await fixture(t);
  const a = f.boss('dev'),
    b = f.boss('main');
  const first = await start(a, 21),
    second = await start(b, 22);
  const pending = () => readinessStep(first, [{ name: 'CI', status: 'IN_PROGRESS' }], { code: 'STRATEGY_PENDING' });
  await pending();
  for (let i = 0; i < 5; i++) {
    await verificationStep(second.shared, 'head', 'part-' + i);
    f.advance(5);
    await pending();
    await observeDeliveryProgress(a);
    await observeDeliveryProgress(b);
    assert.equal((await f.diagnostics()).attention.length, i < 2 ? 0 : 1);
  }
  assert.match((await f.diagnostics()).attention[0], /CI stalled for 25m/);
  await poll(a, first);
  await b.releaseDelivery(second.leader.attempt);
  for (const [wait, reason] of [
    ['review', 'Waiting for review'],
    ['unavailable', 'Evidence unavailable'],
    ['cooldown', 'Scheduled cooldown'],
  ]) {
    const until = new Date(Date.parse(f.now()) + 25 * 60000).toISOString();
    await deliveryWait(first.shared, wait, wait === 'cooldown' ? until : undefined);
    f.advance(20);
    await observeDeliveryProgress(a);
    await observeDeliveryProgress(b);
    assert.deepEqual((await f.diagnostics()).attention, []);
    assert.equal((await first.read()).measurement.reason, reason);
    assert.equal((await second.read()).measurement.reason, 'Delivery paused');
  }
  f.advance(10);
  await observeDeliveryProgress(a);
  assert.match((await f.diagnostics()).attention[0], /Merge stalled for 5m/);
});

test('Publish and repair use separate thresholds and preserve the selected members', async (t) => {
  const f = await fixture(t);
  const boss = f.boss('dev');
  const lead = { ...request('lead'), solo: false },
    member = { ...request('member'), solo: false };
  await boss.setMaxIssuesPerPr(2);
  assert.equal(await boss.requestDelivery(lead), false);
  await boss.requestDelivery(member);
  assert.ok(await boss.requestDelivery(lead));
  f.advance(5);
  await observeDeliveryProgress(boss);
  assert.match((await f.diagnostics()).attention[0], /Before PR · Publish stalled for 5m.*Members lead, member/);
  await boss.updateDelivery(lead, { pr: { pr: 310 }, progress: { phase: 'Repair', marker: 'tree' } });
  f.advance(14);
  await observeDeliveryProgress(boss);
  assert.deepEqual((await f.diagnostics()).attention, []);
  await boss.updateDelivery(lead, { progress: { phase: 'Repair', marker: 'tree' }, repairs: 2 });
  f.advance(1);
  await observeDeliveryProgress(boss);
  assert.match((await f.diagnostics()).attention[0], /PR #310 · Repair stalled for 15m/);
});

for (const restart of [false, true]) {
  test(`Merge reuses a paused incident after five active minutes ${restart ? 'with' : 'without'} observer restart`, async (t) => {
    const f = await fixture(t);
    const boss = f.boss('dev');
    const state = await start(boss, 613);
    const id = randomUUID();
    let peer = await f.runner(id);
    async function attention() {
      await observeDeliveryProgress(peer.boss('dev'));
      return (await f.diagnostics()).attention;
    }

    await poll(boss, state);
    f.advance(5);
    assert.equal((await attention()).length, 1);
    const { open } = (await state.read()).measurement;
    await deliveryWait(state.shared, 'review');
    f.advance(10);
    assert.deepEqual(await attention(), []);

    await poll(boss, state);
    if (restart) {
      peer.service.close();
      peer = await f.runner(id);
    }
    assert.deepEqual(await attention(), []);
    f.advance(299 / 60);
    assert.deepEqual(await attention(), []);
    f.advance(1 / 60);
    const warnings = await attention();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /PR #613 · Merge stalled/);
    assert.deepEqual(await attention(), warnings);
    assert.deepEqual((await state.read()).measurement.open, open);

    state.candidate.target = 'advanced';
    await poll(boss, state);
    assert.deepEqual(await attention(), []);
    assert.deepEqual((await state.read()).measurement.incidents, [
      { ...open, recoveredAt: f.now(), durationMs: 20 * 60000 },
    ]);
  });
}
