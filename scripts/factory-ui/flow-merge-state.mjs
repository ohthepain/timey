import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cleanEnvironment, git } from './common.mjs';

const mergeHeadPath = (checkout) => git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');

export function unresolvedMergePaths(checkout) {
  const output = execFileSync('git', ['-C', checkout, 'diff', '--name-only', '--diff-filter=U', '-z'], {
    encoding: 'utf8',
    env: cleanEnvironment(),
    stdio: 'pipe',
  });
  return output.split('\0').filter(Boolean);
}

export async function recordLocalMergeConflict(telemetry, checkout) {
  if (!telemetry) return;
  try {
    const merge = pendingIssueMerge(checkout);
    if (merge?.conflicts.length) {
      const branch = git(checkout, 'branch', '--show-current');
      await telemetry.recordMergeConflict({ branch, head: merge.head, target: merge.target });
    }
  } catch {
    // Metrics collection must not interrupt a merge or its repair.
  }
}

export function pendingIssueMerge(checkout) {
  if (!checkout || !existsSync(checkout)) return null;
  if (!existsSync(mergeHeadPath(checkout))) return null;
  return {
    head: git(checkout, 'rev-parse', 'HEAD'),
    target: git(checkout, 'rev-parse', 'MERGE_HEAD'),
    conflicts: unresolvedMergePaths(checkout),
  };
}

export function stagedTargetMergeTree(checkout, identity) {
  if (hasStagedLockChange(checkout)) return stagedMergeTree(checkout, identity);
}

export function hasStagedLockChange(checkout) {
  return Boolean(git(checkout, 'diff', '--cached', '--name-only', '--', 'pnpm-lock.yaml'));
}

export function stagedMergeTree(checkout, { branch, head, target }) {
  if (!matchesPendingTarget(checkout, branch, head, target)) return;
  if (unresolvedMergePaths(checkout).length || git(checkout, 'ls-files', '-m', '-z')) return;
  return git(checkout, 'write-tree');
}

function matchesPendingTarget(checkout, branch, head, target) {
  const path = mergeHeadPath(checkout);
  return (
    existsSync(path) &&
    readFileSync(path, 'utf8').trim() === target &&
    git(checkout, 'branch', '--show-current') === branch &&
    git(checkout, 'rev-parse', 'HEAD') === head
  );
}
