import { repairAssembly } from './assembly-repair.mjs';
import { expired } from './github-ownership.mjs';
import { digest, git, requireThat } from './common.mjs';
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

function previewMerge(checkout, head, commit) {
  try {
    return { tree: git(checkout, 'merge-tree', '--write-tree', head, commit).split('\n')[0] };
  } catch (error) {
    if (error.status !== 1) throw error;
    return {
      reason:
        'Resolve assembly conflicts before retrying Publish. ' +
        String(error.stdout)
          .split('\n')
          .filter((line) => line.startsWith('CONFLICT'))
          .join(' '),
    };
  }
}

export function publicationMessage(ctx, workspace, head, target) {
  const { remote, branch } = deliveryTarget(ctx.flow);
  const identity = [ctx.issue.id, ctx.block.id, workspace.branch, head, remote, branch, target];
  return 'Merge ' + remote + '/' + branch + ' for Publish PR ' + digest(JSON.stringify(identity));
}

function interruptedUpdate(attempt, line) {
  return [
    !attempt.invalidatedAt,
    attempt.status === 'blocked',
    attempt.operationalBlocker === 'STORE_UNAVAILABLE',
    attempt.output?.split('\n').includes(line),
  ].every(Boolean);
}

function destinationMatches(ctx, workspace, group, merge) {
  const [head, target] = merge.parents;
  const line = 'Updating the issue branch from ' + group.branch + ' at ' + target + '.';
  return [
    group.leader === ctx.issue.id,
    deliveryTarget(ctx.flow).branch === group.branch,
    ctx.block.attempts.some((attempt) => interruptedUpdate(attempt, line)),
    git(workspace.checkout, 'show', '-s', '--format=%s', merge.commit) ===
      publicationMessage(ctx, workspace, head, target),
  ].every(Boolean);
}

function legacyMerges(workspace, group, head) {
  const chain = [];
  const lead = group.selected[0].candidate;
  while (head.commit !== lead.commit) {
    if ([head.parents.length !== 2, chain.length >= group.selected.length].some(Boolean)) return [];
    chain.unshift(head);
    head = commitIdentity(workspace, head.parents[0]);
  }
  return head.tree === lead.tree ? chain : [];
}

function selectedParent(workspace, group, merge, index) {
  const { issue, candidate } = group.selected[index];
  return [
    group.members.includes(issue),
    candidate.commit === merge.parents[1],
    commitIdentity(workspace, candidate.commit).tree === candidate.tree,
  ].every(Boolean);
}

function verifiedStep(workspace, merge) {
  const [commit, target] = merge.parents;
  const { tree } = previewMerge(workspace.checkout, commit, target);
  if (tree !== merge.tree) return;
  return { commit, tree: commitIdentity(workspace, commit).tree, target, resultTree: tree };
}

function legacyStep(workspace, group, head, ctx) {
  if ([!ctx, group.assemblyStep, group.assembly, group.pendingAssembly].some(Boolean)) return;
  const chain = legacyMerges(workspace, group, head);
  if (!chain.length) return;
  if (!destinationMatches(ctx, workspace, group, chain[0])) return;
  return verifiedPrefix(workspace, group, chain);
}

function verifiedPrefix(workspace, group, chain) {
  if (!chain.slice(1).every((merge, i) => selectedParent(workspace, group, merge, i + 1))) return;
  const steps = chain.map((merge) => verifiedStep(workspace, merge));
  if (steps.every(Boolean)) return steps.at(-1);
}

function plannedResult(workspace, step, head) {
  if (head.commit === step.target && includesCommit(workspace, step.target, step.commit))
    return { commit: step.target, tree: step.resultTree };
  if (head.parents.join(' ') === step.commit + ' ' + step.target) return { commit: head.commit, tree: step.resultTree };
}

function expectedHead(workspace, group, head) {
  const assembly = group.pendingAssembly ?? group.assembly;
  const step = group.assemblyStep;
  return [group.selected[0].candidate, assembly, step, step && plannedResult(workspace, step, head)]
    .filter(Boolean)
    .some(({ commit, tree }) => commit === head.commit && tree === head.tree);
}

export async function planDestinationMerge(workspace, shared, revision, pending) {
  if ([!shared, pending].some(Boolean)) return;
  if (shared.group.selected.length > 1 && !shared.group.pr) await planAssemblyMerge(workspace, shared, revision);
}

async function planAssemblyMerge(workspace, shared, target, result) {
  const head = commitIdentity(workspace, 'HEAD');
  const preview = result ?? previewMerge(workspace.checkout, head.commit, target);
  if (preview.reason || shared.group.pr) return preview.reason;
  requirePublishHead(workspace, shared.group);
  const assemblyStep = { commit: head.commit, tree: head.tree, target, resultTree: preview.tree };
  await shared.update({ assemblyStep, pendingAssembly: null });
  requireUnchangedAssembly(workspace, head.commit);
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

export async function assembleDelivery(service, ctx, workspace, options, folder) {
  const { group, update } = options.shared;

  const conflicts = { ...group.conflicts };
  const members = [];
  for (const item of group.selected) {
    if (conflicts[item.issue]) continue;
    await options.deliverySlot();
    ctx.signal.throwIfAborted();
    const selected = group.selected.filter((entry) => members.includes(entry.issue) || entry === item);
    const reason = await assembleMember({ service, ctx, options, workspace, selected, folder }, group, item);
    group.localHead = git(workspace.checkout, 'rev-parse', 'HEAD');
    if (reason) {
      conflicts[item.issue] = reason;
      await update({ conflicts: { ...conflicts }, members: group.members.filter((id) => !conflicts[id]) });
      continue;
    }
    members.push(item.issue);
  }
  await saveAssembly(service.projectStores, workspace, ctx, options, members, conflicts);
  options.relatedIssues = members;
  return repairEvidence(group);
}

function repairEvidence({ assemblyRepairs = {} }) {
  return Object.values(assemblyRepairs).flatMap(({ evidence = [] }) => evidence);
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
    if (!group.members.includes(issue)) continue;
    requireThat(
      commitIdentity(workspace, candidate.commit).tree === candidate.tree,
      'Selected Work tree changed for ' + issue
    );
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

async function tryRepair(context, reason) {
  const { options, workspace, selected, ctx } = context;
  const { group, update } = options.shared;
  const { issue, candidate } = selected.at(-1);
  if (!options.resolveBranchConflicts) return reason;
  const head = commitIdentity(workspace, 'HEAD').commit;
  const { assemblyRepairs = {} } = group;
  const { [issue]: previous = { attempt: 0 } } = assemblyRepairs;
  const record = { head, target: candidate.commit, attempt: previous.attempt };
  const save = () => update({ assemblyRepairs: { ...group.assemblyRepairs, [issue]: { ...record } } });
  if (previous.failure) return reason + ' ' + previous.failure;
  try {
    await adoptRepair({ ...context, record, save }, previous);
  } catch (error) {
    ctx.signal.throwIfAborted();
    await options.deliverySlot();
    requireUnchangedAssembly(workspace, head);
    Object.assign(record, failureDetails(error, record.evidence));
    await save();
    return reason + ' ' + error.message;
  }
}

function failureDetails(error, evidence = []) {
  const details = { failure: error.message, evidence: error.evidence ?? evidence };
  if (error.humanInput) details.question = error.humanInput.message;
  return details;
}

async function adoptRepair(context, previous) {
  const { workspace, ctx, options, selected, record } = context;
  const members = selected.map((entry) => entry.issue);
  await options.authorizeMembers?.(members);
  await prepareRepair(context, previous);
  await options.authorizeMembers?.(members);
  await options.deliverySlot();
  ctx.signal.throwIfAborted();
  requireSelectedCommits(workspace, { selected, members }, record.result.commit);
  requireUnchangedAssembly(workspace, record.head);
  await planAssemblyMerge(workspace, options.shared, record.result.commit, record.result);
  git(workspace.checkout, 'merge', '--ff-only', '--no-overwrite-ignore', record.result.commit);
}

function requireUnchangedAssembly({ checkout, branch }, head) {
  requireThat(
    git(checkout, 'branch', '--show-current') === branch &&
      git(checkout, 'rev-parse', 'HEAD') === head &&
      !git(checkout, 'status', '--porcelain'),
    'Assembly changed during Publish.'
  );
}

async function prepareRepair(context, previous) {
  const { workspace, record, save } = context;
  if (previous.result) {
    const saved = commitIdentity(workspace, previous.result.commit);
    requireThat(
      saved.tree === previous.result.tree && saved.parents.join(' ') === record.head + ' ' + record.target,
      'Saved assembly repair changed.'
    );
    Object.assign(record, previous);
  } else {
    requireThat(record.attempt < 3, 'Assembly repair attempts exhausted.');
    record.result = await repairAssembly(context);
    await save();
  }
}

async function assembleMember(context, group, item) {
  const {
    workspace,
    service: { projectStores: stores },
  } = context;
  const { commit } = item.candidate;
  if (item.issue !== group.leader) await restoreMember(stores, workspace, item);
  if (includesCommit(workspace, 'HEAD', commit)) return;
  requireThat(item.issue !== group.leader, 'Restore the selected leader commit before publishing.');
  const reason = await planAssemblyMerge(workspace, context.options.shared, commit);
  if (reason) {
    requireThat(!group.pr, reason);
    return tryRepair(context, reason);
  }
  git(workspace.checkout, 'merge', '--no-edit', '--no-overwrite-ignore', commit);
}

async function saveAssembly(stores, workspace, ctx, options, members, conflicts) {
  const { group, update } = options.shared;
  if (group.pr) return;
  const { commit, tree } = commitIdentity(workspace, 'HEAD');
  if (stores.issueArtifacts) await update({ assemblyStep: null, pendingAssembly: { commit, tree } });
  const checkpoint =
    stores.issueArtifacts &&
    (await createSourceCheckpoint({
      checkout: workspace.checkout,
      base: workspace.base,
      projectId: stores.projectId,
      artifacts: await stores.issueArtifacts(group.leader),
      uploadRecovery: {
        signal: ctx.signal,
        beforeUpload: async () => {
          await options.authorizeMembers?.(members);
          await options.deliverySlot();
        },
        onUploadFailure: async (message, retryDelay) => {
          await ctx.onProgress?.(message + '\n', true);
          if (!retryDelay) await update({ pendingAssembly: { commit, tree, message, attempt: ctx.attempt.id } });
        },
      },
    }));
  await update({
    members,
    conflicts,
    pendingAssembly: null,
    assemblyStep: null,
    assembly: { commit, tree, checkpoint },
    activity: 'Publishing',
  });
}

export function requirePublishHead(workspace, group, ctx) {
  if ([group.pr, group.selected.length === 1].some(Boolean)) return;
  const selected = group.selected[0].candidate;
  const head = commitIdentity(workspace, 'HEAD');
  const expected = expectedHead(workspace, group, head);
  const recovered = expected ? undefined : legacyStep(workspace, group, head, ctx);
  requireThat(
    [
      git(workspace.checkout, 'branch', '--show-current') === selected.branch,
      [expected, recovered].some(Boolean),
    ].every(Boolean),
    'Restore the selected Work commit ' +
      selected.commit +
      ' on ' +
      selected.branch +
      ' before retrying shared Publish.'
  );
  if (recovered) return recoveredHead(workspace, head.commit, recovered);
}

function recoveredHead(workspace, head, assemblyStep) {
  requireUnchangedAssembly(workspace, head);
  return { head, assemblyStep };
}

export async function restoreAssembly(stores, workspace, shared, ctx) {
  const { group } = shared;
  const recovery = requirePublishHead(workspace, group, ctx);
  if (recovery) {
    await shared.update({ assemblyStep: recovery.assemblyStep });
    requireUnchangedAssembly(workspace, recovery.head);
  }
  if (group.assembly && !group.pendingAssembly) await restoreSavedAssembly(stores, workspace, group);
}

async function restoreSavedAssembly(stores, workspace, group) {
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
  if ([!service.flows, group.selected.length === 1].some(Boolean)) return;
  for (const { issue, candidate } of group.selected) {
    if (!group.members.includes(issue)) continue;
    await checkMember(service.flows, issue, candidate, group);
  }
}

async function checkMember(flows, id, candidate, group) {
  const [issue] = flows.issues(id);
  requireThat(issue && !issue.closed, 'Shared PR member ' + id + ' is no longer open.');
  const flow = flows.read(issue);
  if (!group.pr) requirePublishMember(issue, flow, group, flows.autoplay);
  if (candidate.workHead) requireCurrentWork(flow, id, candidate);
  await flows.requireWorkDependencies(issue, flow);
  await requireMemberOwner(flows, issue, candidate.owner);
}

function requirePublishMember({ id, state }, flow, group, autoplay) {
  requireThat(
    state !== 'needs-approval' && !autoplay?.get(id)?.userPaused,
    'Review approval or pause for ' + id + ' before publishing.'
  );
  requireThat(deliveryTarget(flow).branch === group.branch, 'Restore the selected destination for ' + id + '.');
}

function requireCurrentWork(flow, id, candidate) {
  const work = flow.blocks.findLast((item) => item.kind === 'work');
  requireThat(work, 'Missing Work for ' + id + '.');
  const { id: attempt, status, result = {} } = latestCurrentAttempt(work) ?? {};
  requireThat(
    [
      status === 'completed',
      result.head === candidate.workHead,
      !candidate.workAttempt || attempt === candidate.workAttempt,
      [candidate.workHead !== candidate.commit, !result.tree, result.tree === candidate.tree].some(Boolean),
    ].every(Boolean),
    'Work changed for ' + id + '. Reconcile before delivering.'
  );
}

export function restoreRegroupCandidate(workspace, { candidate, regroup }, localHead) {
  const { checkout, branch } = workspace;
  const head = git(checkout, 'rev-parse', 'HEAD');
  if (head === candidate.commit) return;
  requireThat(
    [
      [regroup.assembly?.commit, localHead].includes(head),
      branch === candidate.branch,
      git(checkout, 'branch', '--show-current') === branch,
      !git(checkout, 'status', '--porcelain'),
      includesCommit(workspace, head, candidate.commit),
    ].every(Boolean),
    'Restore the selected Work checkout before regrouping Publish.'
  );
  git(checkout, 'update-ref', 'refs/factory/assemblies/' + regroup.id, head);
  git(checkout, 'reset', '--keep', candidate.commit);
}
