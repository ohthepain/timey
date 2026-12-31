import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptanceBasis,
  acceptanceStatus,
  assessClosure,
  hostedProofDecision,
  deliveryFacts,
  watchEvidence,
} from './factory-ui/acceptance.mjs';
const flow = {
  blocks: [{ id: 'merge', kind: 'merge', attempts: [{ id: 'failed', status: 'blocked' }] }],
  target: { branch: 'number_2' },
  workspace: { checkout: 'fixture' },
};
test('Delivery separates active Merge blockers and keeps the raw attempt', () => {
  const active = deliveryFacts(flow, false);
  assert.equal(active.activeBlockers[0].status, 'blocked');
  const delivered = deliveryFacts(flow, true);
  assert.deepEqual(delivered.activeBlockers, []);
  assert.deepEqual(delivered.historicalAttempt, active.activeBlockers[0]);
});
test('A changed target, unavailable checks or missing mobile proof cannot reuse a ready review', async () => {
  const issue = { content: 'demo' };
  const status = (review) => acceptanceStatus(issue, flow, null, review);
  assert.equal(status().label, 'Acceptance not checked');
  const acceptance = await assessClosure({}, issue, flow, async () => ({}));
  const review = { basis: acceptanceBasis(issue, flow), acceptance, current: watchEvidence([]) };
  assert.equal(status(review).label, 'Ready to accept');
  assert.equal(acceptanceStatus(issue, { ...flow, target: { branch: 'other' } }, null, review).state, 'review');
  assert.equal(status({ ...review, current: () => false }).state, 'review');
  const unavailable = await assessClosure({}, issue, flow, async () => {
    throw Error('History unavailable');
  });
  assert.equal(unavailable.state, 'review');
  issue.human_checks = [{ kind: 'evidence', status: 'pending', title: 'Mobile screenshot' }];
  assert.equal(status().label, 'Acceptance blocked');
  assert.match(status().reason, /Mobile screenshot/);
});

test('a hosted proof exception is manual and specific to the reviewed Work request', async () => {
  const row = { check: 'Observe a real GitHub failure', status: 'missing', attemptId: 'work' };
  const proof = { outstandingHosted: [row] };
  const review = (featureProof, issue = {}) =>
    assessClosure({}, issue, flow, async () => ({ groupProof: { featureProof } }));
  const { hostedBasis } = await review(proof);
  assert.ok(hostedBasis);
  const input = { resolution: 'fixed', hostedProofException: hostedBasis, reason: 'No live failure.' };
  assert.throws(() => hostedProofDecision({ ...input, automatic: true }, proof), /explicitly accept/);
  assert.throws(() => hostedProofDecision({ ...input, reason: '   ' }, proof), /Enter a reason/);
  assert.throws(() => hostedProofDecision({ closeWithUnresolvedProof: true }, proof), /explicitly accept/);
  assert.equal(hostedProofDecision({ resolution: 'duplicate' }, proof), undefined);
  for (const changed of [
    { outstandingHosted: [] },
    { outstandingHosted: [{ ...row, check: 'Check another repair' }] },
    { outstandingHosted: [{ ...row, attemptId: 'new' }] },
    { outstandingHosted: [{ ...row, status: 'failed' }] },
    { ...proof, outstandingBrowser: [{ check: 'Observe UI' }] },
    { ...proof, current: { checks: [{ command: ['node', '--test'], status: 'failed' }] } },
  ]) {
    assert.throws(() => hostedProofDecision(input, changed), /explicitly accept/);
  }
  const pending = await review(proof, {
    human_checks: [{ kind: 'evidence', status: 'pending', title: 'Observe device' }],
  });
  assert.equal(pending.state, 'blocked');
  assert.equal(pending.hostedBasis, undefined);
});
