import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './run-queue-fixture.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';

test('First Start records Play and queues a revision-zero route until capacity frees', async (t) => {
  const issueId = '20261231-theme-picker';
  const started = [];
  const finish = Promise.withResolvers();
  const { stores, queue, open } = await fixture(t);
  await stores.importIssue({
    id: issueId,
    report: `---\nid: ${issueId}\ntitle: Theme picker\nstate: backlog\ncreated: 2026-12-31T03:00:00Z\n---\n\n## Original request\n\nChoose theme.\n`,
    storeId: 'files',
    operationId: 'theme',
  });
  await stores.refresh();
  const flows = open();
  flows.clarify = async () => {
    started.push(issueId);
    await finish.promise;
    return { status: 'blocked', summary: 'Fixture finished' };
  };
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), 'other');
  assert.ok(holder);
  assert.ok(!(await queue.store.get('flows/' + issueId)));
  try {
    const error = await flows.action({ action: 'play', issueId }, { storesReady: true }).then(
      () => null,
      (e) => e
    );
    const playback = await queue.store.get('route-playback/' + issueId);
    assert.equal(playback?.value.action, 'play');
    const tickets = (await queue.read()).entries.filter((row) => row.issueId === issueId);
    t.diagnostic(JSON.stringify({ play: playback.value.action, tickets: tickets.length, error: error?.message }));
    assert.equal(tickets.length, 1);
    assert.ifError(error);
    const [ticket] = tickets;
    assert.equal(ticket.revision, 0);
    assert.equal(ticket.playbackGeneration, playback.value.generation);
    assert.equal(ticket.reason, 'Waiting for Run capacity.');
    assert.equal(ticket.state, 'queued');
    assert.deepEqual(started, []);
    await queue.transition(holder);
    await pumpRunCapacity(flows.runCapacity);
    await until(
      () => started,
      (items) => items.length > 0
    );
    await pumpRunCapacity(flows.runCapacity);
    assert.deepEqual(started, [issueId]);
    const granted = await queue.find(issueId);
    assert.equal(granted.state, 'granted');
    assert.equal(granted.id, ticket.id);
    t.diagnostic(JSON.stringify({ state: granted.state, workers: started.length }));
  } finally {
    finish.resolve();
    await flows.active.get(issueId)?.task;
  }
});

for (const [scenario, saved, revision, race] of [
  ['missing nonzero', null, 1, false],
  ['stale revision', 2, 1, false],
  ['concurrent creation', null, 0, true],
  ['concurrent modification', 1, 1, true],
]) {
  test('Reject a stale Run request after ' + scenario, async (t) => {
    const { queue } = await fixture(t);
    const { store } = queue;
    const issueId = 'theme';
    const key = 'flows/' + issueId;
    const intent = { kind: 'route', issueId, revision, playbackGeneration: 'current', runId: 'run' };
    const playback = { issueId, action: 'play', generation: 'current', runId: 'run' };
    const writes = [{ key: 'route-playback/' + issueId, value: playback }];
    if (saved !== null) writes.push({ key, value: { revision: saved } });
    await store.commit(
      'fixture',
      writes.map(({ key }) => ({ key, revision: null })),
      writes
    );
    let raced = false;
    const commit = store.commit.bind(store);
    t.mock.method(store, 'commit', async (id, expected, changes) => {
      if (race && !raced) {
        raced = true;
        await commit(
          'writer',
          [{ key, revision: (await store.get(key))?.revision ?? null }],
          [{ key, value: { revision, changed: true } }]
        );
      }
      return commit(id, expected, changes);
    });
    await assert.rejects(queue.request(intent), { code: 'BOSS_RUN_CANCELLED' });
    assert.equal(raced, race);
    assert.deepEqual((await queue.read()).entries, []);
  });
}
