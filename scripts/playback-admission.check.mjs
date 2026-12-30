import { routeDecision } from './factory-ui/route-handoff.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { playbackFixture } from './playback-crash-fixture.mjs';
import { until } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';

const issueId = 'playback-admission';
const tick = (flows) => pumpRunCapacity(flows.runCapacity);
async function confirmed(t, postgres) {
  const effects = [];
  const ctx = await playbackFixture(t, postgres, async ({ block }) => {
    effects.push(block.kind);
    if (block.kind === 'merge')
      return { status: 'blocked', result: { mergeConfirmation: true }, summary: 'Confirm merge' };
    return { summary: 'Done' };
  });
  const { seed, stores, open } = ctx;
  await seed(issueId, 'backlog', null, { delivery: true });
  await stores.refresh();
  const first = open();
  t.mock.method(first, 'continueRoute', async () => {});
  await first.action({ action: 'play', issueId }, { manual: true });
  await until(() => stores.coordination.get('route-handoffs/' + issueId), Boolean);
  await first.active.get(issueId)?.task;
  first.close();
  const flows = open();
  const read = () => flows.read(flows.selected(issueId));
  const action = (input) => flows.action({ issueId, revision: read().revision, ...input }, { manual: true });
  const resume = () => action({ action: 'play' });
  const state = () => flows.autoplay.get(issueId);
  return { ...ctx, effects, flows, read, action, resume, state };
}
function intercept(t, store, phase, interrupt) {
  const commit = store.commit.bind(store);
  let armed = true;
  t.mock.method(store, 'commit', async (id, expected, writes) => {
    if (!armed || !writes.some((row) => row.key === 'route-playback/' + issueId && row.value.action === 'play'))
      return commit(id, expected, writes);
    armed = false;
    if (phase === 'before') await interrupt();
    const result = await commit(id, expected, writes);
    if (phase === 'after') await interrupt();
    return result;
  });
}
async function delivered(ctx) {
  await until(ctx.state, (s) => s?.mode === 'waiting');
  await tick(ctx.flows);
  assert.deepEqual(ctx.effects, ['work', 'publish', 'merge']);
  assert.equal(await ctx.queue.find(issueId), undefined);
  assert.equal(await ctx.stores.coordination.get('claims/' + issueId), null);
}
for (const postgres of [false, true]) {
  const label = postgres ? ' on PostgreSQL' : ' on files';
  for (const phase of ['before', 'after']) {
    test('wake ' + phase + ' Resume persistence' + label, async (t) => {
      const ctx = await confirmed(t, postgres);
      intercept(t, ctx.stores.coordination, phase, () => tick(ctx.flows));
      await ctx.resume();
      await tick(ctx.flows);
      await delivered(ctx);
    });
    for (const choice of ['pause', 'stop', 'remove', 'add']) {
      test(choice + ' ' + phase + ' Resume persistence' + label, async (t) => {
        const ctx = await confirmed(t, postgres);
        const { flows, read, action, resume, state, stores, effects, queue } = ctx;
        const [, work, , , close] = read().blocks;
        const change = { action: choice, blockId: close.id, afterId: work.id, kind: 'delete-worktree' };
        intercept(t, stores.coordination, phase, () => action(change));
        const result = await resume().catch((error) => error);
        t.diagnostic(
          JSON.stringify({
            choice,
            phase,
            response: result.message ?? result.autoplay?.mode,
            state: state()?.mode,
            effects,
          })
        );
        assert.notEqual(result.autoplay?.mode, 'playing');
        await tick(flows);
        assert.equal(state()?.mode, 'paused');
        assert.deepEqual(effects, ['work']);
        assert.equal(await queue.find(issueId), undefined);
        const saved = (await stores.readIssue(issueId)).flow;
        assert.deepEqual(read().blocks, saved.blocks);
        assert.deepEqual(saved.blockingErrors ?? [], []);
        await assert.rejects(
          flows.action({ issueId, action: 'remove', blockId: close.id, revision: saved.revision - 1 }),
          /flow changed/i
        );
        if (choice === 'remove') assert.ok(!saved.blocks.some((b) => b.kind === 'close'));
        if (['pause', 'stop'].includes(choice))
          assert.equal((await stores.coordination.get('route-playback/' + issueId)).value.action, choice);
        await resume();
        if (choice === 'add') {
          assert.equal(state().mode, 'waiting');
          assert.equal(state().blockId, saved.blocks.find((b) => b.kind === 'delete-worktree').id);
          assert.deepEqual(effects, ['work']);
        } else await delivered(ctx);
      });
    }
  }
  test('stale playing without work pauses and permits Resume' + label, async (t) => {
    const ctx = await confirmed(t, postgres);
    await ctx.queue.cancel(issueId);
    ctx.flows.autoplay.set(issueId, { mode: 'playing' });
    await tick(ctx.flows);
    assert.equal(ctx.state().mode, 'paused');
    assert.match(ctx.state().reason, /resume/i);
    await ctx.resume();
    await delivered(ctx);
  });

  test('scheduled wake wins before manual Resume' + label, async (t) => {
    const ctx = await confirmed(t, postgres);
    ctx.flows.autoplay.set(issueId, { mode: 'playing', playbackGeneration: 'obsolete' });
    const store = ctx.stores.coordination;
    const commit = store.commit.bind(store);
    let resumed = false;
    t.mock.method(store, 'commit', async (id, expected, writes, ...rest) => {
      if (!resumed && writes.some((row) => row.key === 'boss/run')) {
        resumed = true;
        await ctx.resume();
      }
      return commit(id, expected, writes, ...rest);
    });
    await tick(ctx.flows);
    assert.ok(resumed);
    await delivered(ctx);
  });
}

test('live verification never grants automatic Publish', () => {
  const flows = { autoplay: new Map([[issueId, { mode: 'playing' }]]) };
  const work = { kind: 'work', id: 'work' };
  const result = { status: 'completed', verificationOrigin: { attemptId: 'review' } };
  assert.equal(routeDecision(flows, issueId, work, result), undefined);
});
test('automatic playback requires issue approval', async (t) => {
  const ctx = await playbackFixture(t, false, () => assert.fail('Work requires approval'));
  await ctx.seed(issueId, 'needs-approval', null, { delivery: true });
  await ctx.stores.refresh();
  const flows = ctx.open();
  await assert.rejects(flows.action({ issueId, action: 'play' }), /approve/i);
  assert.equal(await ctx.queue.find(issueId), undefined);
});
