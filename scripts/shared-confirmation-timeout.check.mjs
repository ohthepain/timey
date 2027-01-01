import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { destination, runner } from './delivery-fixture.mjs';
import { configureFixtureBranch } from './git-fixture.mjs';
import { open, merge, seed, tick, attempts, pause } from './shared-recovery-fixture.mjs';
import { pausedSharedMerge, memberReceipt } from './factory-ui/shared-delivery-recovery.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { sharedQueue } from './factory-ui/shared-queue.mjs';
import { evidencePath } from './factory-ui/stores/evidence.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';

const revision = '71e1cac96490ec300c076db7833f41482e5335fb';
const timeout = 'Factory timed out waiting for a free database connection while running "Read Factory store record".';
const checks = ['node', '--test', 'scripts/factory-source-bundle.check.mjs'];
const members = [
  [710, '^2~4'],
  [707, '^2~3^2'],
  [705, '^2~2^2'],
  [704, '^2~1^2'],
  [703, '^2^2'],
];

async function publish(t, shared, actors) {
  const objects = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  const pending = [];
  for (const [number, parent] of members) {
    const actor = await runner(t, shared, number);
    const { ctx, workspace, git, options, service } = actor;
    actors.push(actor);
    writeFileSync(join(actor.root, '.git/objects/info/alternates'), objects);
    actor.head = git('rev-parse', revision + parent);
    git('checkout', '-q', '-B', workspace.branch, actor.head);
    workspace.base = git('rev-parse', revision + '^1');
    ctx.issue.id = ctx.flow.issueId = '20270101T000000000-0000000000000' + number;
    ctx.flow.blocks[0].attempts[0].result = { head: actor.head, focusedTests: number === 703 ? [checks] : [] };
    pending.push(
      withDeliverySlot(service, ctx, workspace, options, async () => {
        const head = git('rev-parse', revision + '^2');
        git('merge', '--ff-only', head);
        const pull = await options.provider.publish(workspace, head, { title: 'Shared PR' });
        return { result: { pr: pull.number, url: pull.html_url, head, target: 'dev' } };
      })
    );
    if (number !== 703) await actor.waiting;
  }
  const [{ result }, ...followers] = await Promise.all(pending);
  for (const follower of followers) assert.deepEqual(follower.result, result);
  for (const { ctx, workspace } of actors) {
    ctx.block.attempts.push({ id: ctx.attempt.id, status: 'completed', result });
    ctx.block = ctx.flow.blocks[2];
    workspace.pr = result.pr;
  }
  return result;
}

async function queue({ flows, stores }, lead) {
  const rows = flows.issues();
  const headerFlows = new Map(rows.map((issue) => [issue.id, flows.read(issue)]));
  const target = await stores.coordination.get(lead.boss.key);
  return sharedQueue(flows, { headerFlows, mergeTargets: new Map([['dev', target.value]]) }, rows);
}

async function interrupt(t, factory, actor, land) {
  const { flows } = factory;
  const issueId = actor.ctx.issue.id;
  const original = BossDelivery.prototype.deliveryGroup;
  const read = t.mock.method(BossDelivery.prototype, 'deliveryGroup', async function (request) {
    if (request.issueId === issueId && request.merging) {
      read.mock.restore();
      await land();
      throw Object.assign(Error(timeout), { code: 'STORE_UNAVAILABLE', postgresReason: 'pool-timeout' });
    }
    return original.call(this, request);
  });
  const flow = flows.read(flows.selected(issueId));
  await flows.action({ action: 'start', issueId, blockId: flow.blocks.at(-1).id, revision: flow.revision });
  await flows.active.get(issueId)?.task;
  const last = (await attempts(factory, actor)).at(-1);
  t.diagnostic(JSON.stringify({ status: last?.status, summary: last?.summary, blocker: last?.operationalBlocker }));
  assert.equal(last.summary, timeout);
  assert.equal(last.status, 'blocked');
  assert.equal(last.operationalBlocker, 'STORE_UNAVAILABLE');
}
test('PR #677 automatically confirms #703 after the store returns', { timeout: 60000 }, async (t) => {
  const shared = destination(t);
  configureFixtureBranch(shared.root, 'dev');
  const actors = [],
    operations = [];
  const factory = await open(t, shared.root, { actors, operations });
  const { stores, flows } = factory;
  shared.coordination = stores.coordination;
  shared.pr = 677;
  const result = await publish(t, shared, actors);
  const [lead, ...followers] = actors;
  const last = actors.at(-1);
  const provider = lead.options.provider;
  t.mock.method(flows, 'deliveryProvider', () => last.options.provider);
  const pull = await provider.inspect(677);
  const target = lead.workspace.base;
  const tree = lead.git('rev-parse', revision + '^{tree}');
  provider.gh = async () =>
    JSON.stringify({ sha: revision, tree: { sha: tree }, parents: [{ sha: target }, { sha: result.head }] });
  provider.merge = t.mock.fn(async () => {
    Object.assign(pull, {
      state: 'closed',
      merged: true,
      merged_at: new Date().toISOString(),
      merge_commit_sha: revision,
    });
    return {
      result: {
        ...result,
        target,
        revision,
        mergedAt: pull.merged_at,
        checks: [{ name: 'Verify', conclusion: 'SUCCESS' }],
      },
    };
  });
  for (const actor of followers) {
    if (actor !== last) actor.ctx.block.attempts.push({ id: actor.branch, status: 'blocked', summary: pause });
    await seed(stores, actor);
  }
  await stores.refresh();
  await interrupt(t, factory, last, async () => {
    const outcome = await merge(lead, () => provider.merge(677, result.head));
    lead.ctx.block.attempts.push({ id: lead.ctx.attempt.id, status: 'completed', result: outcome.result });
    await seed(stores, lead);
  });
  await stores.refresh();
  const issueId = last.ctx.issue.id;
  const previous = flows.observer;
  flows.observer = createFlowObserver(flows.service, { provider });
  await assert.rejects(
    flows.action({ action: 'play', issueId, revision: flows.read(flows.selected(issueId)).revision }),
    /Resume Merge to confirm/
  );
  flows.observer.close();
  flows.observer = previous;
  flows.autoplay.set(issueId, { mode: 'paused', userPaused: true });
  await tick(factory);
  flows.autoplay.delete(issueId);
  const [pending] = await queue(factory, lead);
  t.diagnostic(pending?.status);
  assert.equal(pending.status, 'Merged · 4/5 confirmed · Merge blocked');
  const blocked = flows.read(flows.selected(issueId));
  await verifyHolds(t, factory, issueId, result.sharedDelivery.id);
  const snapshot = () => Promise.all(actors.map((actor) => attempts(factory, actor)));
  const before = await snapshot();
  await tick(factory);
  const after = await snapshot();
  const count = after.filter((history) => history.at(-1).status === 'completed').length;
  t.diagnostic('PR #677 ' + revision + ' after recovery: ' + count + '/5 confirmed');
  assert.equal(count, 5, after.at(-1).at(-1).summary);
  await verifyTimeoutEvidence(stores, blocked, result.sharedDelivery.id);
  assert.deepEqual(after.slice(0, 4), before.slice(0, 4));
  assert.equal(before.at(-1).at(-1).postgresReason, 'pool-timeout');
  const resumed = await stores.readIssue(issueId);
  assert.equal(resumed.flow.blockingErrors.at(-1).resolution.status, 'fixed');
  const saved = after.at(-1).at(-1).result;
  const { path, sha256 } = saved.deliveryReceipt;
  const receipt = JSON.parse(readFileSync(evidencePath(shared.root, path, sha256)));
  assert.deepEqual(receipt.sharedDelivery, result.sharedDelivery);
  assert.deepEqual(receipt.delivered, { commit: revision, tree, parents: [target, result.head] });
  assert.deepEqual(receipt.focusedReplays[0].command, checks);
  assert.equal(receipt.focusedReplays[0].exit, 0);
  await tick(factory);
  assert.deepEqual(await snapshot(), after);
  assert.deepEqual(await queue(factory, lead), []);
  assert.equal(provider.merge.mock.callCount(), 1);
  assert.equal(actors.flatMap((actor) => actor.events).filter(([event]) => event === 'publish').length, 1);
  assert.ok(!operations.includes('merge write'));
  t.diagnostic(JSON.stringify({ sha256, tree, merges: 1, publications: 1, pending: 0 }));
});

async function verifyHolds(t, { flows, stores }, issueId, groupId) {
  const key = 'boss/deliveries/' + groupId;
  const store = stores.coordination;
  const archive = await store.get(key);
  const original = flows.read(flows.selected(issueId));
  const attempt = original.blocks.at(-1).attempts.at(-1);
  assert.equal(archive.value.memberAttempts[issueId], attempt.id);
  const cases = {
    'timeout text alone': ({ last }) => delete last.operationalBlocker,
    'unrelated error': ({ last }) =>
      Object.assign(last, { summary: 'Required check failed.', postgresReason: undefined }),
    'other database failure': ({ last }) => (last.postgresReason = 'connection-lost'),
    'stop requested': ({ last }) => (last.stopRequested = true),
    'manual stop': ({ last }) => (last.status = 'stopped'),
    'pending approval': ({ last }) => (last.result = { mergeConfirmation: true }),
    'unrelated blocker': ({ flow }) => flow.blockingErrors.push({ message: 'Different issue error' }),
    'conflicting claim': (state) => (state.claim = { value: { issueId, attemptId: 'different', runnerId: 'other' } }),
    'wrong attempt': ({ group }) => (group.memberAttempts[issueId] = 'other'),
    'missing receipt': ({ group }) => delete group.receipt,
    'wrong repository': ({ group }) => (group.repository = 'other/repo'),
    'wrong target': ({ group }) => (group.branch = 'other'),
    'wrong source': ({ group }) => (group.selected.at(-1).candidate.branch = 'other'),
    'wrong PR': ({ group }) => (group.receipt.pr = 678),
    'wrong publication head': ({ flow }) => (flow.blocks[2].attempts[0].result.head = revision),
    'missing member': ({ group }) => group.members.pop(),
    'changed candidate': ({ group }) => (group.selected.at(-1).candidate.tree = revision),
    'wrong merge': ({ group }) => (group.receipt.delivered.commit = group.receipt.head),
    'wrong parents': ({ group }) => group.receipt.delivered.parents.reverse(),
  };
  const get = store.get.bind(store);
  for (const [name, change] of Object.entries(cases)) {
    const flow = structuredClone(original);
    const group = structuredClone(archive.value);
    const state = { flow, group, last: flow.blocks.at(-1).attempts.at(-1) };
    change(state);
    const read = t.mock.method(flows, 'read', () => flow);
    const access = t.mock.method(store, 'get', async (id) => {
      if (id === key) return { ...archive, value: group };
      if (id === 'claims/' + issueId) return state.claim;
      return get(id);
    });
    try {
      assert.equal(await flows.resumeSharedMember(issueId, new AbortController().signal), undefined, name);
      assert.equal(flows.active.has(issueId), false, name);
    } finally {
      read.mock.restore();
      access.mock.restore();
    }
  }
  t.diagnostic('Held: ' + Object.keys(cases).join(', '));
}

async function verifyTimeoutEvidence(stores, original, groupId) {
  const archive = await stores.coordination.get('boss/deliveries/' + groupId);
  for (const postgresReason of [undefined, 'connection-timeout']) {
    const flow = structuredClone(original);
    const block = flow.blocks.at(-1);
    const last = block.attempts.at(-1);
    last.postgresReason = postgresReason;
    if (postgresReason) last.summary = 'Factory timed out opening a database connection.';
    assert.equal(pausedSharedMerge(block), true);
    assert.deepEqual(await memberReceipt(stores, flow, block), archive.value.receipt);
  }
}
