import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gitFixture } from './git-fixture.mjs';
import { FlowRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { ensureProjectStores, closeProjectStores } from './factory-ui/stores/runtime.mjs';

async function setup(t) {
  const { root } = gitFixture(t, 'retro-priority-');
  const service = { root };
  await ensureProjectStores(service, { fresh: true });
  t.after(() => closeProjectStores(service));
  const capacity = new FlowRunCapacity({ service, active: new Map() });
  const queue = capacity.queue();
  await queue.configure(2);
  const request = (issueId) => queue.request({ kind: 'action', issueId });
  const grant = (ticket) => queue.grant(ticket, capacity.session);
  return { capacity, queue, request, grant };
}

test('a waiting Retro gets the next slot while regular work keeps running and can use spare slots', async (t) => {
  const { capacity, queue, request, grant } = await setup(t);
  const running = await grant(await request('running'));
  const finishing = await grant(await request('finishing'));
  const regular = await request('regular');
  assert.equal(await grant(regular), undefined);
  const release = Promise.withResolvers();
  const retro = capacity.submit(
    { kind: 'internal', issueId: 'review', blockId: 'closure-retro' },
    () => release.promise,
    { wait: true }
  );
  try {
    await waitFor('queued');
    await queue.transition(finishing);
    assert.equal(await grant(regular), undefined);
    await waitFor('granted');
    assert.deepEqual(await queue.find('running'), running);
    await queue.transition(running);
    assert.ok(await grant(regular));
  } finally {
    release.resolve();
    await retro;
  }
  async function waitFor(state) {
    for (let i = 0; i < 100; i++) {
      if ((await queue.find('review'))?.state === state) return;
      await delay(50);
    }
    assert.fail('Retro never reached ' + state);
  }
});

test('only eligible Retros reserve slots and regular work can take the surplus', async (t) => {
  const { queue, request, grant } = await setup(t);
  const retro = (issueId) => queue.request({ kind: 'internal', issueId, blockId: 'closure-retro' });
  const ready = await retro('ready');
  const busy = await retro('busy');
  const key = 'claims/busy';
  const owner = { issueId: 'busy', runnerId: queue.store.runnerId, attemptId: 'other', token: 'held' };
  await queue.store.commit('claim-busy', [{ key, revision: null }], [{ key, value: owner }]);
  assert.equal(await grant(busy), undefined);
  assert.ok(await grant(await request('regular')));
  assert.equal(await grant(await request('overflow')), undefined);
  assert.ok(await grant(ready));
});
