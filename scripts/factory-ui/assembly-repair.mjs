import { importedOperations } from './import-operations.mjs';
import { temporaryCleanup } from './temporary-checkout.mjs';
import { ensureFinalBatchDependencies } from './flow-verification.mjs';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { git, requireThat } from './common.mjs';
import { commitIdentity } from './flow-merge-identity.mjs';
import { stagedMergeTree } from './flow-merge-state.mjs';
import { mergeIssueTarget, resolveConflicts } from './flow-update-branch.mjs';

function issueContext(service, ctx, id) {
  if (id === ctx.issue.id) return ctx;
  if (!service.flows) return {};
  const [issue] = service.flows.issues(id);
  return { issue, flow: service.flows.read(issue) };
}

function requirements(service, ctx, selected) {
  return selected.map(({ issue, title, candidate }) => {
    const { issue: report = {}, flow } = issueContext(service, ctx, issue);
    const request = flow?.blocks.find((block) => block.kind === 'request');
    return {
      issue,
      title,
      commit: candidate.commit,
      wording: report.github_issue?.body || report.content,
      request: request?.data,
    };
  });
}

async function repairInWorktree(context, trial) {
  const { service, ctx, options, selected, record, save } = context;
  const { checkout } = trial;
  const { head, target } = record;
  let tree;
  const invoke = (command, args) => {
    ctx.signal.throwIfAborted();
    if (args[0] === 'commit') {
      tree = stagedMergeTree(checkout, { branch: '', head, target });
      requireThat(
        tree && tree !== commitIdentity(trial, head).tree,
        'No staged contribution or merge identity changed.'
      );
      git(checkout, 'diff', '--cached', '--check');
    }
    return git(checkout, ...args);
  };
  const repair = async (files, revision, recovery) => {
    record.attempt = recovery.attempt;
    record.files = files;
    await save();
    ctx.signal.throwIfAborted();
    return options.resolveBranchConflicts(files, revision, {
      ...recovery,
      workspace: trial,
      requirements: requirements(service, ctx, selected),
    });
  };
  const operations = { invoke, repair, signal: ctx.signal, startAttempt: record.attempt + 1 };
  record.evidence = await mergeIssueTarget(checkout, target, invoke, (files) =>
    resolveConflicts(trial, target, files, operations)
  );
  const result = commitIdentity(trial, 'HEAD');
  requireThat(
    result.tree === tree && result.parents.join(' ') === head + ' ' + target,
    'Unexpected assembly repair commit.'
  );
  requireThat(!git(checkout, 'status', '--porcelain'), 'Assembly repair left uncommitted changes.');
  return result;
}

export async function repairAssembly(context) {
  const { workspace, service, record } = context;
  const parent = join(service.root ?? workspace.checkout, '.issues');
  mkdirSync(parent, { recursive: true });
  const checkout = mkdtempSync(join(parent, 'assembly-'));
  git(workspace.checkout, 'worktree', 'add', '--detach', checkout, record.head);
  const cleanup = temporaryCleanup(workspace.checkout, checkout, record.head);
  try {
    if (
      existsSync(join(git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'), 'pre-commit')) &&
      [importedOperations(checkout), existsSync(join(checkout, 'pnpm-lock.yaml'))].some(Boolean)
    )
      await ensureFinalBatchDependencies(context.ctx, checkout, context.folder, context.options.execute);
    return await repairInWorktree(context, { checkout, branch: '', base: record.head });
  } finally {
    cleanup();
  }
}
