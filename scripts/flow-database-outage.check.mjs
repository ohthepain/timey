import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeBlock } from './factory-ui/flow-store.mjs';
import { fixtureProject, startFactory, waitFor } from './fixer-fixture.mjs';

const issue = { id: '20261228T020736340-65f89cdc0e14022d', number: 77, title: 'Publish after Work' };
const candidate = '559bec54cac1022a5a05eb2e406788c423cfada0';
const pr = { pr: 42, head: candidate, target: 'dev', url: 'https://example.test/pull/42', title: issue.title };
function timeout() {
  const postgresExplanation = 'Factory timed out opening a database connection.';
  return Object.assign(Error(postgresExplanation), {
    code: 'STORE_UNAVAILABLE',
    postgresExplanation,
    postgresReason: 'connection-timeout',
  });
}
function completedWork(t) {
  const fixture = fixtureProject(t, [issue]);
  const path = join(fixture.root, '.issues/flows', issue.id, 'flow.json');
  const flow = JSON.parse(readFileSync(path, 'utf8'));
  const work = flow.blocks[1];
  work.attempts.push({
    id: 'work-complete',
    status: 'completed',
    startedAt: '2026-12-28T02:07:36Z',
    endedAt: '2026-12-28T02:17:36Z',
    artifacts: { values: { candidate, candidateCommit: candidate, candidateUncommitted: false } },
  });
  for (const kind of ['publish', 'merge', 'close'])
    flow.blocks.push({ ...makeBlock(kind, [flow.blocks.at(-1).id]), id: kind });
  writeFileSync(path, JSON.stringify(flow));
  return fixture;
}
async function interruptPublication(t, atConfirmation) {
  const fixture = completedWork(t);
  const calls = [];
  const creates = [];
  let offline = true;
  const open = () =>
    startFactory(
      fixture,
      async ({ block, details }) => {
        calls.push(block.kind);
        if (block.kind !== 'publish') return { summary: 'Guarded Merge fixture' };
        if (!atConfirmation && offline) throw timeout();
        creates.push(details.candidateCommit);
        return { summary: 'Published', result: pr };
      },
      {
        fixer: {
          manual: true,
          advise: async () => ({ action: 'wait', findings: 'Fixture', next: 'Review ownership' }),
        },
      }
    ).then((factory) => {
      factory.service.flows.observer.observe = async () =>
        creates.length ? { pr: { ...pr, number: pr.pr, branch: pr.target, state: 'open' } } : {};
      return factory;
    });
  const first = await open();
  if (atConfirmation) {
    const finish = first.stores.finishAttempt.bind(first.stores);
    t.mock.method(first.stores, 'finishAttempt', async (...args) => {
      if (offline) throw timeout();
      return finish(...args);
    });
  }
  await first.request('flow-action', { issueId: issue.id, action: 'play' });
  await waitFor(() => calls.length && !first.service.flows.active.has(issue.id), 'Publish to yield');
  const [assignment] = first.service.fixer.assignments();
  const { flow } = await first.stores.readIssue(issue.id);
  const attempt = flow.blocks.find((b) => b.kind === 'publish').attempts.at(-1);
  t.diagnostic(
    JSON.stringify({
      candidate,
      calls,
      creates,
      status: attempt.status,
      summary: attempt.summary,
      wait: assignment?.databaseWait?.message,
    })
  );
  assert.match(assignment?.databaseWait?.message ?? '', /Waiting for database/);
  assert.equal(assignment.blocker.attemptId, attempt.id);
  assert.equal((await first.request('flow?issue=' + issue.id)).databaseWait.message, 'Waiting for database');
  assert.deepEqual(calls, ['publish']);
  offline = false;
  return { open, first, calls, creates, attemptId: attempt.id };
}
for (const scenario of ['before publication', 'after creation', 'after creation and restart']) {
  test('Publish PR recovers a connection timeout ' + scenario, async (t) => {
    const confirmation = scenario !== 'before publication';
    const { open, first, calls, creates, attemptId } = await interruptPublication(t, confirmation);
    let factory = first;
    if (scenario.endsWith('restart')) {
      await first.close();
      factory = await open();
    }
    const { fixer, flows } = factory.service;
    await fixer.tick();
    if (confirmation) {
      const receipt = await factory.stores.coordination.get('operations/finish-' + attemptId);
      assert.equal(receipt?.value.status, 'confirmed');
      await fixer.tick();
    }
    t.diagnostic(
      JSON.stringify(fixer.assignments().map(({ status, observation, reason }) => ({ status, observation, reason })))
    );
    await waitFor(() => calls.includes('merge') && !flows.active.has(issue.id), 'one guarded Merge');
    await fixer.tick();
    const { flow } = await factory.stores.readIssue(issue.id);
    const [, , publish, merge, close] = flow.blocks;
    assert.deepEqual(creates, [candidate]);
    assert.deepEqual(calls, confirmation ? ['publish', 'merge'] : ['publish', 'publish', 'merge']);
    assert.equal(flow.blocks[1].attempts.length, 1);
    assert.equal(flow.blocks[1].attempts[0].artifacts.values.candidate, candidate);
    assert.equal(publish.attempts.at(-1).status, 'completed');
    assert.deepEqual(publish.attempts.at(-1).result, pr);
    assert.equal(flow.destination.pr, pr.pr);
    assert.equal(merge.attempts.length, 1);
    assert.equal(close.attempts.length, 0);
    t.diagnostic(JSON.stringify({ calls, creates, destination: flow.destination }));
  });
}

async function changeRecovery(first, control) {
  const { stores, service } = first;
  const { coordination } = stores;
  const { value: owner } = await coordination.get('claims/' + issue.id);
  if (control === 'pause' || control === 'stop') {
    service.fixer.control(issue.id, control);
    return owner;
  }
  await coordination.release(owner, 'release-original');
  if (control === 'changed owner') {
    return coordination.acquire({ ...owner, token: 'replacement', runnerId: 'other-runner' }, 'transfer-owner');
  }
  const { flow } = await stores.readIssue(issue.id);
  const { owner: replacement } = await stores.beginAttempt({
    issueId: issue.id,
    blockId: 'publish',
    attempt: { id: 'superseding-publish', startedAt: new Date().toISOString() },
    expectedRevision: flow.revision,
    operationId: 'replacement-publish',
  });
  return replacement;
}
for (const control of ['pause', 'stop', 'changed owner', 'superseding attempt']) {
  test('Publish confirmation respects ' + control + ' across restart', async (t) => {
    const { open, first, calls, creates, attemptId } = await interruptPublication(t, true);
    const expectedOwner = await changeRecovery(first, control);
    await first.close();
    const { stores, service } = await open();
    await service.fixer.tick();
    await service.fixer.tick();
    await stores.coordination.owned(expectedOwner);
    const receipt = await stores.coordination.get('operations/finish-' + attemptId);
    assert.notEqual(receipt?.value.status, 'confirmed');
    assert.deepEqual(calls, ['publish']);
    assert.deepEqual(creates, [candidate]);
    if (control === 'pause' || control === 'stop')
      assert.equal(service.fixer.assignments()[0].status, control === 'pause' ? 'paused' : 'stopped');
  });
}
