import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { captureStartingPoint } from './factory-ui/flow-branches.mjs';
import { playbackFixture } from './playback-crash-fixture.mjs';
import { until } from './run-queue-fixture.mjs';
import { completionCurrent, decidePlayback, readPlayback } from './factory-ui/route-playback.mjs';

const issueId = '20261231-route';
async function project(t, postgres = false) {
  const seen = [];
  const context = await playbackFixture(t, postgres, async ({ block }) => {
    seen.push(block.kind);
    return { status: 'blocked', summary: 'Review the result' };
  });
  const { stores, seed, open } = context;
  await seed(issueId, 'backlog', undefined, { delivery: true });
  await stores.refresh();
  const flows = open();
  const flow = flows.read(flows.selected(issueId));
  flow.blocks.pop();
  flow.startingPoint = await captureStartingPoint(context.service.root, flow.target);
  const delivery = await flows.store.save(flow, flow.revision);
  const decision = () => readPlayback(stores, issueId);
  return { ...context, seen, flows, delivery, decision };
}

async function resume(context, expected) {
  const { open, flows, stores, seen, decision } = context;
  const { flow } = await stores.readIssue(issueId);
  const previous = await decision();
  flows.close();
  const next = open();
  const play = { action: 'play', issueId, revision: flow.revision };
  await Promise.all([next.action(play), next.action({ ...play })]);
  await until(() => seen.length, Boolean);
  await next.active.get(issueId)?.task;
  assert.deepEqual(seen, [expected]);
  const saved = (await stores.readIssue(issueId)).flow;
  const attempt = saved.blocks[1].attempts.at(-1);
  assert.equal(attempt.playbackGeneration, (await decision()).value.generation);
  assert.notEqual(attempt.playbackGeneration, previous?.value.generation);
  assert.equal(await completionCurrent(stores, saved, attempt), true);
  return { next, saved, attempt };
}

function installReview(root) {
  const dir = join(root, 'user/flow');
  mkdirSync(join(dir, 'definitions'), { recursive: true });
  mkdirSync(join(dir, 'extensions'), { recursive: true });
  writeFileSync(
    join(dir, 'definitions/review.md'),
    `---
name: Review
issueTypes: [bug]
blocks:
  - { id: request, block: request }
  - { id: advice, block: advice, after: [request] }
---
`
  );
  writeFileSync(join(dir, 'extensions/defaults.md'), '---\ndefaults:\n  bug: review\n---\n');
}

for (const [type, expected] of [
  ['investigation', 'investigate'],
  ['bug', 'advice'],
]) {
  test('Automatic Request rebuild to ' + expected + ' resumes once on PostgreSQL', async (t) => {
    const context = await project(t, true);
    const { flows, service, delivery, stores, decision } = context;
    if (type === 'bug') installReview(service.root);
    const old = await decidePlayback(stores, delivery, 'play', undefined, 'delivery');
    flows.clarify = async () => ({ summary: 'Classified', artifacts: { values: { type, goal: 'Review the report' } } });
    await flows.action({ issueId, action: 'request', wording: 'Review the report', revision: delivery.revision });
    const { flow } = await stores.readIssue(issueId);
    assert.equal(flow.routeType, type);
    assert.equal(flow.blocks[1].kind, expected);
    assert.equal((await decision()).value.generation, old);
    const { saved, attempt } = await resume(context, expected);
    assert.equal(await completionCurrent(stores, saved, { ...attempt, playbackGeneration: old }), false);
  });
}

for (const [route, type, expected] of [
  ['ordinary delivery', null, 'work'],
  ['changed delivery', 'feature', 'work'],
  ['fresh investigation', 'investigation', 'investigate'],
  ['manual review', 'bug', 'advice'],
]) {
  test(route + ' admits one current start', async (t) => {
    const context = await project(t);
    const { flows, stores, delivery, service } = context;
    if (type !== 'investigation') await decidePlayback(stores, delivery, 'play', undefined, 'delivery');
    if (type === 'bug') installReview(service.root);
    if (type) {
      delivery.blocks[0].data.fields.type = type;
      const { revision } = await flows.store.save(delivery, delivery.revision);
      const { flow } = await flows.action({ issueId, action: 'rebuild-flow', revision });
      if (type === 'feature') {
        assert.ok(flow.blocks.some((b) => b.kind === 'publish'));
        assert.notDeepEqual(
          flow.blocks.map((b) => b.kind),
          delivery.blocks.map((b) => b.kind)
        );
      }
    }
    await resume(context, expected);
  });
}

test('A manual retry rejects the previous attempt and another runner’s delayed ticket', async (t) => {
  const context = await project(t);
  const { flows, delivery, stores, seen, decision } = context;
  delivery.blocks[0].data.fields.type = 'investigation';
  const { revision } = await flows.store.save(delivery, delivery.revision);
  await flows.action({ issueId, action: 'rebuild-flow', revision });
  const { next, saved, attempt } = await resume(context, 'investigate');
  const blockId = saved.blocks[1].id;
  const prior = await decision();
  await next.action({ issueId, action: 'continue', blockId, revision: saved.revision });
  await until(
    () => seen.length,
    (n) => n === 2
  );
  await next.active.get(issueId)?.task;
  const { flow } = await stores.readIssue(issueId);
  assert.equal((await decision()).value.action, 'manual');
  assert.equal(await completionCurrent(stores, flow, attempt), false);
  assert.equal(await completionCurrent(stores, flow, flow.blocks[1].attempts.at(-1)), true);
  const other = createCoordination(stores.coordination.records, { runnerId: 'delayed' });
  await assert.rejects(
    bossRunQueue(other).request({
      kind: 'route',
      issueId,
      blockId,
      revision: flow.revision,
      runId: prior.value.runId,
      playbackGeneration: prior.value.generation,
    }),
    { code: 'BOSS_RUN_CANCELLED' }
  );
  await assert.rejects(
    decidePlayback({ coordination: other, runnerId: other.runnerId }, flow, 'play', prior, 'competing'),
    { code: 'STORE_CONFLICT' }
  );
  assert.equal((await decision()).value.action, 'manual');
  assert.deepEqual(seen, ['investigate', 'investigate']);
});

for (const action of ['pause', 'stop']) {
  test(action + ' supersedes a delayed start on a non-Publish route', async (t) => {
    const { flows, delivery, stores, decision, seen, queue } = await project(t);
    delivery.blocks[0].data.fields.type = 'investigation';
    const saved = await flows.store.save(delivery, delivery.revision);
    const { flow } = await flows.action({ issueId, action: 'rebuild-flow', revision: saved.revision });
    const old = await decidePlayback(stores, flow, 'play', undefined, 'earlier');
    const gate = Promise.withResolvers();
    const pending = Promise.withResolvers();
    t.mock.method(
      flows.githubSync,
      'context',
      async () => {
        pending.resolve();
        await gate.promise;
      },
      { times: 1 }
    );
    const play = flows.action({ issueId, action: 'play', revision: flow.revision });
    await pending.promise;
    try {
      await flows.action({ issueId, action, revision: flow.revision });
    } finally {
      gate.resolve();
    }
    await assert.rejects(play, { code: 'STORE_CONFLICT' });
    assert.equal((await decision()).value.action, action);
    await flows.resumeRestartPlaybacks([[issueId, { mode: 'playing', playbackGeneration: old, runId: 'earlier' }]]);
    assert.equal(await queue.find(issueId), undefined);
    assert.deepEqual(seen, []);
  });
}
