import assert from 'node:assert/strict';
import test from 'node:test';
import { setDeliveryDraft } from './factory-ui/delivery-draft.mjs';

function fixture() {
  const repo = { full_name: 'example/test' };
  const workspace = { branch: 'feature', deliveryHead: 'verified' };
  const pr = {
    number: 17,
    node_id: 'pr-id',
    state: 'open',
    draft: false,
    user: { login: 'factory[bot]', node_id: 'app-id' },
    head: { repo, ref: workspace.branch, sha: workspace.deliveryHead },
    base: { repo, ref: 'main' },
  };
  const state = { pr, writes: [], owner: true, actor: pr.user.node_id, queue: null, apply: true };
  const provider = {
    config: { repository: repo.full_name, target: 'main' },
    credentials: { session: async () => ({ slug: 'factory' }) },
    inspect: async () => structuredClone(pr),
    async gh(args) {
      const query = args[3];
      if (query.includes('mergeQueueEntry'))
        return JSON.stringify({
          data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: state.queue } } },
        });
      assert.equal(args[5], 'id=pr-id');
      if (query.includes('timelineItems'))
        return JSON.stringify({
          data: {
            node: {
              isDraft: pr.draft,
              headRefOid: pr.head.sha,
              timelineItems: { nodes: [{ actor: { id: state.actor } }] },
            },
          },
        });
      assert.match(query, /^query=mutation/);
      const draft = query.includes('convertPullRequestToDraft');
      if (!draft) assert.match(query, /markPullRequestReadyForReview/);
      state.writes.push(draft);
      if (state.apply) pr.draft = draft;
      throw Error('Response lost');
    },
  };
  state.set = (draft) =>
    setDeliveryDraft(provider, workspace, 17, draft, () => assert.ok(state.owner, 'Merge ownership lost'));
  return state;
}

test('lost GitHub responses reconcile the same PR without duplicate writes across pause and resume', async () => {
  const state = fixture();
  for (const draft of [true, true, false, false]) assert.equal((await state.set(draft)).draft, draft);
  assert.deepEqual(state.writes, [true, false]);
});

test('a stale runner and a human draft cannot trigger restoration', async () => {
  const state = fixture();
  await state.set(true);
  state.owner = false;
  await assert.rejects(state.set(false), /ownership lost/);
  state.owner = true;
  state.actor = 'reviewer';
  await assert.rejects(state.set(false), /could not confirm/);
  assert.deepEqual(state.writes, [true]);
});

test('an unconfirmed pause, changed head or active merge queue cannot authorize release', async () => {
  const state = fixture();
  state.apply = false;
  await assert.rejects(state.set(true), /Response lost/);
  state.queue = { id: 'queued' };
  await assert.rejects(state.set(true), /merge queue/);
  state.pr.head.sha = 'changed';
  await assert.rejects(state.set(true), /head changed/);
  assert.deepEqual(state.writes, [true]);
});
