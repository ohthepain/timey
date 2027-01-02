import { mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './common.mjs';
import { heads } from './project-branch-resources.mjs';

export async function withBranchReservations(root, entries, action) {
  const common = realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const directory = mkdtempSync(join(common, 'factory-reservations-'));
  const reservations = new Map();
  try {
    for (const { name, revision } of entries) {
      const path = join(directory, String(reservations.size));
      const ref = heads + name;
      git(root, 'worktree', 'add', '--no-checkout', '--detach', path, revision);
      reservations.set(path, ref);
      git(path, 'symbolic-ref', 'HEAD', ref);
    }
    return await action(reservations);
  } finally {
    for (const path of reservations.keys()) git(root, 'worktree', 'remove', '--force', path);
    rmdirSync(directory);
  }
}
