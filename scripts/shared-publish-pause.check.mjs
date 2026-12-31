import { bindPlayback, decidePlayback, readPlayback } from './factory-ui/route-playback.mjs';
import { storeFailure } from './factory-ui/stores/coordination.mjs';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareSharedGroup, launchGroup, last, entries, open, start, settle } from './shared-publish-fixture.mjs';
import { sharedPause } from './factory-ui/shared-delivery-recovery.mjs';

const legacyLeader = '687-issue-686';
const legacyMember = '687-issue-687';

async function paused(t, legacy = false) {
  const state = await prepareSharedGroup(t, 687, [legacyLeader, legacyMember]);
  const { stores, flows } = state;
  const lookup = flows.store.ownerForIssue;
  const artifacts = stores.issueArtifacts.bind(stores);
  stores.issueArtifacts = async (id) => {
    const target = await artifacts(id);
    if (id !== legacyLeader) return target;
    return {
      ...target,
      put(args) {
        if (args.mediaType !== 'application/x-git-bundle') return target.put(args);
        stores.issueArtifacts = artifacts;
        flows.store.ownerForIssue = (id) => (id === legacyMember ? undefined : lookup(id));
        throw Error('Pause before publication');
      },
    };
  };
  await launchGroup(state);
  if (legacy) {
    state.previous = last(state, legacyMember);
    assert.equal(state.previous.status, 'blocked');
    assert.equal(state.previous.summary, sharedPause);
    const stage = flows.store.stage.bind(flows.store);
    flows.store.stage = (flow, revision, owner) =>
      stage(flow, revision, flow.issueId === legacyMember ? undefined : owner);
    await start(state, legacyMember);
    await settle(state);
  }

  return state;
}

test('#687 shared pause confirms the claimed Publish even when the active lookup disappears', async (t) => {
  const state = await paused(t);
  const saved = (await state.stores.readIssue(legacyMember)).flow.blocks[2].attempts.at(-1);
  const local = last(state, legacyMember);
  t.diagnostic(JSON.stringify({ saved: saved.status, local: local.status, summary: local.summary }));
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.summary, sharedPause);
  await confirmed(state, saved.id);
});

async function confirmed(state, id) {
  const { stores, flows } = state;
  const attempts = (await stores.readIssue(legacyMember)).flow.blocks[2].attempts;
  assert.deepEqual(
    attempts.map((a) => [a.id, a.status, a.summary]),
    [state.previous?.id, id].filter(Boolean).map((attemptId) => [attemptId, 'blocked', sharedPause])
  );
  assert.equal((await entries(state)).find((e) => e.issue === legacyLeader).state, 'paused');
  assert.ok(!(await stores.coordination.get('claims/' + legacyMember)));
  const finish = await stores.coordination.get('operations/finish-' + id);
  assert.equal(finish.value.status, 'confirmed');
  assert.equal(finish.value.input.owner.attemptId, id);
  assert.equal(flows.store.pendingFlow(legacyMember), undefined);
  for (const actor of state.actors.values())
    assert.deepEqual(
      actor.events.filter(([event]) => event === 'publish'),
      []
    );
}

async function reconcile({ flows }) {
  const tasks = [];
  flows.recoverSharedMembers((key, run) => tasks.push(run()), new AbortController().signal);
  await Promise.all(tasks);
}

test('#687 restart reconciles only the exact pre-dispatch pause and never republishes', async (t) => {
  const state = await paused(t, true);
  await state.close();
  await open(t, state);
  const { flows, stores } = state;
  const pending = flows.store.pendingFlow(legacyMember);
  const publication = flows.store.flowPublication(legacyMember);
  const attempt = last(state, legacyMember);
  assert.equal(publication.owner, undefined);
  assert.equal(pending.owner, undefined);
  assert.equal(publication.generation + 1, pending.generation);
  assert.equal(publication.flow.blocks[2].attempts.at(-1).summary, sharedPause);
  assert.equal(attempt.status, 'uncertain');
  assert.notEqual(attempt.id, state.previous.id);
  t.diagnostic('Previous blocked ' + state.previous.id + ', uncertain ' + attempt.id);
  const saved = async () => (await stores.readIssue(legacyMember)).flow.blocks[2].attempts.at(-1);
  assert.equal((await saved()).status, 'running');
  const claim = (await stores.coordination.get('claims/' + legacyMember)).value;
  const reject = async (label) => {
    await reconcile(state);
    assert.equal((await saved()).status, 'running', label);
    assert.equal(flows.store.pendingFlow(legacyMember), pending);
    t.diagnostic('Held ' + label);
  };
  for (const patch of [{ runnerId: 'other' }, { attemptId: 'other' }, { token: 'other' }, { issueId: 'other' }]) {
    pending.owner = { ...claim, ...patch };
    await reject(Object.keys(patch)[0]);
  }
  delete pending.owner;
  flows.autoplay.set(legacyMember, { mode: 'paused', userPaused: true });
  await reject('user pause');
  flows.autoplay.delete(legacyMember);
  const current = pending.flow.blocks[2].attempts.at(-1);
  current.confirmationFailure.summary = 'Other failure';
  await reject('unverified outcome');
  current.confirmationFailure.summary = sharedPause;
  pending.generation++;
  await reject('nonconsecutive checkpoints');
  pending.generation--;
  const file = flows.store.publicationPath(legacyMember);
  pending.flow.revision++;
  publication.flow.revision++;
  writeFileSync(file, JSON.stringify(publication));
  await reject('stale revision');
  pending.flow.revision--;
  publication.flow.revision--;
  writeFileSync(file, JSON.stringify(publication));
  await rejectChangedRecords(state, reject);
  await reconcile(state);
  await confirmed(state, attempt.id);
  await reconcile(state);
  await confirmed(state, attempt.id);
  t.diagnostic('Reused ' + attempt.id + ' with zero publications');
});

async function rejectChangedRecords({ stores, boss }, reject) {
  const { coordination } = stores;
  const check = async (key, label, change) => {
    const original = await coordination.get(key);
    const changed = structuredClone(original.value);
    change(changed);
    const save = async (value) => {
      const { revision } = await coordination.get(key);
      await coordination.commit(randomUUID(), [{ key, revision }], [{ key, value }]);
    };
    await save(changed);
    await reject(label);
    await save(original.value);
  };
  const key = 'delivery-dispatch/' + randomUUID();
  const attempt = (await coordination.get('claims/' + legacyMember)).value.attemptId;
  await coordination.commit(
    randomUUID(),
    [{ key, revision: null }],
    [{ key, value: { attempt, operation: 'GitHub PR creation' } }]
  );
  await reject('recorded dispatch');
  await coordination.commit(
    randomUUID(),
    [{ key, revision: (await coordination.get(key)).revision }],
    [{ key, value: null }]
  );
  await check('claims/' + legacyMember, 'replaced claim', (value) => (value.token = randomUUID()));
  await check('claims/' + legacyMember, 'stop request', (value) => (value.stopRequested = true));
  await check(
    boss.key,
    'unconfirmed dispatch',
    (target) => (Object.values(target.deliveryGroups)[0].publicationPending = true)
  );
}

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

async function tick(state) {
  await reconcile(state);
  await settle(state);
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
