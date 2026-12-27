import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, requireThat } from './common.mjs';

const owners = new Map();
export function ownsInvestigation(root, checkout) {
  return owners.get(checkout) === realpathSync(root);
}

export function investigationSnapshot(root, commit, parent = tmpdir()) {
  requireThat(/^[a-f0-9]{40}$/.test(commit || ''), 'Choose a committed revision for this investigation.');
  git(root, 'cat-file', '-e', commit + '^{commit}');
  const checkout = realpathSync(mkdtempSync(join(parent, 'timey-investigation-')));
  try {
    git(root, 'clone', '--quiet', '--shared', '--no-checkout', '--', root, checkout);
    git(checkout, 'checkout', '--quiet', '--detach', commit);
    git(checkout, 'remote', 'remove', 'origin');
    owners.set(checkout, realpathSync(root));
    return { checkout, base: commit, tree: git(checkout, 'rev-parse', 'HEAD^{tree}'), temporary: true };
  } catch (error) {
    rmSync(checkout, { recursive: true, force: true });
    throw error;
  }
}

export function removeInvestigationSnapshot(snapshot) {
  owners.delete(snapshot?.checkout);
  if (snapshot) rmSync(snapshot.checkout, { recursive: true, force: true });
}
