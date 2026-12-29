import { expired } from './github-ownership.mjs';
import { git, requireThat } from './common.mjs';
import { latestCurrentAttempt, blockDefinitionId, deliveryTarget, flowPullRequestNumber } from './flow-block-data.mjs';
import { includesCommit, commitIdentity, mergedIdentity } from './flow-merge-identity.mjs';
import { createSourceCheckpoint, importDeliveryCheckpoint } from './stores/source-checkpoints.mjs';

function priorCandidate({ flow, issue }) {
  const saved = flow.blocks.find((item) => item.kind === 'publish');
  const published = saved && latestCurrentAttempt(saved)?.result?.sharedDelivery;
  return published?.selected.find((item) => item.issue === issue.id);
}

export function deliverySelection(ctx, workspace) {
  const { flow, block } = ctx;
  const prior = priorCandidate(ctx);
  if (prior) return { candidate: { ...prior.candidate }, solo: true, soloReason: 'existing' };
  const candidate = selectedCandidate(flow, workspace, block.kind);
  const soloReason = individualReason(ctx, workspace);
  return { candidate, solo: Boolean(soloReason), soloReason };
}
function individualReason(ctx, workspace) {
  const { flow, issue, block } = ctx;
  return [
    [workspace.pr, 'existing'],
    [flow.destination?.pr, 'existing'],
    [issue.issue_group, 'solo'],
    [block.kind !== 'publish', 'solo'],
    [!ctx.input?.automaticPublication, 'approval'],
    [!standardMerge(flow), 'solo'],
    [flow.sourceUnavailable, 'solo'],
  ].find(([required]) => required)?.[1];
}

function standardMerge(flow) {
  const merge = flow.blocks.find((item) => item.kind === 'merge');
  return merge && blockDefinitionId(merge) === 'merge';
}

function selectionIdentity(flow, workspace, kind, work) {
  const head = commitIdentity(workspace, 'HEAD');
  const existingMerge = [
    kind === 'merge',
    head.parents.length === 2,
    flowPullRequestNumber(flow, workspace),
    head.commit !== work,
    head.commit !== flow.sourceCheckpoint?.head,
  ].every(Boolean);
  if (!existingMerge) return head;
  const [source, target] = head.parents;
  const { branch, remote } = deliveryTarget(flow);
  const refs = git(
    workspace.checkout,
    'for-each-ref',
    '--format=%(objectname)',
    'refs/heads/' + branch,
    'refs/remotes/' + remote + '/' + branch
  );
  return refs.split('\n').includes(target) ? commitIdentity(workspace, source) : head;
}

function selectedCandidate(flow, workspace, kind) {
  const block = flow.blocks.findLast((item) => item.kind === 'work');
  const work = workHead(block);
  const { commit, tree } = selectionIdentity(flow, workspace, kind, work);
  const checkpoint = flow.sourceCheckpoint?.head === commit ? flow.sourceCheckpoint : undefined;
  const checks = flow.blocks
    .filter((item) => item.kind === 'work')
    .flatMap((item) => latestCurrentAttempt(item)?.result?.focusedTests ?? []);
  return {
    commit,
    tree,
    branch: workspace.branch,
    checkpoint,
    checks,
    workHead: work,
    workAttempt: workAttemptId(block),
  };
}

function workAttemptId(block) {
  return block && latestCurrentAttempt(block)?.id;
}

function workHead(work) {
  return work && latestCurrentAttempt(work)?.result?.head;
}

function conflict(checkout, commit) {
  try {
    git(checkout, 'merge-tree', '--write-tree', 'HEAD', commit);
  } catch (error) {
    if (error.status !== 1) throw error;
    return (
      'Resolve assembly conflicts before retrying Publish. ' +
      String(error.stdout)
        .split('\n')
        .filter((line) => line.startsWith('CONFLICT'))
        .join(' ')
    );
  }
}

async function restoreMember(stores, workspace, { issue, candidate }) {
  const { commit, tree, checkpoint } = candidate;
  if (checkpoint) {
    requireThat(checkpoint.head === commit && checkpoint.tree === tree, 'Selected Work checkpoint changed.');
    await importDeliveryCheckpoint({
      checkpoint,
      repositoryRoot: workspace.checkout,
      projectId: stores.projectId,
      artifacts: await stores.issueArtifacts(issue),
    });
  }
  requireThat(commitIdentity(workspace, commit).tree === tree, 'Selected Work tree changed for ' + issue);
}

export async function assembleDelivery(service, ctx, workspace, options) {
  const { group, update } = options.shared;

  const conflicts = { ...group.conflicts };
  const members = [];
  for (const item of group.selected) {
    if (conflicts[item.issue]) continue;
    await options.deliverySlot();
    ctx.signal.throwIfAborted();
    const reason = await assembleMember(service.projectStores, workspace, group, item);
    if (reason) {
      conflicts[item.issue] = reason;
      continue;
    }
    members.push(item.issue);
  }
  await saveAssembly(service.projectStores, workspace, group, update, members, conflicts);
  options.relatedIssues = members;
}

export function deliveryManifest(group) {
  const { id, leader, branch, repository, members, selected } = group;
  return {
    id,
    leader,
    branch,
    repository,
    members,
    selected: selected.map(({ issue, candidate: { commit, tree, branch, checks } }) => ({
      issue,
      candidate: { commit, tree, branch, checks },
    })),
  };
}

export function requireSelectedCommits(workspace, group, head) {
  for (const { issue, candidate } of group.selected) {
    if (group.members.includes(issue))
      requireThat(
        includesCommit(workspace, head, candidate.commit),
        'Combined candidate lost the selected commit for ' + issue + '.'
      );
  }
}

export async function sharedReceipt(provider, workspace, group, result) {
  const { pr, head, target, revision, url, checks, mergedAt } = result;
  requireSelectedCommits(workspace, group, head);
  const identity = await mergedIdentity(provider, revision);
  const { tree } = commitIdentity(workspace, head);
  requireThat(
    [
      identity.parents.length === 2,
      !target || identity.parents[0] === target,
      identity.parents[1] === head,
      identity.tree === tree,
    ].every(Boolean),
    'The landed merge differs from the shared candidate. Reconcile delivery.'
  );
  return {
    pr,
    head,
    target,
    revision,
    url,
    checks,
    mergedAt,
    tree,
    delivered: identity,
    sharedDelivery: deliveryManifest(group),
  };
}

async function assembleMember(stores, workspace, group, item) {
  const { commit } = item.candidate;
  if (item.issue !== group.leader) await restoreMember(stores, workspace, item);
  if (includesCommit(workspace, 'HEAD', commit)) return;
  requireThat(item.issue !== group.leader, 'Restore the selected leader commit before publishing.');
  const reason = conflict(workspace.checkout, commit);
  if (reason) {
    requireThat(!group.pr, reason);
    return reason;
  }
  git(workspace.checkout, 'merge', '--no-edit', '--no-overwrite-ignore', commit);
}

async function saveAssembly(stores, workspace, group, update, members, conflicts) {
  if (group.pr) return;
  const { commit, tree } = commitIdentity(workspace, 'HEAD');
  const checkpoint =
    stores.issueArtifacts &&
    (await createSourceCheckpoint({
      checkout: workspace.checkout,
      base: workspace.base,
      projectId: stores.projectId,
      artifacts: await stores.issueArtifacts(group.leader),
    }));
  await update({ members, conflicts, assembly: { commit, tree, checkpoint }, activity: 'Publishing' });
}

export async function restoreAssembly(stores, workspace, group) {
  if (!group.assembly) return;
  const { checkout } = workspace;
  const selected = group.selected[0].candidate;
  requireThat(workspace.branch === selected.branch, 'Restore the original shared PR branch to resume delivery.');
  if (git(checkout, 'rev-parse', 'HEAD') !== selected.commit) return;
  await restoreMember(stores, workspace, { issue: group.leader, candidate: group.assembly });
  requireThat(
    !git(checkout, 'status', '--porcelain'),
    'Reconcile the changed delivery checkout before restoring assembly.'
  );
  git(checkout, 'merge', '--ff-only', group.assembly.commit);
}

export function publicationBranch(result, fallback) {
  const group = result?.sharedDelivery;
  if (!group) return fallback;
  return group.selected.find((item) => item.issue === group.leader).candidate.branch;
}

export async function protectMember(service, issue, candidate) {
  if (!issue.github_issue?.workflow) return;
  const claims = service.flows.githubClaims;
  await claims.authorizeDelivery(issue);
  const { runner, runId } = claims.local(issue);
  candidate.owner = { runner, runId };
}

export async function requireMemberOwner(flows, issue, owner) {
  if (!owner) return;
  const { claim } = await flows.githubClaims.inspect(issue);
  requireThat(claim, 'Restore the GitHub issue claim before delivery.');
  requireThat(
    [claim.protectedWrite, claim.runner === owner.runner, claim.runId === owner.runId, !expired(claim)].every(Boolean),
    'GitHub ownership changed for ' + issue.id + '. Reconcile the shared PR before continuing.'
  );
}

export async function checkDeliveryMembers(service, group) {
  if ([!service.flows, group.members.length === 1].some(Boolean)) return;
  for (const { issue, candidate } of group.selected) {
    if ([issue === group.leader, !group.members.includes(issue)].some(Boolean)) continue;
    await checkMember(service.flows, issue, candidate);
  }
}

async function checkMember(flows, id, candidate) {
  const [issue] = flows.issues(id);
  requireThat(issue && !issue.closed, 'Shared PR member ' + id + ' is no longer open.');
  const flow = flows.read(issue);
  const work = flow.blocks.findLast((item) => item.kind === 'work');
  const latest = workHead(work);
  requireThat(
    !candidate.workHead || latest === candidate.workHead,
    'Work changed for ' + id + '. Reconcile before delivering.'
  );
  await flows.requireWorkDependencies(issue, flow);
  await requireMemberOwner(flows, issue, candidate.owner);
}
