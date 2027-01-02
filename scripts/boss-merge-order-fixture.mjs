import { reviewPausedSlot } from './factory-ui/delivery-draft.mjs';

export function pullRequest(repository, pr) {
  return { pr, head: String(pr), url: 'https://github.com/' + repository + '/pull/' + pr };
}

export async function review(boss, request, prNumber) {
  const { repository, branch: target } = boss.scope;
  const repo = { full_name: repository };
  const pr = pullRequest(repository, prNumber);
  const group = await boss.deliveryGroup(request);
  const idle = { autoMergeRequest: null, mergeQueueEntry: null };
  await reviewPausedSlot(boss, group.id, {
    config: { repository, target },
    credentials: { session: async () => ({ slug: 'factory' }) },
    gh: async () => JSON.stringify({ data: { repository: { pullRequest: idle } } }),
    inspect: async () => ({
      number: prNumber,
      node_id: 'pr-' + prNumber,
      html_url: pr.url,
      head: { ref: request.candidate.branch, sha: pr.head, repo },
      base: { ref: target, repo },
      user: { login: 'factory[bot]' },
      state: 'open',
      auto_merge: null,
      draft: false,
    }),
  });
}
