import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './common.mjs';
import { fetchIssueTarget } from './flow-update-branch.mjs';
import { includesCommit } from './flow-merge-identity.mjs';

const treeOf = (checkout, revision) => git(checkout, 'rev-parse', revision + '^{tree}');
const mergeBase = (checkout, source, target) => git(checkout, 'merge-base', '--all', source, target);

export async function prepareQueuedMerge({ workspace, basis, remote, invoke, verify, folder, progress }) {
  const { checkout } = workspace;
  const source = git(checkout, 'rev-parse', 'HEAD');
  const scope = `refs/remotes/timey-preparation/${randomUUID()}`;
  const candidate = await readPreparationCandidate({ workspace, basis, remote, invoke, scope });
  if (!candidate) return;
  return prepareCandidate({ workspace, basis, candidate, source, verify, folder, progress });
}

async function readPreparationCandidate({ workspace, basis, remote, invoke, scope }) {
  const { checkout } = workspace;
  const readBranch = (branch, name) =>
    fetchIssueTarget(checkout, { remote, branch, tracking: `${scope}/${name}` }, invoke);
  try {
    const batch = await readBranch(basis.batchBranch, 'batch');
    const candidate = await readBranch(basis.candidateRef, 'candidate');
    if (candidate !== basis.candidateHead) return;
    if (!includesCommit(workspace, candidate, batch)) return;
    return candidate;
  } finally {
    for (const name of ['batch', 'candidate']) git(checkout, 'update-ref', '-d', `${scope}/${name}`);
  }
}

async function prepareCandidate({ workspace, basis, candidate, source, verify, folder, progress }) {
  const tree = preparedTree(workspace.checkout, source, candidate, folder, progress);
  if (!tree) return;
  const head = mergeCommit(workspace.checkout, tree, source, candidate);
  const verification = await verifyPreparedMerge(workspace, candidate, head, verify);
  progress('Prepared the next Boss contribution locally.\n', true);
  return {
    batchBranch: basis.batchBranch,
    source,
    head,
    tree,
    target: candidate,
    targetTree: treeOf(workspace.checkout, candidate),
    mergeBase: mergeBase(workspace.checkout, source, candidate),
    verification,
  };
}

function preparedTree(checkout, source, candidate, folder, progress) {
  try {
    return git(checkout, 'merge-tree', '--write-tree', source, candidate);
  } catch (error) {
    if (error.status !== 1) throw error;
    writeFileSync(join(folder, 'queued-merge-conflicts.log'), String(error.stdout ?? ''), { mode: 0o600 });
    progress('Boss Merge preparation found conflicts. The Merge attempt will resolve them after admission.\n', true);
  }
}

async function verifyPreparedMerge(workspace, base, head, verify) {
  const temporary = mkdtempSync(join(tmpdir(), 'timey-merge-preparation-'));
  const checkout = join(temporary, 'checkout');
  let created = false;
  try {
    git(workspace.checkout, 'worktree', 'add', '--detach', checkout, head);
    created = true;
    const result = await verify({ ...workspace, checkout, base });
    if (git(checkout, 'status', '--porcelain', '--untracked-files=all')) return;
    if (git(checkout, 'rev-parse', 'HEAD') === head) return result;
  } finally {
    if (created) git(workspace.checkout, 'worktree', 'remove', '--force', checkout);
    rmSync(temporary, { recursive: true, force: true });
  }
}

function mergeCommit(checkout, tree, source, target) {
  return git(
    checkout,
    '-c',
    'user.name=Factory',
    '-c',
    'user.email=factory@localhost',
    'commit-tree',
    tree,
    '-p',
    source,
    '-p',
    target,
    '-m',
    'Prepare Boss contribution against the integration branch'
  );
}

export async function promoteQueuedMerge({ checkout }, prepared, branch, source, target, invoke) {
  if (!matchesPreparedSource(prepared, branch, source)) return;
  if (!matchesPreparedTarget(checkout, prepared, source, target)) return;
  const exact = target === prepared.target;
  const head = promotedHead(checkout, prepared, source, target, exact);
  await invoke('git', ['merge', '--ff-only', head]);
  return { head, verification: exact ? prepared.verification : undefined };
}

function matchesPreparedSource(prepared, branch, source) {
  return prepared && prepared.batchBranch === branch && prepared.source === source;
}

function matchesPreparedTarget(checkout, prepared, source, target) {
  return treeOf(checkout, target) === prepared.targetTree && mergeBase(checkout, source, target) === prepared.mergeBase;
}

function promotedHead(checkout, prepared, source, target, exact) {
  if (exact) return prepared.head;
  return mergeCommit(checkout, prepared.tree, source, target);
}
