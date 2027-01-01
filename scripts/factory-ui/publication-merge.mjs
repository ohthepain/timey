import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, git, requireThat } from './common.mjs';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { pendingIssueMerge } from './flow-merge-state.mjs';
import { planDestinationMerge } from './shared-delivery.mjs';
import { mergePublicationTarget } from './flow-update-branch.mjs';

function publicationMessage(ctx, workspace, head, target) {
  const { remote, branch } = deliveryTarget(ctx.flow);
  const identity = [ctx.issue.id, ctx.block.id, workspace.branch, head, remote, branch, target];
  return 'Merge ' + remote + '/' + branch + ' for Publish PR ' + digest(JSON.stringify(identity));
}

function legacyPublication(ctx, pending, branch, lines) {
  const title = "Merge commit '" + pending.target + "'";
  if (![title, title + ' into ' + branch].includes(lines[0])) return false;
  if (!matchesConflictList(lines, pending.conflicts)) return false;
  return recordedConflict(ctx, pending);
}

function matchesConflictList(lines, conflicts) {
  const files = lines.filter((line) => line.startsWith('#\t')).map((line) => line.slice(2));
  if (!files.length || files.some((file) => file.includes(', '))) return false;
  return isDeepStrictEqual(files, conflicts);
}

function recordedConflict(ctx, { head, target, conflicts }) {
  const previous = ctx.flow.blocks
    .filter(({ kind }) => ['work', 'update-branch'].includes(kind))
    .map(latestCurrentAttempt)
    .findLast((attempt) => attempt?.status === 'completed');
  const failure =
    'Resolve the destination conflicts with Update Branch before publishing. Files: ' + conflicts.join(', ');
  const update = 'Updating the issue branch from ' + deliveryTarget(ctx.flow).branch + ' at ' + target + '.';
  return (
    previous?.result?.head === head &&
    ctx.block.attempts.some(
      (attempt) =>
        !attempt.invalidatedAt &&
        attempt.status === 'blocked' &&
        attempt.summary === failure &&
        attempt.output?.split('\n').includes(update)
    )
  );
}

export function publicationMerge(ctx, workspace) {
  const { checkout, branch } = workspace;
  const pending = pendingIssueMerge(checkout);
  if (!pending) return;
  const path = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_MSG');
  const lines = readFileSync(path, 'utf8').split('\n');
  requireThat(git(checkout, 'branch', '--show-current') === branch, 'Open the managed issue branch and retry Publish.');
  requireThat(git(checkout, 'rev-parse', 'ORIG_HEAD') === pending.head, 'The issue head changed during the merge.');
  requireThat(
    lines[0] === publicationMessage(ctx, workspace, pending.head, pending.target) ||
      legacyPublication(ctx, pending, branch, lines),
    'The pending merge does not match this Publish PR. Review it in the issue checkout.'
  );
  return pending.target;
}

export async function updatePublication(service, ctx, workspace, folder, options, prepared) {
  const { destinationRevision: target, candidate, pending, preview, remote } = prepared;
  const { checkout } = workspace;
  const revision = pending || target;
  service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
  await options.deliverySlot();
  ctx.signal.throwIfAborted();
  requireThat(publicationMerge(ctx, workspace) === pending, 'The pending Publish merge changed.');
  ctx.onPhase?.('update');
  ctx.onProgress('Updating the issue branch from ' + preview.target + ' at ' + revision + '.\n', true);
  const invoke = (command, args) => {
    return options.execute({
      command,
      args,
      cwd: checkout,
      log: join(folder, 'publish.log'),
      signal: ctx.signal,
      onProgress: ctx.onProgress,
    });
  };
  await planDestinationMerge(workspace, options.shared, revision, pending);
  const evidence = await mergePublicationTarget(workspace, {
    message: publicationMessage(ctx, workspace, candidate.head, revision),
    head: candidate.head,
    target,
    pending,
    upstream: JSON.stringify({ remote, branch: preview.target }),
    invoke,
    repair: options.resolveBranchConflicts,
    signal: ctx.signal,
    answer: ctx.input?.branchConflictAnswer,
    telemetry: service.telemetry,
  });
  const head = git(checkout, 'rev-parse', 'HEAD');
  requireThat(
    git(checkout, 'show', '-s', '--format=%P', head) === candidate.head + ' ' + revision,
    'The updated branch differs from the expected issue and destination. Review Publish again.'
  );
  return { head, evidence };
}
