import assert from 'node:assert/strict';
import test from 'node:test';
import { heldReplacement, recoverySequence } from './boss-recovery-hosted-proof.mjs';

const config = {
  repository: 'fixture/recovery',
  batch: 'boss/batch/first',
  receiving: 'boss/batch/next',
  target: 'number_2',
  replacementPr: 4,
};
const originalCheck = 'factory-tests';

function checkpoint() {
  const pr = {
    number: 4,
    base: { repo: { full_name: config.repository }, ref: config.receiving, sha: 'next' },
    head: { sha: 'unfixed' },
    state: 'open',
    merged_at: null,
  };
  const failed = {
    base: 'next',
    revision: 'unfixed',
    snapshot_tree: 'unfixed-tree',
    passed: false,
    checks: [{ name: originalCheck, passed: false }],
  };
  const read = (_command, path) => {
    if (path.includes('/rules/'))
      return [
        [
          {
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: 'Batch contribution checks' }],
            },
          },
        ],
      ];
    if (path.includes('/branches/')) return { commit: { sha: 'next' } };
    if (path.includes('/git/commits/')) return { tree: { sha: 'unfixed-tree' } };
    return pr;
  };
  return { pr, failed, read, held: heldReplacement(config, failed, read) };
}

function recovered() {
  const { held } = checkpoint();
  const failure = { head: 'broken', tree: 'broken-tree', target: 'base', checks: [originalCheck] };
  const decision = {
    failure,
    repairStop: 'repair budget exhausted',
    rebuilt: 'rebuilt',
    culprit: 'fault',
    excluded: ['fault'],
    probes: [
      { candidate: { head: 'broken', tree: 'broken-tree', target: 'base' }, status: 'failed' },
      { issue: 'fault', status: 'passed' },
      { issue: 'healthy', status: 'failed' },
    ],
  };
  const batch = {
    issue: 'batch',
    included: { healthy: {} },
    rebuilds: [decision],
    deferrals: { fault: { deferralId: 'batch:broken', contribution: { pr: 2, revision: 'integrated' } } },
    delivery: {
      pr: 3,
      revision: 'delivered',
      target: 'base',
      tested: { commit: 'rebuilt', tree: 'rebuilt-tree' },
    },
  };
  const repair = {
    attempts: [
      {
        finishedAt: '2026-01-01',
        failure: {
          revision: { commit: 'broken', tree: 'broken-tree', comparisonTarget: 'base' },
          checks: [{ name: originalCheck }],
        },
      },
    ],
  };
  const replacement = {
    branch: config.receiving,
    number: 4,
    landed: 'rejoined',
    parents: ['next', 'fixed'],
    head: 'fixed',
    tree: 'fixed-tree',
    mergedAt: held.observedAt,
  };
  const pulls = {
    original: { number: 2, landed: 'integrated' },
    final: { number: 3, landed: 'delivered', parents: ['base', 'rebuilt'], head: 'rebuilt', tree: 'rebuilt-tree' },
    replacement,
  };
  const result = {
    pr: 4,
    revision: 'rejoined',
    target: 'next',
    rejoin: {
      target: 'next',
      candidate: { commit: 'fixed', tree: 'fixed-tree' },
      checks: [originalCheck],
      deferralId: 'batch:broken',
    },
  };
  const reports = [
    { revision: 'fixed', base: 'next', snapshot_tree: 'fixed-tree', checks: [{ name: originalCheck, passed: true }] },
  ];
  return { batch, repair, pulls, held, result, reports };
}

test('held checkpoint requires an open replacement and a failing check against the receiving batch', () => {
  const { pr, failed, read } = checkpoint();
  assert.throws(() => heldReplacement(config, { ...failed, base: 'stale' }, read));
  assert.throws(() => heldReplacement(config, { ...failed, passed: true }, read));
  assert.throws(() => heldReplacement(config, { ...failed, revision: 'other' }, read));
  assert.throws(() => heldReplacement(config, { ...failed, snapshot_tree: 'other' }, read));
  assert.throws(() =>
    heldReplacement(config, failed, (...args) =>
      args[1].includes('/pulls/') ? { ...pr, state: 'closed' } : read(...args)
    )
  );
});

test('collection binds guarded repair and deferral to the rebuilt delivery and qualified replacement', () => {
  function verify({ batch, repair, pulls, held, result, reports }) {
    return recoverySequence(batch, repair, pulls, held, result, reports);
  }
  assert.equal(verify(recovered()).rejoin.deferralId, 'batch:broken');
  for (const change of [
    (f) => {
      f.repair.attempts = [];
    },
    (f) => {
      f.batch.rebuilds[0].probes[0].status = 'passed';
    },
    (f) => {
      f.batch.included.fault = {};
    },
    (f) => {
      f.batch.delivery.tested.tree = 'wrong-tree';
    },
    (f) => {
      f.held.pr = 9;
    },
    (f) => {
      f.reports[0].checks[0].skipped = true;
    },
    (f) => {
      f.reports[0].base = 'wrong-target';
    },
    (f) => {
      f.result.rejoin.deferralId = 'different';
    },
  ]) {
    const f = recovered();
    change(f);
    assert.throws(() => verify(f));
  }
});
