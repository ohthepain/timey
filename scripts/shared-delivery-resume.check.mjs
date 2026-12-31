import assert from 'node:assert/strict';
import { test } from 'node:test';
import { merge, seed, setup } from './shared-recovery-fixture.mjs';
import { sharedResume } from './factory-ui/shared-delivery-resume.mjs';
import { deliveryTargetKey } from './factory-ui/boss-ready-delivery.mjs';

async function paused(t) {
  const {
    factory,
    actors: [lead, ...members],
    result,
  } = await setup(t);
  await assert.rejects(
    merge(lead, () => {
      throw Error('database timeout');
    }),
    /database timeout/
  );
  for (const actor of [lead, ...members]) await seed(factory.stores, actor);
  const { flows, stores } = factory;
  await stores.refresh();
  const { id, leader } = result.sharedDelivery;
  flows.observer.observe = async () => ({
    pr: { number: result.pr, head: result.head, url: result.url, branch: 'dev', state: 'open' },
  });
  const target = await stores.coordination.get(deliveryTargetKey(result.sharedDelivery));
  const group = target.value.deliveryGroups[id];
  assert.equal(target.value.deliveries.find((item) => item.issue === leader).state, 'paused');
  const offer = () => sharedResume(flows, { ...group, state: 'paused' });
  const action = await offer();
  assert.ok(action, 'expected a retryable lead');
  const resume = (input = action) => flows.action(input, { manual: true });
  return { action, flows, offer, resume, member: members[0].ctx.issue.id };
}

test('Shared Queue Resume refuses stale membership, approval, stops and unknown GitHub state', async (t) => {
  const { action, flows, offer, resume, member } = await paused(t);
  const { issueId } = action;
  for (const patch of [{ id: 'another-group' }, { targetRevision: 'stale' }]) {
    await assert.rejects(
      resume({ ...action, sharedResume: { ...action.sharedResume, ...patch } }),
      /Shared delivery changed/
    );
  }
  flows.autoplay.set(member, { mode: 'waiting' });
  assert.equal(await offer(), undefined);
  await assert.rejects(resume(), /Shared delivery changed/);
  flows.autoplay.delete(member);
  const observer = flows.observer;
  flows.observer = { observe: async () => ({ remoteError: 'unreachable' }) };
  assert.equal(await offer(), undefined);
  await assert.rejects(resume(), /Shared delivery changed/);
  const { pr } = await observer.observe();
  flows.observer = { observe: async () => ({ pr: { ...pr, head: '0'.repeat(40) } }) };
  assert.equal(await offer(), undefined);
  await assert.rejects(resume(), /Shared delivery changed/);
  flows.observer = observer;
  flows.autoplay.set(issueId, { mode: 'paused', userPaused: true });
  assert.equal(await offer(), undefined);
  await assert.rejects(resume(), /Shared delivery changed/);
  flows.autoplay.delete(issueId);
  const flow = flows.read(flows.selected(issueId));
  flow.blocks.at(-1).attempts.at(-1).result = { humanInput: { kind: 'pr-review', message: 'Review required' } };
  await flows.store.save(flow, flow.revision);
  assert.equal(await offer(), undefined);
  await assert.rejects(resume(), /flow changed/i);
  assert.equal(await flows.runCapacity.queue().find(issueId), undefined);
});

test('One guarded Resume enters Boss Run even when the same Queue control is clicked twice', async (t) => {
  const { action, flows, offer, resume } = await paused(t);
  const queue = flows.runCapacity.queue();
  await queue.configure(1);
  const ticket = await queue.request({
    kind: 'route',
    issueId: '20261227T194851824-67ac29e458c74947',
    blockId: 'work',
    title: 'Occupy capacity',
  });
  assert.ok(await queue.grant(ticket, 'fixture'));
  const results = await Promise.allSettled([resume(), resume()]);
  assert.equal(
    results.filter((r) => r.status === 'fulfilled').length,
    1,
    results.map((r) => r.reason?.stack).join('\n')
  );
  const rejected = results.find((r) => r.status === 'rejected').reason;
  assert.equal(rejected.code, 'BOSS_RUN_REQUESTED');
  const requests = (await queue.read()).entries.filter(({ issueId }) => issueId === action.issueId);
  assert.equal(requests.length, 1);
  const [accepted] = requests;
  assert.equal(accepted.state, 'queued');
  assert.equal(accepted.revision, action.revision);
  assert.equal(accepted.resumeGuard.revision, action.sharedResume.targetRevision);
  assert.equal(await offer(), undefined);
  t.diagnostic(
    JSON.stringify({
      lead: action.issueId,
      request: accepted.id,
      runner: accepted.runnerId,
      competing: rejected.message,
    })
  );
});
