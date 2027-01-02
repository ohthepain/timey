import assert from 'node:assert/strict';
import test from 'node:test';
import { bossExchange, bossMessages } from './factory-ui/boss-chat.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { activityContext, issueActivity } from './factory-ui/issue-activity.mjs';
import { decidePlayback, readPlayback } from './factory-ui/route-playback.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { fixture, until } from './run-queue-fixture.mjs';

const upstream = '20270101-upstream';
const dependent = '20270101-dependent';

async function recordMerge(flows, attempt) {
  const flow = flows.read(flows.selected(upstream));
  flow.blocks.at(-1).attempts.push(attempt);
  await flows.store.save(flow, flow.revision);
}

async function restart(t, earlier = false) {
  const executions = [];
  const { service, stores, seed, queue, open } = await fixture(t, ({ issue }) => {
    executions.push(issue.id);
    return { summary: 'Done' };
  });
  await seed(upstream, 'backlog', null, { merge: true });
  const input = await seed(dependent, 'backlog', null, { requires: upstream });
  if (earlier) {
    await seed('earlier');
    await queue.request({ issueId: 'earlier', kind: 'action' });
  }
  await stores.refresh();
  const first = open();
  await recordMerge(first, { id: 'blocked', status: 'blocked', summary: 'Merge blocked.' });
  const { revision } = first.read(first.selected(dependent));
  await first.action({ ...input, revision, action: 'start' }, { storesReady: true });
  const ticket = await queue.find(dependent);
  assert.equal(ticket.reason, 'Prerequisite failed.');
  assert.ok(ticket.playbackGeneration);
  t.diagnostic(
    JSON.stringify({
      id: ticket.id,
      generation: ticket.playbackGeneration,
      runner: ticket.runnerId,
      reason: ticket.reason,
    })
  );
  first.close();
  const flows = open();
  await recordMerge(flows, { id: 'retry', status: 'completed', result: { pr: 692, revision: 'fixture-merge' } });
  const other = createCoordination(queue.store.records, { runnerId: 'other' });
  assert.equal(await bossRunQueue(other).grant(ticket, 'foreign'), undefined);
  const grants = [];
  const grant = flows.runCapacity.grant.bind(flows.runCapacity);
  t.mock.method(flows.runCapacity, 'grant', async (...args) => {
    const slot = await grant(...args);
    if (slot) grants.push(slot.id);
    return slot;
  });
  async function counts() {
    const requests = (await bossMessages(queue.store)).filter((row) => row.scope.issueId === dependent);
    assert.equal(requests[0].message.text, 'May I start?');
    if (grants.length) assert.equal(requests[0].outcome.status, 'granted');
    const replies = requests.flatMap((row) => bossExchange(row).slice(1));
    const current = await queue.find(dependent);
    const result = {
      tickets: requests.length,
      grants: grants.length,
      replies: replies.length,
      executions: executions.length,
      reason: current?.reason,
    };
    t.diagnostic(JSON.stringify(result));
    return result;
  }
  return { service, flows, queue, ticket, other, grants, executions, counts };
}

test('Periodic Boss dispatch recovers one Start after Merge retry despite an earlier ticket read failure', async (t) => {
  const { service, flows, queue, ticket, grants, executions, counts } = await restart(t, true);
  const flow = flows.read(flows.selected(dependent));
  await assert.rejects(
    service.projectStores.saveFlow({
      issueId: dependent,
      flow,
      expectedRevision: flow.revision - 1,
      operationId: 'stale-edit',
    }),
    { code: 'STORE_CONFLICT', message: /shared flow changed/ }
  );
  const get = queue.store.get.bind(queue.store);
  let failures = 0;
  t.mock.method(queue.store, 'get', async (key) => {
    if (key === 'claims/earlier') {
      failures++;
      throw Error('Fixture cannot read earlier claim');
    }
    return get(key);
  });
  let ticks = 0;
  service.serverControl = {
    status: () => ({ phase: 'idle' }),
    allow() {},
    checkForUpdate() {
      ticks++;
    },
  };
  const stop = startBossRuntime(service, () => flows, true);
  t.after(stop);
  await until(
    () => ticks,
    (n) => n >= 2
  );
  stop();
  t.diagnostic(JSON.stringify({ ticks, failures }));
  assert.ok(failures >= 2);
  await flows.active.get(dependent)?.task;
  assert.deepEqual(await counts(), { tickets: 1, grants: 1, replies: 1, executions: 1, reason: undefined });
  assert.deepEqual(grants, [ticket.id]);
  assert.deepEqual(executions, [dependent]);
  assert.equal((await get('route-playback/' + dependent)).value.generation, ticket.playbackGeneration);
  assert.equal((await queue.find('earlier')).state, 'queued');
  assert.equal(await queue.find(dependent), undefined);
});

test('A competing claim replaces the failed wait until capacity and ownership allow the original Start', async (t) => {
  const { flows, queue, ticket, other, grants, executions, counts } = await restart(t);
  const owner = { issueId: dependent, runnerId: other.runnerId, attemptId: 'competing', token: 'fixture' };
  await other.acquire(owner, 'acquire');
  const pump = () => pumpRunCapacity(flows.runCapacity);
  await Promise.all([pump(), pump()]);
  await other.owned(owner);
  const waiting = await counts();
  assert.match(waiting.reason, /claim/i);
  const issue = flows.selected(dependent);
  const runRequests = new Map([[dependent, await queue.find(dependent)]]);
  const queues = activityContext({ runRequests }, [issue], { claims: [owner] });
  const activity = issueActivity({ issue, flow: flows.read(issue), row: {}, queues });
  assert.equal(activity.label, 'Waiting');
  assert.equal(activity.detail, waiting.reason);
  assert.equal(activity.blocker, undefined);
  assert.equal(waiting.grants, 0);
  assert.equal(waiting.replies, 0);
  assert.equal(waiting.executions, 0);
  const held = await queue.grant(await queue.request({ issueId: 'occupied' }), flows.runCapacity.session);
  await other.release(owner, 'release');
  await pump();
  assert.deepEqual(await counts(), {
    tickets: 1,
    grants: 0,
    replies: 0,
    executions: 0,
    reason: 'Waiting for Run capacity.',
  });
  await queue.transition(held);
  await Promise.all([pump(), pump()]);
  await until(
    () => executions.length,
    (n) => n === 1
  );
  await flows.active.get(dependent)?.task;
  await pump();
  assert.deepEqual(grants, [ticket.id]);
  assert.deepEqual(await counts(), { tickets: 1, grants: 1, replies: 1, executions: 1, reason: undefined });
});

for (const action of ['cancel', 'stop']) {
  test(action + ' prevents dispatch after the prerequisite Merge retry', async (t) => {
    const { service, flows, queue, ticket, counts } = await restart(t);
    if (action === 'cancel') assert.ok(await queue.cancel(dependent, ticket.id));
    else {
      const stores = service.projectStores;
      await decidePlayback(
        stores,
        flows.read(flows.selected(dependent)),
        action,
        await readPlayback(stores, dependent)
      );
    }
    await Promise.all([pumpRunCapacity(flows.runCapacity), pumpRunCapacity(flows.runCapacity)]);
    assert.equal(await queue.find(dependent), undefined);
    assert.deepEqual(await counts(), { tickets: 1, grants: 0, replies: 0, executions: 0, reason: undefined });
  });
}
