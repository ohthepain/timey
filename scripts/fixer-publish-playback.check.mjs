import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureProject, startFactory, waitFor } from './fixer-fixture.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { bindPlayback, decidePlayback, readPlayback } from './factory-ui/route-playback.mjs';

const issueId = '20270102T170908702-28730f6495814456';
const workId = '5244caec-5707-45b0-a998-a2b13ea0c80c';
const publishId = '1cdd2635-f345-4549-8a3f-995f0da8cd3f';
const head = 'a28ddaff7aa51cd0c2066d4a7f0e10250c176ef8';
const runId = 'route-762';

async function admit(stores, flow, kind, id, generation) {
  const block = flow.blocks.find((b) => b.kind === kind);
  const attempt = { id, startedAt: new Date().toISOString() };
  await bindPlayback(stores, flow, block, attempt, generation);
  return (
    await stores.beginAttempt({
      issueId,
      blockId: block.id,
      flow,
      expectedRevision: flow.revision,
      operationId: 'attempt-' + id,
      attempt,
    })
  ).owner;
}

async function interrupted(t, scenario) {
  const fixture = fixtureProject(t, [{ id: issueId, number: 762, title: 'Recover Merge' }]);
  const path = join(fixture.root, '.issues/flows', issueId, 'flow.json');
  const flow = JSON.parse(readFileSync(path, 'utf8'));
  const work = flow.blocks[1];
  flow.blocks.push(
    { ...makeBlock('publish', [work.id]), id: 'publish' },
    { ...makeBlock('merge', ['publish']), id: 'merge' }
  );
  writeFileSync(path, JSON.stringify(flow));
  const calls = [];
  const {
    service: { flows, fixer },
    stores,
  } = await startFactory(
    fixture,
    async ({ block }) => {
      calls.push(block.kind);
      return { status: 'completed', summary: 'Finished in fixture.' };
    },
    { fixer: { manual: true, advise: () => ({ action: 'wait', findings: 'No change.', next: 'Observe' }) } }
  );
  const generation = await decidePlayback(stores, flow, 'play', undefined, runId);
  const owner = await admit(stores, flow, 'work', workId, generation);
  const completed = await stores.finishAttempt(owner, {
    operationId: (scenario === 'missing receipt' ? 'other-' : 'finish-') + workId,
    result: { id: workId, status: 'completed', result: { head } },
    route: { mode: 'playing', blockId: work.id, runId, playbackGeneration: generation },
  });
  await stores.refresh({ issueIds: [issueId] });
  const id = fixer.report({
    issueId,
    issueNumber: 762,
    issueTitle: 'Recover Merge',
    runId: { newer: runId, automatic: runId, 'different assignment': 'unrelated' }[scenario] ?? workId,
    blockKind: 'work',
    blockId: work.id,
    attemptId: workId,
    code: 'STORE_UNAVAILABLE',
    message: 'Lost storage.',
    database: true,
  });
  const assignment = () => fixer.assignments().find((row) => row.id === id);
  t.mock.method(
    flows,
    'fixerResume',
    () => {
      throw Object.assign(Error('Interrupted'), { code: 'BOSS_RUN_REQUESTED' });
    },
    { times: 1 }
  );
  await fixer.tick();
  assert.equal(assignment().operations[0].status, 'pending');
  const publish = await admit(stores, completed, 'publish', publishId, generation);
  await fixer.tick();
  assert.equal(assignment().operations[0].status, 'reconciled');
  const published = await stores.finishAttempt(publish, {
    operationId: 'finish-' + publishId,
    result: { id: publishId, status: 'completed', result: { head, pr: 705, target: 'number_2' } },
  });
  await stores.refresh({ issueIds: [issueId] });
  assert.deepEqual(published.blocks.at(-1).attempts, []);
  const ready = await flows.fixerState(assignment());
  if (['missing receipt', 'different assignment'].includes(scenario))
    return { assignment, flows, fixer, stores, calls, ready, generation };
  assert.equal(ready.confirmation, 'finish-' + workId);
  assert.equal(ready.status, 'retryable', ready.reason);
  assert.equal(ready.blockId, 'merge');
  await changePlayback(stores, published, scenario);
  if (['pause', 'stop'].includes(scenario)) fixer.control(issueId, scenario);
  if (scenario === 'approval') {
    const selected = flows.selected.bind(flows);
    t.mock.method(flows, 'selected', (id) => ({ ...selected(id), state: 'needs-approval' }));
  }
  return { assignment, flows, fixer, stores, calls, ready, generation };
}

async function changePlayback(stores, published, scenario) {
  const previous = await readPlayback(stores, issueId);
  const action = { newer: 'play', manual: 'manual', 'saved pause': 'pause', 'saved stop': 'stop' }[scenario];
  if (action) return decidePlayback(stores, published, action, previous, action === 'play' ? runId : undefined);
  const change = {
    owner: { runId: 'another' },
    route: { route: 'changed' },
    publication: { publishAttempt: 'replaced' },
  }[scenario];
  if (change)
    await stores.coordination.commit(
      'change-playback',
      [{ key: previous.key, revision: previous.revision }],
      [{ key: previous.key, value: { ...previous.value, ...change } }]
    );
}

for (const scenario of [
  'resume',
  'automatic',
  'missing receipt',
  'different assignment',
  'owner',
  'route',
  'publication',
  'saved pause',
  'saved stop',
  'newer',
  'manual',
  'pause',
  'stop',
  'approval',
]) {
  test('Fixer #762 after confirmed Work and Publish / ' + scenario, async (t) => {
    const { assignment, flows, fixer, stores, calls, ready, generation } = await interrupted(t, scenario);
    const saved = await readPlayback(stores, issueId);
    const resumes = ['resume', 'automatic'].includes(scenario);
    if (scenario === 'automatic') {
      await fixer.tick();
      assert.equal(assignment().operations.at(-1).receipt?.status, 'resumed');
    } else if (resumes) {
      const outcome = await flows.fixerResume(assignment(), ready);
      assert.equal(outcome.status, 'resumed');
    } else {
      assert.notEqual((await flows.fixerState(assignment())).status, 'retryable');
      assert.notEqual((await flows.fixerResume(assignment(), ready)).status, 'resumed');
    }
    if (resumes) await waitFor(() => calls.length && !flows.active.has(issueId), 'Merge completion');
    await fixer.tick();
    await fixer.tick();
    const { flow } = await stores.readIssue(issueId);
    assert.deepEqual(calls, resumes ? ['merge'] : []);
    assert.deepEqual(
      flow.blocks.slice(1, 3).map((b) => b.attempts.map((a) => a.id)),
      [[workId], [publishId]]
    );
    const merges = flow.blocks.at(-1).attempts;
    if (resumes) {
      assert.equal(merges.length, 1);
      assert.equal(merges[0].playbackGeneration, generation);
      assert.equal(merges[0].fixerRunId, runId);
    } else {
      assert.deepEqual(merges, []);
      if (['pause', 'stop'].includes(scenario)) assert.equal(fixer.isIssueHeld(issueId), true);
      if (scenario === 'approval') assert.equal(flows.selected(issueId).state, 'needs-approval');
      assert.deepEqual(await readPlayback(stores, issueId), saved);
    }
  });
}
