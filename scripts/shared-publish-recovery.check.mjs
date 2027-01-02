import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { config } from './delivery-fixture.mjs';
import { storeFailure } from './factory-ui/stores/coordination.mjs';
import {
  open,
  read,
  last,
  start,
  entries,
  waitFor,
  settle,
  ownership,
  prepareSharedGroup,
  launchGroup,
  interruptUpload,
  uploadFailure,
} from './shared-publish-fixture.mjs';
function prepareGroup(t, pr) {
  return prepareSharedGroup(t, pr, ids, merge628);
}

const ids = [608, 593, 609, 610].map((number) => '608-issue-' + number);
const [leader, follower] = ids;
async function strand(t, loseResult = false) {
  const state = await prepareGroup(t, 608);
  state.loseResult = loseResult;
  if (!loseResult) interruptUpload(state);
  await launchGroup(state);
  await initialAttempts(t, state, loseResult);
  return state;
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

async function interruptAssembly(t, legacy = false) {
  const state = await prepareSharedGroup(t, 686, ['686-issue-686', '686-issue-683']);
  const lead = state.actors.get(state.leader);
  const destination = lead.advance();
  const update = BossDelivery.prototype.updateDelivery;
  const mock = t.mock.method(BossDelivery.prototype, 'updateDelivery', function (request, patch) {
    if (legacy && patch.assemblyStep) return Promise.resolve();
    if (
      patch.pendingAssembly?.commit === lead.git('rev-parse', 'HEAD') &&
      lead.git('rev-parse', 'HEAD^2') === state.actors.get(state.ids[1]).head
    ) {
      state.interruptedHead = patch.pendingAssembly.commit;
      throw storeFailure('STORE_UNAVAILABLE', 'Timed out waiting for a free database connection');
    }
    return update.call(this, request, patch);
  });
  await launchGroup(state);
  mock.mock.restore();
  assert.equal(last(state).operationalBlocker, 'STORE_UNAVAILABLE', last(state).summary);
  assert.equal(lead.git('rev-parse', 'HEAD^1^2'), destination);
  assert.equal(lead.git('rev-parse', 'HEAD^1^1'), lead.head);
  assert.equal(lead.git('rev-parse', 'HEAD'), state.interruptedHead);
  assert.deepEqual(lead.events, []);
  return state;
}

for (const mode of [
  'retry',
  'restart',
  'unrelated',
  'changed tree',
  'legacy retry',
  'legacy restart',
  'legacy changed tree',
  'legacy unrelated',
]) {
  test('#686 interrupted after merging destination and #683 on ' + mode, { timeout: 60000 }, async (t) => {
    const state = await interruptAssembly(t, mode.startsWith('legacy'));
    const lead = state.actors.get(state.leader);
    if (mode.endsWith('unrelated') || mode.endsWith('changed tree')) {
      if (mode.endsWith('changed tree')) {
        writeFileSync(join(lead.root, 'extra'), 'unselected');
        lead.git('add', 'extra');
        lead.git('commit', '--amend', '--no-edit');
      } else lead.git('commit', '--allow-empty', '-m', 'Unselected change');
      const changed = lead.git('rev-parse', 'HEAD');
      await start(state, state.leader);
      await settle(state);
      assert.equal(last(state).status, 'blocked');
      assert.match(last(state).summary, /Restore the selected/);
      assert.equal(lead.git('rev-parse', 'HEAD'), changed);
      assert.deepEqual(lead.events, []);
      return;
    }
    if (mode.endsWith('restart')) {
      await state.close();
      await open(t, state);
      state.flows.issues();
      await tick(state);
    } else {
      await start(state, state.leader);
      await settle(state);
    }
    const saved = last(state);
    assert.equal(saved.status, 'completed', saved.summary);
    assert.equal(saved.result.head, state.interruptedHead);
    assert.deepEqual(saved.result.sharedDelivery.members, state.ids);
    assert.deepEqual(
      lead.events.map(([name]) => name),
      ['push', 'publish']
    );
    for (const id of state.ids) {
      assert.deepEqual(last(state, id).result, saved.result);
      assert.deepEqual(read(state, id).blocks[1].attempts[0].result, state.actors.get(id).work);
    }
    assert.equal((await state.boss.store.list('claims/')).length, 0);
  });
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
  if (state.cut === 'legacy lost confirmation')
    throw Object.assign(Error('Lost Merge confirmation'), { uncertain: true });
  return outcome;
}

async function protectedMerge(state, actor, attempt) {
  const { boss, cut } = state;
  const result = last(state).result;
  const { head, pr } = result;
  const target = actor.workspace.base;
  const identity = { head, pr, target, branch: 'dev', url: result.url };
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
    const tree = actor.git('rev-parse', head + '^{tree}');
    if (cut === 'legacy lost confirmation') await boss.markWrite(attempt, identity);
    else await boss.markWrite(attempt, identity, { tree, sharedDelivery: result.sharedDelivery, checks: [] });
    if (cut === 'intent') throw Error('Interrupted after write intent');
    const revision = actor.git('commit-tree', tree, '-p', target, '-p', head, '-m', 'Protected merge');
    state.revision = revision;
    const provider = actor.options.provider;
    Object.assign(await provider.inspect(), {
      state: 'closed',
      merged: true,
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
  assert.equal(
    claims.length,
    state.interrupted.length + Number(['lost confirmation', 'legacy lost confirmation'].includes(state.cut))
  );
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
        if (state.cut === 'draft') return assert.match(e.message, /Draft inspection unavailable/);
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
  { cut: 'draft', merge: 'blocked', review: true },
  { cut: 'intent', merge: 'blocked', fenced: true },
  { cut: 'postwrite', merge: 'blocked', landed: true, fenced: true },
  { cut: 'release failure', merge: 'blocked', landed: true },
  { cut: 'before receipt', merge: 'blocked', landed: true },
  { cut: 'lost confirmation', merge: 'uncertain', landed: true },
  { cut: 'legacy lost confirmation', merge: 'uncertain', landed: true },
  { cut: 'receipt', merge: 'completed', landed: true },
];
for (const {
  cut,
  missing = [],
  held = false,
  merge,
  landed = false,
  owner = false,
  fenced = false,
  review = false,
} of interruptions) {
  test('#628 restart characterizes ' + cut, { timeout: 60000 }, async (t) => {
    const state = await prepareGroup(t, 628);
    state.cut = cut;
    state.interrupted = missing;
    const finish = state.stores.finishAttempt.bind(state.stores);
    state.stores.finishAttempt = async (owner, input) => {
      if (missing.includes(owner.issueId)) throw Error('Lost Publish confirmation');
      if (cut === 'lost confirmation' && state.revision) throw Error('Lost Merge confirmation');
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
      if (cut === 'lost confirmation') {
        assert.equal(m.confirmationFailure.status, 'completed');
        assert.equal(m.result.revision, state.revision);
      }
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
    assert.equal(observed.admitted, !held && !fenced && !owner && !review);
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
