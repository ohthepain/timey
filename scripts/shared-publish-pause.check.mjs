import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeFailure } from './factory-ui/stores/coordination.mjs';
import { sharedPause } from './factory-ui/shared-delivery-recovery.mjs';
import { prepareSharedGroup, launchGroup, last, entries, open, start, settle } from './shared-publish-fixture.mjs';

const leader = '684-issue-683';
const member = '684-issue-684';
const publish = (flow) => flow.blocks.find((b) => b.kind === 'publish').attempts.at(-1);

async function conflict(t) {
  const state = await prepareSharedGroup(t, 684, [leader, member]);
  state.loseResult = true;
  const { store } = state.flows;
  const save = store.publishCheckpoint.bind(store);
  store.publishCheckpoint = async (record) => {
    if (record.flow.issueId === member && publish(record.flow)?.summary === sharedPause)
      throw storeFailure('STORE_CLAIMED', 'Another runner or attempt owns this issue.');
    return save(record);
  };
  await launchGroup(state);
  assert.equal(last(state, member).status, 'uncertain', last(state, member).summary);
  await state.close();
  await open(t, state);
  const { flows, stores } = state;
  const claim = (await stores.coordination.get('claims/' + member)).value;
  const flow = (await stores.readIssue(member)).flow;
  const pending = flows.store.pendingFlow(member);
  const publication = flows.store.flowPublication(member);
  const result = publish(publication.flow);
  t.diagnostic(
    JSON.stringify({
      states: (await entries(state)).map((e) => [e.state, e.attempt]),
      revision: [flow.revision, pending.flow.revision, publication.flow.revision],
      owners: [pending.owner?.attemptId, publication.owner?.attemptId],
      result: Object.keys(result),
      playback: result.playbackGeneration,
    })
  );
  assert.equal(result.status, 'blocked');
  assert.equal(result.summary, sharedPause);
  assert.equal(claim.attemptId, result.id);
  assert.equal(publish(flow).status, 'running');
  assert.equal(publish(flow).id, result.id);
  assert.equal(publish(pending.flow).confirmationFailure.status, 'blocked');
  return { state, result, claim };
}

async function tick({ flows }) {
  const tasks = [];
  flows.recoverSharedMembers((key, run) => tasks.push(run()), new AbortController().signal);
  await Promise.all(tasks);
  await settle({ flows });
}

test('recover a paused shared Publish member once before lead resume', async (t) => {
  const { state, result } = await conflict(t);
  const { stores, flows } = state;
  const before = await entries(state);
  await tick(state);
  const saved = (await stores.readIssue(member)).flow;
  assert.equal(publish(saved).status, 'blocked');
  assert.deepEqual(publish(saved), result);
  assert.ok(!(await stores.coordination.get('claims/' + member)));
  assert.ok(!flows.store.pendingFlow(member));
  await tick(state);
  assert.deepEqual(await entries(state), before);
  assert.deepEqual((await stores.readIssue(member)).flow, saved);
  await start(state, leader);
  await settle(state);
  assert.equal(last(state, member).status, 'completed', last(state, leader).summary);
  assert.equal(state.actors.get(leader).events.filter(([event]) => event === 'publish').length, 1);
});
