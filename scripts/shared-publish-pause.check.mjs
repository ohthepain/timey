import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindPlayback, decidePlayback, readPlayback } from './factory-ui/route-playback.mjs';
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
  const admit = state.flows.admitAttempt.bind(state.flows);
  state.flows.admitAttempt = async (issue, flow, block, attempt, ...args) => {
    if (issue.id === member) {
      const generation = await decidePlayback(state.stores, flow, 'play');
      await bindPlayback(state.stores, flow, block, attempt, generation);
    }
    return admit(issue, flow, block, attempt, ...args);
  };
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
      shared: publish(flow).status,
      pending: publish(pending.flow).status,
      publication: result.status,
    })
  );
  assert.equal(publish(pending.flow).status, 'uncertain');
  assert.equal(pending.owner.token === claim.token && publication.owner.token === claim.token, true);
  assert.equal(result.playbackGeneration, (await readPlayback(stores, member)).value.generation);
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
  assert.equal(before.find((e) => e.issue === leader).state, 'paused');
  const events = state.actors.get(leader).events;
  const originalEvents = structuredClone(events);
  const finish = () => stores.coordination.get('operations/finish-' + result.id);
  assert.ok(!(await finish()));
  await tick(state);
  const saved = (await stores.readIssue(member)).flow;
  assert.equal(publish(saved).status, 'blocked');
  assert.deepEqual(publish(saved), result);
  assert.ok(!(await stores.coordination.get('claims/' + member)));
  assert.ok(!flows.store.pendingFlow(member));
  const receipt = await finish();
  assert.equal(receipt.value.status, 'confirmed');
  assert.deepEqual(receipt.value.input.result, result);
  await tick(state);
  assert.deepEqual(await entries(state), before);
  assert.deepEqual((await stores.readIssue(member)).flow, saved);
  assert.deepEqual(await finish(), receipt);
  assert.deepEqual(events, originalEvents);
  t.diagnostic('Confirmed ' + result.id + ' once. Original claim released and group still paused after retry.');
  await start(state, leader);
  await settle(state);
  assert.equal(last(state, member).status, 'completed', last(state, leader).summary);
  assert.equal(last(state, leader).status, 'completed');
  assert.equal(last(state, member).result.pr, 684);
  assert.equal(events.filter(([event]) => event === 'publish').length, 1);
});

const changes = {
  'a different claim': async ({ stores }) =>
    replaceRecord(stores, 'claims/' + member, (claim) => {
      claim.token = 'different';
    }),
  'a different running attempt': async ({ stores }) =>
    replaceRecord(stores, 'flows/' + member, (flow) => {
      publish(flow).id = 'replacement';
    }),
  'a newer Flow revision': async ({ stores }) =>
    replaceRecord(stores, 'flows/' + member, (flow) => {
      flow.revision++;
    }),
  'mismatched pending evidence': async ({ flows }) => {
    const pending = flows.store.pendingFlow(member);
    publish(pending.flow).output = 'changed';
    flows.store.writePending(member, pending);
  },
  'a changed selection': async ({ boss }) =>
    boss.update((target) => {
      target.deliveries.find((e) => e.issue === member).attempt = 'changed';
    }),
  'a replacement Play decision': async ({ stores }) =>
    decidePlayback(stores, (await stores.readIssue(member)).flow, 'play', await readPlayback(stores, member)),
  Pause: async ({ stores }) =>
    decidePlayback(stores, (await stores.readIssue(member)).flow, 'pause', await readPlayback(stores, member)),
  Stop: async ({ stores }, claim) =>
    stores.requestStop({
      issueId: member,
      attemptId: claim.attemptId,
      ownerToken: claim.token,
      operationId: 'stop-member',
    }),
};

async function replaceRecord(stores, key, edit) {
  const { revision, value } = await stores.coordination.get(key);
  edit(value);
  await stores.coordination.commit('change-record', [{ key, revision }], [{ key, value }]);
}

for (const [name, change] of Object.entries(changes)) {
  test('hold shared Publish confirmation on ' + name, async (t) => {
    const { state, result, claim } = await conflict(t);
    const { stores, flows } = state;
    await change(state, claim);
    const snapshot = () =>
      stores.coordination.getMany([
        'claims/' + member,
        'flows/' + member,
        'operations/finish-' + result.id,
        'route-playback/' + member,
        state.boss.key,
      ]);
    const before = await snapshot();
    const pending = structuredClone(flows.store.pendingFlow(member));
    const publication = flows.store.flowPublication(member);
    await tick(state);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(flows.store.pendingFlow(member), pending);
    assert.deepEqual(flows.store.flowPublication(member), publication);
    assert.equal(state.actors.get(leader).events.filter(([event]) => event === 'publish').length, 1);
  });
}
