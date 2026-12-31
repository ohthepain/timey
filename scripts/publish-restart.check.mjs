import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareSharedGroup, start, waitFor, open, last, read, settle } from './shared-publish-fixture.mjs';
const issue = '625-issue-625';
async function tick(state) {
  const tasks = [];
  state.flows.recoverSharedMembers((key, run) => tasks.push(run()), new AbortController().signal);
  await Promise.all(tasks);
  await settle(state);
}

async function interrupted(t, cut) {
  const state = await prepareSharedGroup(t, 625, [issue]);
  const actor = state.actors.get(issue);
  const { provider } = actor.options;
  const gh = provider.gh;
  const push = actor.options.execute;
  const repo = { full_name: provider.config.repository };
  const existing = {
    number: 625,
    html_url: 'https://github.com/test/delivery/pull/625',
    state: 'open',
    title: 'Old',
    user: { login: 'factory[bot]' },
    head: { ref: issue, sha: actor.head, repo },
    base: { ref: 'dev', repo },
  };
  if (cut === 'rename') provider.inspect = provider.findIssueBranchPR = async () => existing;
  const crash = () => new Promise(() => {});
  const publish = provider.publish;
  if (cut === 'create')
    provider.publish = async (...args) => {
      await publish(...args);
      return crash();
    };
  provider.gh = async (args) => {
    if (args.includes('PATCH')) {
      actor.events.push(['rename', 625]);
      existing.title = issue;
      return crash();
    }
    if (args[1].includes('/branches') && actor.pushes.length)
      return (await gh(args)) + '\n' + issue + '\t' + actor.head;
    return gh(args);
  };
  actor.options.execute = async (input) => {
    const result = await push(input);
    if (cut === 'push') return crash();
    return result;
  };
  await start(state, issue);
  await waitFor(() => actor.events.some(([kind]) => kind === (cut === 'create' ? 'publish' : cut)));
  actor.options.execute = push;
  provider.publish = publish;
  await state.close();
  return state;
}

for (const cut of ['push', 'create', 'rename']) {
  for (const runners of [1, 2]) {
    test('Restart Publish after ' + cut + ' with ' + runners + ' runner(s)', async (t) => {
      const state = await interrupted(t, cut);
      const actor = state.actors.get(issue);
      const workers = Array.from({ length: runners }, () => ({ ...state }));
      for (const worker of workers) {
        await open(t, worker);
        worker.flows.issues();
        assert.ok(['running', 'uncertain'].includes(last(worker).status), last(worker).summary);
      }
      const results = await Promise.allSettled(workers.map(tick));
      for (const worker of workers) {
        const { stores, flows } = worker;
        const attempt = last(worker);
        assert.equal(attempt.status, 'completed', attempt.summary);
        assert.equal(attempt.result.pr, 625);
        assert.equal(flows.store.pendingFlow(issue), undefined);
        t.diagnostic(
          JSON.stringify({
            status: attempt.status,
            summary: attempt.summary,
            pending: !!flows.store.pendingFlow(issue),
            claim: !!(await stores.coordination.get('claims/' + issue)),
          })
        );
      }
      t.diagnostic(
        JSON.stringify({ cut, results: results.map((r) => r.reason?.message ?? r.status), events: actor.events })
      );
      for (const worker of workers) await worker.close();
      assert.deepEqual(
        results.map((r) => r.status),
        workers.map(() => 'fulfilled')
      );
      await open(t, state);
      state.flows.issues();
      await tick(state);
      const result = last(state);
      assert.equal(result.status, 'completed', result.summary);
      assert.equal(result.result.pr, 625);
      assert.equal(result.result.head, actor.head);
      assert.equal(result.result.target, 'dev');
      assert.deepEqual(
        actor.events.map(([k]) => k),
        cut === 'rename' ? ['rename'] : ['push', 'publish']
      );
      assert.equal(read(state, issue).blocks[2].attempts.filter((a) => a.status === 'completed').length, 1);
    });
  }
}

for (const mode of ['late', 'missing', 'head', 'target', 'revision', 'approval', 'owner', 'cancel']) {
  test('Publish restart checks ' + mode, async (t) => {
    const state = await interrupted(t, 'create');
    const actor = state.actors.get(issue);
    const { provider } = actor.options;
    const pr = await provider.inspect();
    let reads = 0;
    const delays = [];
    actor.options.publicationDelay = async (ms) => delays.push(ms);
    provider.findIssueBranchPR = async () => {
      reads++;
      if (mode === 'missing' || (mode === 'late' && reads <= 2)) return null;
      return pr;
    };
    if (mode === 'head') pr.head.sha = actor.workspace.base;
    if (mode === 'target') pr.base.ref = 'changed';
    if (mode === 'revision') provider.gh = async () => 'dev\t' + actor.head;
    await open(t, state);
    state.flows.issues();
    const { flows, stores } = state;
    if (mode === 'approval') {
      const selected = flows.selected.bind(flows);
      flows.selected = (id) => ({ ...selected(id), state: 'needs-approval' });
    }
    if (mode === 'owner') {
      const owner = (await stores.coordination.get('claims/' + issue)).value;
      await stores.coordination.release(owner, 'release-' + issue);
    }
    if (mode === 'cancel') flows.autoplay.set(issue, { userPaused: true, mode: 'paused' });
    await tick(state).catch((error) => {
      assert.equal(mode, 'approval');
      assert.match(error.message, /approval/i);
    });
    const result = last(state);
    t.diagnostic(
      JSON.stringify({ mode, reads, delays, events: actor.events, status: result.status, reason: result.summary })
    );
    assert.equal(result.status === 'completed', mode === 'late');
    assert.deepEqual(
      actor.events.map(([kind]) => kind),
      ['push', 'publish']
    );
    if (mode === 'missing') assert.deepEqual(delays, [1000, 2000, 4000]);
    if (mode === 'late') assert.deepEqual(delays, [1000, 2000]);
  });
}
