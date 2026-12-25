import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyBatch } from './boss-restart-hosted-proof.mjs';
import { bossMessages } from './factory-ui/boss-chat.mjs';
import { processBossRestarts } from './factory-ui/boss-restart.mjs';
import { digest } from './factory-ui/common.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';

const factoryBug = 'Factory could not read the saved block because the flow decoder rejected its version.';
const repairRevision = 'c'.repeat(40);
const repairPR = 'https://github.com/fixture/factory/pull/42';

function fixture(t, { kind, type = 'bug', classification = { factoryBug }, investigation }) {
  const { root, git } = gitFixture(t, 'boss-restart-');
  git('commit', '--allow-empty', '-qm', 'Factory restart fixture');
  git('branch', 'dev');
  const issueId = '20261201-restart';
  const issues = join(root, '.issues');
  const path = join(issues, 'decoder-evidence.txt');
  const evidence = [{ key: 'proof', label: 'Decoder diagnostic', path }];
  mkdirSync(issues);
  configureFixtureBranch(root);
  writeFileSync(path, factoryBug + '\n');
  writeFileSync(
    join(issues, issueId + '.md'),
    `---
id: ${issueId}
title: Fix the blocked issue
state: backlog
request_type: ${type}
created: 2026-12-01T12:00:00Z
---

## Original request

Fix the broken save button.
`
  );
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const calls = [];
  function openFlows() {
    const flows = createIssueFlows(service, {
      executor: {
        async run({ block, attempt, continuing }) {
          calls.push({ kind: block.kind, id: attempt.id, continuing });
          if (continuing) return { summary: 'Continued the saved block.' };
          if (kind === 'merge') throw Object.assign(Error(factoryBug), { ...classification, evidence });
          return { status: 'blocked', summary: factoryBug, ...classification, evidence };
        },
        close() {},
      },
    });
    t.after(() => flows.close());
    return flows;
  }
  async function openCoordination() {
    const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'restart-fixture' });
    return createCoordination(recordStore(records, null));
  }
  function sourceBlock(flow) {
    return flow.blocks.find((block) => block.kind === kind);
  }
  function attempts(flows) {
    return sourceBlock(flows.read(flows.selected(issueId))).attempts;
  }
  async function block(flows) {
    const issue = flows.selected(issueId);
    const { entries } = flows.catalog.read();
    const flow = flows.read(issue);
    if (kind === 'investigate')
      flow.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: git('rev-parse', 'dev') };
    const saved = await flows.start(
      issue,
      flow,
      { action: 'start', blockId: sourceBlock(flow).id, investigation },
      entries
    );
    await flows.active.get(issueId)?.task;
    assert.equal(attempts(flows)[0].status, 'blocked');
    assert.equal(attempts(flows)[0].id, saved.attemptId);
    const expectedEvidence = [...evidence];
    if (kind === 'merge') {
      const timingPath = join(issues, 'factory-ui', 'flow-evidence', saved.attemptId, 'merge-timing.json');
      const timing = readFileSync(timingPath);
      assert.equal(JSON.parse(timing).attemptId, saved.attemptId);
      expectedEvidence.push({ key: 'mergeTiming', label: 'Merge timing', path: timingPath, sha256: digest(timing) });
    }
    assert.deepEqual(attempts(flows)[0].evidence, expectedEvidence);
    return saved.attemptId;
  }
  return { issueId, calls, block, attempts, openFlows, openCoordination };
}

function externalOperations(request) {
  const effect = { repairIssueIds: [], scheduled: [], observation: undefined };
  const job = { revision: repairRevision, previousPid: 10, receipt: 'fixture-restart.json' };
  const delivery = { revision: repairRevision, pr: 42, url: repairPR, remote: 'origin', branch: 'dev' };
  return {
    effect,
    operations: {
      runnerId: request.runnerId,
      canAdvance: () => true,
      async advanceRepair(saved, report) {
        assert.deepEqual(saved, request);
        effect.repairIssueIds.push(saved.repairIssueId);
        await report('repair', 'Created the linked repair issue.');
        await report('work', 'Focused decoder check passed.');
        await report('publish', 'Published Boss fix flow decoder.', repairPR);
        return delivery;
      },
      async prepareRestart(saved, merged) {
        assert.equal(saved.id, request.id);
        assert.deepEqual(merged, delivery);
        return job;
      },
      async scheduleRestart(input) {
        assert.deepEqual(input, job);
        effect.scheduled.push(input);
        effect.observation = { status: 'draining' };
      },
      async observeRestart(input) {
        assert.deepEqual(input, job);
        return effect.observation;
      },
    },
  };
}

async function poll(store, flows, operations) {
  for (let tick = 0; tick < 8; tick++) await processBossRestarts(store, flows, operations);
}

async function chatText(store) {
  return (await bossMessages(store)).map(({ message }) => message.text);
}

for (const kind of ['work', 'merge', 'investigate']) {
  test(`Boss restarts for ${kind} and continues its saved block once after verified replacement`, async (t) => {
    const f = fixture(t, { kind, ...(kind === 'investigate' && { type: 'investigation' }) });
    const flows = f.openFlows();
    const attemptId = await f.block(flows);
    const [request] = await flows.pendingBossRestarts();
    assert.equal(request.kind, kind);
    assert.equal(request.attemptId, attemptId);
    assert.match(request.summary, /flow decoder/);
    assert.ok(request.repairIssueId && request.repairIssueId !== f.issueId);

    const { effect, operations } = externalOperations(request);
    const oldStore = await f.openCoordination();
    await poll(oldStore, flows, operations);
    assert.deepEqual(effect.repairIssueIds, [request.repairIssueId]);
    assert.equal(effect.scheduled.length, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.attempts(flows)[0].status, 'blocked');

    const replacement = f.openFlows();
    const store = await f.openCoordination();
    effect.observation = { status: 'ready', readiness: { outcome: 'mismatch', observed: { revision: 'stale' } } };
    await poll(store, replacement, operations);
    assert.equal(f.calls.length, 1, 'An unverified replacement cannot resume the block.');
    effect.observation = {
      status: 'ready',
      readiness: { outcome: 'ready', observed: { revision: repairRevision, pid: 11 } },
    };
    await processBossRestarts(
      store,
      {
        pendingBossRestarts: () => [],
        resumeBossRestart: () => assert.fail('A different runner attempted to resume the block.'),
      },
      { ...operations, runnerId: 'another-runner' }
    );
    const interruptedAfterAdmission = {
      pendingBossRestarts: () => replacement.pendingBossRestarts(),
      async resumeBossRestart(saved) {
        await replacement.resumeBossRestart(saved);
        throw new DOMException('Interrupted after saving the resume attempt.', 'AbortError');
      },
    };
    await assert.rejects(processBossRestarts(store, interruptedAfterAdmission, operations), { name: 'AbortError' });
    await replacement.active.get(f.issueId)?.task;

    const recovered = f.openFlows();
    const reopenedStore = await f.openCoordination();
    await poll(reopenedStore, recovered, operations);
    const attempts = f.attempts(recovered);
    const priorReceipt = await recovered.resumeBossRestart(request);
    assert.equal(priorReceipt.attemptId, attempts[1].id, 'A replay returns the original resume admission.');
    assert.deepEqual(
      attempts.map(({ status }) => status),
      ['blocked', 'completed']
    );
    assert.deepEqual(f.calls, [
      { kind, id: attemptId, continuing: false },
      { kind, id: attempts[1].id, continuing: true },
    ]);
    assert.deepEqual(effect.repairIssueIds, [request.repairIssueId]);
    assert.equal(effect.scheduled.length, 1);

    const chat = await chatText(reopenedStore);
    assert.equal(chat.filter((message) => message.includes('Restart required for issue ' + f.issueId)).length, 1);
    for (const expected of [
      request.repairIssueId,
      'Focused decoder check passed',
      repairPR,
      'merge',
      'restart',
      'resumed the saved ' + kind + ' block',
    ])
      assert.match(chat.join('\n'), new RegExp(expected, 'i'));
    for (const message of chat) t.diagnostic(message.replaceAll('\n', ' '));
  });
}

test('a failed replacement retains the original Merge blocker and startup evidence', async (t) => {
  const f = fixture(t, { kind: 'merge' });
  const flows = f.openFlows();
  const attemptId = await f.block(flows);
  const originalEvidence = f.attempts(flows)[0].evidence;
  const [request] = await flows.pendingBossRestarts();
  const { effect, operations } = externalOperations(request);
  const store = await f.openCoordination();
  await poll(store, flows, operations);
  assert.equal(effect.scheduled.length, 1);

  const error = 'The replacement exited before readiness. See fixture-restart.json.log.';
  effect.observation = { status: 'failed', error };
  await poll(store, flows, operations);
  const recoveredStore = await f.openCoordination();
  const recovered = f.openFlows();
  effect.observation = {
    status: 'ready',
    readiness: { outcome: 'ready', observed: { revision: repairRevision, pid: 11 } },
  };
  await poll(recoveredStore, recovered, operations);

  const [{ id, status, evidence }] = f.attempts(recovered);
  assert.equal(id, attemptId);
  assert.equal(status, 'blocked');
  assert.deepEqual(evidence, originalEvidence);
  assert.equal(f.calls.length, 1);
  assert.equal(effect.scheduled.length, 1);
  const chat = await chatText(recoveredStore);
  assert.equal(chat.filter((message) => message.includes(error)).length, 1);
  t.diagnostic(chat.find((message) => message.includes(error)).replaceAll('\n', ' '));
});

test('ordinary blockers and pending approvals do not request Boss recovery', async (t) => {
  for (const input of [
    { kind: 'work', type: 'feature' },
    { kind: 'work', classification: {} },
    { kind: 'merge', classification: {} },
    { kind: 'investigate', type: 'investigation', classification: {} },
    { kind: 'investigate', type: 'investigation', classification: { factoryBug, result: { liveVerification: {} } } },
    { kind: 'investigate', type: 'investigation', investigation: { mode: 'discussion' } },
  ]) {
    const f = fixture(t, input);
    const flows = f.openFlows();
    await f.block(flows);
    assert.deepEqual(await flows.pendingBossRestarts(), []);
  }
});

test('hosted restart evidence requires independent repairs, a verified replacement, and a single saved retry', () => {
  function recovered(kind, number) {
    const revision = 'new-revision';
    const previousRevision = 'old-revision';
    const id = 'recovery-' + number;
    return {
      id,
      kind,
      issueId: 'issue-' + number,
      blockId: kind + '-block',
      repairIssueId: 'repair-' + number,
      hosted: { number, revision },
      status: 'confirmed',
      stage: 'resumed',
      capturedAt: '2026-12-05T12:05:00Z',
      attempts: {
        original: { id: 'blocked-' + number, status: 'blocked' },
        continuations: [{ id: 'continued', status: 'completed', bossRestartId: id }],
      },
      resumed: { accepted: true, issueId: 'issue-' + number, blockId: kind + '-block', attemptId: 'continued' },
      job: { revision, previousPid: 10, previousRevision },
      restart: { status: 'ready', previous: { pid: 10, revision: previousRevision }, target: { revision }, pid: 11 },
      observed: { outcome: 'ready', observed: { revision, pid: 11 } },
      messages: Object.fromEntries(
        ['request', 'repair', 'work', 'publish', 'merged', 'draining', 'restarted', 'resumed'].map((stage) => [
          stage,
          true,
        ])
      ),
    };
  }
  const work = recovered('work', 101);
  const merge = recovered('merge', 102);
  const failedMerge = recovered('merge', 103);
  const failure = {
    ...failedMerge,
    status: 'failed',
    stage: 'failed',
    attempts: { original: { id: 'blocked-103', status: 'blocked' }, continuations: [] },
    resumed: undefined,
    restart: { ...failedMerge.restart, status: 'failed', previousStopped: true },
    messages: { draining: true, failed: true },
    supervisorLog: 'Replacement exited before readiness.',
    replacementLog: 'Startup failed.',
  };
  const before = {
    ...work,
    status: 'pending',
    stage: 'merged',
    capturedAt: '2026-12-05T12:00:00Z',
    attempts: { ...work.attempts, continuations: [] },
    messages: { merged: true },
    job: undefined,
    resumed: undefined,
  };
  verifyBatch([work, merge, failure], before);
  for (const [field, diagnostic] of [
    ['supervisorLog', /supervisor\.log/],
    ['replacementLog', /replacement startup log/],
  ]) {
    const incomplete = { ...failure };
    delete incomplete[field];
    assert.throws(() => verifyBatch([work, merge, incomplete], before), diagnostic);
    assert.throws(() => verifyBatch([work, merge, { ...failure, [field]: '   ' }], before), diagnostic);
  }
  assert.throws(() => verifyBatch([work, merge, { ...failure, attempts: work.attempts }], before), /still blocked/);
  const duplicate = {
    ...work,
    attempts: { ...work.attempts, continuations: Array(2).fill(work.attempts.continuations[0]) },
  };
  const stale = { ...merge, observed: { outcome: 'ready', observed: { revision: 'old-revision', pid: 11 } } };
  const wrongRevision = {
    ...failure,
    restart: { ...failedMerge.restart, readiness: { observed: { pid: 11, revision: 'old-revision' } } },
  };
  verifyBatch([work, merge, wrongRevision], before);
  for (const [cases, checkpoint, expected] of [
    [[duplicate, merge, failure], before, /exactly one saved continuation/],
    [[work, stale, failure], before, /verified replacement/],
    [[work, merge, { ...failure, resumed: work.resumed }], before, /still blocked/],
    [[work, merge, { ...failure, restart: merge.restart }], before, /failed replacement/],
    [[work, merge, { ...failure, restart: { ...failure.restart, pid: undefined } }], before, /failed replacement/],
    [[work, merge, { ...wrongRevision, job: { ...failure.job, previousPid: 20 } }], before, /failed replacement/],
    [[{ ...work, resumed: { ...work.resumed, blockId: merge.blockId } }, merge, failure], before, /saved continuation/],
    [[work, merge, { ...failure, hosted: merge.hosted }], before, /separate|own Boss fix PR/],
    [[work, merge, failure], { ...before, repairIssueId: 'replacement-issue' }, /same issue, PR/],
    [[work, merge, failure], { ...before, job: work.job }, /same issue, PR/],
  ])
    assert.throws(() => verifyBatch(cases, checkpoint), expected);
});
