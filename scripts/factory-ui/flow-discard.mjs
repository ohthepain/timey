import {
  prepareRecovery,
  inspectCheckout,
  inspectRefs,
  removeCheckout,
  deleteLocalRef,
  withCleanupLock,
} from './cleanup-safety.mjs';
import { sameOwner } from './stores/coordination.mjs';
import { ownsReservedBranch } from './issue-branch.mjs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { cleanEnvironment, digest, git, requireThat } from './common.mjs';
import { conversationState, saveConversationState } from './conversation-store.mjs';
import { deliveryTarget, requestBlock } from './flow-block-data.mjs';
import { assertFlowRemote, lookupFlowPR } from './flow-delivery.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { heads, isMissing, refs, worktrees } from './project-branch-resources.mjs';
import { assertWorktreeIdle } from './issue-cleanup.mjs';
import { branchCreationFailed } from './flow-workspace.mjs';
import { batchBranchPrefix, batchFinalBranch, contributionOrigin } from './boss-batches.mjs';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { isKilledBossBatch } from './merged-issue.mjs';
import { stackedMaster } from './stacked-master.mjs';

const managed = '.issues/issue-work';
const identifier = /^[\w-]{1,100}$/;
const revision = /^[a-f0-9]{40,64}$/;
const execute = promisify(execFile);

function managedCheckout(root, originalRoot, workspace) {
  if (workspace.checkout.startsWith(root + '/')) return workspace.checkout;
  return resolve(root, relative(originalRoot, workspace.checkout));
}

function attemptSuffixes(flow) {
  const reopen = flow.reopen && ['follow-up', flow.reopen.id];
  const discarded = flow.discarded && ['restart', flow.discarded.id];
  return [reopen, discarded].filter(Boolean).map(([label, id]) => '-' + label + '-' + id.slice(0, 8));
}

function ownsIssueBranch(branch, checkout, root, issue, suffix) {
  const path = join(root, managed, issue.id + suffix);
  if (resolve(checkout) !== path) return false;
  return (
    ownsReservedBranch(root, issue.id, branch, suffix) ||
    [issue.id, issue.issueNumber].some((id) => branch === 'codex/issue-' + id + suffix)
  );
}

function checkpointBranch(branch, issueId) {
  return (
    typeof branch === 'string' &&
    branch.startsWith('codex/checkpoint-' + issueId + '-') &&
    /^[a-f0-9]{8}$/.test(branch.slice(-8))
  );
}

function checkpointDirectory(flow) {
  const head = flow.sourceCheckpoint?.head ?? '';
  return head.slice(0, 12);
}

function ownsCheckpoint(branch, checkout, root, issue, flow) {
  return (
    checkpointBranch(branch, issue.id) &&
    resolve(checkout) === join(root, managed, issue.id + '-' + checkpointDirectory(flow))
  );
}

function ordinaryWorkspace(root, originalRoot, issue, flow, workspace) {
  if (!workspace) return [];
  const { branch } = workspace;
  const checkout = managedCheckout(root, originalRoot, workspace);
  const owned = ['', ...attemptSuffixes(flow)].some((suffix) => ownsIssueBranch(branch, checkout, root, issue, suffix));
  requireThat(
    owned || ownsCheckpoint(branch, checkout, root, issue, flow),
    'The saved worktree and branch do not belong to this issue run.'
  );
  return [{ branch, checkout, issueId: issue.id }];
}

function stackAttempts(flow) {
  return [...flow.blocks, ...(flow.retiredBlocks ?? [])]
    .filter(({ kind }) => kind === 'work')
    .flatMap(({ attempts }) => attempts)
    .filter(({ reopenId }) => !flow.reopen || reopenId === flow.reopen.id)
    .map(({ id }) => id)
    .filter((id) => identifier.test(id));
}

function stackChildId(candidate, id) {
  const prefix = 'stack-child-' + id + '-';
  if (!candidate.startsWith(prefix)) return '';
  return candidate.slice(prefix.length);
}

function stackWorkspaceName(candidate, id) {
  const trial = 'stack-trial-' + id + '-';
  return (
    candidate === 'stack-' + id ||
    candidate === 'stack-repair-' + id ||
    (candidate.startsWith(trial) && /^[1-9]\d*$/.test(candidate.slice(trial.length)))
  );
}

function stackCandidate(candidate, id) {
  if (stackWorkspaceName(candidate, id)) return { childId: '' };
  const childId = stackChildId(candidate, id);
  if (childId && identifier.test(childId)) return { childId };
  return null;
}

function rememberStack(results, root, issue, id, candidate) {
  const match = stackCandidate(candidate, id);
  if (!match) return;
  const branch = 'codex/' + candidate;
  results.set(branch, {
    branch,
    checkout: join(root, managed, candidate),
    issueId: match.childId || issue.id,
    ...(match.childId && { child: true, stack: 'codex/stack-' + id }),
  });
}

function stackWorkspaces(root, issue, attempts, names) {
  const results = new Map();
  for (const id of attempts) {
    for (const candidate of names) rememberStack(results, root, issue, id, candidate);
  }
  return [...results.values()];
}

async function remoteGit(flows, ...args) {
  if (flows.deliveryOptions?.discardGit) return flows.deliveryOptions.discardGit(flows.service.root, ...args);
  const { stdout } = await execute('git', ['-C', flows.service.root, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

async function remoteHeads(flows, remote, branches) {
  if (!branches.length) return new Map();
  requireThat(typeof remote === 'string' && /^[\w.][\w.-]*$/.test(remote), 'Configure a valid delivery remote.');
  if (!git(flows.service.root, 'remote').split('\n').includes(remote)) return new Map();
  const result = await remoteGit(
    flows,
    'ls-remote',
    '--refs',
    '--heads',
    remote,
    ...branches.map((branch) => heads + branch)
  );
  return new Map(
    result
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [head, ref] = line.split('\t');
        return [ref.slice(heads.length), head];
      })
  );
}

function ownerMatches(row, checkout, branch) {
  return row.path === checkout && row.branch === heads + branch && !row.locked;
}

function soleOwner(owners, checkout, branch) {
  return owners.every((row) => ownerMatches(row, checkout, branch)) && owners.length <= 1;
}

function requireManagedCheckout(checkout, owners) {
  if (!existsSync(checkout)) return;
  requireThat(
    owners.length === 1 && realpathSync(checkout) === checkout,
    'The saved checkout is not a managed Git worktree.'
  );
}

function workspaceSnapshot(resource, local, attached) {
  const { branch, checkout } = resource;
  const owners = attached.filter((row) => row.branch === heads + branch || row.path === checkout);
  requireThat(
    soleOwner(owners, checkout, branch),
    'A branch or worktree is shared, locked, or checked out at a different path.'
  );
  requireManagedCheckout(checkout, owners);
  return { ...resource, local: local.get(heads + branch) ?? null, registered: owners.length === 1 };
}

function runCheckout(saved) {
  return saved.work || saved.chatCheckout;
}

function usesResource(work, resource) {
  return work?.branch === resource.branch || work?.checkout === resource.checkout;
}

function conflictingRun(saved, resource) {
  if (saved.issueId === resource.issueId) return false;
  return usesResource(runCheckout(saved), resource);
}

async function requireOwnership(service, issue, flow, resource, owner) {
  requireThat(resource.branch !== deliveryTarget(flow).branch, 'The run branch is the delivery target.');
  const scoped = Object.assign(Object.create(service), { flowOperationIssueId: issue.id });
  assertWorktreeIdle(scoped, resource.issueId);
  await requireClaim(service, resource, owner);
  for (const saved of Object.values(service.lifecycleRuns ?? {})) {
    requireThat(!conflictingRun(saved, resource), 'Another issue uses this run branch or worktree.');
  }
}
async function requireClaim(service, resource, owner) {
  const claim = await service.projectStores?.coordination.get('claims/' + resource.issueId);
  requireThat(
    owner ? sameOwner(claim?.value, owner) : !claim,
    'Another runner still owns work for this branch or worktree.'
  );
}

function workspaceBranch(flow) {
  return flow.workspace?.branch;
}

function linkedPR(flow, resource) {
  if (resource.child) return undefined;
  if (workspaceBranch(flow) !== resource.branch) return undefined;
  return flow.destination?.pr;
}

function internalStackMerge(pr, resource, branch) {
  return resource.child && pr.base.ref === resource.stack && pr.base.ref !== branch;
}

function mergedOutsideResource(pr, resource, branch) {
  if (!pr?.merged_at) return false;
  if (resource.repairTarget === pr.base.ref) return false;
  return !internalStackMerge(pr, resource, branch);
}

function openPRSummary(pr) {
  if (pr?.state !== 'open') return null;
  return { number: pr.number, draft: pr.draft, base: pr.base.ref };
}

async function inspectRemote(flows, flow, resource, remoteHead) {
  const provider = flows.deliveryProvider(flow, { checkout: flows.service.root });
  const { root } = flows.service;
  const { remote, branch } = deliveryTarget(flow);
  assertFlowRemote({ checkout: root }, remote, provider.config.repository);
  assertFlowRemote({ checkout: root }, remote, provider.config.repository, 'fetch');
  const pr = await lookupFlowPR(provider, resource.branch, linkedPR(flow, resource));
  if (pr?.state === 'open') requireDiscardablePR(pr, resource, remoteHead);
  requireThat(
    !mergedOutsideResource(pr, resource, branch),
    'This run contains a PR merged outside its own stack or batch.'
  );
  return { head: remoteHead, pr: openPRSummary(pr), repository: provider.config.repository };
}

function stablePR(pr, head) {
  return pr.head.sha === head && !pr.auto_merge;
}

function discardablePR(pr, resource, head) {
  return stablePR(pr, head) && matchesDiscardablePR(pr, resource);
}

function matchesDiscardablePR(pr, resource) {
  return resource.batchTarget
    ? pr.base.ref === resource.batchTarget
    : pr.draft || (resource.child && pr.base.ref === resource.stack);
}

function requireDiscardablePR(pr, resource, head) {
  requireThat(
    discardablePR(pr, resource, head),
    resource.batchTarget
      ? 'The batch PR must match the saved branch and target and have auto-merge disabled.'
      : 'The PR must be an unchanged draft or belong to this run’s internal stack.'
  );
}

function refName(ref) {
  const prefix = heads + 'codex/';
  if (!ref.startsWith(prefix)) return '';
  return ref.slice(prefix.length);
}

function collectCodexNames(names, refsToRead) {
  for (const ref of refsToRead) {
    const name = refName(ref);
    if (name) names.add(name);
  }
}

function codexNames(local, attached) {
  const names = new Set();
  collectCodexNames(names, local.keys());
  collectCodexNames(
    names,
    attached.map((row) => row.branch ?? '')
  );
  return names;
}

function includeWorkspaceName(names, workspace) {
  if (workspace?.branch) names.add(basename(workspace.branch));
}

function includeRemoteNames(names, stackHeads) {
  for (const branch of stackHeads.keys()) names.add(basename(branch));
}

function stackAttemptIds(issue, flow) {
  if (!stackedMaster(issue)) return [];
  return stackAttempts(flow);
}

function stackPatterns(attempts) {
  return attempts.flatMap((id) => [
    'codex/stack-' + id,
    'codex/stack-child-' + id + '-*',
    'codex/stack-repair-' + id,
    'codex/stack-trial-' + id + '-*',
  ]);
}

function ownedResources(stack, workspace, ordinary) {
  if (!workspace || stack.some(({ branch }) => branch === workspace.branch)) return stack;
  return [...stack, ...ordinary()];
}

function checkoutRegisteredElsewhere({ checkout, branch }, attached) {
  return (
    isMissing(checkout) &&
    !attached.some(({ path }) => path === checkout) &&
    attached.some((row) => row.branch === heads + branch && !row.prunable)
  );
}

function unusedCheckoutReservation(service, flow, resource, attached) {
  if ([flow.workspace, flow.sourceCheckpoint, flow.sourceUnavailable].some(Boolean)) return false;
  const { work, chatCheckout } = service.lifecycleRuns[flow.issueId];
  return (
    !work &&
    checkoutRegisteredElsewhere(resource, attached) &&
    branchCreationFailed(flow, resource.branch, chatCheckout.checkout)
  );
}

function activeRunner(service) {
  return service.projectStores?.runnerId;
}

function foreignRunner(flow, runner) {
  return [flow.workspaceRunnerId, flow.sourceUnavailableRunnerId].filter(Boolean).some((saved) => saved !== runner);
}

async function reviewedResource(flows, flow, resource, local, attached, live) {
  const snapshot = workspaceSnapshot(resource, local, attached);
  const head = live.get(resource.branch);
  if (!head) return snapshot;
  requireThat(revision.test(head), 'The remote did not return a valid branch tip.');
  snapshot.remote = await inspectRemote(flows, flow, resource, head);
  return snapshot;
}

async function reviewOwned(flows, flow, owned, local, attached, live) {
  const resources = [];
  for (const resource of owned) resources.push(await reviewedResource(flows, flow, resource, local, attached, live));
  return resources;
}

async function assertOwned(service, issue, flow, owned, owner) {
  for (const resource of owned) await requireOwnership(service, issue, flow, resource, owner);
}

async function keepBatchIntegration(service, flow, branch) {
  const config = bossDeliveryConfig(service.root);
  const store = service.projectStores?.coordination;
  if (!config || !store) return true;
  const boss = new BossDelivery(store, config.repository, deliveryTarget(flow).branch);
  const { target, batch } = await boss.readBatchToKill(flow.issueId, flow.bossBatch);
  requireThat([batch.killed, batch.branch === branch].every(Boolean), 'The killed Boss batch changed.');
  return needsIntegrationRef(batch, target);
}

function needsIntegrationRef(batch, target) {
  return hasBatchContributions(batch) || hasIntegrationDependents(target, batch.branch);
}

function hasBatchContributions(batch) {
  return (
    Object.values(batch.included).some((entry) => contributionOrigin(batch, entry).branch === batch.branch) ||
    [batch.deferrals, batch.workReservations].some((entries) => Object.keys(entries ?? {}).length)
  );
}

function hasIntegrationDependents(target, branch) {
  return (
    Object.values(target.removedContributions ?? {}).some((saved) => saved.branch === branch) ||
    target.batches.some(
      ({ carriedFrom, included }) =>
        carriedFrom?.branch === branch || Object.values(included).some(({ importedFrom }) => importedFrom === branch)
    )
  );
}

async function bossResources(flows, issue, flow, root, local, remote) {
  const id = flow.bossBatch;
  requireThat(identifier.test(id), 'The saved Boss batch has an invalid ID.');
  const integration = batchBranchPrefix + id;
  const final = batchFinalBranch(id);
  const repairPrefix = 'boss/repair/' + id + '-';
  const repairHeads = await remoteHeads(flows, remote, [repairPrefix + '*']);
  const branches = new Set([...local.keys()].map((ref) => ref.slice(heads.length)).concat([...repairHeads.keys()]));
  const repairs = [...branches].filter(
    (branch) => branch.startsWith(repairPrefix) && revision.test(branch.slice(repairPrefix.length))
  );
  const make = (branch, directory) => ({
    branch,
    checkout: join(root, managed, directory),
    issueId: issue.id,
    preserveConversation: branch === flow.workspace?.branch,
  });
  const target = deliveryTarget(flow).branch;
  const keepBranch = await keepBatchIntegration(flows.service, flow, integration);
  return [
    ...repairs.map((branch) => ({
      ...make(branch, issue.id + '-' + basename(branch)),
      batchTarget: integration,
      repairTarget: integration,
    })),
    { ...make(final, issue.id + '-final'), batchTarget: target },
    { ...make(integration, issue.id), batchTarget: target, keepBranch },
  ];
}

async function rewindResources(flows, issue, flow, root, local, attached, remote) {
  const workspace = flowWorkspace(flows.service, flow);
  if (!isKilledBossBatch(flow))
    return stackAndOrdinaryResources(flows, issue, flow, root, local, attached, remote, workspace);
  const owned = await bossResources(flows, issue, flow, root, local, remote);
  if (workspace) assertBatchWorkspace(owned, workspace, root, flows.service.root);
  return owned;
}

function assertBatchWorkspace(owned, workspace, root, originalRoot) {
  const checkout = managedCheckout(root, originalRoot, workspace);
  requireThat(
    owned.some((resource) => resource.branch === workspace.branch && resource.checkout === checkout),
    'The saved worktree and branch do not belong to this Boss batch.'
  );
}

async function stackAndOrdinaryResources(flows, issue, flow, root, local, attached, remote, workspace) {
  const { service } = flows;
  const names = codexNames(local, attached);
  includeWorkspaceName(names, workspace);
  const attempts = stackAttemptIds(issue, flow);
  includeRemoteNames(names, await remoteHeads(flows, remote, stackPatterns(attempts)));
  const stack = stackWorkspaces(root, issue, attempts, names);
  return ownedResources(stack, workspace, () =>
    ordinaryWorkspace(root, service.root, issue, flow, workspace).filter(
      (resource) => !unusedCheckoutReservation(service, flow, resource, attached)
    )
  );
}

export async function planDiscard(flows, issue, flow, owner) {
  const { service } = flows;
  const root = realpathSync(service.root);
  const local = refs(root);
  const attached = worktrees(root);
  const { remote } = deliveryTarget(flow);
  requireThat(!foreignRunner(flow, activeRunner(service)), 'Discard this run from the runner that owns its worktree.');
  const owned = await rewindResources(flows, issue, flow, root, local, attached, remote);
  await assertOwned(service, issue, flow, owned, owner);
  const live = await remoteHeads(
    flows,
    remote,
    owned.map(({ branch }) => branch)
  );
  const resources = await reviewOwned(flows, flow, owned, local, attached, live);
  for (const resource of resources) {
    if (resource.registered) resource.snapshot = inspectCheckout(root, resource.checkout, resource.branch, true);
  }
  return {
    id: randomUUID(),
    runner: activeRunner(service) ?? root,
    remote,
    resources,
    retention: inspectRefs(root, deletionRefs(resources, remote)),
  };
}

function deletionRefs(resources, remote) {
  const result = [];
  for (const resource of resources.filter((item) => !item.keepBranch)) {
    const { branch, local } = resource;
    if (local) result.push({ branch, revision: local });
    if (resource.remote) result.push({ branch, remote, revision: resource.remote.head });
  }
  return result;
}

function describeRemote(lines, resource, action) {
  const { remote, branch } = resource;
  if (!remote) return;
  lines.push(action + ' remote ' + remote.repository + ' ' + heads + branch + ' at ' + remote.head);
  const pr = remote.pr;
  if (!pr) return;
  const consequence = shouldClosePR(pr, resource) ? 'Close' : 'Delete the source branch of';
  lines.push(consequence + ' PR #' + pr.number + ' targeting ' + pr.base);
}

function protectedFileLines(snapshot) {
  return (snapshot?.protectedFiles ?? []).map((path) => 'Protected file ' + path);
}

function branchAction(preserve, keepBranch) {
  return preserve || keepBranch ? 'Keep' : 'Delete';
}
function describeCheckout(lines, checkout, snapshot = {}, preserve) {
  lines.push((preserve ? 'Keep' : 'Remove') + ' checkout ' + checkout);
  if (!preserve && snapshot.recoveryCount)
    lines.push('Keep ' + snapshot.recoveryCount + ' files under .issues/rewind-recovery/' + basename(checkout) + '-*');
}

function describeResource(resource, preserve) {
  const { branch, checkout, registered, snapshot, local, keepBranch } = resource;
  const action = branchAction(preserve, keepBranch);
  const lines = [];
  if (registered) describeCheckout(lines, checkout, snapshot, preserve);
  if (local) lines.push(action + ' local ' + heads + branch + ' at ' + local);
  describeRemote(lines, resource, action);
  return lines.concat(protectedFileLines(snapshot));
}

function reviewBlockers(plan) {
  return [plan.retention.reason, ...plan.resources.map((resource) => resource.snapshot?.reason)]
    .filter(Boolean)
    .join(' ');
}

export function discardReview(plan, preserve = false) {
  const { resources, retention, remote, runner } = plan;
  const blocked = preserve ? '' : reviewBlockers(plan);
  const lines = resources.flatMap((resource) => describeResource(resource, preserve));
  const commits = retention.unpublished.map((sha) => 'Unpublished commit ' + sha);
  if (blocked) lines.unshift('Rewind blocked. ' + blocked);
  return {
    basis: digest(JSON.stringify({ resources, retention, remote, runner })),
    summary: lines.concat(commits).join('\n') || 'No worktrees, branches or PRs to remove.',
    blocked,
  };
}

export function requireDiscardReview(plan, basis) {
  const review = discardReview(plan);
  requireThat(!plan.resources.length || review.basis === basis, 'The rewind plan changed. Review it again.');
  requireThat(!review.blocked, review.summary);
}

function sameReviewedPR(pr, remote) {
  const reviewed = remote.pr;
  return reviewed && pr.number === reviewed.number && pr.draft === reviewed.draft && pr.base.ref === reviewed.base;
}

async function confirmedPRClose(provider, remote, pr) {
  const closed = JSON.parse(
    await provider.gh([
      'api',
      '--method',
      'PATCH',
      'repos/' + remote.repository + '/pulls/' + pr.number,
      '-f',
      'state=closed',
    ])
  );
  requireThat(
    closed.number === pr.number && closed.state === 'closed' && !closed.merged_at,
    'GitHub did not confirm the PR was closed.'
  );
}

async function closeReviewedPR(provider, remote, resource, pr, actual) {
  if (pr?.state !== 'open') return;
  requireDiscardablePR(pr, resource, actual);
  requireThat(sameReviewedPR(pr, remote), 'The PR changed after review.');
  if (shouldClosePR(pr, resource)) await confirmedPRClose(provider, remote, pr);
}

function shouldClosePR(pr, resource) {
  return pr.draft || resource.batchTarget;
}

async function deleteRemoteBranch(flows, plan, branch, actual) {
  const ref = heads + branch;
  await remoteGit(
    flows,
    'push',
    '--no-follow-tags',
    '--recurse-submodules=no',
    '--force-with-lease=' + ref + ':' + actual,
    '--',
    plan.remote,
    ':' + ref
  );
}

async function removeRemote(flows, flow, plan, resource, actual, recheck) {
  if (!actual) return;
  const { branch, remote } = resource;
  requireThat(remote?.head === actual, 'The remote branch changed. Review the run before retrying.');
  const root = flows.service.root;
  const provider = flows.deliveryProvider(flow, { checkout: root });
  requireThat(provider.config.repository === remote.repository, 'The saved repository changed.');
  assertFlowRemote({ checkout: root }, plan.remote, remote.repository);
  assertFlowRemote({ checkout: root }, plan.remote, remote.repository, 'fetch');
  const pr = await lookupFlowPR(provider, branch);
  await recheck(branch, actual);
  await closeReviewedPR(provider, remote, resource, pr, actual);
  requireThat(!mergedOutsideResource(pr, resource, deliveryTarget(flow).branch), 'The run PR merged during cleanup.');
  await recheck();
  if (!resource.keepBranch) await deleteRemoteBranch(flows, plan, branch, actual);
}

function currentWorkspace(root, resource) {
  const current = workspaceSnapshot(resource, refs(root), worktrees(root));
  requireThat(!current.local || current.local === resource.local, 'The local branch changed after review.');
  requireThat(resource.registered || !current.registered, 'A new worktree is attached to the run branch.');
  return current;
}

function planRepository(plan) {
  return plan.resources.find(({ remote }) => remote)?.remote.repository;
}

function confirmRepository(root, plan, repository) {
  if (!repository) return;
  assertFlowRemote({ checkout: root }, plan.remote, repository, 'fetch');
  assertFlowRemote({ checkout: root }, plan.remote, repository);
}

function remoteStillMatches(live, resource) {
  return !live.has(resource.branch) || live.get(resource.branch) === resource.remote?.head;
}

async function confirmPlan(service, issue, flow, root, plan, live, owner) {
  for (const resource of plan.resources) {
    await requireOwnership(service, issue, flow, resource, owner);
    currentWorkspace(root, resource);
    requireThat(remoteStillMatches(live, resource), 'The remote branch changed after review.');
  }
}

function discardOrder(resources) {
  return resources.toSorted((a, b) => Number(Boolean(b.child)) - Number(Boolean(a.child)));
}

function confirmRetention(root, plan) {
  const retention = inspectRefs(root, deletionRefs(plan.resources, plan.remote));
  requireThat(
    !retention.reason || retention.reason === plan.retention.reason,
    'Commit reachability changed. Review the rewind again.'
  );
  requireThat(plan.retention.digest === retention.digest, 'Retained refs changed. Review the rewind again.');
}

function confirmLocalPlan(root, plan) {
  confirmRetention(root, plan);
  for (const resource of plan.resources) {
    if (!currentWorkspace(root, resource).registered) continue;
    const current = inspectCheckout(root, resource.checkout, resource.branch, true);
    requireThat(current.digest === resource.snapshot.digest, 'The worktree changed after review.');
  }
}

function deleteDiscardedBranch(root, resource, revision) {
  if (!resource.keepBranch) deleteLocalRef(root, resource.branch, revision);
}
function prepareCopies(root, ordered) {
  const copies = new Map();
  for (const { checkout, snapshot = {} } of ordered) {
    if (snapshot.recoveryCount && existsSync(checkout)) copies.set(checkout, prepareRecovery(root, checkout, snapshot));
  }
  return copies;
}

function deleteLocals(root, plan, ordered, copies) {
  for (const resource of ordered) {
    confirmLocalPlan(root, plan);
    const current = currentWorkspace(root, resource);
    if (current.registered)
      removeCheckout(root, resource.checkout, resource.snapshot, {
        directory: copies.get(resource.checkout),
        checkRefs() {
          confirmRetention(root, plan);
          requireThat(currentWorkspace(root, resource).registered, 'The checkout changed after review.');
        },
      });
    if (current.local) deleteDiscardedBranch(root, resource, current.local);
  }
}

async function deleteRemotes(flows, flow, plan, ordered, live, recheck) {
  for (const resource of ordered) await removeRemote(flows, flow, plan, resource, live.get(resource.branch), recheck);
}

function expectedRunner(service, root) {
  return service.projectStores?.runnerId ?? root;
}

function discardBranches(resources) {
  return resources.filter(({ keepBranch }) => !keepBranch).map(({ branch }) => branch);
}

export async function discardResources(flows, issue, flow, plan, options = {}) {
  return withCleanupLock(flows.service.root, () => applyDiscard(flows, issue, flow, plan, options));
}

async function applyDiscard(flows, issue, flow, plan, { owner, preserve, guard = () => {} }) {
  const { service } = flows;
  const root = realpathSync(service.root);
  requireThat(plan.runner === expectedRunner(service, root), 'Resume discard on its original runner.');
  confirmRepository(root, plan, planRepository(plan));
  const live = await remoteHeads(
    flows,
    plan.remote,
    plan.resources.map(({ branch }) => branch)
  );
  const recheck = async (branch, actual) => {
    await guard();
    if (branch) {
      const remote = await remoteHeads(flows, plan.remote, [branch]);
      requireThat(remote.get(branch) === actual, 'The remote branch changed before PR closure.');
    }
    await confirmPlan(service, issue, flow, root, plan, live, owner);
    confirmLocalPlan(root, plan);
  };
  const ordered = discardOrder(plan.resources);
  await recheck();
  if (preserve) {
    requireThat(
      !live.size && !ordered.some((r) => r.remote),
      'Remote work appeared. Reconcile before retrying grouping.'
    );
    return;
  }
  const blocked = reviewBlockers(plan);
  requireThat(!blocked, blocked);
  const copies = prepareCopies(root, ordered);
  await deleteRemotes(flows, flow, plan, ordered, live, recheck);
  const removed = discardBranches(plan.resources);
  requireThat(!(await remoteHeads(flows, plan.remote, removed)).size, 'Remote branch deletion was not confirmed.');
  await recheck();
  deleteLocals(root, plan, ordered, copies);
}

function clearConversationFlow(root, issueId) {
  const state = conversationState(root, issueId);
  if (!state.flowBlocks) return;
  delete state.flowBlocks;
  saveConversationState(root, issueId, state);
}

function clearFlowFields(flow) {
  for (const field of [
    'discarding',
    'workspace',
    'workspaceRunnerId',
    'bossContribution',
    'sourceCheckpoint',
    'sourceUnavailable',
    'sourceUnavailableRunnerId',
    'destination',
    'executionSettings',
    'resolvedBranch',
    'liveProof',
    'blockingErrors',
    'autoClose',
    'closing',
    'retiredBlocks',
  ])
    delete flow[field];
}

function clearAttempts(flow) {
  for (const block of flow.blocks) {
    block.attempts = [];
    delete block.modelHandoff;
  }
}

function requestData(request) {
  return {
    wording: request.data.wording,
    fields: null,
    ...(request.data.runRetro && { runRetro: true }),
  };
}

export function resetDiscardedFlow(root, flow, { retainHistory = false } = {}) {
  const { issueId, discarding } = flow;
  flow.discarded = { id: discarding.id, at: new Date().toISOString() };
  if (retainHistory) {
    delete flow.discarding;
    delete flow.workspace;
    delete flow.workspaceRunnerId;
    return;
  }
  clearConversationFlow(root, issueId);
  clearFlowFields(flow);
  flow.target = { ...flow.target, base: null };
  clearAttempts(flow);
  const request = requestBlock(flow);
  request.data = requestData(request);
}
