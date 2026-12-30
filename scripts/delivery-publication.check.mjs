import { FlowRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createSourceCheckpoint } from './factory-ui/stores/source-checkpoints.mjs';
import { sharedReceipt } from './factory-ui/shared-delivery.mjs';
import { git as runGit } from './factory-ui/common.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gitFixture } from './git-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { flowClosureArtifact, requireBossFocusedProof } from './factory-ui/flow-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { attachReadyDelivery, checkReadyDelivery, withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { config, destination, runner } from './delivery-fixture.mjs';

test('database confirmation after GitHub creation requires the exact PR before continuing', async (t) => {
  const actor = await runner(t, destination(t), 42);
  await actor.boss.setMaxIssuesPerPr(1);
  const timeout = Object.assign(Error('Factory timed out opening a database connection.'), {
    code: 'STORE_UNAVAILABLE',
    postgresReason: 'connection-timeout',
  });
  const update = BossDelivery.prototype.updateDelivery;
  const confirmation = t.mock.method(BossDelivery.prototype, 'updateDelivery', async function (request, patch) {
    if (patch.pr) throw timeout;
    return update.call(this, request, patch);
  });
  await assert.rejects(actor.run(), (error) => error === timeout);
  confirmation.mock.restore();
  assert.equal(timeout.publicationReceipt.pr, 42);
  actor.ctx.block.attempts.push({
    id: actor.ctx.attempt.id,
    status: 'blocked',
    publicationReceipt: structuredClone(timeout.publicationReceipt),
  });
  const { provider } = actor.options;
  const inspect = provider.inspect;
  provider.inspect = async () => null;
  await assert.rejects(actor.run(), /Could not confirm the recorded publication/);
  provider.inspect = async () => ({ ...(await inspect()), title: 'Changed externally' });
  await assert.rejects(actor.run(), /Could not confirm the recorded publication/);
  provider.inspect = inspect;
  const resumed = await actor.run();
  assert.equal(resumed.result.pr, 42);
  assert.equal(resumed.result.head, actor.head);
  assert.deepEqual(actor.events, [
    ['push', actor.head + ':refs/heads/' + actor.branch],
    ['publish', actor.head],
  ]);
});

test('one shared App PR includes exact queued commits against the latest destination', async (t) => {
  const shared = destination(t);
  const a = await runner(t, shared, 1);
  const b = await runner(t, shared, 2);
  const c = await runner(t, shared, 3);
  await a.boss.setMaxIssuesPerPr(1);
  const first = await a.run();
  await a.boss.setMaxIssuesPerPr(2);
  assert.deepEqual(first.result.sharedDelivery.members, [a.branch]);
  const second = b.run();
  await b.waiting;
  c.ctx.flow.sourceCheckpoint = await createSourceCheckpoint({
    checkout: c.root,
    artifacts: shared.artifacts,
    projectId: 'fixture',
    base: c.git('rev-parse', 'HEAD^'),
  });
  const follower = c.run();
  await c.waiting;
  assert.deepEqual([...shared.checks], [[1, a.head]]);

  const latest = b.advance();
  await a.boss.releaseDelivery(a.ctx.attempt.id);
  const [leader, member] = await Promise.all([second, follower]);
  assert.deepEqual(member.result, leader.result);
  assert.deepEqual(leader.result.sharedDelivery.members, [b.branch, c.branch]);
  for (const sha of [latest, b.head, c.head]) assert.equal(b.git('merge-base', sha, leader.result.head), sha);
  assert.deepEqual(c.events, []);
  assert.deepEqual(b.events, [
    ['push', leader.result.head + ':refs/heads/' + b.branch],
    ['publish', leader.result.head],
  ]);
  const replacement = gitFixture(t, 'restored-leader-');
  replacement.git('fetch', b.root, b.head);
  replacement.git('checkout', '-b', b.branch, 'FETCH_HEAD');
  replacement.git('remote', 'add', 'origin', 'git@github.com:test/delivery.git');
  b.workspace.checkout = replacement.root;
  assert.equal((await b.run()).result.pr, leader.result.pr);
  assert.equal(replacement.git('rev-parse', 'HEAD'), leader.result.head);
  assert.equal(b.events.length, 2);
  await verifyReceipt(b, c, leader.result, latest);
});

test('a destination merge invalidates manual approval before any delivery push', async (t) => {
  const issue = await runner(t, destination(t), 4);
  issue.ctx.input = { confirmed: true, previewToken: (await issue.preview()).token };
  issue.advance();
  await assert.rejects(issue.run(), /Review the updated preview/);
  assert.deepEqual(issue.events, []);
  const updated = await issue.preview();
  assert.notEqual(updated.head, issue.head);
  issue.ctx.input.previewToken = updated.token;
  assert.equal((await issue.run()).result.head, updated.head);
});

test('Restart releases a waiting Publish slot without publishing', async (t) => {
  const shared = destination(t);
  const holder = await runner(t, shared, 5);
  const queued = await runner(t, shared, 6);
  await holder.boss.setMaxIssuesPerPr(1);
  await holder.run();
  const restart = Error('Restart at slot checkpoint');
  queued.ctx.waitAtCheckpoint = (_reason, wait) =>
    wait(() => {
      throw restart;
    });
  await assert.rejects(queued.run(), (error) => error === restart);
  assert.deepEqual(queued.events, []);
  await holder.boss.releaseDelivery(holder.ctx.attempt.id);
  delete queued.ctx.waitAtCheckpoint;
  assert.equal((await queued.run()).result.pr, 6);
});

test('cancellation and failed publication let waiting issues proceed', async (t) => {
  const shared = destination(t);
  const a = await runner(t, shared, 5);
  const b = await runner(t, shared, 6);
  const c = await runner(t, shared, 7);
  await a.boss.setMaxIssuesPerPr(1);
  await a.run();
  const controller = new AbortController();
  b.ctx.signal = controller.signal;
  const cancelled = b.run();
  await b.waiting;
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(b.events, []);
  const pending = c.run();
  await c.waiting;
  await a.boss.releaseDelivery(a.ctx.attempt.id);
  c.ctx.input = { confirmed: true, previewToken: 'stale' };
  await assert.rejects(pending, /Review the updated preview/);
  assert.ok((await a.boss.store.get(a.boss.key)).value.deliveries.every((entry) => entry.state === 'paused'));
  b.ctx.signal = new AbortController().signal;
  assert.equal((await b.run()).result.pr, 6);
});

async function verifyReceipt(b, c, result, target) {
  const { head, sharedDelivery } = result;
  const tree = b.git('rev-parse', head + '^{tree}');
  const revision = b.git('commit-tree', tree, '-p', target, '-p', head, '-m', 'Protected merge');
  const parents = [{ sha: target }, { sha: head }];
  const provider = { config, gh: async () => JSON.stringify({ sha: revision, tree: { sha: tree }, parents }) };
  const receipt = () => sharedReceipt(provider, { checkout: b.root }, sharedDelivery, { ...result, target, revision });
  assert.equal((await receipt()).tree, tree);
  parents.reverse();
  await assert.rejects(receipt(), /landed merge differs/);
  parents.reverse();
  b.options.provider.gh = provider.gh;
  const landed = { ...result, target, revision, checks: [{ name: 'Verify', conclusion: 'SUCCESS' }] };
  const leader = await mergeMember(b, result, () => ({ result: landed }));
  c.git('fetch', b.root, 'HEAD');
  const member = await mergeMember(c, result, () => assert.fail('second merge'));
  assert.equal(member.result.revision, leader.result.revision);
  assert.deepEqual(member.result.sharedDelivery, leader.result.sharedDelivery);
  await verifyMemberProof(c, member.result, b.branch);
}

test('Boss retains an isolated repair and gives both runners the same publication and merge receipt', async (t) => {
  const shared = destination(t);
  const [leader, member] = await Promise.all([21, 22].map((id) => runner(t, shared, id)));
  await leader.boss.setMaxIssuesPerPr(2);
  writeFileSync(join(member.root, leader.branch), 'member');
  member.git('add', leader.branch);
  member.git('commit', '-m', 'Conflicting contribution');
  leader.git('fetch', member.root, 'HEAD');
  leader.options.resolveBranchConflicts = (paths, target, { workspace, requirements }) => {
    assert.deepEqual(paths, [leader.branch]);
    assert.equal(target, member.git('rev-parse', 'HEAD'));
    assert.deepEqual(
      requirements.map((item) => item.title),
      [leader.branch, member.branch]
    );
    writeFileSync(join(workspace.checkout, leader.branch), 'both');
    runGit(workspace.checkout, 'add', leader.branch);
    return {};
  };
  const lead = leader.run();
  await leader.waiting;
  const [published, joined] = await Promise.all([lead, member.run()]);
  assert.deepEqual(joined.result, published.result);
  const group = await leader.boss.deliveryGroup({ issueId: leader.branch, attempt: leader.ctx.attempt.id });
  assert.equal(group.assemblyRepairs[member.branch].result.commit, published.result.head);
  assert.equal(leader.git('show', 'HEAD:' + leader.branch), 'both');
  assert.equal(leader.events.length, 2);
  assert.deepEqual(member.events, []);
  await verifyReceipt(leader, member, published.result, leader.workspace.base);
});

test('conflicting member is isolated without dropping later eligible issues', async (t) => {
  const shared = destination(t);
  const [a, b, c, d] = await Promise.all([11, 12, 13, 14].map((id) => runner(t, shared, id)));
  writeFileSync(join(c.root, b.branch), 'conflict');
  c.git('add', b.branch);
  c.git('commit', '-m', 'conflicting edit');
  for (const member of [c, d]) b.git('fetch', member.root, 'HEAD');
  await a.boss.setMaxIssuesPerPr(1);
  await a.run();
  await a.boss.setMaxIssuesPerPr(3);
  const lead = b.run();
  await b.waiting;
  const conflict = assert.rejects(c.run(), /Resolve assembly conflicts.*issue-12/);
  await c.waiting;
  const last = d.run();
  await d.waiting;
  await a.boss.releaseDelivery(a.ctx.attempt.id);
  const [published, , joined] = await Promise.all([lead, conflict, last]);
  assert.deepEqual(published.result.sharedDelivery.members, [b.branch, d.branch]);
  assert.deepEqual(joined.result, published.result);
  assert.deepEqual(c.events, []);
  assert.equal(b.git('status', '--porcelain'), '');
});

async function mergeMember(actor, publication, execute) {
  const { service, workspace, ctx, options } = actor;
  const folder = join(service.root, '.issues', 'proof-' + actor.branch);
  mkdirSync(folder, { recursive: true });
  options.memberFolder = () => folder;
  ctx.block.attempts = [{ status: 'completed', result: publication }];
  ctx.block = ctx.flow.blocks[2];
  ctx.attempt = { id: 'merge-' + actor.branch };
  return withDeliverySlot(service, ctx, workspace, options, execute);
}

async function verifyMemberProof({ service, workspace, options, ctx }, result, branch) {
  const { deliveryReceipt, pr, head, target, revision } = result;
  const receipt = JSON.parse(readFileSync(deliveryReceipt.path, 'utf8'));
  assert.equal(receipt.workProof.attempts[0].status, 'missing');
  ctx.block.attempts = [{ status: 'completed', result }];
  ctx.block = { kind: 'close' };
  ctx.input = { confirmed: true };
  ctx.flow.type = 'feature';
  options.provider.inspectExternalDelivery = async () => ({
    number: pr,
    branch,
    head,
    target: 'dev',
    targetRevision: target,
    mergedAt: '2026-12-28T00:00:00Z',
    mergeCommit: revision,
  });
  const close = () => flowClosureArtifact(service, ctx, workspace, options.memberFolder(), options);
  await assert.rejects(close(), /original Work proof/);
  assert.throws(() => requireBossFocusedProof(ctx.flow), /shared PR/);
}

async function conflict(t) {
  const shared = destination(t);
  const issue = await runner(t, shared, 8);
  await issue.boss.setMaxIssuesPerPr(1);
  const file = issue.branch;
  writeFileSync(join(issue.root, '.git/info/exclude'), '.issues/\n');
  writeFileSync(join(shared.root, file), 'destination');
  shared.git('add', file);
  const target = issue.advance();
  const stage = (path, text) => {
    writeFileSync(join(issue.root, path), text);
    issue.git('add', path);
  };
  const resolve = (files, revision) => {
    assert.deepEqual(files, [file]);
    assert.equal(revision, target);
    stage(file, 'issue and destination');
    return { status: 'completed' };
  };
  issue.options.resolveBranchConflicts = resolve;
  return { ...issue, shared, target, stage, resolve };
}

test('Publish resolves the conflict and checks the latest destination before one approved write', async (t) => {
  const issue = await conflict(t);
  const { ctx, options, git, events, run, preview, head, target, branch, pushes } = issue;
  ctx.input = { confirmed: true, previewToken: (await preview()).token };
  let latest;
  options.resolveBranchConflicts = (files, revision) => {
    latest = issue.advance();
    return issue.resolve(files, revision);
  };
  await assert.rejects(run(), /Review the updated preview/);
  const updated = await preview();
  assert.equal(git('show', '-s', '--format=%P', 'HEAD^1'), head + ' ' + target);
  assert.equal(git('rev-parse', 'HEAD^2'), latest);
  assert.equal(git('show', 'HEAD:' + branch), 'issue and destination');
  await assert.rejects(run(), /Review the updated preview/);
  assert.deepEqual(events, []);
  ctx.input.previewToken = updated.token;
  assert.equal((await run()).result.head, updated.head);
  assert.deepEqual(pushes, [{ head: updated.head, target: latest }]);
  assert.equal(issue.shared.checks.get(8), updated.head);
  ctx.input.previewToken = (await preview()).token;
  await run();
  assert.deepEqual(events, [
    ['push', updated.head + ':refs/heads/' + branch],
    ['publish', updated.head],
  ]);
  t.diagnostic(JSON.stringify({ head, target, latest, pushes, events }));
});

test('Publish retries an ambiguous conflict only with its saved decision', async (t) => {
  const { options, ctx, events, run, preview, resolve } = await conflict(t);
  let calls = 0;
  options.resolveBranchConflicts = (paths, target, { decision }) => {
    calls++;
    if (!decision) return { blocker: 'human-input', question: 'Which order?' };
    assert.deepEqual(decision, { question: 'Which order?', answer: 'Issue first' });
    return resolve(paths, target);
  };
  const error = await run().catch((error) => error);
  assert.equal(error.humanInput.kind, 'branch-conflict');
  assert.equal((await preview()).pendingMerge, true);
  ctx.input.branchConflictAnswer = { token: 'wrong', text: 'Destination first' };
  await assert.rejects(run(), /Which order/);
  assert.equal(calls, 1);
  assert.deepEqual(events, []);
  ctx.input.branchConflictAnswer = { token: error.humanInput.token, text: 'Issue first' };
  assert.equal((await run()).result.pr, 8);
  assert.equal(calls, 2);
});

test('Publish preserves staged resolutions and rejects unrelated staged and untracked changes', async (t) => {
  const { run, options, git, stage, branch, root, events } = await conflict(t);
  options.resolveBranchConflicts = () => {
    stage(branch, 'saved resolution');
    stage('unrelated', 'keep');
    throw Error('interrupted');
  };
  await assert.rejects(run(), /interrupted/);
  options.resolveBranchConflicts = () => assert.fail('already staged');
  await assert.rejects(run(), /Preserve staged edits/);
  assert.equal(git('show', ':unrelated'), 'keep');
  git('restore', '--staged', 'unrelated');
  await assert.rejects(run(), /outside the conflicted files/);
  assert.equal(readFileSync(join(root, 'unrelated'), 'utf8'), 'keep');
  assert.deepEqual(events, []);
  rmSync(join(root, 'unrelated'));
  await run();
  assert.equal(git('show', 'HEAD:' + branch), 'saved resolution');
});

test('Publish leaves an unrelated merge of the same destination untouched', async (t) => {
  const { run, git, target, events } = await conflict(t);
  assert.throws(() => git('merge', target));
  const index = git('ls-files', '--stage');
  await assert.rejects(run(), /does not match this Publish/);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), target);
  assert.equal(git('ls-files', '--stage'), index);
  assert.deepEqual(events, []);
});

function legacyFailure(issue, target) {
  const args = ['merge', '--no-edit', '--no-overwrite-ignore', target];
  assert.throws(() => issue.git(...args));
  const files = issue.git('diff', '--name-only', '--diff-filter=U').split('\n');
  issue.ctx.block.attempts.push({
    status: 'blocked',
    step: 'git ' + args.join(' '),
    output: 'Updating the issue branch from dev at ' + target + '.\n',
    summary: 'Resolve the destination conflicts with Update Branch before publishing. Files: ' + files.join(', '),
  });
  return files;
}

async function expectReview(issue, paths) {
  const { git, root, options, run, events } = issue;
  const snapshot = () => ({
    target: git('rev-parse', 'MERGE_HEAD'),
    head: git('rev-parse', 'HEAD'),
    index: git('ls-files', '--stage'),
    files: paths.map((path) => readFileSync(join(root, path), 'utf8')),
  });
  const before = snapshot();
  let calls = 0;
  options.resolveBranchConflicts = () => {
    calls++;
    throw Error('Unexpected resolver call');
  };
  await assert.rejects(run(), /does not match this Publish.*Review/);
  assert.equal(calls, 0);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(events, []);
}

for (const subset of [false, true]) {
  test(
    'Publish leaves a later independent merge untouched with ' +
      (subset ? 'a subset of conflicts' : 'the same conflicts'),
    async (t) => {
      const issue = await conflict(t);
      const { git, branch, shared, stage, advance, ctx } = issue;
      stage('second', 'issue');
      git('commit', '-m', 'Second issue change');
      ctx.flow.blocks[0].attempts[0].result.head = git('rev-parse', 'HEAD');
      writeFileSync(join(shared.root, 'second'), 'destination');
      shared.git('add', 'second');
      const original = advance();
      const paths = legacyFailure(issue, original);
      assert.deepEqual(paths, [branch, 'second']);
      git('merge', '--abort');
      if (subset) shared.git('rm', 'second');
      const later = advance();
      assert.notEqual(later, original);
      assert.throws(() => git('merge', later));
      assert.deepEqual(git('diff', '--name-only', '--diff-filter=U').split('\n'), subset ? [branch] : paths);
      await expectReview(issue, paths);
    }
  );
}

test('Publish requires the complete recorded conflict list even at the same destination', async (t) => {
  const issue = await conflict(t);
  const paths = legacyFailure(issue, issue.target);
  issue.ctx.block.attempts[0].summary += ', second';
  await expectReview(issue, paths);
});

test('Publish cannot combine destination and conflict evidence from separate attempts', async (t) => {
  const issue = await conflict(t);
  const paths = legacyFailure(issue, issue.target);
  const attempts = issue.ctx.block.attempts;
  const [failure] = attempts;
  attempts.push({ ...failure, summary: 'A different failure' });
  delete failure.output;
  delete failure.step;
  await expectReview(issue, paths);
});

test('Publish recovers a matching legacy merge', async (t) => {
  const issue = await conflict(t);
  legacyFailure(issue, issue.target);
  assert.equal((await issue.run()).result.pr, 8);
  assert.equal(issue.git('show', '-s', '--format=%P', 'HEAD'), issue.head + ' ' + issue.target);
});

test('Publish limits repair to three attempts and rejects staging outside the conflicts', async (t) => {
  const { options, run, stage, events, git } = await conflict(t);
  const attempts = [];
  options.resolveBranchConflicts = (_paths, _target, { attempt }) => {
    attempts.push(attempt);
    return { status: 'blocked', summary: 'unresolved' };
  };
  await assert.rejects(run(), /stopped after 3 attempts/);
  assert.deepEqual(attempts, [1, 2, 3]);
  options.resolveBranchConflicts = () => {
    stage('outside', 'preserve');
    return { status: 'completed' };
  };
  await assert.rejects(run(), /staged changes outside/);
  assert.equal(git('show', ':outside'), 'preserve');
  assert.deepEqual(events, []);
});

async function queuedWork(t, early = true) {
  const shared = destination(t);
  const actors = await Promise.all([11, 12, 13, 14].map((id) => runner(t, shared, id)));
  const [a, b] = actors;
  const stores = [a.boss.store, b.boss.store];
  let tick = 0;
  let seconds = 0;
  const now = () => new Date(Date.UTC(2026, 11, 29, 0, tick, seconds)).toISOString();
  const lookup = (id) => actors.find((actor) => actor.branch === id).ctx;
  for (const store of stores) store.now = now;
  const queue = bossRunQueue(stores[1]);
  await queue.configure(1);
  const busy = await queue.grant(await queue.request({ issueId: 'busy', kind: 'action' }), 'busy');
  await a.boss.setMaxIssuesPerPr(2);
  assert.ok(await a.boss.admission('previous', 'merging'));
  for (const [index, actor] of actors.entries()) {
    const { service, ctx, workspace, branch, git, head } = actor;
    const { flow, issue, block } = ctx;
    const store = stores[index % 2];
    actor.queue = bossRunQueue(store);
    ctx.waitAtCheckpoint = (_reason, wait) => {
      seconds += 30;
      return wait();
    };
    Object.assign(service.projectStores, { coordination: store, refresh: async () => {} });
    service.flows = {
      service,
      selected: (id) => lookup(id).issue,
      issues: (id) => [lookup(id).issue],
      read: (item) => lookup(item.id).flow,
      autoplay: new Map(),
      requireAvailableAction() {},
      requireBlockAdmission() {},
      requireWorkDependencies(item) {
        assert.ok(!item.blocked);
      },
      deliveryProvider: () => ({ config, findIssueBranchPR: async () => null }),
    };
    flow.revision = 1;
    flow.sourceCheckpoint = await createSourceCheckpoint({
      checkout: actor.root,
      artifacts: shared.artifacts,
      projectId: 'fixture',
      base: workspace.base,
    });
    const work = flow.blocks[0].attempts[0];
    work.id = 'work-' + branch;
    work.result = { head, tree: git('rev-parse', 'HEAD^{tree}'), uncommitted: false };
    tick++;
    work.completedAt = now();
    const intent = {
      kind: 'route',
      issueId: branch,
      title: branch,
      blockId: block.id,
      revision: flow.revision,
      runId: 'run-' + branch,
    };
    if (early) {
      await attachReadyDelivery(service.flows, intent, issue, flow, block);
      assert.equal(intent.delivery?.candidate.workAttempt, work.id);
    }
    actor.ticket = await actor.queue.request(intent);
    assert.equal((await actor.queue.request(intent)).id, actor.ticket.id);
    assert.equal(await actor.queue.grant(actor.ticket, 'waiting'), undefined);
    assert.deepEqual(block.attempts, []);
  }
  const records = await openFilesRecords({ id: 'coordination' }, { root: shared.root, projectId: 'delivery' });
  const store = createCoordination(recordStore(records, null), { runnerId: stores[0].runnerId, now });
  await bossRunQueue(store).reconcile('restart', () => false);
  const boss = new BossDelivery(store, config.repository, config.target, undefined, (ticket) =>
    checkReadyDelivery(a.service, ticket)
  );
  const visible = async () => (await boss.readyDeliveries()).map((item) => item.issue);
  const release = async () => {
    tick = 10;
    await boss.finish('merging');
    assert.equal(shared.checks.size, 0);
    assert.equal(await a.queue.grant(a.ticket, 'leader'), undefined);
    await queue.transition(busy);
    const slot = await a.queue.grant(a.ticket, 'leader');
    assert.ok(slot);
    return slot;
  };
  return {
    actors,
    boss,
    visible,
    release,
    advance: () => {
      tick += 10;
    },
  };
}

test('two runners select queued Work in order with one Run slot and retain overflow across restart', async (t) => {
  const { actors, visible, release, boss } = await queuedWork(t);
  const [a, b, c, d] = actors;
  assert.deepEqual(
    await visible(),
    actors.map((item) => item.branch)
  );
  const slot = await release();
  const published = await a.run();
  const group = await boss.deliveryGroup({ issueId: a.branch, attempt: a.ctx.attempt.id });
  assert.deepEqual(group.members, [a.branch, b.branch]);
  assert.deepEqual(await visible(), [c.branch, d.branch]);
  assert.equal(a.git('merge-base', published.result.head, b.head), b.head);
  assert.deepEqual(b.ctx.block.attempts, []);
  assert.equal(a.events.length, 2);
  await a.queue.transition(slot);
  assert.ok(await b.queue.grant(b.ticket, 'member'));
  const member = await b.run();
  assert.deepEqual(member.result, published.result);
  assert.deepEqual(b.events, []);
  await verifyReceipt(a, b, published.result, a.workspace.base);
  for (const actor of actors) assert.equal(actor.ctx.flow.blocks[0].attempts.length, 1);
  assert.equal(group.admittedAt, group.publishedAt);
  assert.equal(timeline(b, group).eligible, b.ticket.requestedAt);
  t.diagnostic('early readiness ' + JSON.stringify(timeline(b, group)));
});

function timeline(actor, group) {
  return {
    work: actor.ctx.flow.blocks[0].attempts[0].completedAt,
    eligible: group.selected.find((item) => item.issue === actor.branch).queuedAt,
    selected: group.admittedAt,
    opened: group.publishedAt,
  };
}

test('Publish-only registration delays the same follower until its own Run grant', async (t) => {
  const {
    actors: [a, b],
    visible,
    release,
    boss,
    advance,
  } = await queuedWork(t, false);
  assert.deepEqual(await visible(), []);
  const slot = await release();
  await a.run();
  await boss.releaseDelivery(a.ctx.attempt.id);
  await a.queue.transition(slot);
  advance();
  assert.ok(await b.queue.grant(b.ticket, 'member'));
  await b.run();
  const group = await boss.deliveryGroup({ issueId: b.branch, attempt: b.ctx.attempt.id });
  assert.deepEqual(group.members, [b.branch]);
  assert.equal(Date.parse(group.admittedAt) - Date.parse(timeline(b, group).eligible), 30_000);
  t.diagnostic('Publish-only registration ' + JSON.stringify(timeline(b, group)));
});

test('stale Work, dependencies, approval, cancellation and foreign claims withdraw queued members', async (t) => {
  const {
    actors: [a, b, c, d],
    boss,
    visible,
    release,
  } = await queuedWork(t);
  b.ctx.flow.workspace.pr = 23;
  c.ctx.flow.destination = { branch: 'release' };
  d.ctx.issue.issue_group = {};
  assert.deepEqual(await visible(), [a.branch]);
  delete b.ctx.flow.workspace.pr;
  delete c.ctx.flow.destination;
  delete d.ctx.issue.issue_group;
  b.ctx.flow.blocks[0].attempts[0].invalidatedAt = 'changed';
  c.ctx.issue.state = 'needs-approval';
  d.ctx.issue.blocked = true;
  assert.deepEqual(await visible(), [a.branch]);
  delete d.ctx.issue.blocked;
  assert.ok(await c.queue.cancel(c.branch));
  delete c.ctx.issue.state;
  const owner = { issueId: d.branch, runnerId: 'other', attemptId: 'foreign', token: 'other' };
  await boss.store.acquire(owner, 'competing');
  assert.deepEqual(await visible(), [a.branch]);
  await release();
  assert.deepEqual((await a.run()).result.sharedDelivery.members, [a.branch]);
});

test('a selected member cannot take a Run grant or be published after cancellation', async (t) => {
  const {
    actors: [a, b],
    release,
  } = await queuedWork(t);
  await release();
  const execute = a.options.execute;
  a.options.execute = async (input) => {
    if (input.args[0] === 'push') {
      await b.queue.configure(2);
      assert.equal(await b.queue.grant(b.ticket, 'competing'), undefined);
      assert.ok(await b.queue.cancel(b.branch));
    }
    return execute(input);
  };
  const result = await a.run();
  assert.equal(result.status, 'blocked');
  assert.match(result.summary, /eligibility changed/);
  assert.equal(
    a.events.some(([kind]) => kind === 'publish'),
    false
  );
});

test('automatic fill releases the only Run worker and publishes once across two runners', async (t) => {
  const shared = destination(t);
  const a = await runner(t, shared, 21);
  const b = await runner(t, shared, 22);
  a.git('fetch', b.root, 'HEAD');
  await a.boss.setMaxIssuesPerPr(2);
  a.service.projectStores.flushProgress = () => {};
  const capacity = new FlowRunCapacity({ service: a.service, active: new Map(), store: { flush() {} } });
  const queue = capacity.queue();
  await queue.configure(1);
  const ticket = await queue.request({ issueId: a.branch, blockId: 'publish' });
  const slot = await queue.grant(ticket, capacity.session);
  assert.ok(slot);
  const waiting = Promise.withResolvers();
  a.ctx.waitAtCheckpoint = (reason, wait) =>
    capacity.checkpoint(slot, a.ctx.signal, reason, async () => {
      waiting.resolve();
      await wait();
    });
  const lead = a.run();
  await Promise.race([waiting.promise, lead]);
  const work = await queue.request({ issueId: 'other', blockId: 'work' });
  const granted = await queue.grant(work, 'another-runner');
  assert.ok(granted);
  assert.deepEqual(a.events, []);
  await queue.transition(granted);
  const [first, second] = await Promise.all([lead, b.run()]);
  assert.deepEqual(first.result.sharedDelivery.members, [a.branch, b.branch]);
  assert.equal(first.result.pr, second.result.pr);
  assert.deepEqual(
    [...a.events, ...b.events].map(([event]) => event),
    ['push', 'publish']
  );
});

test('existing PRs and mandatory solo publications bypass the fill checkpoint', async (t) => {
  for (const id of [31, 32]) {
    const actor = await runner(t, destination(t), id);
    if (id === 31) actor.workspace.pr = id;
    else actor.ctx.issue.issue_group = true;
    actor.ctx.waitAtCheckpoint = () => assert.fail('unexpected fill wait');
    const result = await withDeliverySlot(actor.service, actor.ctx, actor.workspace, actor.options, async () => ({
      summary: 'admitted',
      result: {},
    }));
    assert.equal(result.summary, 'admitted');
  }
});
