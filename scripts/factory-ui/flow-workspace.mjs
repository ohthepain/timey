import { dirname, join, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { git, requireThat } from './common.mjs';
import { restoreDetachedWorktree } from './issue-cleanup.mjs';
import { heads, isAncestor, isMissing, refs, worktrees } from './project-branch-resources.mjs';

export function branchCreationFailed(flow, branch, checkout) {
  const command = 'worktree add -b ' + branch + ' ' + checkout + ' ';
  const collision = "fatal: a branch named '" + branch + "' already exists";
  return flow.blocks
    .filter(({ kind }) => kind === 'work')
    .some(({ attempts }) =>
      attempts.some(
        ({ status, summary = '' }) => status === 'blocked' && summary.includes(command) && summary.includes(collision)
      )
    );
}

export function insideManagedCheckout(managed, path) {
  const local = relative(managed, path);
  return local && local !== '..' && !local.startsWith('..' + sep) && !local.startsWith(sep);
}

function canonicalMissingPath(path) {
  let parent = dirname(path);
  while (isMissing(parent)) parent = dirname(parent);
  return join(realpathSync(parent), relative(parent, path));
}

function confirmAvailablePath(root, { checkout, branch }, owned) {
  const attached = worktrees(root);
  const registered = attached.find(({ path }) => path === checkout);
  requireThat(
    !registered,
    `Git still registers a worktree at the missing path "${checkout}". Restore that checkout from backup or inspect and clear its stale registration, then retry Work.`
  );
  const elsewhere = attached.find((row) => row.branch === heads + branch);
  if (!elsewhere) return;
  const action = owned
    ? `If it is the original issue checkout, move it back to "${checkout}" with git worktree move, then retry Work.`
    : 'Confirm who owns that checkout and rename the unrelated branch in it before you retry Work.';
  throw Error(`Branch "${branch}" is checked out at "${elsewhere.path}". ${action}`);
}

export function prepareMissingWorkCheckout(service, ctx, workspace, managed, owned) {
  const { root } = service;
  const { branch, base } = workspace;
  const checkout = canonicalMissingPath(workspace.checkout);
  requireThat(insideManagedCheckout(managed, checkout), 'The checkout resolves outside the managed issue folder.');
  confirmAvailablePath(root, { checkout, branch }, owned);
  const head = refs(root).get(heads + branch);
  if (!owned) {
    requireThat(
      !head,
      `Branch "${branch}" already exists and Factory cannot verify issue ownership. Rename the unrelated branch after confirming its owner, then retry Work.`
    );
    git(root, 'worktree', 'add', '-b', branch, '--', checkout, base);
    return;
  }
  requireThat(
    head,
    `The saved issue branch "${branch}" is missing. Restore the branch from a known issue commit, then retry Work.`
  );
  requireThat(
    isAncestor(root, base, head),
    `Branch "${branch}" no longer contains the saved issue base. Restore the original issue branch or reconcile its saved base, then retry Work.`
  );
  restoreDetachedWorktree(root, ctx.issue.id, workspace);
  if (isMissing(checkout)) git(root, 'worktree', 'add', '--', checkout, branch);
}
