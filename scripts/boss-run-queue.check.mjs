import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { automaticBossBatches, BossDelivery, waitForBoss } from './factory-ui/boss-delivery.mjs';
import { mergeTiming } from './factory-ui/flow-merge-timing.mjs';
import { bossExchange, bossMessages, resumeBossRequests } from './factory-ui/boss-chat.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { makeBlock, newFlow } from './factory-ui/flow-store.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { changeProjectSettings } from './factory-ui/project-settings-overview.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { serverControl } from './factory-ui/server-control.mjs';

async function fixture(t, run) {
  const { root, git } = gitFixture(t, 'boss-run-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture');
  git('branch', 'dev');
  configureFixtureBranch(root);
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const stores = await ensureProjectStores(service, { fresh: true });
  const queue = bossRunQueue(stores.coordination);
  const open = () => {
    const flows = createIssueFlows(service, { executor: { run, close() {} }, observer: { observe: async () => ({}) } });
    service.flows = flows;
    return flows;
  };
  t.after(async () => {
    service.flows?.close();
    await closeProjectStores(service);
  });
  const state = await changeProjectSettings(service, { action: 'save-run-capacity', limit: 1 });
  assert.equal(state.runCapacity.limit, 1);
  const seed = async (id, status = 'backlog', bossContribution, { branch = 'dev', merge = false, requires } = {}) => {
    const report =
      `---\nid: ${id}\ntitle: ${id}\nstate: ${status}\ncreated: 2026-11-22T12:00:00Z\n---\n\n## Original request\n\nExercise Run capacity.\n` +
      (requires ? '\n## Blocked by\n\n' + requires : '');
    const issue = { id, title: id, content: report, request_type: 'feature' };
    const flow = newFlow(issue, { remote: 'origin', branch, base: null });
    const request = requestBlock(flow);
    request.data.fields = { type: 'feature', goal: 'Exercise Run capacity' };
    flow.blocks = [request, makeBlock(bossContribution || requires ? 'work' : 'understand', [request.id])];
    if (merge) flow.blocks.push(makeBlock('merge', [flow.blocks.at(-1).id]));
    if (bossContribution) flow.bossContribution = bossContribution;
    flow.executionSettings = { values: { branch }, sources: {}, basis: 'fixture' };
    await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
    return { action: 'play', issueId: id, blockId: flow.blocks.at(-1).id };
  };
  return { service, stores, queue, open, seed };
}

test('a playing Boss issue holds its batch continuously from Work into Merge', { timeout: 15_000 }, async (t) => {
  const confirming = Promise.withResolvers();
  const finishWork = Promise.withResolvers();
  const finishMerge = Promise.withResolvers();
  const { stores, queue, open, seed } = await fixture(t, async ({ block }) => {
    if (block.kind === 'work') return { status: 'completed', summary: 'Work complete.' };
    await finishMerge.promise;
    return { status: 'blocked', summary: 'Waiting for Factory to restart.' };
  });
  const boss = new BossDelivery(queue.store, 'fixture/project', 'number_2');
  await boss.enable({ batching: true });
  assert.equal(await boss.admission('landed', 'landed-merge'), true);
  await boss.finish('landed-merge', { result: { pr: 11, revision: 'batch-tip', head: 'landed-head' } });
  const batch = await boss.reserveWorkBatch('working', 'work-generation');
  await seed('working', 'backlog', { batchId: batch.id, branch: batch.branch }, { branch: 'number_2', merge: true });
  await stores.refresh();
  const flows = open();
  const confirm = flows.confirmAttemptState.bind(flows);
  t.mock.method(flows, 'confirmAttemptState', async (issue, owner, outcome, block, ...args) => {
    if (block.kind === 'work') {
      confirming.resolve();
      await finishWork.promise;
    }
    return confirm(issue, owner, outcome, block, ...args);
  });
  const batchIssue = (await boss.store.get(boss.key)).value.batches[0].issue;
  const finalAdmission = () => boss.admission(batchIssue, 'final', undefined, batch.id);
  try {
    await start(flows, { action: 'play', issueId: 'working' });
    await confirming.promise;
    assert.equal(await finalAdmission(), false);
    const other = await queue.request({ issueId: 'unrelated' });
    const next = await queue.grant(other, 'other');
    assert.ok(next, 'The completed Work frees Run capacity while the batch still waits.');
    finishWork.resolve();
    await waitForState(queue, 'working', 'queued');
    assert.equal(await finalAdmission(), false);
    await queue.transition(next);
    await pumpRunCapacity(flows.runCapacity);
    await waitForState(queue, 'working', 'granted');
    const merge = await until(
      () => ({ task: flows.active.get('working')?.task }),
      ({ task }) => Boolean(task)
    );
    assert.equal(await finalAdmission(), false);
    finishMerge.resolve();
    await merge.task;
    assert.equal(await finalAdmission(), true);
    assert.deepEqual((await boss.batch(batchIssue)).sealedMembers, ['landed']);
  } finally {
    finishWork.resolve();
    finishMerge.resolve();
  }
});

test('answering the last Work question restores the hold on the batch', { timeout: 15_000 }, async (t) => {
  const finish = Promise.withResolvers();
  let approval;
  const { stores, queue, open, seed } = await fixture(t, async ({ block, attempt, onInputRequired }) => {
    approval = { blockId: block.id, attemptId: attempt.id, requestId: 'question', options: [] };
    onInputRequired();
    await finish.promise;
    return { status: 'blocked', summary: 'Stopped after the answer.' };
  });
  const boss = new BossDelivery(queue.store, 'fixture/project', 'number_2');
  await boss.enable({ batching: true });
  await boss.admission('landed', 'landed-merge');
  await boss.finish('landed-merge', { result: { pr: 11, revision: 'batch-tip', head: 'landed-head' } });
  const batch = await boss.reserveWorkBatch('working', 'work-generation');
  await seed('working', 'backlog', { batchId: batch.id, branch: batch.branch }, { branch: 'number_2' });
  await stores.refresh();
  const flows = open();
  flows.executor.approvals = () => (approval ? [approval] : []);
  flows.executor.answer = () => {
    approval = undefined;
  };
  try {
    await start(flows, { action: 'play', issueId: 'working' });
    await waitForState(queue, 'working', 'waiting');
    const working = flows.active.get('working').task;
    const { value: target } = await boss.store.get(boss.key);
    const batchIssue = target.batches[0].issue;
    assert.deepEqual(
      automaticBossBatches(target, await boss.batchRuns()).map(({ issue }) => issue),
      [batchIssue]
    );
    await start(flows, { action: 'agent-answer', issueId: 'working', ...approval, response: {} });
    assert.equal(await boss.admission(batchIssue, 'final', undefined, batch.id), false);
    finish.resolve();
    await working;
    assert.equal(await boss.admission(batchIssue, 'final', undefined, batch.id), true);
  } finally {
    finish.resolve();
  }
});

async function until(read, predicate) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for the saved Flow state.');
}

const waitForState = (queue, id, state) =>
  until(
    () => queue.find(id),
    (entry) => entry?.state === state
  );
const start = (flows, input) => flows.action(input, { storesReady: true });

test('two runners race for one slot and share one request per issue', async (t) => {
  const { root } = gitFixture(t, 'boss-run-race-');
  const open = async (runnerId) => {
    const backend = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'fixture' });
    return bossRunQueue(createCoordination(recordStore(backend, null), { runnerId }));
  };
  const [queue, other] = await Promise.all([open('runner-a'), open('runner-b')]);
  await queue.configure(1);
  const [first, second] = await Promise.all([
    queue.request({ issueId: 'first' }),
    other.request({ issueId: 'second' }),
  ]);
  const grants = await Promise.all([queue.grant(first, 'session-a'), other.grant(second, 'session-b')]);
  assert.equal(grants.filter(Boolean).length, 1);
  const saved = await queue.read();
  assert.equal(saved.entries.filter(({ state }) => state === 'granted').length, 1);
  await assert.rejects(other.request({ issueId: 'first' }), { code: 'BOSS_RUN_REQUESTED' });
});

test('a queued Merge leaves its Run checkpoint before preparing for the holder', { timeout: 10_000 }, async (t) => {
  const { queue } = await fixture(t);
  const boss = new BossDelivery(queue.store, 'fixture/project', 'number_2');
  await boss.enable({ batching: true });
  const batch = await boss.reserveWorkBatch('holder', 'work-holder');
  const request = { issueId: 'next', attempt: 'next-merge', batchBranch: batch.branch, blockId: 'merge' };
  assert.equal(await boss.admission('holder', 'holder-merge'), true);
  const waiting = Promise.withResolvers();
  const prepared = Promise.withResolvers();
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, t.signal]);
  let atCheckpoint = false;
  const checkpoint = async (_reason, wait) => {
    atCheckpoint = true;
    waiting.resolve();
    try {
      await wait();
    } finally {
      atCheckpoint = false;
    }
  };
  const basis = { batchBranch: batch.branch, candidateRef: 'issue/holder', candidateHead: 'a'.repeat(40) };
  const admission = waitForBoss(
    boss,
    request,
    signal,
    () => {},
    checkpoint,
    undefined,
    (selected) => {
      assert.equal(atCheckpoint, false, 'Preparation can run only after the Run slot is reacquired.');
      assert.deepEqual(selected, basis);
      prepared.resolve();
    }
  );
  try {
    await Promise.race([admission, waiting.promise]);
    await boss.setPreparationBasis('holder-merge', basis);
    await Promise.race([admission, prepared.promise]);
    assert.equal((await boss.store.get(boss.key)).value.holder, 'holder-merge');
    await boss.finish('holder-merge');
    await admission;
    assert.equal((await boss.store.get(boss.key)).value.holder, request.attempt);
  } finally {
    abort.abort();
    await Promise.allSettled([admission]);
  }
});

test('Merge attributes a dispatch wait only with an observed queue boundary', async (t) => {
  const { root } = gitFixture(t, 'merge-dispatch-');
  const records = await openFilesRecords({ id: 'coordination' }, { root, projectId: 'fixture' });
  let clock = 0;
  const at = (offset) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, offset)).toISOString();
  const queue = bossRunQueue(
    createCoordination(recordStore(records, null), {
      runnerId: 'runner-a',
      now: () => at(clock),
    })
  );
  await queue.configure(1);
  const immediate = await queue.grant(await queue.request({ issueId: 'immediate' }), 'session');
  clock = 10;
  const waiting = await queue.request({ issueId: 'queued' });
  assert.equal(await queue.grant(waiting, 'session'), undefined);
  clock = 90;
  await queue.transition(immediate);
  const delayed = await queue.grant(waiting, 'session');

  const reportFor = (id, slot) => {
    const timing = mergeTiming(join(root, '.issues/evidence', id), { id, startedAt: at(100) });
    timing.runDispatch(slot);
    const { path } = timing.evidence({ status: 'completed', endedAt: at(200) });
    return JSON.parse(readFileSync(path));
  };
  const reports = [
    reportFor('immediate', immediate),
    reportFor('delayed', delayed),
    reportFor('missing', { ...delayed, waitStartedAt: undefined }),
  ];
  const phases = (report, phase) => report.intervals.filter((event) => event.phase === phase);
  assert.deepEqual(
    reports.map((report) => phases(report, 'run-slot-dispatch')[0].startedAt),
    [at(0), at(90), at(90)]
  );
  assert.deepEqual(
    reports.map((report) => phases(report, 'run-dispatch-wait').map(({ elapsedMs }) => elapsedMs)),
    [[], [80], []]
  );
  assert.ok(reports.every(({ elapsedMs, unclassifiedMs }) => elapsedMs === 100 && unclassifiedMs === 100));
  t.diagnostic(JSON.stringify(reports));
});

test('Boss Chat retains Run requests, grants and the assigned batch after the queue clears', async (t) => {
  const { queue } = await fixture(t);
  const chat = () => bossMessages(queue.store);
  const ticket = await queue.request({ kind: 'action', issueId: 'first', issueNumber: 42, blockId: 'work' });
  const cancelled = await queue.request({ kind: 'action', issueId: 'cancelled', blockId: 'work' });

  await resumeBossRequests(queue.store);
  assert.deepEqual(
    (await chat()).map((record) => bossExchange(record).length),
    [1, 1]
  );
  assert.equal(await queue.cancel(cancelled.issueId), true);

  const slot = await queue.grant(ticket, 'session');
  const granted = (await chat()).find(({ scope }) => scope.issueId === ticket.issueId);
  assert.equal(bossExchange(granted)[0].identity.name, 'Issue #42');
  assert.equal(bossExchange(granted)[0].issueId, ticket.issueId);
  assert.equal(bossExchange(granted)[1].text, 'Hello issue #42.\n\nI granted you a Run slot.');
  const branch = 'boss/batch/example';
  await queue.noteWorkBatch(slot, branch);
  await queue.noteWorkBatch(slot, branch);
  await queue.transition(slot);

  assert.deepEqual((await queue.read()).entries, []);
  const history = await chat();
  assert.equal(history.length, 2);
  const exchange = bossExchange(history.find(({ id }) => id === granted.id));
  assert.equal(exchange.length, 2);
  assert.equal(exchange[1].id, bossExchange(granted)[1].id);
  assert.match(exchange[1].text, /boss\/batch\/example/);
  assert.equal(bossExchange(history.find(({ scope }) => scope.issueId === cancelled.issueId)).length, 1);
});

test('a Work start displays the saved batch on its grant in Boss Chat', async (t) => {
  const entered = Promise.withResolvers();
  const { queue, stores, open, seed } = await fixture(t, () => {
    entered.resolve();
    return { summary: 'Work complete.' };
  });
  const branch = 'boss/batch/example';
  const input = await seed('contribution', 'backlog', { batchId: 'example', branch, base: 'saved' });
  await stores.refresh();
  const flows = open();
  const { flow } = await stores.readIssue(input.issueId);
  await start(flows, { ...input, action: 'start', revision: flow.revision });
  const task = flows.active.get(input.issueId)?.task;
  assert.ok(task);
  await Promise.race([entered.promise, task.then(() => assert.fail('Work did not start.'))]);
  const records = await bossMessages(queue.store);
  const exchange = bossExchange(records.find(({ scope }) => scope.issueId === input.issueId));
  assert.equal(exchange.length, 2);
  assert.match(exchange[1].text, /Assigned Boss batch `boss\/batch\/example`/);
  await task;
});

test('Boss reconciliation keeps queued internal work from the current session and drops it after restart', async (t) => {
  const { queue } = await fixture(t);
  const session = 'active-session';
  const pending = await queue.request({ kind: 'internal', issueId: 'retro-retry', createdBy: session });
  const orphaned = await queue.request({ kind: 'internal', issueId: 'orphaned-retro', createdBy: 'previous-session' });

  await queue.reconcile(session, () => false);
  assert.equal(await queue.has(pending), true);
  assert.equal(await queue.has(orphaned), false);

  const slot = await queue.grant(pending, session);
  assert.equal(slot?.state, 'granted');
  await queue.reconcile('replacement-session', () => false);
  assert.equal(await queue.has(pending), false);
});

for (const status of ['completed', 'blocked']) {
  test(`a ${status} worker frees its Run slot while its shared result is still being confirmed`, (t) =>
    checkRunCapacityWhileConfirming(t, status));
}

async function checkRunCapacityWhileConfirming(t, status) {
  const confirming = Promise.withResolvers();
  const finishConfirmation = Promise.withResolvers();
  const observed = [];
  const { stores, queue, open, seed } = await fixture(t, ({ issue }) => {
    observed.push(issue.id);
    return { status: issue.id === 'first' ? status : 'completed', summary: 'Finished ' + issue.id };
  });
  const first = await seed('first');
  const second = await seed('second');
  await stores.refresh();
  const flows = open();
  const confirm = flows.confirmAttemptState.bind(flows);
  t.mock.method(flows, 'confirmAttemptState', async (issue, owner, outcome, ...args) => {
    if (issue.id === first.issueId) {
      confirming.resolve(outcome.status);
      await finishConfirmation.promise;
    }
    return confirm(issue, owner, outcome, ...args);
  });

  await start(flows, first);
  const outcome = await confirming.promise;
  const firstTask = flows.active.get(first.issueId).task;
  try {
    assert.equal(outcome, status);
    assert.ok(await stores.coordination.get('claims/' + first.issueId));
    assert.equal(await queue.find(first.issueId), undefined, 'Finished work should free Run capacity.');
    await start(flows, second);
    await until(
      () => observed,
      (issues) => issues.includes(second.issueId)
    );
    await flows.active.get(second.issueId)?.task;
    assert.ok(await stores.coordination.get('claims/' + first.issueId));
  } finally {
    finishConfirmation.resolve();
    await firstTask;
  }
}

test('Start queues, saved CI checkpoints give up capacity, queued Stop survives restart, and evidence resumes', async (t) => {
  const entered = Promise.withResolvers();
  const beginWait = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const finishSecond = Promise.withResolvers();
  const observed = [];
  const { service, stores, queue, open, seed } = await fixture(t, async (ctx) => {
    const { issue, waitAtCheckpoint, onProgress } = ctx;
    observed.push(issue.id);
    if (issue.id === 'first') {
      onProgress('Saved proof before CI.\n', true);
      entered.resolve();
      await beginWait.promise;
      await waitAtCheckpoint('Waiting for fixture CI.', () => ready.promise);
      onProgress('Continued the same attempt.\n', true);
    } else if (issue.id === 'second') await finishSecond.promise;
    return { summary: 'Finished ' + issue.id };
  });
  const first = await seed('first');
  const second = await seed('second');
  const stopped = await seed('stopped');
  const afterRestart = await seed('after-restart');
  const approval = await seed('approval', 'needs-approval');
  await stores.refresh();
  let flows = open();
  await assert.rejects(start(flows, approval), /Approve this issue/);
  assert.equal(await queue.find('approval'), undefined);
  await start(flows, first);
  await entered.promise;
  const firstClaim = (await stores.coordination.get('claims/first')).value;
  await start(flows, second);
  await waitForState(queue, 'second', 'queued');
  assert.deepEqual(observed, ['first']);
  beginWait.resolve();
  const waiting = await waitForState(queue, 'first', 'waiting');
  assert.equal(waiting.reason, 'Waiting for fixture CI.');
  assert.equal((await stores.coordination.get('claims/first')).value.token, firstClaim.token);
  const checkpoint = (await stores.readIssue('first')).flow.blocks.at(-1).attempts.at(-1);
  assert.match(checkpoint.output, /Saved proof before CI/);
  await pumpRunCapacity(flows.runCapacity);
  await until(
    () => observed,
    (values) => values.includes('second')
  );
  const secondTask = flows.active.get('second').task;
  assert.deepEqual((await flows.view()).runCapacity, { limit: 1, granted: 1 });
  ready.resolve();
  await waitForState(queue, 'first', 'queued');
  await start(flows, stopped);
  assert.equal((await start(flows, { ...stopped, action: 'stop' })).queuedStopped, true);
  assert.equal(await queue.find('stopped'), undefined);
  finishSecond.resolve();
  await secondTask;
  const finished = await until(
    async () => (await stores.readIssue('first')).flow.blocks.at(-1).attempts,
    (attempts) => attempts.at(-1)?.status === 'completed'
  );
  await flows.active.get('first')?.task;
  assert.equal(finished.length, 1);
  assert.equal(finished[0].id, firstClaim.attemptId);
  assert.match(finished[0].output, /Saved proof before CI.*Continued the same attempt/s);

  const reservation = await queue.request({ issueId: 'stale-claim' });
  const grant = await queue.grant(reservation, flows.runCapacity.session);
  const owner = { issueId: 'stale-claim', runnerId: stores.runnerId, attemptId: 'interrupted', token: 'saved-token' };
  const binding = await queue.bind(grant, owner);
  await stores.coordination.commit(
    'interrupted-attempt-fixture',
    [binding.expected, { key: 'claims/stale-claim', revision: null }],
    [binding.write, { key: 'claims/stale-claim', value: owner }]
  );
  await start(flows, afterRestart);
  await waitForState(queue, 'after-restart', 'queued');
  flows.close();
  assert.equal((await queue.find('stale-claim')).state, 'granted');
  flows = open();
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  t.after(startBossRuntime(service, () => flows, true));
  await until(
    () => observed,
    (values) => values.includes('after-restart')
  );
  await flows.active.get('after-restart')?.task;
  assert.deepEqual(observed, ['first', 'second', 'after-restart']);
  assert.equal((await stores.coordination.get('claims/stale-claim')).value.token, 'saved-token');
  assert.deepEqual((await queue.read()).entries, []);
});

test(
  'Factory Pause keeps waiting Runs through restart, then Play fills the open slots',
  { timeout: 20_000 },
  async (t) => {
    const started = [];
    const finishFirst = Promise.withResolvers();
    const finishRemaining = Promise.withResolvers();
    const { service, stores, queue, open, seed } = await fixture(t, async ({ issue }) => {
      started.push(issue.id);
      await (issue.id === 'first' ? finishFirst : finishRemaining).promise;
      return { summary: 'Finished ' + issue.id };
    });
    const first = await seed('first');
    const second = await seed('second');
    const third = await seed('third');
    await stores.refresh();
    service.codex = { requests: new Map() };
    service.discussions = { sessions: new Map() };

    let flows = open();
    let control = (service.serverControl = serverControl(service));
    let stopRuntime = startBossRuntime(service, () => flows, true);
    try {
      await start(flows, first);
      await until(
        () => started,
        (values) => values.includes('first')
      );
      const firstTask = flows.active.get('first').task;
      await start(flows, second);
      await start(flows, third);
      const waiting = [await waitForState(queue, 'second', 'queued'), await waitForState(queue, 'third', 'queued')];

      assert.equal(control.pause().mode, 'paused');
      finishFirst.resolve();
      await firstTask;
      assert.equal((await stores.readIssue('first')).flow.blocks.at(-1).attempts.at(-1).status, 'completed');
      assert.deepEqual((await queue.read()).entries, waiting);

      stopRuntime();
      control.close();
      flows.close();
      flows = open();
      control = service.serverControl = serverControl(service);
      stopRuntime = startBossRuntime(service, () => flows, true);
      assert.equal(control.status().mode, 'paused');
      await queue.configure(2);
      await pumpRunCapacity(flows.runCapacity);
      assert.deepEqual((await queue.read()).entries, waiting);
      assert.deepEqual(started, ['first']);

      assert.equal(control.play().mode, 'running');
      await waitForState(queue, 'second', 'granted');
      await waitForState(queue, 'third', 'granted');
      await until(
        () => started.length,
        (count) => count === 3
      );
      assert.deepEqual(started.toSorted(), ['first', 'second', 'third']);
      const tasks = ['second', 'third'].map((id) => flows.active.get(id).task);
      finishRemaining.resolve();
      await Promise.all(tasks);
      assert.deepEqual((await queue.read()).entries, []);
    } finally {
      finishFirst.resolve();
      finishRemaining.resolve();
      stopRuntime();
      control.close();
      await Promise.allSettled([...flows.active.values()].map(({ task }) => task));
    }
  }
);

test('Factory Play waits for an explicit Start when the Boss Run queue is empty', async (t) => {
  const started = [];
  const { service, stores, queue, open, seed } = await fixture(t, ({ issue }) => {
    started.push(issue.id);
    return { summary: 'Finished ' + issue.id };
  });
  const backlog = '20261209-a-backlog';
  const selected = '20261209-b-start';
  await seed(backlog);
  const input = await seed(selected);
  await stores.refresh();
  service.codex = { requests: new Map() };
  service.discussions = { sessions: new Map() };
  const flows = open();
  const control = (service.serverControl = serverControl(service));
  const stopRuntime = startBossRuntime(service, () => flows, true);
  try {
    control.pause();
    await until(
      () => service.bossBusy(),
      (busy) => !busy
    );
    assert.equal(control.play().mode, 'running');
    await until(
      () => service.bossBusy(),
      (busy) => !busy
    );
    assert.deepEqual((await queue.read()).entries, []);
    assert.deepEqual(await bossMessages(queue.store), []);
    assert.deepEqual(started, []);

    await start(flows, input);
    await until(
      () => started,
      (values) => values.length > 0
    );
    await flows.active.get(selected)?.task;
    assert.deepEqual(started, [selected]);
    assert.equal(await queue.find(backlog), undefined);
    assert.deepEqual(
      (await bossMessages(queue.store)).map(({ scope }) => scope.issueId),
      [selected]
    );
  } finally {
    stopRuntime();
    control.close();
    await Promise.allSettled([...flows.active.values()].map(({ task }) => task));
  }
});

test('Running startup grants a saved Start and clears old implicit requests', async (t) => {
  const started = [];
  const { service, stores, queue, open, seed } = await fixture(t, ({ issue }) => {
    started.push(issue.id);
    return { summary: 'Finished queued work.' };
  });
  const issueId = '20261209-startup-play';
  const implicit = '20261209-old-implicit';
  const backlog = '20261209-untouched';
  const input = await seed(issueId);
  await seed(implicit);
  await seed(backlog);
  await stores.refresh();
  const previous = open();
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), previous.runCapacity.session);
  await queue.request({ kind: 'factory', issueId: implicit });
  const replaced = await queue.request({ kind: 'factory', issueId });
  await start(previous, input);
  const requested = await waitForState(queue, issueId, 'queued');
  assert.notEqual(requested.id, replaced.id);
  await queue.transition(holder);
  previous.close();

  service.codex = { requests: new Map() };
  service.discussions = { sessions: new Map() };
  const settings = join(service.root, '.issues', 'factory-ui');
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, 'server-mode.json'), JSON.stringify({ mode: 'running', queueEnabled: true }));

  const flows = open();
  const control = (service.serverControl = serverControl(service));
  const stopRuntime = startBossRuntime(service, () => flows, true);
  try {
    const grant = await until(
      async () =>
        (await bossMessages(queue.store)).find(
          ({ scope, outcome }) => scope.issueId === issueId && outcome?.status === 'granted'
        ),
      Boolean
    );
    assert.equal(grant.type, 'run-slot-request');
    await until(
      async () => (await stores.readIssue(issueId)).flow.blocks.at(-1).attempts.at(-1)?.status,
      (status) => status === 'completed'
    );
    await flows.active.get(issueId)?.task;
    assert.deepEqual(started, [issueId]);
    assert.deepEqual((await queue.read()).entries, []);
    const messages = await bossMessages(queue.store);
    assert.equal(
      messages.some(({ scope }) => scope.issueId === backlog),
      false
    );
    assert.equal(messages.find(({ scope }) => scope.issueId === implicit).outcome?.status, undefined);
  } finally {
    stopRuntime();
    control.close();
    await Promise.allSettled([...flows.active.values()].map(({ task }) => task));
  }
});

test('Issue Pause withdraws a queued Start, and Night Run waits for shared capacity', async (t) => {
  const started = [];
  const { queue, stores, open, seed } = await fixture(t, async ({ issue }) => {
    started.push(issue.id);
    return { summary: 'Finished ' + issue.id };
  });
  const daytime = await seed('daytime');
  const night = await seed('20261202-night');
  await stores.refresh();
  const flows = open();
  const reservation = await queue.request({ issueId: 'holder' });
  const holder = await queue.grant(reservation, flows.runCapacity.session);
  await start(flows, daytime);
  await waitForState(queue, 'daytime', 'queued');
  await start(flows, { ...daytime, action: 'pause' });
  assert.equal(await queue.find('daytime'), undefined);

  const draft = await start(flows, {
    action: 'project-night-save',
    issueIds: [night.issueId],
    strategy: 'different-blast-radii',
  });
  const run = await start(flows, { action: 'project-night-start', runId: draft.id, revision: draft.revision });
  await waitForState(queue, night.issueId, 'queued');
  assert.deepEqual(started, []);
  await queue.transition(holder);
  await until(
    () => flows.overnight.projectRun(run.id),
    (report) => report.status === 'finished'
  );
  assert.deepEqual(started, [night.issueId]);
  assert.equal(await queue.find(night.issueId), undefined);
  assert.equal((await stores.readIssue(night.issueId)).flow.blocks.at(-1).attempts.at(-1).nightRunId, run.id);
});

test('a late restart pause preserves a Night Run reservation for the next dispatch', async (t) => {
  const started = [];
  const { queue, stores, open, seed } = await fixture(t, ({ issue }) => {
    started.push(issue.id);
    return { summary: 'Finished ' + issue.id };
  });
  const night = await seed('20261202-night-restart');
  await stores.refresh();
  let flows = open();
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  const draft = await start(flows, {
    action: 'project-night-save',
    issueIds: [night.issueId],
    strategy: 'different-blast-radii',
  });
  const run = await start(flows, { action: 'project-night-start', runId: draft.id, revision: draft.revision });
  const queued = await waitForState(queue, night.issueId, 'queued');
  flows.close();
  await queue.transition(holder);

  flows = open();
  const admit = flows.admitAttempt.bind(flows);
  flows.admitAttempt = () => {
    throw Object.assign(Error('Restart paused admission.'), { code: 'FACTORY_ADMISSION_PAUSED' });
  };
  await pumpRunCapacity(flows.runCapacity);
  await until(
    () => flows.overnight.projectRun(run.id),
    (report) => report.status === 'interrupted'
  );
  const requeued = await waitForState(queue, night.issueId, 'queued');
  assert.equal(requeued.id, queued.id);
  assert.deepEqual(started, []);

  flows.admitAttempt = admit;
  await until(
    async () => {
      await pumpRunCapacity(flows.runCapacity);
      return flows.overnight.projectRun(run.id);
    },
    (report) => report.status === 'finished'
  );
  const { flow } = await stores.readIssue(night.issueId);
  assert.deepEqual(started, [night.issueId]);
  assert.deepEqual(
    flow.blocks.at(-1).attempts.map(({ status, nightRunId }) => [status, nightRunId]),
    [['completed', run.id]]
  );
});

async function deliver(flows, id) {
  const flow = flows.read(flows.selected(id));
  flow.merged = { pr: 42, revision: 'fixture-delivery', mergedAt: new Date().toISOString() };
  await flows.store.save(flow, flow.revision);
}

async function finished(flows, queue, id) {
  await until(
    () => queue.find(id),
    (entry) => !entry
  );
  await flows.active.get(id)?.task;
}

async function submitWork(flows, input, action) {
  const { revision } = flows.read(flows.selected(input.issueId));
  return start(flows, { ...input, revision, action });
}

for (const limit of [1, null])
  for (const action of ['start', 'play']) {
    test(
      'Dependent ' + action + ' survives restart and dispatches once with Run limit ' + (limit ?? 'unlimited'),
      async (t) => {
        const seen = [];
        const hold = Promise.withResolvers();
        const { queue, stores, seed, open } = await fixture(t, async ({ issue }) => {
          seen.push(issue.id);
          if (issue.id === 'unrelated') await hold.promise;
          return { summary: 'Finished.' };
        });
        await queue.configure(limit);
        const a = await seed('20261221-prerequisite');
        const b = await seed('20261221-dependent', 'backlog', null, { requires: a.issueId });
        const c = await seed('unrelated');
        await stores.refresh();
        let flows = open();
        await submitWork(flows, b, action);
        const ticket = await waitForState(queue, b.issueId, 'queued');
        assert.deepEqual(ticket.dependencies, [{ id: a.issueId, title: a.issueId }]);
        assert.equal(flows.active.size, 0);
        assert.equal(flows.runCapacity.slots.size, 0);
        assert.deepEqual(seen, []);
        flows.close();
        flows = open();
        await submitWork(flows, b, action);
        assert.deepEqual((await queue.read()).entries, [ticket]);
        await start(flows, c);
        await until(
          () => seen,
          (arr) => arr.includes(c.issueId)
        );
        await start(flows, a);
        if (limit) assert.equal((await queue.find(a.issueId)).reason, 'Waiting for Run capacity.');
        hold.resolve();
        await finished(flows, queue, c.issueId);
        await pumpRunCapacity(flows.runCapacity);
        await finished(flows, queue, a.issueId);
        assert.deepEqual(seen, [c.issueId, a.issueId]);
        assert.equal((await queue.find(b.issueId)).id, ticket.id);
        await deliver(flows, a.issueId);
        await Promise.all([pumpRunCapacity(flows.runCapacity), pumpRunCapacity(flows.runCapacity)]);
        await finished(flows, queue, b.issueId);
        await pumpRunCapacity(flows.runCapacity);
        assert.deepEqual(seen, [c.issueId, a.issueId, b.issueId]);
        assert.equal(flows.selected(a.issueId).closed, false);
      }
    );
  }

test('Pause, Stop and cancellation withdraw waiting requests before delivery', async (t) => {
  const seen = [];
  const { queue, stores, seed, open } = await fixture(t, ({ issue }) => seen.push(issue.id));
  const a = await seed('20261221-upstream');
  const requests = [];
  for (const action of ['pause', 'stop', 'cancel'])
    requests.push(await seed(action, 'backlog', null, { requires: a.issueId }));
  await stores.refresh();
  const flows = open();
  for (const input of requests) {
    await submitWork(flows, input, 'play');
    const ticket = await waitForState(queue, input.issueId, 'queued');
    if (input.issueId === 'cancel') assert.ok(await queue.cancel(input.issueId, ticket.id));
    else await start(flows, { ...input, action: input.issueId });
  }
  await deliver(flows, a.issueId);
  await pumpRunCapacity(flows.runCapacity);
  assert.deepEqual((await queue.read()).entries, []);
  assert.deepEqual(seen, []);
});

test('Work returns its reservation when a new dependency arrives during dispatch', async (t) => {
  const seen = [];
  const { service, queue, stores, seed, open } = await fixture(t, ({ issue }) => {
    seen.push(issue.id);
    return { summary: 'Done' };
  });
  const a = await seed('20261221-first');
  const b = await seed('20261221-second', 'backlog', null, { requires: a.issueId });
  const c = await seed('20261221-third', 'backlog', null, { requires: b.issueId });
  await stores.refresh();
  const flows = open();
  await submitWork(flows, c, 'play');
  await submitWork(flows, b, 'start');
  const ticket = await waitForState(queue, b.issueId, 'queued');
  await deliver(flows, a.issueId);
  const annotate = (action) =>
    issueAnnotations(service).mutate(
      {
        action,
        issueId: b.issueId,
        annotationId: 'late',
        ...(action === 'add' && { type: 'dependency', targetIssueId: c.issueId }),
      },
      { kind: 'user', id: 'fixture' }
    );
  const resume = flows.resumeRunRequest.bind(flows);
  t.mock.method(
    flows,
    'resumeRunRequest',
    async (slot) => {
      await annotate('add');
      return resume(slot);
    },
    { times: 1 }
  );
  await pumpRunCapacity(flows.runCapacity);
  const waiting = await waitForState(queue, b.issueId, 'queued');
  assert.equal(waiting.id, ticket.id);
  assert.match(waiting.reason, /cycle/);
  await pumpRunCapacity(flows.runCapacity);
  assert.deepEqual(seen, []);
  await annotate('clear');
  await pumpRunCapacity(flows.runCapacity);
  await finished(flows, queue, b.issueId);
  await deliver(flows, b.issueId);
  await pumpRunCapacity(flows.runCapacity);
  await finished(flows, queue, c.issueId);
  assert.deepEqual(seen, [b.issueId, c.issueId]);
});

test('Missing, failed and unapproved prerequisites stay queued without repeated grants or starving independent work', async (t) => {
  const seen = [];
  const { queue, stores, seed, open } = await fixture(t, ({ issue }) => {
    seen.push(issue.id);
    return { summary: 'Done' };
  });
  const failed = await seed('20261221-failed');
  const pending = await seed('20261221-pending', 'needs-approval');
  const b = await seed('20261221-waiter', 'backlog', null, {
    requires: [failed.issueId, pending.issueId, '20261221-missing'].join('\n'),
  });
  const other = await seed('independent');
  await stores.refresh();
  const flows = open();
  const flow = flows.read(flows.selected(failed.issueId));
  flow.blocks.at(-1).attempts.push({ id: 'failed', status: 'failed', summary: 'Build failed.' });
  await flows.store.save(flow, flow.revision);
  await submitWork(flows, b, 'play');
  const before = await queue.snapshot();
  const [ticket] = before.value.entries;
  assert.match(ticket.reason, /failed/);
  assert.match(ticket.reason, /approval/);
  assert.match(ticket.reason, /Missing prerequisite/);
  await pumpRunCapacity(flows.runCapacity);
  await pumpRunCapacity(flows.runCapacity);
  assert.deepEqual(await queue.snapshot(), before);
  await start(flows, other);
  await finished(flows, queue, other.issueId);
  assert.deepEqual(seen, [other.issueId]);
  assert.equal((await queue.find(b.issueId)).state, 'queued');
});

test('a manual merge retires a racing Run reservation and recovers queued work after restart', async (t) => {
  const { seed, stores, queue, open } = await fixture(t, () => assert.fail('Delivered work ran again.'));
  const { issueId, blockId } = await seed('delivered');
  await stores.refresh();
  const flows = open();
  const issue = flows.selected(issueId);
  const flow = flows.read(issue);
  const intent = { kind: 'route', issueId, blockId, revision: flow.revision };
  const ticket = await queue.request(intent);
  const slot = await queue.grant(ticket, 'racer');
  const other = await queue.request({ ...intent, issueId: 'other' });
  const pr = {
    number: 533,
    branch: 'dev',
    head: 'head',
    revision: 'landed',
    url: 'https://github.com/fixture/project/pull/533',
    mergedAt: '2026-12-27T01:51:57Z',
  };
  assert.equal(await flows.retainMerge(issue, flow, pr), true);
  assert.equal(await queue.find(issueId), undefined);
  await assert.rejects(queue.bind(slot, {}), { code: 'BOSS_RUN_CANCELLED' });
  assert.deepEqual(await queue.find('other'), other);
  await queue.cancel('other');
  await queue.request({ ...intent, kind: 'night', runId: 'test-night' });
  flows.close();
  const restarted = open();
  await pumpRunCapacity(restarted.runCapacity);
  assert.equal(await queue.find(issueId), undefined);
  assert.equal((await stores.readIssue(issueId)).flow.merged.pr, pr.number);
});
