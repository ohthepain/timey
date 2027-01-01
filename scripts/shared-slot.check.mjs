import { gitFixture } from './git-fixture.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';
import { reviewPausedSlot } from './factory-ui/delivery-draft.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { destination, runner } from './delivery-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { mergeGitHubProvider } from './factory-ui/flow-merge-github.mjs';
import { recoverDeliveryPush, deliveryConnection } from './factory-ui/delivery-connection.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { landed } from './shared-recovery-fixture.mjs';
import { reconcileSharedMerge } from './factory-ui/shared-merge-observation.mjs';

const ticket = (issueId) => ({ issueId, attempt: issueId, solo: true, blockId: 'publish' });
async function published(t, merging = true) {
  const shared = destination(t);
  const a = await runner(t, shared, 1),
    b = await runner(t, shared, 2);
  a.git('fetch', b.root, 'HEAD');
  const { boss, workspace, ctx } = a;
  await boss.enable();
  await boss.setMaxIssuesPerPr(2);
  const first = a.run();
  await a.waiting;
  const [{ result }] = await Promise.all([first, b.run()]);
  const { sharedDelivery, head, pr, url } = result;
  const request = {
    issueId: ctx.issue.id,
    attempt: 'merge-a',
    candidate: sharedDelivery.selected[0].candidate,
    merging: true,
    blockId: 'merge',
  };
  if (merging) assert.ok(await boss.requestDelivery(request));
  else request.attempt = ctx.attempt.id;
  const identity = { pr, url, head, branch: 'dev', target: workspace.base };
  const selection = { sharedDelivery, tree: a.git('rev-parse', head + '^{tree}') };
  const read = async () => (await boss.store.get(boss.key)).value;
  const pull = await a.options.provider.inspect(pr);
  const stores = { readIssue: async () => ({ flow: { workspace } }) };
  const observe = () => reconcileSharedMerge(boss, sharedDelivery.id, stores, a.options.provider);
  return { a, boss, identity, selection, result, request, read, pull, observe };
}
test('lost PUT and unchanged open GET retain admission until verified integration', async (t) => {
  const { a, boss, identity, selection, result, request, read, pull, observe } = await published(t);
  const { attempt } = request;
  assert.ok(await boss.admission(request.issueId, attempt));
  await boss.grant(attempt, identity);
  let puts = 0,
    gets = 0;
  const provider = Object.create(StrategyProvider.prototype);
  provider.config = a.options.provider.config;
  provider.gh = async (args) => {
    if (args.includes('PUT')) {
      puts++;
      throw Object.assign(Error('timeout'), { killed: true });
    }
    return JSON.stringify({ allow_merge_commit: true });
  };
  const ctx = { ...a.ctx, attempt: { id: attempt } };
  const adapter = mergeGitHubProvider(
    provider,
    ctx,
    deliveryConnection(ctx, async () => {}, boss)
  );
  await assert.rejects(
    adapter.merge(
      identity.pr,
      identity.head,
      async () => {
        gets++;
        return pull;
      },
      {
        beforeMerge: () => boss.markWrite(attempt, identity, selection),
        rejected: () => boss.rejectWrite(attempt, identity),
        authorize() {
          throw Error('Pause before redispatch');
        },
      }
    )
  );
  await boss.finish(attempt, { paused: true, uncertain: true });
  await boss.releaseDelivery(attempt);
  const c = await boss.requestDelivery(ticket('C'));
  const d = await boss.requestDelivery(ticket('D'));
  const other = new BossDelivery(boss.store, provider.config.repository, 'other');
  const e = await other.requestDelivery(ticket('E'));
  const state = await read();
  t.diagnostic(
    JSON.stringify({
      puts,
      gets,
      c,
      d,
      e,
      writes: state.writes,
      slots: state.deliveries.map(({ issue, state }) => [issue, state]),
      members: selection.sharedDelivery.members,
      credits: Object.keys(state.deliveryArchive ?? {}).length,
    })
  );
  assert.deepEqual({ puts, gets, c, d, e }, { puts: 1, gets: 1, c: false, d: false, e: true });
  await observe();
  assert.equal(await boss.requestDelivery(ticket('C')), false);
  Object.assign(pull, {
    merged: true,
    state: 'closed',
    merged_at: new Date().toISOString(),
    merge_commit_sha: landed(a, result).revision,
  });
  await observe();
  await observe();
  assert.equal(await boss.requestDelivery(ticket('D')), false);
  assert.ok(await boss.requestDelivery(ticket('C')));
  const credits = Object.keys((await read()).deliveryArchive);
  t.diagnostic(JSON.stringify({ credits, puts, revision: pull.merge_commit_sha }));
  assert.equal(credits.length, 2);
});

const uuid = '630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42';

function pendingResponse(head) {
  return {
    status: 'pending',
    details: {
      uuid,
      expected_head_sha: head,
      merge_method: 'merge',
      merge_action: 'direct_merge',
      bypass_rules: false,
    },
  };
}

test('shared Merge polls the saved request through pending to merged without another PUT', async () => {
  const provider = Object.create(StrategyProvider.prototype);
  provider.config = { repository: 'example/demo' };
  const calls = [];
  provider.gh = async (args) => {
    if (!args[1].includes('merge-async')) return JSON.stringify({ allow_merge_commit: true });
    calls.push(args.includes('PUT') ? 'PUT' : args[1]);
    if (calls.length === 4) return JSON.stringify({ status: 'merged', details: { sha: 'landed' } });
    return JSON.stringify(pendingResponse('verified'));
  };
  provider.inspect = async () => ({
    head: { sha: 'verified' },
    merged_at: '2026-12-31T22:20:32Z',
    merge_commit_sha: 'landed',
  });
  const result = await provider.merge(666, 'verified', { saveRequest: (data) => calls.push(data) });
  const read = 'repos/example/demo/pulls/666/merge-async/' + uuid;
  assert.deepEqual(calls, ['PUT', { uuid, status: 'pending' }, read, read]);
  assert.equal(result.revision, 'landed');
});

test('cancellation during pending shared Merge stops polling and preserves the request', async () => {
  const provider = Object.create(StrategyProvider.prototype);
  provider.config = { repository: 'example/demo' };
  const stop = new AbortController();
  let reads = 0;
  provider.gh = async (args) => {
    if (!args[1].includes('merge-async')) return JSON.stringify({ allow_merge_commit: true });
    if (!args.includes('PUT')) {
      reads++;
      stop.abort();
    }
    return JSON.stringify(pendingResponse('verified'));
  };
  let saved;
  await assert.rejects(
    provider.merge(667, 'verified', {
      signal: stop.signal,
      saveRequest: (data) => {
        saved = data;
      },
    }),
    { name: 'AbortError' }
  );
  assert.deepEqual(saved, { uuid, status: 'pending' });
  assert.equal(reads, 1);
});
async function asynchronous(t, mode) {
  const state = await published(t);
  const { a, boss, identity, selection, request, read } = state;
  const { attempt } = request;
  await boss.admission(request.issueId, attempt);
  await boss.grant(attempt, identity);
  const provider = Object.create(StrategyProvider.prototype);
  provider.config = a.options.provider.config;
  const pending = pendingResponse(identity.head);
  const control = { puts: 0, gets: 0, response: pending };
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 30000);
    return deadline.signal;
  });
  const group = async () => (await read()).deliveryGroups[selection.sharedDelivery.id];
  provider.gh = async (args) => {
    if (!args[1].includes('/merge-async')) return JSON.stringify({ allow_merge_commit: true });
    if (args.includes('PUT')) {
      control.puts++;
      assert.equal((await group()).mergeIntent.head, identity.head);
      for (const field of [
        'merge_action=direct_merge',
        'merge_method=merge',
        'sha=' + identity.head,
        'bypass_rules=false',
      ])
        assert.ok(args.includes(field));
      if (mode === 'conflict') throw Object.assign(Error('different request'), { githubStatus: 409 });
      return JSON.stringify(pending);
    }
    assert.ok(args[1].endsWith('/' + uuid));
    assert.equal((await group()).mergeIntent.uuid, uuid);
    control.gets++;
    if (control.gets === 2) deadline.abort();
    if (control.response instanceof Error) throw control.response;
    return JSON.stringify(control.response);
  };
  const original = a.options.provider.gh;
  a.options.provider.gh = (args) => (args[1] === 'graphql' ? original(args) : provider.gh(args));
  await assert.rejects(
    provider.merge(identity.pr, identity.head, {
      beforeMerge: () => boss.markWrite(attempt, identity, selection),
      saveRequest: (data) => {
        if (mode === 'database') throw Error('store offline');
        return boss.saveMergeRequest(attempt, identity, data);
      },
    }),
    /pending|store offline|different request/
  );
  timeout.mock.restore();
  if (!mode) assert.equal(control.gets, 2);
  await boss.finish(attempt, { paused: true, uncertain: true });
  await boss.releaseDelivery(attempt);
  return { ...state, group, control };
}
for (const mode of ['database', 'conflict']) {
  test(mode + ' leaves unknown UUID protected without a discovery PUT', async (t) => {
    const { group, control, observe, boss } = await asynchronous(t, mode);
    await observe();
    await observe();
    assert.equal((await group()).mergeIntent.uuid, undefined);
    assert.equal((await group()).recovery.status, 'unknown');
    assert.equal(await boss.requestDelivery(ticket('C')), false);
    assert.equal(control.puts, 1);
    assert.equal(control.gets, 0);
  });
}
test('saved UUID survives expiry and outage, queue admission waits for integration', async (t) => {
  const { a, group, control, observe, pull, result, boss, read } = await asynchronous(t);
  for (const response of [
    control.response,
    Object.assign(Error('expired'), { githubStatus: 404 }),
    Error('offline'),
    { status: 'enqueued' },
  ]) {
    control.response = response;
    await observe();
    const current = await group();
    assert.equal(current.mergeIntent.uuid, uuid);
    assert.equal(current.recovery.status, response.status ?? 'unreachable');
    assert.equal(await boss.requestDelivery(ticket('C')), false);
  }
  const gets = control.gets;
  const replacement = {
    issueId: result.sharedDelivery.leader,
    runnerId: 'updated-runner',
    attemptId: 'replacement',
    token: 'fixture',
  };
  await boss.store.acquire(replacement, 'update-runner');
  await assert.rejects(boss.saveMergeRequest('merge-a', {}, { status: 'failed' }), { code: 'BOSS_NOT_OWNER' });
  await assert.rejects(boss.requestDelivery({ ...ticket(replacement.issueId), attempt: 'replacement' }), {
    code: 'BOSS_NOT_OWNER',
  });
  await observe();
  assert.equal(control.gets, gets);
  Object.assign(pull, {
    merged: true,
    merged_at: new Date().toISOString(),
    state: 'closed',
    merge_commit_sha: landed(a, result).revision,
  });
  await observe();
  assert.equal(Object.keys((await read()).deliveryArchive).length, 2);
  assert.deepEqual((await boss.store.get('claims/' + replacement.issueId)).value, replacement);
  assert.equal(control.puts, 1);
  t.diagnostic(JSON.stringify({ puts: control.puts, gets, credits: 2 }));
});
test('changed head and missing reads retain exclusion until a matching terminal failure', async (t) => {
  const { a, group, control, observe, pull, boss, identity } = await asynchronous(t);
  control.response = { status: 'failed' };
  pull.head.sha = 'changed';
  await observe();
  assert.ok((await group()).mergeIntent);
  pull.head.sha = identity.head;
  const inspect = a.options.provider.inspect;
  a.options.provider.inspect = async () => {
    throw Error('outage');
  };
  await observe();
  assert.ok((await group()).mergeIntent);
  a.options.provider.inspect = inspect;
  await observe();
  assert.equal((await group()).mergeIntent, undefined);
  assert.equal(await boss.requestDelivery(ticket('C')), false);
  await reviewPausedSlot(boss, (await group()).id, a.options.provider);
  assert.ok(await boss.requestDelivery(ticket('C')));
});

test('idle release checks automation and draft, fences old callbacks and resumes after waiters', async (t) => {
  const { a, boss, selection, request, pull, read } = await published(t);
  const { id, members } = selection.sharedDelivery;
  const provider = a.options.provider;
  await boss.releaseDelivery(request.attempt);
  await assert.rejects(boss.updateDelivery(request, { activity: 'stale' }), { code: 'BOSS_NOT_OWNER' });
  const inspect = () => reviewPausedSlot(boss, id, provider);
  const idle = { autoMergeRequest: null, mergeQueueEntry: null };
  for (const setting of [
    {},
    { autoMergeRequest: null },
    { ...idle, mergeQueueEntry: {} },
    { ...idle, autoMergeRequest: {} },
  ]) {
    provider.gh = async () => JSON.stringify({ data: { repository: { pullRequest: setting } } });
    await assert.rejects(inspect(), /merge queue/);
    assert.equal(await boss.requestDelivery(ticket('C')), false);
  }
  provider.gh = async () => JSON.stringify({ data: { repository: { pullRequest: idle } } });
  for (const draft of [undefined, true]) {
    pull.draft = draft;
    await assert.rejects(inspect());
  }
  pull.draft = false;
  assert.equal(await boss.requestDelivery(ticket('D')), false);
  await inspect();
  const resumed = { ...request, attempt: 'resume' };
  assert.equal(await boss.requestDelivery(resumed), false);
  for (const id of ['C', 'D']) {
    assert.ok(await boss.requestDelivery(ticket(id)));
    assert.equal(await boss.requestDelivery(resumed), false);
    await boss.releaseDelivery(id);
  }
  assert.ok(await boss.requestDelivery(resumed));
  await boss.releaseDelivery(request.attempt);
  await boss.assertDelivery(resumed);
  assert.deepEqual((await read()).deliveryGroups[id].members, members);
});

test('delayed repair holds the destination until the leased descendant is visible', async (t) => {
  const { a, boss, identity, request, pull, read, selection } = await published(t);
  const { attempt } = request;
  const { workspace, git } = a;
  const { branch } = workspace;
  const { provider } = a.options;
  const remote = gitFixture(t, 'repair-remote-');
  git('remote', 'add', 'fixture', remote.root);
  const ref = 'refs/heads/' + branch;
  git('push', 'fixture', identity.head + ':' + ref);
  git('commit', '--allow-empty', '-m', 'Verified repair');
  const head = git('rev-parse', 'HEAD');
  assert.ok(await boss.admission(request.issueId, attempt));
  const connection = deliveryConnection({ attempt: { id: attempt } }, async () => {}, boss);
  const pushes = [];
  const push = {
    workspace,
    head,
    before: identity.head,
    pr: identity.pr,
    target: identity.target,
    remote: 'fixture',
    validateRemote() {},
    invoke: async (command, args) => {
      if (args[0] === 'ls-remote') return git(...args);
      pushes.push(args);
      throw Object.assign(Error('timeout'), { killed: true });
    },
  };
  await assert.rejects(recoverDeliveryPush(connection, push), /original write/);
  await boss.finish(attempt, { uncertain: true, paused: true });
  await boss.releaseDelivery(attempt);
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0].includes('--force-with-lease=' + ref + ':' + identity.head));
  const api = provider.gh;
  provider.gh = (args) =>
    args[1] === 'graphql' ? api(args) : JSON.stringify({ ref, object: { sha: remote.git('rev-parse', ref) } });
  const reconcile = async () =>
    reconcileBossQueue(
      boss,
      await read(),
      { readIssue: async () => ({ location: 'open', flow: { blocks: [], workspace, target: { branch: 'dev' } } }) },
      provider,
      (e) => {
        throw e;
      }
    );
  await reconcile();
  assert.equal(await boss.requestDelivery(ticket('C')), false);
  git(...pushes[0]);
  pull.head.sha = head;
  await reconcile();
  assert.equal((await read()).deliveryGroups[selection.sharedDelivery.id].pr.head, head);
  assert.ok(await boss.requestDelivery(ticket('C')));
  git('commit', '--allow-empty', '-m', 'Independent change');
  const next = git('rev-parse', 'HEAD');
  git('push', 'fixture', next + ':' + ref);
  git('checkout', '--detach', head);
  git('commit', '--allow-empty', '-m', 'Late runner');
  assert.throws(() => git(...pushes[0].map((arg) => arg.replace(head + ':', git('rev-parse', 'HEAD') + ':'))));
  assert.equal(remote.git('rev-parse', ref), next);
  const unowned = deliveryConnection({});
  await assert.rejects(recoverDeliveryPush(unowned, { ...push, before: next, head: identity.head }));
  assert.equal(pushes.length, 1);
});

test('a human hold after Publish fences the delivery writer before idle inspection', async (t) => {
  const { boss, read, selection, request, a } = await published(t, false);
  const group = selection.sharedDelivery;
  const follower = group.members[1];

  await boss.holdMember(follower);
  await assert.rejects(boss.assertDelivery(request), { code: 'BOSS_NOT_OWNER' });
  await reviewPausedSlot(boss, group.id, a.options.provider);
  assert.deepEqual((await read()).deliveryGroups[group.id].members, group.members);
  assert.ok(await boss.requestDelivery(ticket('C')));
});
