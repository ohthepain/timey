import { factory } from './factory-ledger.mjs';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { factoryGitFixture } from './git-fixture.mjs';
import { playbackFixture } from './playback-crash-fixture.mjs';
import { until, openRunFixture } from './run-queue-fixture.mjs';
import { decidePlayback } from './factory-ui/route-playback.mjs';

async function server(t, root, log) {
  const child = fork(new URL('./playback-server-worker.mjs', import.meta.url), [root, log], { cwd: root });
  const stop = async () => {
    if (!child.killed && child.kill('SIGKILL')) await once(child, 'exit');
  };
  t.after(stop);
  async function call(...args) {
    if (args.length) child.send(args);
    const [result] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
    if (result.error) throw Object.assign(Error(result.error), { code: result.code });
    return result.value;
  }
  return { stop, call, id: await call(), signal: (name) => process.kill(child.pid, name) };
}
async function setup(testContext) {
  const cleanup = [];
  const t = { after: (fn) => cleanup.unshift(fn) };
  testContext.after(async () => {
    for (const close of cleanup) await close();
  });
  process.env.TMPDIR = resolve('.issues/evidence');
  mkdirSync(process.env.TMPDIR, { recursive: true });
  const context = await playbackFixture(t, true, () => assert.fail());
  const local = context.service.root;
  const replica = (projectId) => {
    const { root: hosted, git } = factoryGitFixture(t, 'hosted-');
    git('commit', '-qm', 'Hosted');
    git('branch', 'dev');
    mkdirSync(join(hosted, '.issues'), { recursive: true });
    for (const name of ['.env', '.issues/stores.json']) copyFileSync(join(local, name), join(hosted, name));
    const path = join(hosted, '.issues/stores.json');
    if (projectId) writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), projectId }));
    return hosted;
  };
  const hosted = replica();
  const independent = () => openRunFixture(t, replica('independent'), () => assert.fail());
  const log = join(local, '.issues/effects');
  writeFileSync(log, '');
  const effects = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const start = (root) => server(t, root, log);
  return { ...context, start, local, hosted, effects, independent };
}
async function trace(t, ctx, id) {
  const { flow } = await ctx.stores.readIssue(id);
  const [decision, claim] = await ctx.stores.coordination.getMany(['route-playback/' + id, 'claims/' + id]);
  const ticket = await ctx.queue.find(id);
  const attempts = flow.blocks.flatMap((b) => b.attempts.map((a) => [b.kind, a.id, a.status]));
  const receipts = await ctx.stores.coordination.getMany(attempts.map(([, a]) => 'operations/finish-' + a));
  t.diagnostic(
    JSON.stringify({
      id,
      decision: decision?.value,
      claim: claim?.value.attemptId,
      ticket,
      attempts,
      effects: ctx.effects(),
      receipts: receipts.map((r) => r?.value.status),
    })
  );
  return attempts;
}
test('foreign expired reservation can transfer once and rejects the disconnected runner', async (t) => {
  const ctx = await setup(t);
  const id = 'expired-work';
  const { stores, queue } = ctx;
  await ctx.seed(id, 'backlog', null, { delivery: true });
  const { flow } = await stores.readIssue(id);
  const a = await ctx.start(ctx.local);
  const b = await ctx.start(ctx.hosted);
  assert.notEqual(a.id, b.id);
  const playbackGeneration = await decidePlayback(stores, flow, 'play', null, 'run');
  await queue.request({
    kind: 'route',
    issueId: id,
    blockId: flow.blocks[1].id,
    revision: flow.revision,
    playbackGeneration,
    runId: 'run',
  });
  const old = await a.call('reserve', id);
  await a.stop();
  const snapshot = await queue.snapshot();
  snapshot.value.entries[0].reservedUntil = Date.now() - 1;
  await stores.coordination.commit(
    'expire',
    [{ key: snapshot.key, revision: snapshot.revision }],
    [{ key: snapshot.key, value: snapshot.value }]
  );
  await b.call('reconcile');
  await trace(t, ctx, id);
  const next = await b.call('reserve', id);
  assert.equal(next?.runnerId, b.id);
  assert.notEqual(old.reservation, next.reservation);
  assert.equal(await queue.transition(old), undefined);
  await assert.rejects(queue.bind(old, { runnerId: a.id }), { code: 'BOSS_RUN_CANCELLED' });
});
test('two Factory processes compete for autoplay and recover Publish and Merge', async (t) => {
  const ctx = await setup(t);
  const id = 'competing-play';
  await ctx.seed(id, 'backlog', null, { delivery: true });
  const a = await ctx.start(ctx.local);
  const b = await ctx.start(ctx.hosted);
  const results = await Promise.allSettled([a, b].map((s) => s.call('play', id, 'work')));
  t.diagnostic(JSON.stringify(results.map((r) => r.reason?.code)));
  await until(ctx.effects, (e) => e.length > 0);
  await trace(t, ctx, id);
  const winner = ctx.effects()[0][2] === a.id ? a : b;
  await winner.call('release', id);
  await until(
    async () => {
      await Promise.all([a.call('tick'), b.call('tick')]);
      return (await ctx.stores.readIssue(id)).flow.blocks[3].attempts.at(-1)?.status;
    },
    (status) => status === 'blocked'
  );
  await trace(t, ctx, id);
  assert.deepEqual(
    ctx.effects().map((row) => row[1]),
    ['work', 'publish', 'merge']
  );
});

async function waitEffect(ctx, peers, kind) {
  await until(
    async () => {
      await Promise.all(peers.map((peer) => peer.call('tick')));
      return ctx.effects();
    },
    (rows) => rows.some(([, effect]) => effect === kind)
  );
}
for (const kind of ['work', 'publish', 'merge']) {
  test('simultaneous restart after accepted ' + kind + ' waits for exact reconciliation', async (t) => {
    const ctx = await setup(t);
    const id = 'accepted-' + kind;
    await ctx.seed(id, 'backlog', null, { delivery: true });
    const first = await ctx.start(kind === 'publish' ? ctx.hosted : ctx.local);
    await first.call('play', id, kind);
    await waitEffect(ctx, [first], kind);
    await first.stop();
    await trace(t, ctx, id);
    const peers = await Promise.all([ctx.start(ctx.local), ctx.start(ctx.hosted)]);
    await Promise.all(peers.map((peer) => peer.call('tick')));
    const reviewer = peers.find((peer) => peer.id !== first.id);
    const review = await reviewer.call('review', id);
    assert.equal(review.canRecover, true);
    assert.equal(review.canRestart, false);
    assert.equal(review.ownership.runnerId, first.id);
    await assert.rejects(reviewer.call('play', id), { code: 'STORE_FLOW_CLAIM_HELD' });
    assert.equal(ctx.effects().filter((row) => row[1] === kind).length, 1);
    await reviewer.call('recover', review.ownership);
    await Promise.all(peers.map((peer) => peer.call('tick')));
    const attempts = await trace(t, ctx, id);
    assert.equal(attempts.at(-1)[2], 'uncertain');
    assert.equal(ctx.effects().filter((row) => row[1] === kind).length, 1);
  });
}

test('late local Work callback preserves local evidence and cannot finish over hosted ownership', async (t) => {
  const ctx = await setup(t);
  const id = 'late-result';
  await ctx.seed(id, 'backlog', null, { delivery: true });
  const local = await ctx.start(ctx.local);
  const hosted = await ctx.start(ctx.hosted);
  await local.call('play', id, 'work');
  await until(ctx.effects, (e) => e.length === 1);
  const { ownership } = await hosted.call('review', id);
  local.signal('SIGSTOP');
  const git = (...args) => execFileSync('git', ['-C', ctx.local, ...args], { encoding: 'utf8' }).trim();
  git('commit', '--allow-empty', '-qm', 'Verified candidate');
  const head = git('rev-parse', 'HEAD');
  const proof = join(ctx.local, '.issues/verification');
  writeFileSync(proof, head);
  const edit = join(ctx.local, 'draft');
  writeFileSync(edit, 'local edits');
  await hosted.call('recover', ownership);
  await hosted.call('reconcile');
  const owner = await hosted.call('begin', id);
  const { flow } = await ctx.stores.readIssue(id);
  local.signal('SIGCONT');
  await local.call('release', id);
  await trace(t, ctx, id);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(proof, 'utf8'), head);
  assert.equal(readFileSync(edit, 'utf8'), 'local edits');
  assert.equal((await ctx.stores.coordination.owned(owner)).value.runnerId, hosted.id);
  assert.deepEqual((await ctx.stores.readIssue(id)).flow, flow);
  assert.equal(await ctx.stores.coordination.get('operations/finish-' + ownership.attemptId), null);
  assert.match(
    readFileSync(join(ctx.local, '.issues/store-runtime/progress', ownership.ownerToken + '.jsonl'), 'utf8'),
    /superseded/
  );
});

test('two Run slots serve distinct issues while another project owns the same issue number', async (t) => {
  const ctx = await setup(t);
  const other = await ctx.independent();
  await ctx.queue.configure(2);
  for (const id of ['alpha', 'beta', 'gamma']) await ctx.seed(id, 'backlog', null, { delivery: true });
  await other.seed('alpha', 'backlog', null, { delivery: true });
  const a = await ctx.start(ctx.local);
  const b = await ctx.start(ctx.hosted);
  const c = await ctx.start(other.service.root);
  await Promise.all([a.call('play', 'alpha', 'work'), b.call('play', 'beta', 'work'), c.call('play', 'alpha', 'work')]);
  await until(ctx.effects, (rows) => rows.length === 3);
  await b.call('play', 'gamma', 'work');
  assert.equal((await ctx.queue.find('gamma')).state, 'queued');
  const owners = await Promise.all(
    [ctx, other].map(async (project) => (await project.stores.coordination.get('claims/alpha')).value.runnerId)
  );
  assert.deepEqual(owners, [a.id, c.id]);
  await b.call('pause', 'alpha');
  await a.call('release', 'alpha');
  await waitEffect(ctx, [b], 'work');
  await until(ctx.effects, (rows) => rows.some(([id]) => id === 'gamma'));
  assert.equal(ctx.effects().filter(([id]) => id === 'alpha').length, 2);
  assert.equal((await ctx.stores.coordination.get('route-playback/alpha')).value.action, 'pause');
  await trace(t, ctx, 'alpha');
});

test('Publish transfers only with the exact checked Work attempt, checkpoint and verification commands', async (t) => {
  const ctx = await setup(t);
  const id = 'checked-source';
  await ctx.seed(id, 'backlog', null, { delivery: true });
  const { flow } = await ctx.stores.readIssue(id);
  const head = 'a'.repeat(40),
    tree = 'b'.repeat(40);
  const checks = [['node', '--test', 'scripts/example.check.mjs']];
  const checkpoint = { head, tree, projectId: ctx.stores.projectId };
  flow.workspace = { branch: 'candidate' };
  flow.sourceCheckpoint = checkpoint;
  flow.blocks[1].attempts.push({ id: 'verified', status: 'completed', result: { head, tree, focusedTests: checks } });
  const saved = await ctx.stores.saveFlow({
    issueId: id,
    flow,
    expectedRevision: flow.revision,
    operationId: 'save-candidate',
  });
  const playbackGeneration = await decidePlayback(ctx.stores, saved, 'play', null, 'run');
  const b = await ctx.start(ctx.hosted);
  const candidate = {
    checkpoint,
    commit: head,
    tree,
    workHead: head,
    branch: 'candidate',
    workAttempt: 'verified',
    checks,
  };
  for (const change of [
    { checks: [] },
    { workAttempt: 'earlier' },
    { tree: head },
    { checkpoint: { ...checkpoint, head: tree } },
    {},
  ]) {
    const ticket = await ctx.queue.request({
      kind: 'route',
      issueId: id,
      blockId: saved.blocks[2].id,
      revision: saved.revision,
      playbackGeneration,
      runId: 'run',
      delivery: { repository: 'fixture/repo', branch: 'dev', candidate: { ...candidate, ...change } },
    });
    const grant = await b.call('reserve', id);
    if (Object.keys(change).length) assert.equal(grant, undefined);
    else assert.equal(grant?.runnerId, b.id);
    await ctx.queue.cancel(id, ticket.id);
  }
});

test('a saved Play survives loss of the first server before enqueue and respects later decisions', async (t) => {
  const ctx = await setup(t);
  const ids = ['resume-work', 'paused-work', 'changed-route'];
  for (const id of ids) await ctx.seed(id, 'backlog', null, { delivery: true });
  const b = await ctx.start(ctx.hosted);
  for (const id of ids) {
    const a = await ctx.start(ctx.local);
    assert.equal(await a.call('disconnect', id), 'saved');
    await a.stop();
    await trace(t, ctx, id);
  }
  await b.call('pause', ids[1]);
  const { flow } = await ctx.stores.readIssue(ids[2]);
  flow.blocks.pop();
  await ctx.stores.saveFlow({ issueId: ids[2], flow, expectedRevision: flow.revision, operationId: 'change-route' });
  await waitEffect(ctx, [b], 'work');
  await b.call('tick');
  assert.deepEqual(
    ctx
      .effects()
      .filter(([, kind]) => kind === 'work')
      .map(([id, , runner]) => [id, runner]),
    [[ids[0], b.id]]
  );
  for (const id of ids.slice(1)) {
    assert.equal(await ctx.queue.find(id), undefined);
    assert.deepEqual(await trace(t, ctx, id), []);
  }
});

test('a hosted attempt prevents a reviewed local checkout deletion and receives the remote Stop', async (t) => {
  const ctx = await setup(t);
  const id = 'cleanup-race';
  writeFileSync(
    join(ctx.local, '.issues/triage-labels.md'),
    '| Role | State | Next |\n| ready-to-verify | verify | commit |\n| ready-for-commit | commit | final |\n| ready-to-close | final | closed |\n| closed | closed | — |\n'
  );
  writeFileSync(join(ctx.local, '.issues/preferences.json'), JSON.stringify({ commit: true }));
  factory(ctx.local).init();
  await ctx.seed(id, 'backlog', null, { delivery: true });
  const { flow } = await ctx.stores.readIssue(id);
  const checkout = join(ctx.local, '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  execFileSync('git', ['-C', ctx.local, 'worktree', 'add', '-qb', branch, checkout, 'HEAD']);
  flow.workspace = { checkout, branch };
  flow.workspaceRunnerId = ctx.stores.runnerId;
  await ctx.stores.saveFlow({ issueId: id, flow, expectedRevision: flow.revision, operationId: 'save-local' });
  const a = await ctx.start(ctx.local);
  const b = await ctx.start(ctx.hosted);
  const expected = await a.call('preview', id);
  const owner = await b.call('begin', id);
  await assert.rejects(a.call('remove', id, expected), /owned|owns|changed|claim|running/i);
  assert.equal(
    execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    expected.revision
  );
  await a.call('stop', id);
  assert.equal((await ctx.stores.coordination.owned(owner)).value.stopRequested, true);
  await trace(t, ctx, id);
});
