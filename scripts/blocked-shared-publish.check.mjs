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
  t.mock.method(stores, 'saveFlow', (input) => {
    if (input.issueId === member && publish(input.flow)?.status === 'blocked')
      return save({ ...input, owner: undefined });
    return save(input);
  });
  interruptUpload(state);
  await launchGroup(state);
  const original = publish(flows.store.flowPublication(member).flow);
  const pending = last(state, member);
  t.diagnostic(
    JSON.stringify({
      original: original.summary,
      id: original.id,
      pending: pending.status,
      failure: pending.confirmationFailure,
      entries: (await entries(state)).map((e) => [e.issue, e.state]),
    })
  );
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
  await tick(state);
  assert.equal(publish((await state.stores.readIssue(member)).flow).status, 'blocked');
  assert.deepEqual(last(state, member), original);
  assert.equal(state.flows.store.pendingFlow(member), undefined);
});
