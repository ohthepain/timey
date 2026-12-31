import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  prepareSharedGroup,
  interruptUpload,
  launchGroup,
  last,
  settle,
  open,
  entries,
} from './shared-publish-fixture.mjs';
import { sharedPause } from './factory-ui/shared-delivery-recovery.mjs';

const leader = '690-issue-689';
const member = '690-issue-688';
const attemptId = 'bef938eb-7974-4408-bc78-d7614e9cf4fe';
const publish = (flow) => flow.blocks[2].attempts.at(-1);

async function conflict(t) {
  const state = await prepareSharedGroup(t, 690, [leader, member]);
  const { flows, stores } = state;
  const make = flows.makeAttempt.bind(flows);
  t.mock.method(flows, 'makeAttempt', (...args) => {
    const attempt = make(...args);
    if (args[1].id === member) attempt.id = attemptId;
    return attempt;
  });
  const save = stores.saveFlow.bind(stores);
  let conflictCode;
  t.mock.method(stores, 'saveFlow', (input) => {
    if (input.issueId === member && publish(input.flow)?.status === 'blocked')
      return save({ ...input, owner: undefined }).catch((error) => {
        conflictCode = error.code;
        throw error;
      });
    return save(input);
  });
  interruptUpload(state);
  await launchGroup(state);
  const original = publish(flows.store.flowPublication(member).flow);
  const pending = last(state, member);
  t.diagnostic(
    JSON.stringify({
      conflictCode,
      original: original.summary,
      id: original.id,
      pending: pending.status,
      failure: pending.confirmationFailure,
      entries: (await entries(state)).map((e) => [e.issue, e.state]),
    })
  );
  assert.equal(conflictCode, 'STORE_CLAIMED');
  assert.equal((await entries(state))[0].state, 'paused');
  assert.equal(original.id, attemptId);
  assert.equal(original.status, 'blocked');
  assert.equal(original.summary, sharedPause);
  assert.equal(pending.status, 'uncertain');
  assert.equal(pending.confirmationFailure.status, 'blocked');
  await state.close();
  await open(t, state);
  state.flows.autoplay.set(leader, { mode: 'paused', userPaused: true });
  return { state, original };
}

async function tick({ flows }) {
  const jobs = [];
  flows.recoverSharedMembers((key, run) => jobs.push(run()), new AbortController().signal);
  await Promise.all(jobs);
  await settle({ flows });
}

test('#688 reconciles blocked Publish without repeating publication', async (t) => {
  const { state, original } = await conflict(t);
  const { flows, actors, boss } = state;
  const lead = actors.get(leader);
  const resume = t.mock.method(flows, 'resumeSharedPublish');
  await tick(state);
  await tick(state);
  assert.equal(publish((await state.stores.readIssue(member)).flow).status, 'blocked');
  assert.deepEqual(last(state, member), original);
  assert.equal(state.flows.store.pendingFlow(member), undefined);

  assert.equal(await boss.store.get('claims/' + member), null);
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(lead.pushes.length, 0);
  assert.equal(lead.events.length, 0);
  assert.equal(flows.autoplay.get(leader).userPaused, true);
  flows.autoplay.delete(leader);
  await tick(state);
  assert.equal(resume.mock.calls[0].arguments[0].issue, leader);
  assert.equal(last(state).status, 'completed', last(state).summary);
  assert.equal(last(state, member).status, 'completed');
  assert.equal(lead.pushes.length, 1);
  assert.equal(lead.events.filter(([event]) => event === 'publish').length, 1);
  t.diagnostic(
    'Two recovery passes confirmed the blocked result with zero pushes. The eligible lead then published once.'
  );
});

async function hold(state, mode) {
  const { boss, stores, flows } = state;
  const owner = (await boss.store.get('claims/' + member)).value;
  if (mode === 'Pause') return flows.autoplay.set(member, { mode: 'paused', userPaused: true });
  if (mode === 'Stop')
    return stores.requestStop({ issueId: member, attemptId, ownerToken: owner.token, operationId: 'stop-member' });
  if (mode === 'replacement token') {
    await boss.store.release(owner, 'release-member');
    return boss.store.acquire({ ...owner, token: 'replacement' }, 'replace-member');
  }
  const { flow } = await stores.readIssue(member);
  flow.updatedBy = 'another edit';
  await stores.saveFlow({
    issueId: member,
    flow,
    owner,
    expectedRevision: flow.revision,
    operationId: 'advance-revision',
  });
  assert.ok((await stores.readIssue(member)).flow.revision > flows.store.flowPublication(member).flow.revision);
}

for (const mode of ['replacement token', 'stale revision', 'Pause', 'Stop']) {
  test('#688 preserves ' + mode + ' during blocked Publish recovery', async (t) => {
    const { state, original } = await conflict(t);
    await hold(state, mode);
    const { stores, boss, flows, actors } = state;
    const claim = () => boss.store.get('claims/' + member);
    const before = await claim();
    await tick(state);
    assert.deepEqual(await claim(), before);
    assert.equal(publish((await stores.readIssue(member)).flow).status, 'running');
    assert.equal(last(state, member).status, 'uncertain');
    assert.deepEqual(publish(flows.store.flowPublication(member).flow), original);
    assert.equal(await boss.store.get('operations/finish-' + attemptId), null);
    assert.equal(actors.get(leader).events.length, 0);
    assert.equal(actors.get(leader).pushes.length, 0);
    if (mode === 'Pause') assert.equal(flows.autoplay.get(member).userPaused, true);
    if (mode === 'Stop') assert.ok(before.value.stopRequested);
  });
}
