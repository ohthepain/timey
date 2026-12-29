import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, until } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';

async function interruptedPublish(t) {
  const members = ['A', 'B'];
  const gate = Promise.withResolvers();
  const seen = [];
  const ctx = await fixture(t, async ({ issue, block }) => {
    seen.push(issue.id + ' ' + block.kind);
    if (block.kind === 'publish') {
      await gate.promise;
      return { summary: 'Published', result: { pr: 628, sharedDelivery: { id: 'ab', members, leader: 'A' } } };
    }
    if (block.kind === 'merge')
      return { status: 'blocked', summary: 'Wait for approval', result: { mergeConfirmation: true } };
    return { summary: 'Done' };
  });
  const { open, queue, stores, seed, service } = ctx;
  await queue.configure(null);
  for (const id of members) await seed(id, 'backlog', null, { delivery: true });
  await stores.refresh();
  const flows = open();
  for (const issueId of members) await flows.action({ action: 'play', issueId });
  await until(
    () => seen.filter((e) => e.endsWith('publish')).length,
    (n) => n === 2
  );
  const saved = structuredClone(flows.restartPlaybacks());
  service.serverControl = {
    allow() {
      throw Object.assign(Error('Automatic Update'), { code: 'FACTORY_ADMISSION_PAUSED' });
    },
  };
  const tasks = members.map((id) => flows.active.get(id).task);
  gate.resolve();
  await Promise.all(tasks);
  delete service.serverControl;
  assert.equal(seen.length, 4);
  return { ...ctx, flows, saved, seen };
}
for (const hold of [false, true]) {
  test(
    hold ? 'a paused follower fences the saved Update replay' : 'restore PR 628 after loss of the Publish callback',
    async (t) => {
      const { open, flows, saved, seen } = await interruptedPublish(t);
      if (hold) await flows.action({ action: 'pause', issueId: 'B' });
      flows.close();
      const next = open();
      if (hold) await next.resumeRestartPlaybacks(saved);
      await Promise.all([pumpRunCapacity(next.runCapacity), pumpRunCapacity(next.runCapacity)]);
      await until(
        () => next.active.size,
        (n) => n === 0
      );
      t.diagnostic(JSON.stringify(seen));
      assert.deepEqual(seen.filter((e) => e.endsWith('merge')).sort(), hold ? [] : ['A merge', 'B merge']);
    }
  );
}

test('Stop survives two restarts, another member resuming, and a delayed Update callback', async (t) => {
  const { flows, saved, open, seen } = await interruptedPublish(t);
  await flows.action({ action: 'stop', issueId: 'A' });
  await flows.action({ action: 'pause', issueId: 'B' });
  flows.close();
  const restarted = open();
  await restarted.resumeRestartPlaybacks(saved);
  await restarted.action({ action: 'play', issueId: 'B' });
  await until(
    () => restarted.runCapacity.slots.size,
    (n) => !n
  );
  restarted.close();
  const replacement = open();
  await replacement.resumeRestartPlaybacks(saved);
  await pumpRunCapacity(replacement.runCapacity);
  assert.equal(seen.length, 4);
  await replacement.action({ action: 'play', issueId: 'A' });
  await until(() => seen.includes('A merge'), Boolean);
  await until(
    () => replacement.active.size,
    (n) => !n
  );
  assert.equal(seen.filter((x) => x === 'A merge').length, 1);
});

test('an explicit Pause during a delayed Play wins before the initial Work request', async (t) => {
  const seen = [];
  const { open, seed, stores, queue } = await fixture(t, async ({ block }) => {
    seen.push(block.kind);
    return { summary: 'Done' };
  });
  await seed('A', 'backlog', null, { delivery: true });
  await stores.refresh();
  const flows = open();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(
    flows.githubSync,
    'context',
    async () => {
      waiting.resolve();
      await release.promise;
    },
    { times: 1 }
  );
  const play = flows.action({ action: 'play', issueId: 'A' });
  await waiting.promise;
  await flows.action({ action: 'pause', issueId: 'A' });
  release.resolve();
  await assert.rejects(play, { code: 'STORE_CONFLICT' });
  assert.equal(await queue.find('A'), undefined);
  assert.deepEqual(seen, []);
});
