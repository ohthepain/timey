import assert from 'node:assert/strict';
import test from 'node:test';
import { mergedDelivery } from './factory-ui/merged-issue.mjs';
import { matchesDeliveredMerge, resolvedDelivery } from './factory-ui/issue-resolution.mjs';
import { reconcileDelivery } from './factory-ui/reconcile-delivery.mjs';
import { landed, merge, open, seed, setup } from './shared-recovery-fixture.mjs';

test('Close reconciles a persisted shared leader after restart', async (t) => {
  const {
    factory,
    shared,
    runners,
    actors: [lead],
    result,
  } = await setup(t);
  const outcome = await merge(lead, () => ({
    result: {
      ...landed(lead, result),
      mergeOrigin: 'factory-confirmed',
      mergedAt: new Date().toISOString(),
      tree: lead.git('rev-parse', result.head + '^{tree}'),
    },
  }));
  lead.ctx.block.attempts.push({ ...lead.ctx.attempt, status: 'completed', result: outcome.result });
  await seed(factory.stores, lead);
  await factory.close();
  const { stores, flows } = await open(t, shared.root, runners);
  const { id } = lead.ctx.issue;
  const { flow } = await stores.readIssue(id);
  const saved = mergedDelivery(flow);
  const key = 'boss/deliveries/' + saved.sharedDelivery.id;
  const { value: group } = await stores.coordination.get(key);
  assert.ok(matchesDeliveredMerge(group.receipt));
  assert.deepEqual(group.receipt.sharedDelivery, saved.sharedDelivery);
  assert.equal(group.receipt.revision, saved.revision);
  assert.deepEqual(saved.delivered, group.receipt.delivered);
  const review = (input, archive) => {
    const cache = new Map();
    if (archive) cache.set(key, { value: archive });
    return reconcileDelivery(flows, { id }, input, cache, { remote: true });
  };
  const original = structuredClone(flow);
  assert.equal(resolvedDelivery(await review(flow)).revision, saved.revision);
  const legacy = structuredClone(flow);
  delete mergedDelivery(legacy).delivered;
  const snapshot = structuredClone(legacy);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await review(legacy), snapshot);
    assert.deepEqual(legacy, snapshot);
  }
  await checkConflicts(t, review, legacy, group);
  assert.deepEqual(flow, original);
  assert.deepEqual((await stores.readIssue(id)).flow, original);
  assert.deepEqual((await stores.coordination.get(key)).value, group);
  assert.deepEqual(runners.operations, []);
});

async function checkConflicts(t, review, legacy, group) {
  for (const [name, change, message] of conflicts) {
    await t.test(name, async () => {
      const flow = structuredClone(legacy);
      const archive = structuredClone(group);
      change(mergedDelivery(flow), archive.receipt, archive);
      await assert.rejects(review(flow, archive), message);
    });
  }
}

const conflicts = [
  ['wrong head parent with matching tree', (_, r) => (r.delivered.parents[1] = 'wrong'), /shared head/],
  ['wrong target parent', (_, r) => (r.delivered.parents[0] = 'wrong'), /shared head/],
  ['changed saved revision', (s) => (s.revision = 'other'), /membership or merge changed/],
  ['changed saved tree', (s) => (s.tree = 'other'), /tree or target changed/],
  ['conflicting saved target', (s) => (s.target = 'other'), /tree or target changed/],
  ['contradictory partial identity', (s) => (s.delivered = { commit: 'other' }), /shared head/],
  [
    'conflicting complete identity',
    (s, r) => (s.delivered = { ...r.delivered, parents: [s.head, s.target] }),
    /shared head/,
  ],
  ['unrelated archive', (_, r, g) => (g.id = r.sharedDelivery.id = 'other'), /membership changed/],
  ['conflicting archive', (_, r) => (r.tree = r.delivered.tree = 'other'), /tree or target changed/],
  ['changed PR', (_, r) => r.pr++, /linked PR/],
  ['missing archive receipt', (_, r, g) => delete g.receipt, /Shared receipt unavailable/],
  ['missing merge identity in both records', (_, r) => delete r.delivered, /shared head/],
];
