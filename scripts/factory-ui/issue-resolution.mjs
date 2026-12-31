import { batchBranchPrefix } from './boss-batches.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { matchesBossBatch, mergedDelivery } from './merged-issue.mjs';

export const resolutionRequired =
  'Close as Fixed requires Resolved. Confirm delivery to the issue’s target branch first.';

export function resolvedDelivery(flow, contribution) {
  const delivery = deliveredMerge(flow, mergedDelivery(flow) ?? {}, contribution);
  return deliveryOnTarget(delivery, resolutionTarget(flow));
}

export function resolvedStrategyDelivery(work) {
  return deliveryOnTarget(strategyDelivery(work), work.config?.target);
}

function deliveryOnTarget(delivery = {}, branch) {
  if (branch && delivery.branch === branch && delivery.revision) return delivery;
}

function strategyDelivery(work) {
  const recovery = work.deliveryRecovery ?? acceptedExternalDelivery(work.externalDelivery);
  if (recovery) return { branch: recovery.target, revision: recovery.mergeCommit, mergedAt: recovery.mergedAt };
  return work.merge;
}

function acceptedExternalDelivery(delivery) {
  if (delivery?.status === 'verified-awaiting-acceptance') return delivery;
}

function resolutionTarget(flow) {
  const branch = flow.bossContribution ? bossContributionTarget(flow) : deliveryTarget(flow).branch;
  if (!branch?.startsWith(batchBranchPrefix)) return branch;
}

function bossContributionTarget(flow) {
  return flow.resolvedBranch ?? flow.target.branch;
}

function deliveredMerge(flow, merge, contribution) {
  if (merge.batch || flow.bossContribution) return deliveredContribution(merge.batch, contribution);
  return targetScopedMerge(flow, merge);
}

function targetScopedMerge(flow, merge) {
  const delivery = flow.bossBatch ? merge.batchDelivery : merge;
  const branch = merge.branch ?? confirmedDestination(flow.destination, merge) ?? sharedBranch(flow, merge);
  return withDeliveryBranch(delivery, branch);
}

function withDeliveryBranch(delivery, branch) {
  if (delivery && !delivery.branch && branch) return { ...delivery, branch };
  return delivery;
}

function confirmedDestination(destination = {}, merge) {
  if (merge.mergeOrigin === 'factory-confirmed' && destination.pr === merge.pr) return destination.branch;
}

function deliveredContribution(batch, contribution = {}) {
  if (contribution.status === 'Delivered' && matchesBossBatch(batch, contribution)) return contribution.delivery;
}

function sharedBranch({ issueId, destination = {} }, merge) {
  const { members = [], selected = [], branch } = merge.sharedDelivery ?? {};
  if (
    [
      branch,
      destination.pr === merge.pr,
      destination.branch === branch,
      members.includes(issueId),
      selected.some((row) => row.issue === issueId),
      matchesDeliveredMerge(merge),
    ].every(Boolean)
  )
    return branch;
}

export function matchesDeliveredMerge({ delivered = {}, revision, tree, head, target }) {
  const { parents = [] } = delivered;
  return [
    revision,
    tree,
    target,
    head,
    delivered.commit === revision,
    delivered.tree === tree,
    parents.length === 2,
    parents[0] === target,
    parents[1] === head,
  ].every(Boolean);
}
