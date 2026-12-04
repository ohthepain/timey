import { retireRecoveredPending } from './flow-store.mjs';
import { observedMergeReceipt } from './merged-issue.mjs';
import { sameOwner } from './stores/coordination.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget, mergeAttemptPullRequest } from './flow-block-data.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { retainObservedBatchDelivery } from './flow-merge-identity.mjs';
import { flowWorkspace } from './flow-observer.mjs';

function ownedMerge(flow, owner) {
  return flow.blocks
    .filter(({ kind }) => kind === 'merge')
    .map(({ attempts }) => attempts.at(-1))
    .find((attempt) => attempt?.id === owner.attemptId);
}

function exactMerge(result, destination) {
  if (!result || !destination) return false;
  return [
    result.revision,
    result.head,
    Number.isSafeInteger(destination.pr),
    result.pr === destination.pr,
    result.url === destination.url,
  ].every(Boolean);
}

function recoveredOutcome(flow, attempt, environment) {
  const destination = linkedMergeDestination(flow);
  if (attempt.status === 'completed' && exactMerge(attempt.result, destination)) return attempt;
  const receipt = observedMergeReceipt(environment.pr);
  if (canRecoverFromGitHub(destination, attempt, environment, receipt))
    return {
      ...attempt,
      status: 'completed',
      summary: 'GitHub confirms the linked PR was already merged.',
      result: { ...receipt, mergeOrigin: 'observed-merged' },
    };
}

function linkedMergeDestination(flow) {
  if (flow.destination?.pr) return flow.destination;
  const pr = mergeAttemptPullRequest(flow);
  if (pr) return { pr: pr.number, url: pr.url, branch: deliveryTarget(flow).branch };
}

function canRecoverFromGitHub(destination, attempt, environment, receipt) {
  return [
    ['uncertain', 'running', 'stopping'].includes(attempt.status),
    !environment.remoteError,
    exactMerge(receipt, destination),
    receipt?.branch === destination?.branch,
    observedHeadMatches(attempt.result, receipt),
  ].every(Boolean);
}

export async function confirmedBossBatchMerge(flows, flow, receipt) {
  const context = await bossBatchObservationContext(flows, flow);
  if (!context || !receipt.revision) return;
  const { root, branch, target, provider, boss, batch } = context;
  const pr = await lookupFlowPR(provider, branch, receipt.pr, { metadataOnly: true });
  if (!matchesConfirmedBatchPR(pr, receipt, target)) return;
  flows.service.ownServer();
  const batchDelivery = await retainObservedBatchDelivery(boss, batch, provider, { checkout: root }, receipt);
  return {
    ...receipt,
    target: batchDelivery.target,
    batchDelivery,
    bossContributions: flow.bossContributions,
    mergeOrigin: 'observed-merged',
  };
}

async function bossBatchObservationContext(flows, flow) {
  const { projectStores: stores, root } = flows.service;
  const workspace = flowWorkspace(flows.service, flow);
  if (![stores, workspace?.branch].every(Boolean)) return;
  const { branch } = workspace;
  const provider = flows.deliveryProvider(flow, { ...workspace, checkout: root });
  const { branch: target } = deliveryTarget(flow);
  const boss = new BossDelivery(stores.coordination, provider.config.repository, target);
  const batch = await boss.batch(flow.issueId);
  if (matchesSavedBatch(batch, flow.bossBatch, branch)) return { root, branch, target, provider, boss, batch };
}

function matchesSavedBatch(batch = {}, id, branch) {
  return [batch.sealedAt, batch.id === id, batch.branch === branch].every(Boolean);
}

function matchesConfirmedBatchPR(pr, receipt, target) {
  return [
    pr?.merged_at,
    pr?.base.ref === target,
    pr?.html_url === receipt.url,
    pr?.merge_commit_sha === receipt.revision,
    pr?.head.sha === receipt.head,
  ].every(Boolean);
}

function observedHeadMatches(result, receipt) {
  if (!result?.head) return true;
  return result.head === receipt?.head;
}

function sameMerge(a, b) {
  return ['pr', 'head', 'revision', 'url'].every((key) => a?.[key] && a[key] === b?.[key]);
}

export async function finishSavedMerge(flows, owner, outcome, error) {
  const stores = flows.service.projectStores;
  const { flow } = await stores.readIssue(owner.issueId);
  const saved = ownedMerge(flow, owner);
  if (!confirmsSameMerge(saved, outcome)) throw error;
  return finishMergeConfirmation(flows, owner, outcome);
}

function confirmsSameMerge(saved, outcome) {
  if (saved?.status !== 'completed') return false;
  return outcome.status === 'completed' && sameMerge(saved.result, outcome.result);
}

async function finishMergeConfirmation(flows, owner, outcome) {
  const stores = flows.service.projectStores;
  const operationId = 'finish-' + owner.attemptId;
  const pending = await stores.coordination.get('operations/' + operationId);
  const result = persistedOutcome(pending, owner, outcome);
  if (pending?.value.status !== 'confirmed')
    for (const command of await stores.commands(owner)) await stores.acknowledgeStop(owner, command.id);
  const flow = await flows.commitAttemptOutcome(owner, result, operationId);
  retireRecoveredPending(flows.store, owner, { reason: 'Confirmed the existing GitHub merge.', operationId });
  await stores.refresh({ issueIds: [owner.issueId] });
  return flow;
}

function persistedOutcome(pending, owner, outcome) {
  if (!pending) return outcome;
  const { owner: savedOwner, result } = pending.value.input;
  if (sameOwner(savedOwner, owner) && sameMerge(outcome.result, result.result)) return result;
  return outcome;
}

export async function recoverDisconnectedMerge(flows, observed, ownership, environment) {
  const { projectStores: stores, storeStatus } = flows.service;
  if (!canRecoverLocally(flows, observed, ownership, stores, storeStatus)) return;
  const { issueId } = observed;
  const claim = await stores.coordination.get('claims/' + issueId);
  if (!sameOwner(claim?.value, ownership)) return;
  return recoverOwnedMerge(flows, claim.value, environment);
}

async function recoverOwnedMerge(flows, owner, environment) {
  const { issueId } = owner;
  const { flow } = await flows.service.projectStores.readIssue(issueId);
  const outcome = await recoverOutcome(flows, flow, owner, environment);
  if (!outcome || flows.active.has(issueId)) return;
  flows.service.ownServer();
  return finishRecoveredOutcome(flows, flow, owner, outcome);
}

async function finishRecoveredOutcome(flows, flow, owner, outcome) {
  const result = await recoverBatchResult(flows, flow, outcome.result);
  if (result && !flows.active.has(owner.issueId)) return finishMergeConfirmation(flows, owner, { ...outcome, result });
}

function recoverBatchResult(flows, flow, result) {
  if (!flow.bossBatch || result.batchDelivery) return result;
  return confirmedBossBatchMerge(flows, flow, result);
}

async function recoverOutcome(flows, flow, owner, environment) {
  const attempt = ownedMerge(flow, owner);
  if (!attempt) return;
  const outcome = recoveredOutcome(flow, attempt, environment);
  if (outcome || !shouldRefresh(environment)) return outcome;
  const fresh = await flows.observer.observe(flow, { refresh: true });
  return recoveredOutcome(flow, attempt, fresh);
}

function shouldRefresh(environment) {
  if (environment.remotePending) return false;
  const checkedAt = Date.parse(environment.remoteAttemptedAt) || 0;
  return Date.now() - checkedAt > 15000;
}

function canRecoverLocally(flows, observed, owner, stores, status) {
  if (!owner) return false;
  return [
    !status?.unavailable,
    owner.runnerId === stores?.runnerId,
    !flows.active.has(owner.issueId),
    ownedMerge(observed, owner),
  ].every(Boolean);
}
