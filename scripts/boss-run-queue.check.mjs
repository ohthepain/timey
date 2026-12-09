import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gitFixture } from './git-fixture.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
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
import { serverControl } from './factory-ui/server-control.mjs';

async function fixture(t, run) {
  const { root, git } = gitFixture(t, 'boss-run-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture');
  git('branch', 'dev');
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
  const seed = async (id, status = 'backlog', bossContribution) => {
    const report = `---\nid: ${id}\ntitle: ${id}\nstate: ${status}\ncreated: 2026-11-22T12:00:00Z\n---\n\n## Original request\n\nExercise Run capacity.\n`;
    const issue = { id, title: id, content: report, request_type: 'feature' };
    const flow = newFlow(issue, { remote: 'origin', branch: 'dev', base: null });
    const request = requestBlock(flow);
    request.data.fields = { type: 'feature', goal: 'Exercise Run capacity' };
    flow.blocks = [request, makeBlock(bossContribution ? 'work' : 'understand', [request.id])];
    if (bossContribution) flow.bossContribution = bossContribution;
    flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
    await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
    return { action: 'play', issueId: id, blockId: flow.blocks.at(-1).id };
  };
  return { service, stores, queue, open, seed };
}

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

test('Factory Play starts eligible header issues with an empty Boss Run queue', { timeout: 20_000 }, async (t) => {
  const started = [];
  const release = Promise.withResolvers();
  const { service, stores, queue, open, seed } = await fixture(t, async ({ issue }) => {
    started.push(issue.id);
    await release.promise;
    return { summary: 'Finished ' + issue.id };
  });
  const pending = '20261209-a-needs-approval';
  const ready = ['20261209-b-ready', '20261209-c-ready', '20261209-d-ready'];
  await seed(pending, 'needs-approval');
  for (const id of ready) await seed(id);
  await stores.refresh();
  service.codex = { requests: new Map() };
  service.discussions = { sessions: new Map() };
  let flows = open();
  let control = (service.serverControl = serverControl(service));
  let stopRuntime = startBossRuntime(service, () => flows, true);
  try {
    assert.equal(control.status().queueEnabled, false);
    assert.deepEqual((await queue.read()).entries, []);
    assert.deepEqual(started, []);
    assert.equal(control.play().queueEnabled, true);
    await waitForState(queue, ready[0], 'granted');
    await until(
      () => started,
      (values) => values.length > 0
    );
    assert.deepEqual(started, [ready[0]]);
    assert.equal(await queue.find(pending), undefined);

    control.pause();
    const task = flows.active.get(ready[0]).task;
    release.resolve();
    await task;
    assert.deepEqual(started, [ready[0]]);

    control.play();
    await until(
      () => started,
      (values) => values.length === 3
    );
    assert.deepEqual(started, ready);
    await flows.active.get(ready[2])?.task;

    stopRuntime();
    control.close();
    flows.close();
    const afterRestart = '20261209-e-after-restart';
    await seed(afterRestart);
    await stores.refresh();
    flows = open();
    control = service.serverControl = serverControl(service);
    assert.equal(control.status().queueEnabled, true);
    stopRuntime = startBossRuntime(service, () => flows, true);
    await until(
      () => started,
      (values) => values.includes(afterRestart)
    );
    assert.deepEqual(started, [...ready, afterRestart]);
    await flows.active.get(afterRestart)?.task;
  } finally {
    release.resolve();
    stopRuntime();
    control.close();
    await Promise.allSettled([...flows.active.values()].map(({ task }) => task));
  }
});

test('a saved legacy Play starts the queue and records its Boss grant on startup', async (t) => {
  const { service, stores, queue, open, seed } = await fixture(t, () => ({ summary: 'Finished queued work.' }));
  const issueId = '20261209-startup-play';
  await seed(issueId);
  await stores.refresh();
  service.codex = { requests: new Map() };
  service.discussions = { sessions: new Map() };
  const settings = join(service.root, '.issues', 'factory-ui');
  mkdirSync(settings, { recursive: true });
  writeFileSync(join(settings, 'server-mode.json'), JSON.stringify({ mode: 'running' }));

  const flows = open();
  const control = (service.serverControl = serverControl(service));
  const stopRuntime = startBossRuntime(service, () => flows, true);
  try {
    const grant = await until(
      async () => (await bossMessages(queue.store)).find(({ scope }) => scope.issueId === issueId),
      (message) => message?.outcome?.status === 'granted'
    );
    assert.equal(grant.type, 'run-slot-request');
    await until(
      async () => (await stores.readIssue(issueId)).flow.blocks.at(-1).attempts.at(-1)?.status,
      (status) => status === 'completed'
    );
    await flows.active.get(issueId)?.task;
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
