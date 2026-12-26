import { projectTargetBranch } from '../../folder-document.mjs';
import { savedGitConnection } from '../../git-connection.mjs';
import { queueMetadataPath } from '../../shared-issue-config.mjs';
import { assertStore } from './records.mjs';

export function checkQueueBranch(root, branch) {
  const delivery = projectTargetBranch(root, savedGitConnection(root)?.target);
  assertStore(
    typeof branch === 'string' && branch !== delivery && !/^(claims|queue-updates)(\/|$)/.test(branch),
    'Choose a dedicated metadata branch outside the delivery, claim and publication branches.'
  );
}

function checkQueueEntry(entry) {
  const path = entry.slice(entry.indexOf('\t') + 1);
  assertStore(
    !path.startsWith('.issues/claims/'),
    `Recover the legacy claim ${path} on its owning runner before enabling Git storage.`
  );
  assertStore(entry.startsWith('100644 blob '), 'Git store records must be regular files.');
  assertStore(
    path.startsWith('.issues/stores/') || queueMetadataPath(path),
    `The metadata branch contains unrelated data at ${path}. Select a dedicated queue branch and verify its contents before activation.`
  );
}

export async function readQueueHead(git, remote, target, checkPending) {
  const patterns = checkPending ? ['refs/heads/claims/*', 'refs/heads/queue-updates/*'] : [];
  const output = await git(['ls-remote', '--heads', '--', remote, target, ...patterns]);
  const refs = output
    .trim()
    .split('\n')
    .map((line) => line.split('\t'));
  checkPendingRefs(refs);
  return refs.find(([, ref]) => ref === target)?.[0] ?? null;
}

function checkPendingRefs(refs) {
  const pending = refs.find(([, ref]) => /^refs\/heads\/(claims|queue-updates)\//.test(ref))?.[1];
  assertStore(
    !pending,
    `Reconcile the legacy claim or publication ${pending} with its owning runner before enabling Git storage.`
  );
}

export async function checkQueueSnapshot(git, head, shared) {
  assertStore(head || !shared, 'Publish and verify the dedicated shared queue seed before enabling Git storage.');
  if (!head) return;
  const entries = await git(['ls-tree', '-rz', head]);
  for (const entry of entries.split('\0').filter(Boolean)) checkQueueEntry(entry);
}
