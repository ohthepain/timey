import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareSharedGroup, launchGroup, last, entries, open, start, settle } from './shared-publish-fixture.mjs';
import { sharedPause } from './factory-ui/shared-delivery-recovery.mjs';

const leader = '687-issue-686';
const member = '687-issue-687';

async function paused(t, legacy = false) {
  const state = await prepareSharedGroup(t, 687, [leader, member]);
  const { stores, flows } = state;
  const lookup = flows.store.ownerForIssue;
  const artifacts = stores.issueArtifacts.bind(stores);
  stores.issueArtifacts = async (id) => {
    const target = await artifacts(id);
    if (id !== leader) return target;
    return {
      ...target,
      put(args) {
        if (args.mediaType !== 'application/x-git-bundle') return target.put(args);
        stores.issueArtifacts = artifacts;
        flows.store.ownerForIssue = (id) => (id === member ? undefined : lookup(id));
        throw Error('Pause before publication');
      },
    };
  };
  await launchGroup(state);
  if (legacy) {
    state.previous = last(state, member);
    assert.equal(state.previous.status, 'blocked');
    assert.equal(state.previous.summary, sharedPause);
    const stage = flows.store.stage.bind(flows.store);
    flows.store.stage = (flow, revision, owner) => stage(flow, revision, flow.issueId === member ? undefined : owner);
    await start(state, member);
    await settle(state);
  }

  return state;
}

test('#687 shared pause confirms the claimed Publish even when the active lookup disappears', async (t) => {
  const state = await paused(t);
  const saved = (await state.stores.readIssue(member)).flow.blocks[2].attempts.at(-1);
  const local = last(state, member);
  t.diagnostic(JSON.stringify({ saved: saved.status, local: local.status, summary: local.summary }));
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.summary, sharedPause);
  await confirmed(state, saved.id);
});

async function confirmed(state, id) {
  const { stores, flows } = state;
  const attempts = (await stores.readIssue(member)).flow.blocks[2].attempts;
  assert.deepEqual(
    attempts.map((a) => [a.id, a.status, a.summary]),
    [state.previous?.id, id].filter(Boolean).map((attemptId) => [attemptId, 'blocked', sharedPause])
  );
  assert.equal((await entries(state)).find((e) => e.issue === leader).state, 'paused');
  assert.ok(!(await stores.coordination.get('claims/' + member)));
  const finish = await stores.coordination.get('operations/finish-' + id);
  assert.equal(finish.value.status, 'confirmed');
  assert.equal(finish.value.input.owner.attemptId, id);
  assert.equal(flows.store.pendingFlow(member), undefined);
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
  const pending = flows.store.pendingFlow(member);
  const publication = flows.store.flowPublication(member);
  const attempt = last(state, member);
  assert.equal(publication.owner, undefined);
  assert.equal(pending.owner, undefined);
  assert.equal(publication.generation + 1, pending.generation);
  assert.equal(publication.flow.blocks[2].attempts.at(-1).summary, sharedPause);
  assert.equal(attempt.status, 'uncertain');
  assert.notEqual(attempt.id, state.previous.id);
  t.diagnostic('Previous blocked ' + state.previous.id + ', uncertain ' + attempt.id);
  const saved = async () => (await stores.readIssue(member)).flow.blocks[2].attempts.at(-1);
  assert.equal((await saved()).status, 'running');
  const claim = (await stores.coordination.get('claims/' + member)).value;
  const reject = async (label) => {
    await reconcile(state);
    assert.equal((await saved()).status, 'running', label);
    assert.equal(flows.store.pendingFlow(member), pending);
    t.diagnostic('Held ' + label);
  };
  for (const patch of [{ runnerId: 'other' }, { attemptId: 'other' }, { token: 'other' }, { issueId: 'other' }]) {
    pending.owner = { ...claim, ...patch };
    await reject(Object.keys(patch)[0]);
  }
  delete pending.owner;
  flows.autoplay.set(member, { mode: 'paused', userPaused: true });
  await reject('user pause');
  flows.autoplay.delete(member);
  const current = pending.flow.blocks[2].attempts.at(-1);
  current.confirmationFailure.summary = 'Other failure';
  await reject('unverified outcome');
  current.confirmationFailure.summary = sharedPause;
  pending.generation++;
  await reject('nonconsecutive checkpoints');
  pending.generation--;
  const file = flows.store.publicationPath(member);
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
  const attempt = (await coordination.get('claims/' + member)).value.attemptId;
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
  await check('claims/' + member, 'replaced claim', (value) => (value.token = randomUUID()));
  await check('claims/' + member, 'stop request', (value) => (value.stopRequested = true));
  await check(
    boss.key,
    'unconfirmed dispatch',
    (target) => (Object.values(target.deliveryGroups)[0].publicationPending = true)
  );
}
