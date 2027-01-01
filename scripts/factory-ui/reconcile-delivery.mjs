import { isDeepStrictEqual } from 'node:util';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import {
  contributionOrigin,
  batchBranchPrefix,
  deferredContribution,
  removedBossContribution,
} from './boss-batches.mjs';
import { deliveryTargetKey } from './boss-ready-delivery.mjs';
import { requireThat } from './common.mjs';
import { deliveryTarget, flowPullRequestNumber, latestCurrentAttempt } from './flow-block-data.mjs';
import { flowGit, flowWorkspace } from './flow-observer.mjs';
import { matchesDeliveredMerge } from './issue-resolution.mjs';
import { mergedDelivery, observedMergeReceipt, predatesIssueCapture } from './merged-issue.mjs';
import { githubRemoteRepository } from './project-git-settings.mjs';
import { deliveryManifest } from './shared-delivery.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { readSnapshot } from './stores/snapshots.mjs';

function once(cache, key, load) {
  if (!cache.has(key)) cache.set(key, load());
  return cache.get(key);
}

function currentResult(flow, kind) {
  const block = flow.blocks.findLast((b) => b.kind === kind);
  const attempt = block && latestCurrentAttempt(block);
  const { reopen = {} } = flow;
  if (attempt && attempt.reopenId === reopen.id) return attempt.result;
}

function withinCycle(flow, at) {
  if (flow.reopen) return Date.parse(at) >= Date.parse(flow.reopen.at);
  return !predatesIssueCapture(flow.issueId, at);
}

function validateLink(ctx, receipt) {
  const { flow, repository, pr, branch } = ctx;
  requireThat(
    [Number.isSafeInteger(receipt.pr), !pr || pr === receipt.pr].every(Boolean),
    'The linked PR conflicts with the delivery receipt.'
  );
  requireThat(
    !receipt.url || receipt.url.toLowerCase() === `https://github.com/${repository}/pull/${receipt.pr}`,
    'Delivery belongs to another repository or PR.'
  );
  requireThat(
    receipt.revision && withinCycle(flow, receipt.mergedAt),
    'The merge is missing or predates this issue cycle.'
  );
  requireThat(
    [undefined, branch].includes(receipt.branch),
    'The delivery target changed. Confirm the final target merge.'
  );
}

function validateFinal({ delivery, sealedAt }, branch) {
  requireThat(sealedAt && delivery, 'Integrated only. Wait for the final Boss batch PR.');
  const { pr } = delivery;
  requireThat(
    Number.isSafeInteger(pr) && (!delivery.branch || delivery.branch === branch),
    'The final Boss PR or target conflicts with this issue.'
  );
  validateMerge(delivery);
}

function validateMerge({ merge = {}, tested, target, revision }) {
  requireThat(
    [
      revision,
      merge.commit === revision,
      merge.tree,
      merge.parents?.length === 2,
      target,
      merge.parents?.[0] === target,
    ].every(Boolean),
    'The final Boss merge identity is unavailable or inconsistent.'
  );
  if (tested)
    requireThat(
      [tested.commit === merge.parents[1], tested.tree === merge.tree].every(Boolean),
      'The tested Boss candidate differs from the final merge.'
    );
}

function findBatch({ flow, saved }, target) {
  const id = flow.issueId;
  const { batches = [] } = target;
  const matches = batches.filter((batch) => !batch.killed && Object.hasOwn(batch.included, id));
  requireThat(matches.length <= 1, 'Multiple Boss batches include this issue. Resolve the conflicting delivery.');
  const [batch] = matches;
  if (!batch) {
    requireThat(
      ![deferredContribution(target, id), removedBossContribution(target, id)].some(Boolean),
      'This contribution was deferred or removed from the batch.'
    );
    requireThat(!saved?.batch && !flow.bossContribution, 'The Boss batch membership is unconfirmed.');
    return;
  }
  return batch;
}

function batchReceipt(ctx, target) {
  const { flow, branch, saved, head } = ctx;
  const id = flow.issueId;
  const batch = findBatch(ctx, target);
  if (!batch) return;
  validateFinal(batch, branch);
  const member = batch.included[id];
  const origin = contributionOrigin(batch, member);
  requireThat(!saved?.batch || saved.batch.issue === origin.issue, 'The Boss contribution moved to another batch.');
  validateMember(batch, member, head, saved, id);
  const receipt = { ...member, branch, batch: origin, batchDelivery: batch.delivery };
  validateLink(ctx, receipt);
  return receipt;
}

function validateMember(batch, member, head, saved, id) {
  const { repairs = [] } = batch;
  const repaired = repairs.includes(id);
  requireThat(
    [member.head, [!head, member.head === head, repaired && saved?.head === member.head].some(Boolean)].every(Boolean),
    'The Boss contribution differs from the reviewed candidate.'
  );
  requireThat(!saved || saved.revision === member.revision, 'The integrated revision conflicts with the saved merge.');
}

function validateShared(ctx, receipt) {
  const { flow, repository, branch, head } = ctx;
  const group = receipt.sharedDelivery;
  const members = group.selected.filter((row) => row.issue === flow.issueId);
  const direct = directReceipt(ctx, receipt);
  const { repository: owner, branch: target } = sharedTarget(direct, receipt, repository);
  requireThat(
    [String(owner).toLowerCase() === repository, target === branch].every(Boolean),
    'The shared PR repository or target changed.'
  );
  requireThat(
    [group.members.includes(flow.issueId), members.length === 1].every(Boolean),
    'Missing or ambiguous shared PR membership.'
  );
  const { candidate } = members[0];
  const checkpoint = flow.sourceCheckpoint;
  validateCheckpoint(checkpoint, candidate);
  requireThat(
    [
      candidate.commit,
      candidate.tree,
      candidate.commit === head || (group.leader === flow.issueId && head === receipt.head),
    ].every(Boolean),
    'The shared PR excludes the current issue candidate.'
  );
  requireThat(
    [direct, matchesDeliveredMerge(receipt)].some(Boolean),
    'The shared head does not match the final merge.'
  );
}

function sharedTarget(direct, receipt, repository) {
  return direct ? { repository, branch: receipt.branch } : receipt.sharedDelivery;
}
function directReceipt(ctx, receipt) {
  const group = receipt.sharedDelivery;
  return [
    receipt === ctx.saved,
    !group.repository,
    !group.branch,
    receipt.revision === receipt.head,
    receipt.deliveryReceipt?.sha256,
  ].every(Boolean);
}

function validateCheckpoint(checkpoint, candidate) {
  if (checkpoint && checkpoint.head === candidate.commit)
    requireThat(
      !checkpoint.tree || checkpoint.tree === candidate.tree,
      'The selected shared tree differs from the recorded source.'
    );
}

async function sharedReceipt(ctx, target) {
  const { flow, head, published, store, cache } = ctx;
  const manifest = published?.sharedDelivery;
  const { deliveryArchive = {} } = target;
  const archived = deliveryArchive[inputDigest([flow.issueId, head])];
  if (![manifest, archived].some(Boolean)) return;
  const key = 'boss/deliveries/' + (archived ?? manifest.id);
  const group = await readCoordination(store, cache, key);
  return archivedMember(ctx, manifest, group);
}

async function readCoordination(store, cache, key) {
  return (await once(cache, key, () => store.get(key)))?.value;
}

function archivedMember(ctx, manifest, group) {
  const { flow } = ctx;
  requireThat(group?.receipt, 'Shared receipt unavailable.');
  requireThat(
    !group.conflicts?.[flow.issueId],
    'The shared delivery receipt is unavailable or this member conflicted.'
  );
  const { receipt } = group;
  requireThat(
    isDeepStrictEqual(deliveryManifest(group), receipt.sharedDelivery),
    'The archived shared PR membership changed.'
  );
  requireThat(
    !manifest || isDeepStrictEqual(manifest, receipt.sharedDelivery),
    'The published shared PR membership changed.'
  );
  validateLink(ctx, receipt);
  validateShared(ctx, receipt);
  return { ...receipt, branch: ctx.branch };
}

async function fromCoordination(ctx) {
  const { store, cache, branch, repository } = ctx;
  if (!store) return;
  const key = deliveryTargetKey({ repository, branch });
  const target = await readCoordination(store, cache, key);
  if (!target) return;
  const { repository: recorded = repository } = target;
  requireThat(
    [recorded.toLowerCase() === repository, target.branch === branch].every(Boolean),
    'The coordination record belongs to a different repository or target.'
  );
  const batch = batchReceipt(ctx, target);
  if (batch) return batch;
  return sharedReceipt(ctx, target);
}

async function localMerge(ctx) {
  const { root, config, repository, branch, cache, pr, head } = ctx;
  const remote = once(cache, 'deliveryRemote', () => githubRemoteRepository(root, config.remote));
  if (remote?.toLowerCase() !== repository) return;
  const ref = 'refs/remotes/' + config.remote + '/' + branch;
  const log = await once(cache, 'deliveryLog/' + ref, () =>
    flowGit(root, 'log', '--first-parent', '--merges', '--format=%H %T %P %cI %s', '--max-count=1000', ref).catch(
      () => ''
    )
  );
  const matches = log.split('\n').filter((line) => line.includes(' Merge pull request #' + pr + ' from '));
  requireThat(matches.length <= 1, 'Multiple local merges reference this PR. Verify its final merge.');
  const [line = ''] = matches;
  const [revision, tree, target, candidate, mergedAt] = line.split(' ');
  if (candidate !== head) return;
  const tested = await flowGit(root, 'rev-parse', head + '^{tree}').catch(() => null);
  if (tree !== tested) return;
  return {
    pr,
    head,
    branch,
    revision,
    tree,
    target,
    mergedAt,
    url: `https://github.com/${repository}/pull/${pr}`,
    delivered: { commit: revision, tree, parents: [target, head] },
  };
}

function validateSavedMerge({ saved, flow }) {
  if ([saved.batch, flow.bossContribution].some(Boolean)) return;
  const { delivered = {} } = saved;
  if (delivered.parents)
    requireThat(matchesDeliveredMerge(saved), 'The delivered merge conflicts with the saved candidate.');
  if (saved.tree) validateCheckpoint(flow.sourceCheckpoint, { commit: saved.head, tree: saved.tree });
}

function recoverSharedIdentity(saved, archived) {
  requireThat(
    [
      archived.pr === saved.pr,
      archived.head === saved.head,
      archived.revision === saved.revision,
      isDeepStrictEqual(archived.sharedDelivery, saved.sharedDelivery),
    ].every(Boolean),
    'The shared PR membership or merge changed.'
  );
  const receipt = {
    ...saved,
    tree: saved.tree ?? archived.tree,
    target: saved.target ?? archived.target,
    delivered: { ...archived.delivered, ...saved.delivered },
  };
  requireThat(
    receipt.tree === archived.tree && receipt.target === archived.target,
    'The shared tree or target changed.'
  );
  return receipt;
}

async function checkSharedReceipt(ctx) {
  const { saved } = ctx;
  const archived = await fromCoordination(ctx);
  validateShared(ctx, archived ? recoverSharedIdentity(saved, archived) : saved);
}

async function discover(ctx, remote) {
  const { saved } = ctx;
  if (saved) {
    validateLink(ctx, saved);
    if (saved.sharedDelivery) return checkSharedReceipt(ctx);
    validateSavedMerge(ctx);
    if (!saved.batchDelivery) return;
  }
  return discoverGroup(ctx, remote);
}
async function discoverGroup(ctx, remote) {
  const { saved } = ctx;
  const coordinated = await fromCoordination(ctx);
  if ([coordinated, saved].some(Boolean)) return coordinated;
  return linkedMerge(ctx, remote);
}
async function linkedMerge(ctx, remote) {
  const { flow, pr, head, flows } = ctx;
  if (![pr, /^[a-f0-9]{40}$/.test(head)].every(Boolean)) return;
  const local = await localMerge(ctx);
  if ([local, !remote].some(Boolean)) return local;
  const observed = await flows.observer.observe(flow, { refresh: true });
  requireThat(!observed.remoteError, 'GitHub delivery metadata is unavailable. Retry evidence recovery.');
  const receipt = observedMergeReceipt(observed.pr);
  requireThat(receipt?.head === head, 'The linked PR has no confirmed merge for this candidate.');
  return receipt;
}

function protectedIssue({ service, active }, issue, flow) {
  return [
    issue.closed,
    issue.state === 'needs-approval',
    issue.readOnly,
    flow.closing,
    flow.discarded,
    flow.bossBatch,
    service.reviewMode === 'preview',
    service.storeStatus?.unavailable,
    active.has(issue.id),
    readSnapshot(service.root)?.claims?.some((claim) => claim.issueId === issue.id),
  ].some(Boolean);
}

function finalBranch(branch) {
  return branch && !branch.startsWith(batchBranchPrefix);
}

function targetBranch(flow) {
  return flow.bossContribution ? (flow.resolvedBranch ?? flow.target.branch) : deliveryTarget(flow).branch;
}

function candidateHead(flow, published = {}, saved) {
  return [flow.sourceCheckpoint?.head, currentResult(flow, 'work')?.head, published.head, saved?.head].find(Boolean);
}

function context(flows, flow, cache, config) {
  const { root, projectStores } = flows.service;
  const saved = mergedDelivery(flow);
  const published = currentResult(flow, 'publish');
  const workspace = flowWorkspace(flows.service, flow);
  const head = candidateHead(flow, published, saved);
  const pr = [flowPullRequestNumber(flow, workspace), published?.pr, saved?.pr].find(Number.isSafeInteger);
  const branch = targetBranch(flow);
  return {
    root,
    store: projectStores?.coordination,
    config,
    repository: config.repository.toLowerCase(),
    flows,
    flow,
    cache,
    saved,
    published,
    head,
    pr,
    branch,
  };
}

export async function reconcileDelivery(flows, issue, flow, cache = new Map(), { remote = false } = {}) {
  if ([protectedIssue(flows, issue, flow), [!remote, mergedDelivery(flow)].every(Boolean)].some(Boolean)) return flow;
  const config = once(cache, 'deliveryConfig', () => bossDeliveryConfig(flows.service.root));
  if (!config) return flow;
  requireThat(issue.id === flow.issueId, 'The saved delivery belongs to another issue.');
  const ctx = context(flows, flow, cache, config);
  if (!finalBranch(ctx.branch)) return flow;
  return reconcileCandidate(ctx, remote, issue);
}

async function reconcileCandidate(ctx, remote, issue) {
  const { flow } = ctx;
  const merged = await discover(ctx, remote);
  if ([ctx.saved, !merged].some(Boolean)) return flow;
  return retainDelivery(ctx, issue, merged);
}
function retainDelivery(ctx, issue, merged) {
  const { flows, flow } = ctx;
  validateLink(ctx, merged);
  const selected = flows.selected(issue.id);
  const current = flows.read(selected);
  requireThat(
    current.revision === flow.revision && !protectedIssue(flows, selected, current),
    'The issue changed during delivery recovery. Review again.'
  );
  return flows.store.save({ ...current, merged }, current.revision);
}
