import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cleanEnvironment, git } from './common.mjs';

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
  const mergePath = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
  if (!existsSync(mergePath)) return null;
  return {
    head: git(checkout, 'rev-parse', 'HEAD'),
    target: git(checkout, 'rev-parse', 'MERGE_HEAD'),
    conflicts: unresolvedMergePaths(checkout),
  };
}
