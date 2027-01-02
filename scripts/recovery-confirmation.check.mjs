import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixtureProject, waitFor } from './fixer-fixture.mjs';
import { crashCode, issue, openBoundary, records } from './restart-boundary-fixture.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { savedAttemptFinish } from './factory-ui/flow-merge-recovery.mjs';
import { sameOwner } from './factory-ui/stores/coordination.mjs';

const fixtureUrl = new URL('./restart-boundary-fixture.mjs', import.meta.url);
const claimKey = 'claims/' + issue.id;
const approvalKey = 'fixture/approval/' + issue.id;
const observationKey = 'fixture/pr/42';

async function interruptedPublish(t) {
  const fixture = fixtureProject(t, [{ ...issue, block: 'publish' }]);
  const { root } = fixture;
  const script =
    "const {interrupt}=await import(process.argv[1]); await interrupt(process.argv[2],'publish','external')";
  await assert.rejects(
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, fixtureUrl.href, root], {
      timeout: 30000,
    }),
    (error) => {
      assert.equal(error.code, crashCode, error.stderr);
      return true;
    }
  );
  const writer = acquireProjectWriter(root);
  t.after(() => writer.close());
  const { service, stores } = await openBoundary(fixture, 'publish');
  await waitFor(() => !service.bossBusy(), 'replacement startup');
  const writes = records(root, 'writes');
  assert.equal(writes.length, 1);
  const [owner] = records(root, 'original');
  const { coordination } = stores;
  const claim = await coordination.owned(owner);
  const { flow } = await stores.readIssue(issue.id);
  const attempts = flow.blocks.find((b) => b.kind === 'publish').attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].id, owner.attemptId);
  assert.equal(attempts[0].status, 'running');
  assert.equal(await savedAttemptFinish(stores, owner.attemptId), undefined);
  const provider = service.flows.deliveryProvider();
  const pr = await provider.inspect(42);
  assert.deepEqual(pr, writes[0]);
  const identity = { number: pr.number, head: pr.head.sha, base: pr.base.ref };
  const approval = { attemptId: owner.attemptId, approved: true, ...identity };
  await coordination.commit(
    'fixture-inspection',
    [approvalKey, observationKey].map((key) => ({ key, revision: null })),
    [
      { key: approvalKey, value: approval },
      { key: observationKey, value: identity },
    ]
  );
  const inspected = await Promise.all([approvalKey, observationKey].map((key) => coordination.get(key)));
  assert.deepEqual(
    inspected.map((row) => row.value),
    [approval, identity]
  );
  const options = {
    operationId: 'finish-' + owner.attemptId,
    recoveryRevision: flow.revision,
    recoveryChecks: inspected.map(({ key, revision }) => ({ key, revision })),
    result: {
      id: owner.attemptId,
      status: 'completed',
      summary: 'Confirmed original publication',
      endedAt: new Date().toISOString(),
      result: { pr: identity.number, head: identity.head, target: identity.base },
    },
  };
  return { stores, root, owner, claim, flow, options, writes };
}

function onlyOriginalWrite({ root, writes }) {
  assert.deepEqual(records(root, 'writes'), writes);
  assert.deepEqual(records(root, 'calls'), ['publish']);
}

async function unchanged(state, expectedClaim = state.claim) {
  const { stores, flow, owner } = state;
  onlyOriginalWrite(state);
  const current = await stores.readIssue(issue.id);
  const receipt = await savedAttemptFinish(stores, owner.attemptId);
  const claim = await stores.coordination.get(claimKey);
  assert.deepEqual(
    {
      attempt: current.flow.blocks.at(-1).attempts.at(-1).id,
      revision: current.flow.revision,
      receipt: receipt?.status,
      claim: claim?.revision,
    },
    { attempt: owner.attemptId, revision: flow.revision, receipt: undefined, claim: expectedClaim.revision }
  );
  assert.deepEqual(current.flow, flow);
  assert.deepEqual(claim, expectedClaim);
}

test('Recovery rejects a foreign result even with the original claim and finish ID', async (t) => {
  const state = await interruptedPublish(t);
  const { stores, owner, options } = state;
  const foreign = { ...options.result, id: 'another-attempt' };
  const error = await stores.finishAttempt(owner, { ...options, result: foreign }).then(
    () => null,
    (e) => e
  );
  await unchanged(state);
  assert.equal(error?.code, 'STORE_OPERATION_MISMATCH');
});

const races = [
  [
    'ownership transfer',
    claimKey,
    (value) => ({ ...value, runnerId: 'replacement-runner', token: 'replacement-token' }),
  ],
  ['approval withdrawn', approvalKey, (value) => ({ ...value, approved: false })],
  ['external head replaced', observationKey, (value) => ({ ...value, head: '0'.repeat(40) })],
];

async function raceAtCommit(t, state, key, change, restore) {
  const { coordination } = state.stores;
  const original = await coordination.get(key);
  const commit = coordination.commit.bind(coordination);
  const gate = state.options.operationId + '/atomic';
  let raced;
  t.mock.method(coordination, 'commit', async (operation, ...rest) => {
    if (operation === gate && !raced) {
      const replace = async (row, value, step) => {
        await commit('fixture-' + step, [{ key, revision: row.revision }], [{ key, value }]);
        const next = await coordination.get(key);
        assert.deepEqual(next.value, value);
        assert.notEqual(next.revision, row.revision);
        return next;
      };
      raced = await replace(original, change(original.value), 'change');
      if (restore) raced = await replace(raced, original.value, 'restore');
    }
    return commit(operation, ...rest);
  });
  const error = await state.stores.finishAttempt(state.owner, state.options).then(
    () => null,
    (e) => e
  );
  assert.ok(raced, 'The competing write must land before confirmation');
  assert.deepEqual(await coordination.get(key), raced);
  await unchanged(state, key === claimKey ? raced : state.claim);
  assert.equal(error?.code, 'STORE_CONFLICT');
}

for (const [name, key, change] of races) {
  for (const restore of [false, true]) {
    test('Recovery refuses stale inspection after ' + name + (restore ? ' and restoration' : ''), async (t) => {
      const state = await interruptedPublish(t);
      await raceAtCommit(t, state, key, change, restore);
    });
  }
}

test('Matching confirmation and its replay commit one finish and preserve one external write', async (t) => {
  const state = await interruptedPublish(t);
  const { stores, owner, options, flow } = state;
  await stores.finishAttempt(owner, options);
  const first = await stores.readIssue(issue.id);
  const receipt = await savedAttemptFinish(stores, owner.attemptId);
  assert.equal(receipt.status, 'confirmed');
  assert.ok(sameOwner(receipt.input.owner, owner));
  assert.equal(first.flow.revision, flow.revision + 1);
  const attempts = first.flow.blocks.find((b) => b.kind === 'publish').attempts;
  assert.deepEqual(
    attempts.map((a) => [a.id, a.status]),
    [[owner.attemptId, 'completed']]
  );
  assert.equal(await stores.coordination.get(claimKey), null);
  await stores.finishAttempt(owner, options);
  assert.deepEqual((await stores.readIssue(issue.id)).flow, first.flow);
  assert.deepEqual(await savedAttemptFinish(stores, owner.attemptId), receipt);
  onlyOriginalWrite(state);
});
