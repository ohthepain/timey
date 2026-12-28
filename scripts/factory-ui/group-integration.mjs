import { git, requireThat } from './common.mjs';
import { groupChildren, singleRunMaster } from './issue-group.mjs';
import { verifyContribution } from './group-contribution.mjs';

function mergedTree(checkout, parent, { id, base, head }) {
  try {
    return git(checkout, 'merge-tree', '--write-tree', '--merge-base=' + base, parent, head);
  } catch (error) {
    if (error.status !== 1) throw error;
    throw Error(
      'Resolve overlapping changes for ' +
        id +
        ' on the master before retrying Work. ' +
        error.stdout.split('\n').slice(1).join('\n')
    );
  }
}

function integrateOne({ checkout, branch, base: baseline }, source) {
  const { id, head, tree, base } = source;
  const subject = 'Integrate preserved issue ' + id + ' from ' + base + ' to ' + head + ' on ' + baseline;
  const existing = git(
    checkout,
    'log',
    '--first-parent',
    '--fixed-strings',
    '--grep=' + subject,
    '--format=%H',
    baseline + '..HEAD'
  );
  const before = git(checkout, 'rev-parse', existing ? existing + '^' : 'HEAD');
  const result = mergedTree(checkout, before, source);
  const applied = result === git(checkout, 'rev-parse', before + '^{tree}');
  const provenance = { id, base, head, tree, before, result };
  if (existing) {
    requireThat(
      git(checkout, 'rev-parse', existing + '^{tree}') === result,
      'Review the changed integration commit for ' + id + '.'
    );
    return { ...provenance, commit: existing, applied };
  }
  if (applied) return { ...provenance, commit: before, applied };
  requireCleanMaster(checkout, branch, id);
  const commit = git(checkout, 'commit-tree', result, '-p', before, '-m', subject);
  git(checkout, 'merge', '--ff-only', '--no-overwrite-ignore', commit);
  return { ...provenance, commit, applied };
}

export async function integrateGroupWork(service, ctx, workspace, guard) {
  const sources = ctx.flow.preservedContributions;
  if (!sources?.length) return;
  const reviewed = reviewedSources(ctx, sources);
  const flows = { service };
  for (const source of reviewed) await verifyContribution(flows, source);
  const contributions = reviewed.map((source) => {
    ctx.signal.throwIfAborted();
    guard();
    return integrateOne(workspace, source);
  });
  return { baseline: workspace.base, contributions };
}

function requireCleanMaster(checkout, branch, id) {
  requireThat(
    git(checkout, 'branch', '--show-current') === branch &&
      !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    'Reconcile the master branch and commit local changes before integrating ' + id + '.'
  );
}

function reviewedSources(ctx, sources) {
  const attached = groupChildren(ctx.issue);
  const selected = ctx.attempt.workIssueIds ?? attached.map(({ id }) => id);
  requireThat(
    singleRunMaster(ctx.issue) && attached.every(({ id }) => selected.includes(id)),
    'Select all attached issues to verify the preserved master together.'
  );
  return sources.filter((source) => attached.some(({ id }) => source.id === id));
}
