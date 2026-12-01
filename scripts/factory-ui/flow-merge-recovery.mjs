import { retireRecoveredPending } from './flow-store.mjs';
import { observedMergeReceipt } from './merged-issue.mjs';
import { sameOwner } from './stores/coordination.mjs';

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
  if (attempt.status === 'completed' && exactMerge(attempt.result, flow.destination)) return attempt;
  const receipt = observedMergeReceipt(environment.pr);
  if (canRecoverFromGitHub(flow, attempt, environment, receipt))
    return {
      ...attempt,
      status: 'completed',
      summary: 'GitHub confirms the linked PR was already merged.',
      result: { ...receipt, mergeOrigin: 'observed-merged' },
    };
}

function canRecoverFromGitHub(flow, attempt, environment, receipt) {
  return [
    ['uncertain', 'running', 'stopping'].includes(attempt.status),
    !environment.remoteError,
    exactMerge(receipt, flow.destination),
    receipt?.branch === flow.destination?.branch,
    observedHeadMatches(attempt.result, receipt),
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
  const flow = await stores.finishAttempt(owner, { result, operationId });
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
  return finishMergeConfirmation(flows, owner, outcome);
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
