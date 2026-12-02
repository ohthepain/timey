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
