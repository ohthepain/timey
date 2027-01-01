import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { userBlocks } from './factory-ui/block-catalog.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { savedRoutes } from './factory-ui/route-handoff.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, until } from './run-queue-fixture.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';

const issueId = '20261229-route';
async function interrupt(t, kind, autoClose = false) {
  const seen = [];
  const ready = Promise.withResolvers();
  const run = async ({ block }) => {
    seen.push(block.definition ?? block.kind);
    if (seen.length > 1) return { status: 'blocked', summary: 'Review this result' };
    await ready.promise;
    return {
      summary: 'Complete',
      result: kind === 'merge' ? { mergeOrigin: 'factory-confirmed', revision: 'merged' } : {},
    };
  };
  const context = await fixture(t, run);
  await context.seed(issueId);
  await context.stores.refresh();
  const flows = context.open();
  const flow = flows.read(flows.selected(issueId));
  flow.blocks.length = 1;
  flow.autoClose = autoClose;
  if (kind === 'request') {
    flow.blocks[0].data.fields = null;
    flows.clarify = async () => {
      seen.push('request');
      await ready.promise;
      return { summary: 'Clarified', artifacts: { values: { type: 'bug', goal: 'Exercise the rebuilt route' } } };
    };
  } else {
    if (kind === 'project-verify') {
      const folder = join(context.service.root, userBlocks);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'project-verify.md'), '# Verify\n\nRun the configured project checks.\n');
    }
    const source = makeBlock(kind, [flow.blocks[0].id], false, flows.catalog.read().entries);
    const target = kind === 'publish' ? 'merge' : ['merge', 'advice'].includes(kind) ? 'close' : 'work';
    flow.blocks.push(source, makeBlock(target, [source.id]));
  }
  await flows.store.save(flow, flow.revision);
  void flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => seen.length,
    (n) => n === 1
  );
  const confirmed = Promise.withResolvers();
  t.mock.method(flows, 'finishGitHubAttempt', async () => {
    confirmed.resolve();
    return new Promise(() => {});
  });
  ready.resolve();
  await confirmed.promise;
  const saved = (await context.stores.readIssue(issueId)).flow;
  assert.equal(saved.blocks.at(kind === 'request' ? 0 : 1).attempts.at(-1).status, 'completed');
  const snapshot = structuredClone(flows.restartPlaybacks());
  flows.close();
  return { ...context, seen, snapshot, flows: context.open() };
}
async function wake(flows) {
  await Promise.all([pumpRunCapacity(flows.runCapacity), pumpRunCapacity(flows.runCapacity)]);
}
for (const kind of ['update-branch', 'project-verify', 'understand', 'publish', 'request']) {
  test('a confirmed ' + kind + ' resumes on the saved route', async (t) => {
    const { flows, seen, queue, stores } = await interrupt(t, kind);
    const waiting = await flows.view(issueId);
    assert.equal(waiting.issue.activity.code, 'waiting');
    assert.equal(new Map(waiting.queueEntries).get(issueId), 'queued');
    assert.deepEqual(seen, [kind]);
    await wake(flows);
    await until(
      () => queue.find(issueId),
      (entry) => !entry
    );
    await flows.active.get(issueId)?.task;
    await wake(flows);
    const { flow } = await stores.readIssue(issueId);
    if (kind === 'request') assert.equal(flow.routeType, 'bug');
    assert.deepEqual(seen, [kind, kind === 'request' ? flow.blocks[1].kind : kind === 'publish' ? 'merge' : 'work']);
    const view = await flows.view(issueId);
    assert.equal(new Map(view.queueEntries).has(issueId), false);
    assert.equal(view.issue.activity.code, 'blocked');
  });
}
for (const automatic of [false, true]) {
  test('confirmed Merge respects automatic Close = ' + automatic, async (t) => {
    const { flows, seen } = await interrupt(t, 'merge', automatic);
    t.mock.method(flows, 'autoClose', async () => seen.push('close'));
    await wake(flows);
    await wake(flows);
    assert.deepEqual(seen, automatic ? ['merge', 'close'] : ['merge']);
  });
}

for (const action of ['pause', 'stop', 'edit']) {
  test(action + ' supersedes a confirmed route before admission', async (t) => {
    const { flows, open, queue, seen } = await interrupt(t, 'understand');
    const flow = flows.read(flows.selected(issueId));
    if (action === 'edit') {
      flow.blocks[2].prompt = 'Changed instructions';
      await flows.store.save(flow, flow.revision);
    } else {
      await flows.action({ action, issueId, revision: flow.revision }, { storesReady: true });
      const paused = await flows.view(issueId);
      assert.equal(new Map(paused.queueEntries).has(issueId), false);
      assert.equal(paused.issue.activity.code, 'paused');
    }
    flows.close();
    const reopened = open();
    await wake(reopened);
    assert.equal(await queue.find(issueId), undefined);
    assert.deepEqual(seen, ['understand']);
  });
}

test('planned restart and the Run scheduler agree on one continuation', async (t) => {
  const { flows, snapshot, queue, seen } = await interrupt(t, 'understand');
  assert.equal(snapshot.length, 1);
  await Promise.all([flows.resumeRestartPlaybacks(snapshot), wake(flows)]);
  await until(
    () => queue.find(issueId),
    (ticket) => !ticket
  );
  await flows.active.get(issueId)?.task;
  assert.deepEqual(seen, ['understand', 'work']);
});

test('shared coordination admits the original runner once and rejects stale replay', async (t) => {
  const { queue, seen, stores } = await interrupt(t, 'understand');
  const other = bossRunQueue(createCoordination(queue.store.records, { runnerId: 'other-runner' }));
  const same = bossRunQueue(createCoordination(queue.store.records, { runnerId: stores.runnerId }));
  const [route] = await savedRoutes(queue.store);
  assert.deepEqual(await savedRoutes(other.store), []);
  const { flow } = await stores.readIssue(issueId);
  const intent = {
    issueId,
    kind: 'route',
    blockId: flow.blocks[2].id,
    revision: flow.revision,
    handoffAttemptId: route.attemptId,
    runId: route.runId,
    playbackGeneration: route.playbackGeneration,
  };
  await assert.rejects(same.request({ ...intent, playbackGeneration: undefined }), { code: 'BOSS_RUN_CANCELLED' });
  await assert.rejects(other.request(intent), { code: 'BOSS_RUN_CANCELLED' });
  const submissions = await Promise.allSettled([queue.request(intent), same.request(intent)]);
  const ticket = await queue.find(issueId);
  assert.ok(ticket);
  for (const result of submissions) {
    if (result.status === 'fulfilled') assert.equal(result.value.id, ticket.id);
    else assert.equal(result.reason.code, 'BOSS_RUN_CANCELLED');
  }
  assert.equal((await queue.read()).entries.length, 1);
  assert.deepEqual(await savedRoutes(queue.store), []);
  await queue.cancel(issueId);
  await assert.rejects(same.request(intent), { code: 'BOSS_RUN_CANCELLED' });
  assert.deepEqual(seen, ['understand']);
});

test('a second replacement after Request rebuild keeps the authorized route', async (t) => {
  const { flows, open, queue, seen } = await interrupt(t, 'request');
  const issue = flows.selected(issueId);
  await flows.rebuildClarifiedRoute(issue, flows.read(issue));
  const rebuilt = flows.read(issue);
  assert.equal(rebuilt.routeType, 'bug');
  flows.close();
  const next = open();
  await wake(next);
  await until(
    () => queue.find(issueId),
    (ticket) => !ticket
  );
  await next.active.get(issueId)?.task;
  assert.deepEqual(seen, ['request', rebuilt.blocks[1].kind]);
});

test('a claim on the shared store prevents a replacement dispatch', async (t) => {
  const { flows, stores, seen, queue } = await interrupt(t, 'understand');
  const owner = { issueId, attemptId: 'another-attempt', runnerId: 'another-runner', token: 'fixture-owner' };
  await stores.coordination.acquire(owner, 'other-owner');
  await wake(flows);
  await stores.coordination.owned(owner);
  assert.equal(await queue.find(issueId), undefined);
  assert.deepEqual(seen, ['understand']);
});

test('the runtime discovers a confirmed route without a page read or Run ticket', async (t) => {
  const { flows, service, seen, queue } = await interrupt(t, 'understand');
  assert.equal(await queue.find(issueId), undefined);
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  const stop = startBossRuntime(service, () => flows, true);
  try {
    service.wakeBossRunQueue();
    await until(
      () => seen.length,
      (n) => n === 2
    );
    await flows.active.get(issueId)?.task;
    assert.deepEqual(seen, ['understand', 'work']);
  } finally {
    stop();
  }
});

test('a transient admission outage keeps authorization until the next wake', async (t) => {
  const { flows, seen, queue } = await interrupt(t, 'understand');
  t.mock.method(
    flows.runCapacity,
    'request',
    async () => {
      throw Object.assign(Error('Factory timed out opening a database connection.'), {
        code: 'ETIMEDOUT',
        postgresReason: 'connection-timeout',
      });
    },
    { times: 1 }
  );
  await pumpRunCapacity(flows.runCapacity);
  assert.deepEqual(seen, ['understand']);
  assert.equal((await savedRoutes(queue.store)).length, 1);
  await wake(flows);
  await until(
    () => queue.find(issueId),
    (ticket) => !ticket
  );
  await flows.active.get(issueId)?.task;
  assert.deepEqual(seen, ['understand', 'work']);
  assert.deepEqual(await savedRoutes(queue.store), []);
});

test('an explicit Close boundary records the pause and never dispatches Close', async (t) => {
  const { flows, open, queue, seen } = await interrupt(t, 'advice');
  const [route] = await savedRoutes(queue.store);
  await wake(flows);
  const receipt = await queue.store.get('operations/finish-' + route.attemptId);
  assert.equal(receipt.value.routeOutcome.mode, 'paused');
  assert.match(receipt.value.routeOutcome.reason, /Close/);
  assert.deepEqual(await savedRoutes(queue.store), []);
  flows.close();
  await wake(open());
  assert.deepEqual(seen, ['advice']);
});
