import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { destination, runner, config } from './delivery-fixture.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';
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
    const actor = state.actors.get(ctx.issue.id);
    if (ctx.block.kind === 'merge') return merge628(service, ctx, actor, state);
    assert.equal(ctx.block.kind, 'publish');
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
    observer: { observe: async () => ({}), discover: async () => ({ pr: { number: state.pr, state: 'open' } }) },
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

async function start({ flows }, id, index = 2) {
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const block = flow.blocks[index];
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
    definitionMap(catalog).get(block.kind)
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
        state.interruptedHead = lead.git('rev-parse', 'HEAD');
        for (const actor of actors.values()) lead.git('merge-base', '--is-ancestor', actor.head, 'HEAD');
        throw storeFailure('STORE_UNAVAILABLE', uploadFailure);
      },
    };
  };
}

async function prepareGroup(t, pr) {
  const shared = destination(t);
  shared.pr = 608;
  configureFixtureBranch(shared.root, 'dev');
  const state = { root: shared.root, actors: new Map(), pr };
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
    const result = await publish(...args);
    result.number = pr;
    result.html_url = 'https://github.com/test/delivery/pull/' + pr;
    return result;
  };
  return state;
}
async function strand(t, loseResult = false) {
  const state = await prepareGroup(t, 608);
  state.loseResult = loseResult;
  if (!loseResult) interruptUpload(state);
  await launchGroup(state);
  await initialAttempts(t, state, loseResult);
  return state;
}
async function launchGroup(state) {
  for (const id of ids) {
    await start(state, id);
    await waitFor(async () => (await entries(state)).some((e) => e.issue === id) || !state.flows.active.has(id));
    assert.ok(
      (await entries(state)).some((e) => e.issue === id),
      last(state, id).summary
    );
  }
  await settle(state);
}
async function initialAttempts(t, state, loseResult) {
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
  if (state.interruptedHead) {
    assert.equal(result.head, state.interruptedHead);
    assert.equal(lead.pushes[0].head, state.interruptedHead);
    t.diagnostic('Recovered original assembly ' + result.head);
  }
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

for (const mode of ['restart', 'lead-only', 'legacy restart', 'legacy lead-only']) {
  test('#608 rejects unrelated lead commit on ' + mode, { timeout: 60000 }, async (t) => {
    const state = await strand(t);
    const lead = state.actors.get(leader);
    const group = (await state.boss.store.get(state.boss.key)).value.deliveryGroups[state.initial[0].groupId];
    assert.equal(group.assembly, undefined);
    if (mode.startsWith('legacy')) {
      await state.boss.update((target) => {
        delete target.deliveryGroups[group.id].pendingAssembly;
      });
    }
    writeFileSync(join(lead.root, 'unselected'), 'unrelated change');
    lead.git('add', 'unselected');
    lead.git('commit', '-m', 'Unselected change');
    const changed = lead.git('rev-parse', 'HEAD');
    assert.equal(lead.git('status', '--porcelain'), '');
    let reason;
    if (mode.endsWith('restart')) {
      await state.close();
      await open(t, state);
      reason = await tick(state).catch((error) => error.message);
    } else {
      await resume(t, state);
    }
    const attempt = last(state);
    t.diagnostic(JSON.stringify({ changed, published: lead.events, reason: reason ?? attempt.summary }));
    assert.deepEqual(lead.pushes, []);
    assert.deepEqual(lead.events, []);
    assert.equal(attempt.status, 'blocked');
    assert.match(reason ?? attempt.summary, /restore.*(assembly|Work)/i);
    assert.equal(lead.git('rev-parse', 'HEAD'), changed);
    assert.deepEqual(read(state, leader).blocks[1].attempts[0].result, lead.work);
    assert.equal((await state.boss.store.list('claims/')).length, 0);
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

async function merge628(service, ctx, actor, state) {
  const workspace = { ...actor.workspace, pr: 628 };
  if (state.cut === 'before slot transfer') throw Error('Interrupted before slot transfer');
  if (state.cut === 'draft')
    actor.options.provider.inspect = async () => {
      throw Error('Draft inspection unavailable');
    };
  const outcome = await withDeliverySlot(service, ctx, workspace, actor.options, async () => {
    const result = await protectedMerge(state, actor, ctx.attempt.id);
    if (['before receipt', 'release failure'].includes(state.cut)) throw Error('Interrupted before receipt');
    return result;
  });
  if (state.cut === 'lost confirmation') throw Object.assign(Error('Lost Merge confirmation'), { uncertain: true });
  return outcome;
}

async function protectedMerge(state, actor, attempt) {
  const { boss, cut } = state;
  const result = last(state).result;
  const { head, pr } = result;
  const target = actor.workspace.base;
  const identity = { head, pr, target };
  assert.equal(await boss.admission(leader, attempt), true);
  let landed;
  try {
    if (cut === 'draft') throw Error('Repair stopped: draft interrupted');
    if (cut === 'admission') throw Error('Interrupted after admission');
    await boss.grant(attempt, identity);
    if (['prewrite', 'orphan grant'].includes(cut)) throw Error('Interrupted after grant');
    if (cut === 'repair push') {
      await boss.beginUpdate(attempt, { operation: 'push', ...identity });
      throw Error('Lost repair response');
    }
    await boss.markWrite(attempt, identity);
    if (cut === 'intent') throw Error('Interrupted after write intent');
    const tree = actor.git('rev-parse', head + '^{tree}');
    const revision = actor.git('commit-tree', tree, '-p', target, '-p', head, '-m', 'Protected merge');
    state.revision = revision;
    const provider = actor.options.provider;
    Object.assign(await provider.inspect(), {
      state: 'closed',
      merged_at: new Date().toISOString(),
      merge_commit_sha: revision,
    });
    if (cut === 'postwrite') throw Error('Lost merge response');
    provider.gh = async () =>
      JSON.stringify({ sha: revision, tree: { sha: tree }, parents: [{ sha: target }, { sha: head }] });
    landed = { ...result, revision, target, checks: [] };
    return { result: landed };
  } finally {
    if (!['release failure', 'orphan grant'].includes(cut))
      await boss.finish(attempt, landed ? { result: landed } : { paused: true, uncertain: true });
  }
}

async function runCheckpoint({ flows }) {
  const service = flows.service;
  const stop = startBossRuntime(service, () => flows, true);
  try {
    await waitFor(() => !service.bossBusy());
    await settle({ flows });
  } finally {
    stop();
  }
}

async function restart628(t, state) {
  await state.close();
  await open(t, state);
  const { flows, boss, stores } = state;
  assert.equal(flows.issues().length, 4);
  for (const id of state.interrupted) {
    const saved = last(state, id);
    assert.equal(saved.status, 'uncertain', saved.summary);
    assert.equal(saved.result.pr, 628);
  }
  const claims = await boss.store.list('claims/');
  assert.equal(claims.length, state.interrupted.length + Number(state.cut === 'lost confirmation'));
  t.diagnostic('Restart claims ' + claims.length);
  if (state.cut === 'released claims') {
    assert.equal(claims.length, 3);
    for (const claim of claims) await boss.store.release(claim.value, randomUUID());
  }
  if (['three missing', 'all saved', 'released claims'].includes(state.cut)) {
    await runCheckpoint(state);
    assert.equal(await flows.runCapacity.queue()?.find(leader), undefined);
    assert.equal(read(state, leader).blocks[3].attempts.length, 0);
  }
  const dispatches = [];
  for (let i = 0; i < 3; i++) {
    await pumpRunCapacity(flows.runCapacity);
    const pending = [];
    flows.recoverSharedMembers((key, run) => {
      dispatches.push(key);
      pending.push(run());
    }, new AbortController().signal);
    await Promise.all(pending);
    await settle(state);
    const target = (await boss.store.get(boss.key)).value;
    await reconcileBossQueue(
      boss,
      target,
      stores,
      state.actors.get(leader).options.provider,
      (e) => {
        throw e;
      },
      () => false
    );
  }
  const saved = await entries(state);
  const target = (await boss.store.get(boss.key)).value;
  t.diagnostic(
    JSON.stringify({
      owner: Boolean(target.owner),
      writes: Object.keys(target.writes).length,
      queue: target.queue.map((e) => e.state),
    })
  );
  const admitted = await boss.requestDelivery({ issueId: 'next', attempt: 'next', blockId: 'publish', solo: true });
  t.diagnostic(JSON.stringify({ dispatches, states: saved.map((e) => e.state), admitted }));
  return {
    admitted,
    dispatches,
    owner: Boolean(target.owner),
    writes: Object.keys(target.writes).length,
    held: saved.find((e) => e.state === 'held')?.issue,
  };
}

const interruptions = [
  { cut: 'three missing', missing: ids.slice(1), held: true },
  { cut: 'released claims', missing: ids.slice(1), held: true },
  { cut: 'one missing', missing: ids.slice(3), held: true },
  { cut: 'two missing', missing: ids.slice(2), held: true },
  { cut: 'all saved', held: true },
  { cut: 'lead missing', missing: [leader] },
  { cut: 'none saved', missing: ids },
  { cut: 'before slot transfer', merge: 'blocked', held: true },
  { cut: 'admission', merge: 'blocked' },
  { cut: 'prewrite', merge: 'blocked' },
  { cut: 'orphan grant', merge: 'blocked', owner: true },
  { cut: 'repair push', merge: 'blocked', fenced: true },
  { cut: 'draft', merge: 'blocked', held: true },
  { cut: 'intent', merge: 'blocked', fenced: true },
  { cut: 'postwrite', merge: 'blocked', landed: true, fenced: true },
  { cut: 'release failure', merge: 'blocked', landed: true, fenced: true, owner: true },
  { cut: 'before receipt', merge: 'blocked', landed: true },
  { cut: 'lost confirmation', merge: 'uncertain', landed: true },
  { cut: 'receipt', merge: 'completed', landed: true },
];
for (const { cut, missing = [], held = false, merge, landed = false, owner = false, fenced = false } of interruptions) {
  test('#628 restart characterizes ' + cut, { timeout: 60000 }, async (t) => {
    const state = await prepareGroup(t, 628);
    state.cut = cut;
    state.interrupted = missing;
    const finish = state.stores.finishAttempt.bind(state.stores);
    state.stores.finishAttempt = async (owner, input) => {
      if (missing.includes(owner.issueId)) throw Error('Lost Publish confirmation');
      return finish(owner, input);
    };
    await launchGroup(state);
    for (const id of ids) {
      const a = last(state, id);
      assert.equal(a.status, state.interrupted.includes(id) ? 'uncertain' : 'completed', a.summary);
      assert.equal(a.result.pr, 628);
      if (missing.includes(id)) assert.equal(a.confirmationFailure.status, 'completed');
      assert.equal(read(state, id).blocks[3].attempts.length, 0);
    }
    const lead = state.actors.get(leader);
    const group = (await state.boss.store.get(state.boss.key)).value.deliveryGroups[(await entries(state))[0].groupId];
    assert.equal(group.pr.pr, 628);
    assert.deepEqual(group.members, ids);
    assert.equal(group.pr.head, lead.git('rev-parse', 'HEAD'));
    if (merge) {
      await start(state, leader, 3);
      await settle(state);
      const m = read(state, leader).blocks[3].attempts.at(-1);
      t.diagnostic(m.status + ' ' + m.summary);
      assert.equal(m.status, merge, m.summary);
      assert.equal(Boolean(state.revision), landed, m.summary);
      if (cut === 'draft') assert.match(m.summary, /Draft inspection unavailable/);
      if (cut === 'repair push') assert.match(m.summary, /Lost repair response/);
      if (cut === 'orphan grant') assert.match(m.summary, /Interrupted after grant/);
    }
    const mergeAttempts = () => read(state, leader).blocks[3].attempts.map(({ id }) => id);
    const original = mergeAttempts();
    const observed = await restart628(t, state);
    assert.deepEqual(mergeAttempts(), original, 'Recovery must not start another Merge');
    assert.equal(lead.events.filter(([e]) => e === 'publish').length, 1);
    assert.deepEqual(observed.dispatches, merge === 'uncertain' ? Array(3).fill('shared-member-' + leader) : []);
    assert.equal(observed.held, held ? leader : undefined);
    assert.equal(observed.owner, owner);
    assert.equal(observed.writes, Number(fenced));
    assert.equal(observed.admitted, !held && !fenced && !owner);
    if (cut === 'all saved' || cut === 'three missing') await compareSavedPlayback(t, state);
  });
}

test(
  '#628 restart before Boss saves the PR leaves a paused group when the publication receipt was lost',
  { timeout: 60000 },
  async (t) => {
    const state = await prepareGroup(t, 628);
    state.loseResult = true;
    await launchGroup(state);
    await initialAttempts(t, state, true);
    await state.close();
    await open(t, state);
    assert.equal(state.flows.issues().length, ids.length);
    const prior = last(state);
    assert.equal(prior.publicationReceipt, undefined);
    await tick(state);
    assert.equal(last(state).id, prior.id);
    assert.equal((await entries(state))[0].state, 'paused');
    const result = await resume(t, state);
    assert.equal(result.status, 'completed', result.summary);
    assert.equal(result.result.pr, 628);
    assert.deepEqual(result.result.sharedDelivery.members, ids);
    for (const id of ids) assert.deepEqual(last(state, id).result, result.result);
    assert.equal(state.actors.get(leader).events.filter(([e]) => e === 'publish').length, 1);
  }
);

async function compareSavedPlayback(t, state) {
  const { flows } = state;
  flows.observer.observe = async () => ({ pr: { number: 628, branch: config.target, state: 'open' } });
  await flows.resumeRestartPlaybacks([[leader, { mode: 'playing', runId: randomUUID() }]]);
  await pumpRunCapacity(flows.runCapacity);
  await waitFor(() => read(state, leader).blocks[3].attempts.length || flows.autoplay.get(leader)?.mode === 'paused');
  await settle(state);
  const attempt = read(state, leader).blocks[3].attempts.at(-1);
  t.diagnostic(
    JSON.stringify({ playback: flows.autoplay.get(leader), merge: attempt?.status, summary: attempt?.summary })
  );
  assert.ok(attempt, flows.autoplay.get(leader)?.reason ?? 'A saved playback should reach Merge');
}
