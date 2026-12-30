import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gitFixture } from './git-fixture.mjs';
import { checkReadyDelivery } from './factory-ui/flow-delivery-slot.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closeProjectStores } from './factory-ui/stores/runtime.mjs';
import { fixture, openRunFixture, until } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { bossMessages } from './factory-ui/boss-chat.mjs';

const first = {
  issueId: '20261228-567',
  revision: 10,
  work: 'cb6281d4-6472-48f4-8285-e00a85802a89',
  tip: '3239c22c7',
  time: '11:56:07',
};
const second = {
  issueId: '20261228-564',
  revision: 12,
  work: '8f665c0e-434d-4515-bd4d-a1578fbc500b',
  tip: 'd5dfbe430',
  time: '11:58:21',
};

async function interrupted(t, cases) {
  const wake = Promise.withResolvers();
  const publish = Promise.withResolvers();
  const seen = [];
  const context = await fixture(t, async ({ issue, block }) => {
    seen.push([issue.id, block.kind]);
    if (block.kind === 'work') await wake.promise;
    if (block.kind === 'publish') await publish.promise;
    if (block.kind === 'merge')
      return { status: 'blocked', result: { mergeConfirmation: true }, summary: 'Confirm merge' };
    return { summary: 'Completed ' + block.kind };
  });
  const { stores, open, seed, queue, service } = context;
  await queue.configure(null);
  for (const { issueId } of cases) await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  const flows = open();
  t.after(() => publish.resolve());
  for (const { issueId } of cases) await flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => seen.length,
    (n) => n === cases.length
  );
  const tasks = cases.map(({ issueId }) => flows.active.get(issueId).task);
  service.serverControl = {
    allow() {
      throw Object.assign(Error('Wait for Factory to restart.'), {
        code: 'FACTORY_ADMISSION_PAUSED',
        manualPause: false,
      });
    },
  };
  wake.resolve();
  await Promise.all(tasks);
  delete service.serverControl;
  for (const entry of cases) {
    const { issueId } = entry;
    const { flow } = await stores.readIssue(issueId);
    assert.equal(flow.blocks[1].attempts.at(-1).status, 'completed');
    assert.equal(flow.blocks[2].attempts.length, 0);
    assert.equal(flows.autoplay.get(issueId).mode, 'playing');
    assert.equal(await queue.find(issueId), undefined);
    assert.ok(!(await stores.coordination.get('claims/' + issueId))?.value);
    t.diagnostic(JSON.stringify({ reported: entry, simulated: 'Work confirmed after wake, no claim or ticket' }));
  }
  return { ...context, flows, seen, publish };
}

async function pump(flows) {
  await Promise.all([pumpRunCapacity(flows.runCapacity), pumpRunCapacity(flows.runCapacity)]);
}
for (const cases of [[first], [second], [first, second]]) {
  test('recover after wake ' + cases.map((x) => x.issueId).join(' + '), async (t) => {
    const { flows, queue, publish, seen } = await interrupted(t, cases);
    for (const { issueId } of cases) {
      const view = await flows.view(issueId);
      assert.equal(view.issue.activity.code, 'waiting');
      assert.deepEqual(view.issue.activity.resources, []);
      assert.equal(new Map(view.queueEntries).get(issueId), 'queued');
    }
    await pump(flows);
    for (const { issueId } of cases) assert.ok(await queue.find(issueId), 'Missing Publish ticket for ' + issueId);
    await until(
      () => seen.length,
      (n) => n === 2 * cases.length
    );
    await pump(flows);
    for (const { issueId } of cases) {
      const view = await flows.view(issueId);
      assert.equal(new Map(view.queueEntries).get(issueId), 'running');
      assert.equal(view.runRequest.state, 'granted');
      assert.equal(view.issues.find((row) => row.id === issueId).activeBlock.kind, 'publish');
    }
    publish.resolve();
    await until(
      () => flows.autoplay,
      (states) => cases.every(({ issueId }) => states.get(issueId)?.mode === 'waiting')
    );
    await pump(flows);
    for (const { issueId } of cases) {
      const view = await flows.view(issueId);
      assert.equal(view.issue.activity.code, 'approval');
      assert.equal(new Map(view.queueEntries).has(issueId), false);
      assert.deepEqual(
        seen.filter(([id]) => id === issueId).map(([, kind]) => kind),
        ['work', 'publish', 'merge']
      );
      assert.equal((await bossMessages(queue.store)).filter((m) => m.scope.issueId === issueId).length, 3);
    }
  });
}

test('the idle runtime wakes with an empty Queue and preserves a granted Publish', async (t) => {
  const { service, flows, seen, queue, publish } = await interrupted(t, [first]);
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  const stop = startBossRuntime(service, () => flows, true);
  try {
    service.wakeBossRunQueue();
    service.wakeBossRunQueue();
    await until(
      () => seen.length,
      (n) => n === 2
    );
    const ticket = await queue.find(first.issueId);
    assert.equal(ticket.state, 'granted');
    await pump(flows);
    assert.deepEqual(await queue.find(first.issueId), ticket);
  } finally {
    stop();
    publish.resolve();
    await until(
      () => flows.autoplay.get(first.issueId).mode,
      (m) => m === 'waiting'
    );
  }
});

test('a queued Publish keeps its identity until a Run slot opens', async (t) => {
  const { flows, seen, queue, publish } = await interrupted(t, [first]);
  const { issueId } = first;
  await queue.configure(1);
  const busy = await queue.grant(await queue.request({ issueId: 'busy' }), flows.runCapacity.session);
  await pump(flows);
  const ticket = await queue.find(issueId);
  assert.equal(ticket.state, 'queued');
  await pump(flows);
  const view = await flows.view(issueId);
  assert.equal(view.issue.activity.code, 'run-capacity');
  assert.equal(new Map(view.queueEntries).get(issueId), 'queued');
  assert.equal((await queue.find(issueId)).id, ticket.id);
  await queue.transition(busy);
  await pump(flows);
  await until(
    () => seen.length,
    (n) => n === 2
  );
  assert.equal((await queue.find(issueId)).id, ticket.id);
  publish.resolve();
  await until(
    () => flows.autoplay.get(issueId).mode,
    (m) => m === 'waiting'
  );
});

test('a deliberate pause and a stale claim fence continuation', async (t) => {
  const { flows, stores, queue, seen } = await interrupted(t, [first, second]);
  await flows.action({ action: 'pause', issueId: first.issueId }, { storesReady: true });
  const issueId = second.issueId;
  const key = 'claims/' + issueId;
  const owner = { issueId, runnerId: stores.runnerId, attemptId: 'interrupted', token: 'saved-token' };
  await stores.coordination.commit('stale-owner', [{ key, revision: null }], [{ key, value: owner }]);
  await pump(flows);
  assert.equal((await flows.view(first.issueId)).issue.activity.code, 'paused');
  const view = await flows.view(issueId);
  assert.match(view.autoplay.reason, /existing issue claim/);
  assert.equal(view.issue.activity.code, 'unconfirmed');
  assert.deepEqual((await stores.coordination.get(key)).value, owner);
  assert.deepEqual((await queue.read()).entries, []);
  assert.equal(seen.length, 2);
});

function delivery({ issueId, tip }, { owner, playbackGeneration }) {
  return {
    issueId,
    playbackGeneration,
    attempt: owner.attemptId,
    claim: inputDigest(owner.token),
    blockId: 'publish',
    candidate: { commit: tip, tree: 'tree-' + tip, branch: 'branch-' + issueId },
  };
}

test('two recovered Publish attempts wait for one busy Merge slot and share one PR', async (t) => {
  const { flows, service, seen, queue, publish } = await interrupted(t, [first, second]);
  await pump(flows);
  await until(
    () => seen.length,
    (n) => n === 4
  );
  const repository = 'example/demo';
  writeProjectGitSettings(service.root, { provider: 'github', repository, remote: 'origin' });
  const boss = new BossDelivery(queue.store, repository, 'dev');
  await boss.setMaxIssuesPerPr(2);
  const busy = {
    solo: true,
    issueId: 'busy',
    attempt: 'other',
    blockId: 'publish',
    candidate: { commit: 'old', tree: 'old', branch: 'old' },
  };
  assert.ok(await boss.requestDelivery(busy));
  const requests = [];
  for (const row of [first, second]) {
    const request = delivery(row, await queue.find(row.issueId));
    requests.push(request);
    assert.equal(await boss.requestDelivery(request), false);
  }
  await pump(flows);
  for (const { issueId } of requests) {
    const view = await flows.view(issueId);
    assert.equal(new Map(view.queueEntries).get(issueId), 'waiting-merge');
    assert.equal(view.issue.activity.code, 'merge-capacity');
  }
  await boss.updateDelivery(busy, { receipt: { revision: 'old' } });
  const [leader, member] = requests;
  assert.ok(await boss.requestDelivery(leader));
  assert.ok(await boss.requestDelivery(member));
  await pump(flows);
  assert.deepEqual((await boss.deliveryGroup(leader)).members, [first.issueId, second.issueId]);
  await assert.rejects(boss.assertDelivery(member), { code: 'BOSS_NOT_OWNER' });
  await boss.updateDelivery(leader, { pr: { pr: 42 } });
  await boss.updateDelivery(leader, { receipt: { revision: 'merged' } });
  const group = await boss.deliveryGroup(member);
  assert.equal(group.id, (await boss.deliveryGroup(leader)).id);
  assert.deepEqual(group.pr, { pr: 42 });
  assert.deepEqual(group.receipt, { revision: 'merged' });
  publish.resolve();
  await until(
    () => flows.autoplay,
    (states) => requests.every(({ issueId }) => states.get(issueId).mode === 'waiting')
  );
  assert.equal(seen.length, 6);
});

test('normal scheduling recovers before a delayed post-Work callback returns', async (t) => {
  const { issueId } = second;
  const finish = Promise.withResolvers();
  const callback = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const seen = [];
  const { open, seed, stores, queue } = await fixture(t, async ({ block }) => {
    seen.push(block.kind);
    if (block.kind === 'work') await finish.promise;
    if (block.kind === 'publish') return { status: 'blocked', summary: 'Check delivery.' };
    return { summary: 'Complete' };
  });
  await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  const flows = open();
  await flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => seen.length,
    (n) => n === 1
  );
  const task = flows.active.get(issueId).task;
  const sync = flows.syncGitHubAttempt.bind(flows);
  t.mock.method(
    flows,
    'syncGitHubAttempt',
    async (...args) => {
      entered.resolve();
      await callback.promise;
      await sync(...args);
    },
    { times: 1 }
  );
  finish.resolve();
  await entered.promise;
  try {
    await pump(flows);
    await until(
      () => seen.length,
      (n) => n === 2
    );
  } finally {
    callback.resolve();
  }
  await task;
  await until(
    () => flows.autoplay.get(issueId).mode,
    (m) => m === 'paused'
  );
  await pump(flows);
  assert.deepEqual(seen, ['work', 'publish']);
  assert.equal((await bossMessages(queue.store)).length, 2);
  assert.equal((await flows.view(issueId)).issue.activity.code, 'blocked');
});

test('one manual Work block never schedules Publish', async (t) => {
  const { issueId } = first;
  const seen = [];
  const { open, seed, stores, queue } = await fixture(t, async ({ block }) => {
    seen.push(block.kind);
    return { summary: 'Complete' };
  });
  await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  const flows = open();
  const { flow } = await stores.readIssue(issueId);
  await flows.action(
    { action: 'start', issueId, revision: flow.revision, blockId: flow.blocks[1].id },
    { storesReady: true }
  );
  await until(
    () => seen.length,
    (n) => n === 1
  );
  await flows.active.get(issueId)?.task;
  await pump(flows);
  assert.deepEqual(seen, ['work']);
  assert.equal(await queue.find(issueId), undefined);
  assert.equal((await flows.view(issueId)).issue.activity.code, 'implemented');
});

test('a changed, uncertain Work result cannot be replayed', async (t) => {
  const { issueId } = first;
  const { flows, stores, seen, queue } = await interrupted(t, [first]);
  const { flow } = await stores.readIssue(issueId);
  flow.blocks[1].attempts.at(-1).status = 'uncertain';
  await flows.store.save(flow, flow.revision);
  await pump(flows);
  assert.equal(await queue.find(issueId), undefined);
  assert.equal(seen.length, 1);
  const view = await flows.view(issueId);
  assert.match(view.autoplay.reason, /Work changed/);
  assert.equal(view.issue.activity.code, 'unconfirmed');
});

test('automatic Work persists its exact candidate while Publish waits for Run capacity', async (t) => {
  const { root, git } = gitFixture(t, 'ready-work-');
  git('checkout', '-b', 'feature-work');
  git('commit', '--allow-empty', '-m', 'Work');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const issueId = 'ready-work';
  const seen = [];
  const { open, seed, stores, queue, service } = await fixture(t, async ({ block }) => {
    seen.push(block.kind);
    await queue.configure(1);
    return {
      summary: 'Done',
      result: { head, tree, uncommitted: false },
      workspace: { checkout: root, branch: 'feature-work', base: head },
    };
  });
  const config = { provider: 'github', repository: 'fixture/demo', remote: 'origin', target: 'dev' };
  writeProjectGitSettings(service.root, config);
  await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  await queue.configure(2);
  const busy = await queue.grant(await queue.request({ issueId: 'busy-run', kind: 'action' }), 'busy');
  const flows = open();
  flows.deliveryOptions.provider = { config, findIssueBranchPR: async () => null };
  await flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => queue.find(issueId),
    (row) => row?.state === 'queued' && seen.length === 1
  );
  const ticket = await queue.find(issueId);
  const { flow } = await stores.readIssue(issueId);
  const [work] = flow.blocks[1].attempts;
  assert.equal(work.status, 'completed');
  assert.equal(ticket.delivery?.candidate.workAttempt, work.id);
  assert.equal(ticket.delivery.candidate.commit, head);
  assert.equal(ticket.delivery.candidate.tree, tree);
  assert.deepEqual(flow.blocks[2].attempts, []);
  await checkReadyDelivery(service, ticket);
  await flows.action({ action: 'pause', issueId }, { storesReady: true });
  assert.equal(await queue.find(issueId), undefined);
  await queue.transition(busy);
  await pump(flows);
  assert.deepEqual(seen, ['work']);
});

function crash(root, phase, cases) {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./work-handoff-crash.mjs', import.meta.url)), root, phase, JSON.stringify(cases)],
    { encoding: 'utf8', timeout: 20000 }
  );
  assert.equal(child.signal, 'SIGKILL', phase + ' crash point missed. ' + child.stderr);
}

async function recoverCrash(t, cases, phase) {
  const { service, seed, queue } = await fixture(t);
  await queue.configure(null);
  for (const { issueId } of cases) await seed(issueId, 'backlog', null, { delivery: true });
  await closeProjectStores(service);
  crash(service.root, phase === 'recovery' ? 'confirmed' : phase, cases);
  if (phase === 'recovery') crash(service.root, phase, cases);
  const seen = [];
  const context = await openRunFixture(t, service.root, async ({ issue, block }) => {
    seen.push([issue.id, block.kind]);
    return { status: 'blocked', summary: 'Review delivery' };
  });
  const flows = context.open();
  const saved = new Map();
  for (const { issueId, tip } of cases) {
    const { flow } = await context.stores.readIssue(issueId);
    const [work] = flow.blocks[1].attempts;
    assert.equal(work.status, 'completed');
    assert.equal(work.result.head, tip);
    assert.equal(work.result.tree, 'tree-' + tip);
    saved.set(issueId, work);
    const ticket = await context.queue.find(issueId);
    assert.equal(ticket?.state, ['queued', 'recovery'].includes(phase) ? 'queued' : undefined);
    await flows.view(issueId);
  }
  assert.deepEqual(seen, []);
  await pump(flows);
  await pump(flows);
  for (const { issueId } of cases) {
    await until(
      () => context.queue.find(issueId),
      (ticket) => !ticket
    );
    await flows.active.get(issueId)?.task;
    const { flow } = await context.stores.readIssue(issueId);
    assert.deepEqual(flow.blocks[1].attempts, [saved.get(issueId)]);
    assert.equal(flow.blocks[2].attempts.length, 1, 'Expected one Publish for ' + issueId);
  }
  assert.deepEqual(seen.sort(), cases.map(({ issueId }) => [issueId, 'publish']).sort());
}
for (const cases of [[first], [second], [first, second]]) {
  for (const phase of ['confirmed', 'pending', 'queued']) {
    test('crash ' + phase + ' ' + cases.map((row) => row.issueId).join(' + '), (t) => recoverCrash(t, cases, phase));
  }
}
test('crash during recovery after enqueue', (t) => recoverCrash(t, [first], 'recovery'));
