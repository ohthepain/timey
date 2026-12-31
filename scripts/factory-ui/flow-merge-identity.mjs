import { readGitHubJson } from './github-request-failure.mjs';
import { deliverBatch } from './boss-delivery.mjs';
import { batchFinalBranch } from './boss-batches.mjs';
import { git, requireThat } from './common.mjs';

export function commitIdentity(workspace, commit) {
  const [revision, tree, ...parents] = git(workspace.checkout, 'show', '-s', '--format=%H %T %P', commit).split(' ');
  return { commit: revision, tree, parents };
}

export async function mergedIdentity(provider, revision) {
  const merged = await readGitHubJson(provider, ['api', `repos/${provider.config.repository}/git/commits/${revision}`]);
  requireThat(merged.sha === revision && merged.tree?.sha, 'GitHub did not resolve the exact merge revision.');
  return {
    commit: merged.sha,
    tree: merged.tree.sha,
    parents: merged.parents.map(({ sha }) => sha),
  };
}

export function includesCommit(workspace, head, revision) {
  return git(workspace.checkout, 'merge-base', head, revision) === revision;
}

export function requireBatchLineage(batch, workspace, head) {
  if (!batch) return;
  if (workspace.branch === batchFinalBranch(batch.id)) {
    requireThat(includesCommit(workspace, head, workspace.base), 'The combined candidate lost its batch replay.');
    return;
  }
  for (const { revision } of Object.values(batch.included))
    requireThat(includesCommit(workspace, head, revision), 'The combined candidate lost an integrated issue.');
}

export async function retainObservedBatchDelivery(boss, batch, provider, workspace, result) {
  const { pr, revision, head, branch, mergedAt } = result;
  if (batch.delivery) return matchingBatchDelivery(batch.delivery, result);
  requireBatchLineage(batch, workspace, head);
  const candidate = commitIdentity(workspace, head);
  const merge = await mergedIdentity(provider, revision);
  requireThat(
    merge.parents.length === 2 && merge.parents[1] === head && merge.tree === candidate.tree,
    'The GitHub merge does not match the final Boss PR candidate.'
  );
  const delivery = { pr, revision, target: merge.parents[0], merge, branch, mergedAt, origin: 'observed-merged' };
  await deliverBatch(boss, batch.issue, delivery);
  return delivery;
}

function matchingBatchDelivery(saved, { pr, revision, head }) {
  const matches = saved.pr === pr && saved.revision === revision && saved.merge.parents[1] === head;
  requireThat(matches, 'GitHub reports a different merge than the recorded Boss delivery.');
  return saved;
}
