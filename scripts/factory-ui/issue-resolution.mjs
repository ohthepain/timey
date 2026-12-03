import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { storeUnavailable } from './stores/availability.mjs';
import { batchBranchPrefix } from './boss-batches.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { mergedDelivery } from './merged-issue.mjs';

const activationKey = 'project/issue-resolution';
export const resolutionRequired =
  'Close as Fixed requires Resolved. Confirm delivery to the issue’s target branch first.';

export function localResolutionActivation(root, now) {
  const directory = join(root, '.issues', 'flows');
  const path = join(directory, 'resolution-activation.json');
  if (!existsSync(path)) {
    mkdirSync(directory, { recursive: true });
    publishActivation(path, { at: now });
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

function publishActivation(path, value) {
  const temporary = path + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(value));
  try {
    linkSync(temporary, path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    unlinkSync(temporary);
  }
}

export function resolutionActivation(service) {
  if (service.reviewMode === 'preview') return;
  service.localResolutionActivation ??= localResolutionActivation(service.root, new Date().toISOString());
  if (service.projectStores) return projectResolutionActivation(service);
  return service.localResolutionActivation;
}

function projectResolutionActivation(service) {
  if (service.storeStatus?.unavailable) return;
  return cachedSharedActivation(service, service.projectStores.coordination);
}

function cachedSharedActivation(service, coordination) {
  if (service.resolutionActivation?.coordination === coordination) return service.resolutionActivation.pending;
  const pending = sharedResolutionActivation(coordination, service.localResolutionActivation).catch((error) => {
    delete service.resolutionActivation;
    if (!storeUnavailable(error)) throw error;
  });
  service.resolutionActivation = { coordination, pending };
  return pending;
}

async function sharedResolutionActivation(coordination, activation) {
  const saved = await coordination.get(activationKey);
  if (saved) return saved.value;
  if (await createSharedActivation(coordination, activation)) return activation;
  return (await coordination.get(activationKey)).value;
}

async function createSharedActivation(coordination, value) {
  try {
    await coordination.commit(randomUUID(), [{ key: activationKey, revision: null }], [{ key: activationKey, value }]);
    return true;
  } catch (error) {
    if (error.code !== 'STORE_CONFLICT') throw error;
    return false;
  }
}

export function resolvedDelivery(flow, activation, contribution) {
  const delivery = targetDelivery(flow, mergedDelivery(flow), contribution);
  return confirmedAfter(delivery, activation.at);
}

export function resolvedStrategyDelivery(work, activation) {
  const delivery = strategyDelivery(work);
  if (work.config?.target === delivery?.branch) return confirmedAfter(delivery, activation.at);
}

function strategyDelivery(work) {
  const recovery = work.deliveryRecovery ?? acceptedExternalDelivery(work.externalDelivery);
  if (recovery) return { branch: recovery.target, revision: recovery.mergeCommit, mergedAt: recovery.mergedAt };
  return work.merge;
}

function acceptedExternalDelivery(delivery) {
  if (delivery?.status === 'verified-awaiting-acceptance') return delivery;
}

function confirmedAfter(delivery = {}, at) {
  if (delivery.revision && Date.parse(delivery.mergedAt) >= Date.parse(at)) return delivery;
}

function targetDelivery(flow, merge, contribution) {
  const branch = resolutionTarget(flow);
  const delivery = deliveredMerge(flow, merge, contribution);
  if (branch && delivery?.branch === branch) return delivery;
}

function resolutionTarget(flow) {
  const branch = flow.bossContribution ? bossContributionTarget(flow) : deliveryTarget(flow).branch;
  if (!branch?.startsWith(batchBranchPrefix)) return branch;
}

function bossContributionTarget(flow) {
  return flow.resolvedBranch ?? flow.target.branch;
}

function deliveredMerge(flow, merge = {}, contribution) {
  if (merge.batch || flow.bossContribution) return deliveredContribution(merge.batch, contribution);
  return flow.bossBatch ? merge.batchDelivery : merge;
}

function deliveredContribution(batch, { status, issue, delivery } = {}) {
  if (status !== 'Delivered') return;
  if (batch && batch.issue !== issue) return;
  return delivery;
}
