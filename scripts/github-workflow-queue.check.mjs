import { githubRunClaimFixture } from './github-run-claim-fixture.mjs';
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { digest } from './factory-ui/common.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { makeBlock, newFlow } from './factory-ui/flow-store.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const claimWorker = process.argv[2] === 'github-claim-worker';
const test = claimWorker ? () => {} : nodeTest;
const issueId = '20261206-queued-github';
const repository = 'fixture/disposable';
const title = 'Repository issue without a GitHub Project';
const startedAt = '2026-12-06T12:00:00Z';
const now = '2026-12-06T12:01:00Z';

function githubFixture() {
  const remote = {
    id: 501,
    node_id: 'I_queued',
    html_url: `https://github.com/${repository}/issues/51`,
    title,
    body: 'Original request.',
    number: 51,
    state: 'open',
    state_reason: null,
    status: { name: 'Todo' },
    updated_at: startedAt,
  };
  const factory = { id: 60, login: 'factory' };
  const discussion = [{ id: 1, body: 'Initial comment.', user: { id: 24, login: 'reporter' } }];
  const client = {
    ...githubRunClaimFixture(),
    async get(number) {
      assert.equal(number, remote.number);
      return structuredClone(remote);
    },
    async comments() {
      return structuredClone(discussion);
    },
    async viewer() {
      return factory;
    },
    async comment(_number, body) {
      const comment = { id: 2, body, user: factory };
      discussion.push(comment);
      return comment;
    },
    async updateComment(id, body) {
      assert.equal(id, 2);
      discussion.find((comment) => comment.id === id).body = body;
    },
    async update(_number, { status }) {
      remote.status = { name: status };
      return structuredClone(remote);
    },
  };
  return { remote, client, discussion };
}

function reportFixture(root) {
  const report = `---
id: ${issueId}
title: ${title}
state: backlog
created: ${startedAt}
github_issue:
  workflow: true
  id: I_queued
  number: 51
  repository: ${repository}
  state: open
  body: Original request.
---

## Original request

Original request.
`;
  const issue = { id: issueId, title, content: report, request_type: 'feature' };
  const flow = newFlow(issue, { remote: 'origin', branch: 'dev', base: null });
  const request = requestBlock(flow);
  request.data.fields = { type: 'feature', goal: 'Retain the prior blocker.' };
  const work = makeBlock('understand', [request.id]);
  const folder = join(root, '.issues/factory-ui/flow-evidence/previous-proof');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'observed.txt');
  const content = 'An earlier attempt retained partial proof.\n';
  writeFileSync(path, content);
  const previous = {
    id: 'previous-proof',
    status: 'blocked',
    summary: 'Waiting for an updated requirement.',
    output: content,
    startedAt,
    endedAt: now,
    evidence: [{ key: 'proof', label: 'Partial proof', path, sha256: digest(content) }],
  };
  work.attempts.push(previous);
  flow.blocks = [request, work];
  flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
  return { report, flow, work, previous, path, content };
}

test('GitHub closure withdraws a queued Resume and retains the prior blocked attempt and its evidence', async (t) => {
  const { root, git } = gitFixture(t, 'github-workflow-queue-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'Fixture');
  git('branch', 'dev');
  const github = githubFixture();
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
    githubIssueFolders: { client: () => github.client },
  };
  const stores = await ensureProjectStores(service, { fresh: true });
  const seeded = reportFixture(root);
  await stores.importIssue({
    id: issueId,
    report: seeded.report,
    flow: seeded.flow,
    storeId: 'files',
    operationId: 'import-' + issueId,
  });
  await stores.refresh();
  const seen = [];
  const flows = createIssueFlows(service, {
    executor: {
      async run({ details }) {
        seen.push(details.githubContext);
        return { summary: 'Resume finished.' };
      },
      close() {},
    },
    observer: { observe: async () => ({}) },
  });
  t.after(async () => {
    flows.close();
    await closeProjectStores(service);
  });
  const queue = bossRunQueue(stores.coordination);
  await flows.syncGitHubWorkflows();
  const sync = t.mock.method(flows.githubSync, 'syncNow');
  for (let i = 0; i < 5; i++) await flows.syncGitHubWorkflows(undefined, true);
  assert.equal(sync.mock.callCount(), 3);
  await queue.configure(1);
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  assert.ok(holder);
  const resume = () =>
    flows.action(
      {
        action: 'continue',
        issueId,
        blockId: seeded.work.id,
        revision: flows.read(flows.selected(issueId)).revision,
      },
      { storesReady: true }
    );
  assert.equal((await resume()).queued, true);
  assert.equal((await queue.find(issueId)).state, 'queued');

  Object.assign(github.remote, { state: 'closed', state_reason: 'not_planned', status: { name: 'Not planned' } });
  const notifications = [];
  service.flowChanges = { notify: (topic, id) => notifications.push([topic, id]) };
  await flows.syncGitHubWorkflows(undefined, true);
  assert.equal(sync.mock.callCount(), 4);
  assert.ok(notifications.some(([topic, id]) => topic === 'flow' && id === issueId));
  notifications.length = 0;
  await flows.syncGitHubWorkflows();
  assert.deepEqual(notifications, []);
  assert.equal(await queue.find(issueId), undefined);
  assert.equal((await queue.find('holder')).state, 'granted');
  const stopped = await stores.readIssue(issueId);
  assert.equal(stopped.location, 'open');
  assert.deepEqual(stopped.flow.blocks.at(-1).attempts, [seeded.previous]);
  assert.equal(readFileSync(seeded.path, 'utf8'), seeded.content);
  assert.deepEqual(seen, []);

  Object.assign(github.remote, {
    state: 'open',
    state_reason: null,
    status: { name: 'Todo' },
    body: 'Edited the body before the explicit Resume.',
  });
  github.discussion[0].body = 'Edited the human comment too.';
  await queue.transition(holder);
  await flows.syncGitHubWorkflows();
  assert.equal(await queue.find(issueId), undefined);
  assert.deepEqual(seen, []);
  const resumed = await resume();
  assert.equal(resumed.accepted, true);
  await flows.active.get(issueId)?.task;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body, github.remote.body);
  assert.equal(seen[0].comments.find(({ id }) => id === 1).body, github.discussion[0].body);
});

async function independentRunner(root, client, run) {
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
    githubIssueFolders: { client: () => client },
  };
  const stores = await ensureProjectStores(service, { fresh: true });
  const { report, flow, work } = reportFixture(root);
  work.attempts = [];
  await stores.importIssue({ id: issueId, report, flow, storeId: 'files', operationId: 'import-' + issueId });
  await stores.refresh();
  const flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: { observe: async () => ({}) },
  });
  const action = (action, fields) =>
    flows.action({
      action,
      issueId,
      blockId: work.id,
      revision: flows.read(flows.selected(issueId)).revision,
      ...fields,
    });
  return {
    action,
    attempts: () => flows.read(flows.selected(issueId)).blocks.at(-1).attempts,
    running: () => flows.active.get(issueId)?.task,
  };
}

function messageExchange(sink) {
  let sequence = 0;
  const pending = new Map();
  return {
    call(method, ...args) {
      const id = ++sequence;
      const response = Promise.withResolvers();
      pending.set(id, response);
      sink.send({ id, method, args });
      return response.promise;
    },
    receive({ id, value, error }) {
      const response = pending.get(id);
      pending.delete(id);
      if (error) response.reject(Error(error));
      else response.resolve(value);
    },
  };
}

async function answer(sink, { id, method, args }, receiver) {
  try {
    sink.send({ id, value: await receiver[method](...args) });
  } catch (error) {
    sink.send({ id, error: error.message });
  }
}

async function runClaimWorker(root) {
  const github = messageExchange(process);
  const allowFinish = Promise.withResolvers();
  const client = new Proxy(
    {},
    {
      get:
        (_, method) =>
        (...args) =>
          github.call(method, ...args),
    }
  );
  const runner = await independentRunner(root, client, async () => {
    process.send({ started: true });
    await allowFinish.promise;
    return { summary: 'Finished fixture work.' };
  });
  const methods = { ...runner, finish: () => allowFinish.resolve() };
  process.on('message', (message) => {
    if (message.method) void answer(process, message, methods);
    else github.receive(message);
  });
  process.send({ ready: true });
}

async function startClaimWorker(t, client, onStart) {
  const { root, git } = gitFixture(t, 'github-run-claim-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'Fixture');
  git('branch', 'dev');
  const child = fork(new URL(import.meta.url), ['github-claim-worker', root], { execArgv: [] });
  const exited = once(child, 'exit');
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    return exited;
  });
  const ready = Promise.withResolvers();
  const rpc = messageExchange(child);
  child.on('message', (message) => {
    if (message.ready) ready.resolve();
    else if (message.started) onStart();
    else if (message.method) void answer(child, message, client);
    else rpc.receive(message);
  });
  await Promise.race([
    ready.promise,
    exited.then(([code, signal]) => assert.fail(`Fixture runner exited during setup (${code}, ${signal})`)),
  ]);
  return {
    action: (...args) => rpc.call('action', ...args),
    attempts: () => rpc.call('attempts'),
    running: () => rpc.call('running'),
    finish: () => rpc.call('finish'),
    crash: async () => {
      child.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
    },
  };
}

if (claimWorker) await runClaimWorker(process.argv[3]);

test(
  'Two Factory instances race a manual Start and automatic route, retain a paused claim, and recover explicitly',
  { timeout: 20000 },
  async (t) => {
    const github = githubFixture();
    const entered = Promise.withResolvers();
    const restarted = Promise.withResolvers();
    const starts = [];
    const runners = await Promise.all(
      ['manual', 'automatic'].map((name) =>
        startClaimWorker(t, github.client, () => {
          starts.push(name);
          entered.resolve(name);
          if (starts.length === 2) restarted.resolve();
        })
      )
    );
    const acquire = github.client.acquireRunClaim;
    github.client.acquireRunClaim = () => {
      throw Error('Could not verify GitHub issue claim ownership.');
    };
    await assert.rejects(() => runners[0].action('start'), /Could not verify GitHub issue claim ownership/);
    assert.deepEqual(await runners[0].attempts(), []);
    github.client.acquireRunClaim = acquire;
    const outcomes = await Promise.allSettled([runners[0].action('start'), runners[1].action('play')]);
    assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
    const first = await entered.promise;
    const winner = runners[first === 'manual' ? 0 : 1];
    const loser = runners[first === 'manual' ? 1 : 0];
    const { claim } = await loser.action('inspect-github-claim');
    assert.match(outcomes.find(({ status }) => status === 'rejected').reason.message, new RegExp(claim.runId));
    assert.deepEqual(starts, [first]);
    assert.equal((await loser.attempts()).length, 0);
    t.diagnostic(`Concurrent Start and route admitted only ${first}. Observed claim for run ${claim.runId}.`);

    await winner.action('pause');
    const running = winner.running();
    await winner.finish();
    await running;
    await assert.rejects(() => loser.action('start'), /claim is held by run/);
    assert.deepEqual((await loser.action('inspect-github-claim')).claim, claim);
    t.diagnostic('A paused run retained the same claim after its current block finished.');

    await winner.crash();
    await assert.rejects(() => loser.action('play'), /claim is held by run/);
    assert.deepEqual((await loser.action('inspect-github-claim')).claim, claim);
    await assert.rejects(() => loser.action('clear-github-claim', { oid: claim.oid }), /Confirm/);
    await assert.rejects(() => loser.action('clear-github-claim', { oid: 'stale', confirmed: true }), /claim changed/);
    assert.deepEqual((await loser.action('inspect-github-claim')).claim, claim);
    t.diagnostic(
      'After the paused runner was killed with SIGKILL, the other process still saw its run ID and could not start or clear it without exact confirmed recovery.'
    );

    await loser.finish();
    await assert.rejects(loser.action('clear-github-claim', { oid: claim.oid, confirmed: true }), /still checking in/);
    const abandoned = await github.client.readRunClaim('I_queued');
    abandoned.observedAt = new Date(Date.now() - 3600000).toISOString();
    await loser.action('clear-github-claim', { oid: claim.oid, confirmed: true });
    assert.equal((await loser.action('inspect-github-claim')).claim, null);
    await loser.action('play');
    await restarted.promise;
    await loser.running();
    await waitForClaimRelease(loser);
    assert.equal(starts.length, 2);
    t.diagnostic('Explicit recovery allowed a new start, and normal completion released its claim.');
  }
);

async function waitForClaimRelease(runner) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!(await runner.action('inspect-github-claim')).claim) return;
    await delay(50);
  }
  assert.fail('The completed route still has a GitHub run claim.');
}
