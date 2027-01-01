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
  const cache = new Map();
  t.diagnostic(JSON.stringify({ saved, archive: group.receipt }));
  try {
    const reviewed = await reconcileDelivery(flows, { id }, flow, cache, { remote: true });
    assert.equal(resolvedDelivery(reviewed).revision, saved.revision);
  } finally {
    t.diagnostic(JSON.stringify([...cache.keys()]));
  }
});
