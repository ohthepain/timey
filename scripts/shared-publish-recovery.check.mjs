import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { destination, runner, config } from './delivery-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { definitionMap } from './factory-ui/flow-block-data.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { inputDigest, storeFailure } from './factory-ui/stores/coordination.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';

const ids = [608, 593, 609, 610].map((number) => '608-issue-' + number);
const [leader, follower] = ids;
const uploadFailure = 'STORE_UNAVAILABLE during assembly upload';

async function seed(stores, actor) {
  const id = actor.branch;
  const report = `---\nid: ${id}\ntitle: ${id}\nstate: backlog\ncreated: 2026-12-29T00:00:00Z\nrequest_type: bug\n---\n\n## Original request\n\nVerify Publish.\n`;
  const flow = newFlow({ id, title: id, content: report, request_type: 'bug' }, actor.ctx.flow.target);
  flow.workspace = actor.workspace;
  flow.destination = { branch: 'dev' };
  flow.blocks = flow.blocks.filter((b) => ['request', 'work', 'publish', 'merge'].includes(b.kind));
  flow.blocks[0].data.fields = { type: 'bug', goal: id };
  for (const [index, b] of flow.blocks.entries()) if (index) b.after = [flow.blocks[index - 1].id];
  actor.work = { head: actor.head, tree: actor.git('rev-parse', 'HEAD^{tree}') };
  flow.blocks[1].attempts.push({ id: 'work', status: 'completed', result: actor.work });
  await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
}

async function open(t, state) {
  const service = new FactoryUI(state.root);
  service.serverControl = { status: () => ({ phase: 'idle' }), allow() {} };
  service.ownServer = () => {};
  service.guard = () => {};
  const stores = await ensureProjectStores(service, { fresh: true });
  const run = async (ctx) => {
    assert.equal(ctx.block.kind, 'publish');
    const actor = state.actors.get(ctx.issue.id);
    return withDeliverySlot(service, ctx, actor.workspace, actor.options, async (opts) => {
      const outcome = await publishFlowPR(service, ctx, actor.workspace, state.root, opts);
      if (state.loseResult) {
        state.loseResult = false;
        throw Error('Interrupted after PR creation');
      }
      return outcome;
    });
  };
  const flows = (service.flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: { observe: async () => ({}) },
  }));
  flows.deliveryProvider = (flow) => state.actors.get(flow.issueId).options.provider;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    service.close();
    await closeProjectStores(service);
  };
  t.after(close);
  const boss = new BossDelivery(stores.coordination, config.repository, config.target);
  Object.assign(state, { flows, stores, close, boss });
}

function read({ flows }, id) {
  return flows.read(flows.selected(id));
}

function last(state, id = leader) {
  return read(state, id).blocks[2].attempts.at(-1);
}

async function start({ flows }, id) {
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const block = flow.blocks[2];
  const catalog = flows.catalog.read().entries;
  const attempt = flows.makeAttempt(flow, issue, block, catalog);
  const controller = new AbortController();
  const admitted = await flows.admitAttempt(issue, flow, block, attempt, controller, 'edit', true);
  const input = { action: 'play', automaticPublication: true };
  admitted.owned.task = flows.execute(
    issue,
    admitted.flow,
    block.id,
    attempt.id,
    controller,
    input,
    definitionMap(catalog).get('publish')
  );
}

async function entries({ boss }) {
  return (await boss.store.get(boss.key)).value.deliveries ?? [];
}

async function waitFor(predicate) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail('Publish did not reach expected state');
}

async function settle({ flows }) {
  await waitFor(async () => {
    await Promise.all([...flows.active.values()].map((a) => a.task));
    return !flows.active.size;
  });
}

async function ownership(t, state, label) {
  const selected = await entries(state);
  const claims = await state.boss.store.getMany(selected.map((e) => 'claims/' + e.issue));
  const snapshot = selected.map(({ issue, attempt, claim, runner }, index) => {
    const owner = claims[index]?.value;
    const valid =
      owner &&
      owner.attemptId === attempt &&
      owner.runnerId === runner &&
      !owner.stopRequested &&
      inputDigest(owner.token) === claim;
    return { issue, attempt, status: valid ? 'owned' : owner ? 'changed' : 'released' };
  });
  t.diagnostic(label + ' ' + JSON.stringify(snapshot));
  return snapshot;
}

function interruptUpload(state) {
  const { stores, actors } = state;
  const original = stores.issueArtifacts.bind(stores);
  stores.issueArtifacts = async (id) => {
    const artifacts = await original(id);
    if (id !== leader) return artifacts;
    return {
      ...artifacts,
      put(args) {
        if (args.mediaType !== 'application/x-git-bundle') return artifacts.put(args);
        stores.issueArtifacts = original;
        const lead = actors.get(leader);
        for (const actor of actors.values()) lead.git('merge-base', '--is-ancestor', actor.head, 'HEAD');
        throw storeFailure('STORE_UNAVAILABLE', uploadFailure);
      },
    };
  };
}

async function strand(t, loseResult = false) {
  const shared = destination(t);
  shared.pr = 608;
  configureFixtureBranch(shared.root, 'dev');
  const state = { root: shared.root, actors: new Map() };
  await open(t, state);
  shared.coordination = state.stores.coordination;
  await state.boss.setMaxIssuesPerPr(4);
  for (const id of ids) {
    const actor = await runner(t, shared, Number(id.split('-').at(-1)));
    state.actors.set(id, actor);
    if (id !== leader) state.actors.get(leader).git('fetch', actor.root, 'HEAD');
    await seed(state.stores, actor);
  }
  await state.stores.refresh();
  const provider = state.actors.get(leader).options.provider;
  const branches = provider.gh.bind(provider);
  provider.gh = async (args) =>
    args[1] === 'graphql'
      ? JSON.stringify({ data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } } })
      : branches(args);
  const publish = provider.publish.bind(provider);
  provider.publish = async (...args) => {
    const snapshot = await ownership(t, state, 'At publication');
    assert.deepEqual(
      snapshot.filter((e) => e.status === 'owned').map((e) => e.issue),
      ids
    );
    return publish(...args);
  };
  state.loseResult = loseResult;
  if (!loseResult) interruptUpload(state);
  await initialAttempts(t, state, loseResult);
  return state;
}
async function initialAttempts(t, state, loseResult) {
  for (const id of ids) {
    await start(state, id);
    await waitFor(async () => (await entries(state)).some((e) => e.issue === id) || !state.flows.active.has(id));
    assert.ok(
      (await entries(state)).some((e) => e.issue === id),
      last(state, id).summary
    );
  }
  await settle(state);
  const initial = await entries(state);
  assert.equal(new Set(initial.map((e) => e.claim)).size, 4);
  assert.deepEqual(
    initial.map((e) => e.issue),
    ids
  );
  const snapshot = await ownership(t, state, loseResult ? 'After unsaved PR' : 'After upload failure');
  for (const { issue, status, attempt } of snapshot) {
    const saved = last(state, issue);
    assert.equal(saved.status, 'blocked', saved.summary);
    assert.equal(attempt, saved.id);
    assert.equal(status, 'released');
    assert.ok(
      saved.summary.includes(
        issue === leader ? (loseResult ? 'Interrupted after PR creation' : uploadFailure) : 'The shared PR paused'
      ),
      saved.summary
    );
  }

  state.initial = initial;
}

async function resume(t, state) {
  await start(state, leader);
  await settle(state);
  await ownership(t, state, 'Lead-only resume');
  const result = last(state);
  t.diagnostic(result.summary);
  return result;
}

async function tick({ flows }) {
  const pending = [];
  await flows.recoverSharedMembers((key, run) => pending.push(run()), new AbortController().signal);
  await Promise.all(pending);
  await settle({ flows });
}

async function verified(t, state) {
  const { status, summary, result } = last(state);
  assert.equal(status, 'completed', summary);
  const lead = state.actors.get(leader);
  assert.equal(result.pr, 608);
  assert.equal(result.head, lead.git('rev-parse', 'HEAD'));
  assert.deepEqual(result.sharedDelivery.members, ids);
  const active = await entries(state);
  for (const entry of active) {
    assert.ok(!state.initial.some((old) => old.claim === entry.claim || old.attempt === entry.attempt));
  }
  const attempts = ids.map((id) => last(state, id).id);
  await tick(state);
  assert.deepEqual(
    ids.map((id) => last(state, id).id),
    attempts
  );
  for (const id of ids) {
    const flow = read(state, id);
    const { head, tree } = flow.blocks[1].attempts[0].result;
    assert.deepEqual({ head, tree }, state.actors.get(id).work);
    assert.deepEqual(
      flow.blocks[2].attempts.filter((a) => a.status === 'completed').map((a) => a.result),
      [result]
    );
  }
  assert.equal(lead.events.filter(([event]) => event === 'publish').length, 1);
  assert.equal(lead.pushes.length, 1);
  assert.equal((await state.boss.store.list('claims/')).length, 0);
  t.diagnostic(
    'One PR, four identical results, no leaked claims, unchanged Work ' + JSON.stringify(result.sharedDelivery.selected)
  );
}

for (const mode of ['lead-only', 'restart', 'legacy restart', 'interrupt']) {
  test('#608 ' + mode, { timeout: 60000 }, async (t) => {
    const state = await strand(t);
    if (mode === 'legacy restart') await previousRelease(t, state);
    if (mode.endsWith('restart')) {
      await state.close();
      await open(t, state);
      assert.equal(state.flows.issues().length, ids.length);
      await tick(state);
    } else {
      if (mode === 'interrupt') await interrupt(t, state);
      await resume(t, state);
    }
    await verified(t, state);
  });
}

async function interrupt(t, state) {
  const { flows } = state;
  const admit = flows.admitAttempt.bind(flows);
  let followers = 0;
  flows.admitAttempt = async (issue, ...args) => {
    if (issue.id !== leader && ++followers === 2) throw Error('Interrupted recovery');
    return admit(issue, ...args);
  };
  const result = await resume(t, state);
  flows.admitAttempt = admit;
  assert.equal(result.status, 'blocked');
  assert.equal((await state.boss.store.list('claims/')).length, 0);
  assert.equal(followers, 2, result.summary);
}

async function blockFollower(state, mode) {
  const { flows, boss } = state;
  if (mode === 'owner') {
    const owner = { issueId: follower, runnerId: 'other', attemptId: randomUUID(), token: randomUUID() };
    await boss.store.acquire(owner, 'other-owner');
    return async () => {
      await boss.store.owned(owner);
      await boss.store.release(owner, 'other-release');
    };
  }
  const flow = read(state, follower);
  const attempt = flow.blocks[2].attempts.at(-1);
  if (mode === 'stopped') attempt.status = 'stopped';
  if (mode === 'withdrawn') attempt.invalidatedAt = new Date().toISOString();
  if (mode === 'candidate') flow.blocks[1].attempts[0].result.head = '1'.repeat(40);
  await flows.store.save(flow, flow.revision);
  const before = read(state, follower);
  return () => assert.deepEqual(read(state, follower).blocks, before.blocks);
}

for (const [mode, reason] of Object.entries({
  owner: /claim|own|runner/i,
  stopped: /stop/i,
  withdrawn: /withdraw|invalid|cancel/i,
  candidate: /candidate|work/i,
})) {
  test('#608 blocks ' + mode, { timeout: 60000 }, async (t) => {
    const state = await strand(t);
    const check = await blockFollower(state, mode);
    const result = await resume(t, state);
    await check();
    assert.equal(state.actors.get(leader).events.length, 0);
    assert.equal((await state.boss.store.list('claims/')).length, 0);
    assert.equal(result.status, 'blocked');
    assert.match(result.summary, /issue-593/);
    assert.match(result.summary, reason);
  });
}

for (const mismatch of [false, true]) {
  test('#608 unsaved PR ' + (mismatch ? 'mismatch' : 'matching'), { timeout: 60000 }, async (t) => {
    const state = await strand(t, true);
    const lead = state.actors.get(leader);
    const pr = await lead.options.provider.inspect();
    if (mismatch) pr.head.sha = lead.head;
    const result = await resume(t, state);
    if (!mismatch) return verified(t, state);
    assert.equal(result.status, 'blocked');
    assert.equal(lead.pushes.length, 1);
    assert.equal(lead.events.filter(([event]) => event === 'publish').length, 1);
    assert.equal((await state.boss.store.list('claims/')).length, 0);
    assert.match(result.summary, /PR|head|candidate|branch/i);
  });
}

async function previousRelease(t, state) {
  const { flows, boss } = state;
  const previous = flows.executor.run;
  const before = await entries(state);
  flows.executor.run = async (ctx) => {
    const request = {
      issueId: leader,
      attempt: ctx.attempt.id,
      blockId: ctx.block.id,
      claim: ctx.deliveryClaim,
      candidate: before[0].candidate,
    };
    assert.ok(await boss.requestDelivery(request));
    try {
      const group = await boss.deliveryGroup(request);
      await assert.rejects(boss.assertMembers(group, group.members), /Selected member ownership changed/);
      throw storeFailure('BOSS_NOT_OWNER', 'Selected member ownership changed.');
    } finally {
      await boss.releaseDelivery(request.attempt);
    }
  };
  const result = await resume(t, state);
  flows.executor.run = previous;
  assert.equal(result.summary, 'Selected member ownership changed.');
  const after = await entries(state);
  assert.notEqual(before[0].attempt, after[0].attempt);
  assert.deepEqual(
    before.slice(1).map((e) => e.attempt),
    after.slice(1).map((e) => e.attempt)
  );
}
