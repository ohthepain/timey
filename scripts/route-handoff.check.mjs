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
    seen.push(block.kind);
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
    t.mock.method(flows, 'applyFlowDefinition', async () => {});
  } else {
    const source = makeBlock(kind, [flow.blocks[0].id]);
    const target = kind === 'publish' ? 'merge' : kind === 'merge' ? 'close' : 'work';
    flow.blocks.push(source, makeBlock(target, [source.id]));
  }
  await flows.store.save(flow, flow.revision);
  const play = flows.action({ action: 'play', issueId }, { storesReady: true });
  await until(
    () => seen.length,
    (n) => n === 1
  );
  const task = flows.active.get(issueId).task;
  t.mock.method(flows, 'finishGitHubAttempt', async () => {
    flows.autoplay.clear();
  });
  t.mock.method(flows, 'autoClose', async () => {});
  ready.resolve();
  await task;
  await play;
  const saved = (await context.stores.readIssue(issueId)).flow;
  assert.equal(saved.blocks.at(kind === 'request' ? 0 : 1).attempts.at(-1).status, 'completed');
  flows.close();
  return { ...context, seen, flows: context.open() };
}
async function wake(flows) {
  await Promise.all([pumpRunCapacity(flows.runCapacity), pumpRunCapacity(flows.runCapacity)]);
}
for (const kind of ['update-branch', 'verify', 'understand', 'publish', 'request']) {
  test('a confirmed ' + kind + ' resumes on the saved route', async (t) => {
    const { flows, seen, queue, stores } = await interrupt(t, kind);
    await flows.view(issueId);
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
