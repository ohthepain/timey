import { retireRecoveredPending } from './flow-store.mjs';
import { observedMergeReceipt } from './merged-issue.mjs';
import { assertStoreState, sameOwner } from './stores/coordination.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { batchFinalBranch } from './boss-batches.mjs';
import { deliveryTarget, mergeAttemptPullRequest } from './flow-block-data.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { retainObservedBatchDelivery } from './flow-merge-identity.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { retainRecoveredMergeEvidence } from './flow-recovered-evidence.mjs';

const recovering = new Map();

export async function savedAttemptFinish(stores, attemptId) {
  if (!stores || !attemptId) return;
  return (await stores.coordination.get('operations/' + encodeURIComponent('finish-' + attemptId)))?.value;
}

export async function readAttemptFinish(stores, owner) {
  const receipt = await savedAttemptFinish(stores, owner.attemptId);
  if (!receipt) return;
  assertStoreState(
    matchesAttemptFinish(receipt, owner),
    'STORE_OPERATION_MISMATCH',
    'The saved finish receipt does not match the exact terminal attempt.'
  );
  return receipt;
}

function matchesAttemptFinish({ id, kind, status, input }, owner) {
  const { owner: saved, result = {} } = input ?? {};
  return [
    id === 'finish-' + owner.attemptId,
    kind === 'finish-attempt',
    ['pending', 'confirmed'].includes(status),
    saved?.issueId === owner.issueId,
    sameOwner(saved, owner),
    ['completed', 'blocked', 'failed', 'stopped'].includes(result.status),
    [undefined, owner.attemptId].includes(result.id),
  ].every(Boolean);
}

export async function confirmAttemptFinish(stores, store, owner, receipt) {
  const { id: operationId, input } = receipt;
  const flow = await stores.finishAttempt(input.owner, {
    operationId,
    result: input.result,
    mergeTimingTail: input.mergeTimingTail,
    route: input.route,
  });
  if (store) retireRecoveredPending(store, owner, { operationId });
  await stores.refresh({ issueIds: [owner.issueId] });
  return flow;
}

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
  const pr = mergeAttemptPullRequest(flow);
  if ([flow.destination?.pr, !matchesWorkspacePR(flow, pr)].every(Boolean)) return flow.destination;
  if (pr) return { pr: pr.number, url: pr.url, branch: deliveryTarget(flow).branch };
}

function matchesWorkspacePR(flow, pr) {
  return [pr?.sourceBranch, pr?.sourceBranch === flow.workspace?.branch].every(Boolean);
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
  const { workspace, target, provider, boss, batch } = context;
  const pr = await lookupFlowPR(provider, workspace.branch, receipt.pr, { metadataOnly: true });
  if (!matchesConfirmedBatchPR(pr, receipt, target)) return;
  flows.service.ownServer();
  const batchDelivery = await retainObservedBatchDelivery(boss, batch, provider, workspace, receipt);
  return {
    ...receipt,
    target: batchDelivery.target,
    batchDelivery,
    bossContributions: recoveryContributions(flow, batch),
    mergeOrigin: 'observed-merged',
  };
}

function recoveryContributions(flow, { included = {} }) {
  return flow.bossContributions ?? Object.entries(included).map(([id, entry]) => ({ id, ...entry }));
}

async function bossBatchObservationContext(flows, flow) {
  const { projectStores: stores, root } = flows.service;
  const workspace = flowWorkspace(flows.service, flow);
  if (![stores, workspace?.branch].every(Boolean)) return;
  const local = { ...workspace, checkout: root };
  const provider = flows.deliveryProvider(flow, local);
  const { branch: target } = deliveryTarget(flow);
  const boss = new BossDelivery(stores.coordination, provider.config.repository, target);
  const batch = await boss.batch(flow.issueId);
  if (matchesSavedBatch(batch, flow.bossBatch, workspace.branch))
    return { workspace: local, target, provider, boss, batch };
}

function matchesSavedBatch(batch = {}, id, branch) {
  return [batch.sealedAt, batch.id === id, [batch.branch, batchFinalBranch(id)].includes(branch)].every(Boolean);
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
  const receipt = await readAttemptFinish(stores, owner);
  await acknowledgeRecoveryStop(stores, owner, receipt);
  const flow = receipt
    ? await confirmAttemptFinish(stores, null, owner, receipt)
    : await flows.commitAttemptOutcome(owner, outcome, operationId);
  retireRecoveredPending(flows.store, owner, { reason: 'Confirmed the existing GitHub merge.', operationId });
  await stores.refresh({ issueIds: [owner.issueId] });
  return flow;
}

async function acknowledgeRecoveryStop(stores, owner, receipt) {
  if (receipt?.status === 'confirmed') return;
  for (const command of await stores.commands(owner)) await stores.acknowledgeStop(owner, command.id);
}

export async function recoverDisconnectedMerge(flows, observed, ownership, environment) {
  const { projectStores: stores, storeStatus } = flows.service;
  if (!canInspectMerge(flows, observed, ownership, stores, storeStatus)) return;
  const { issueId } = observed;
  const claim = await stores.coordination.get('claims/' + issueId);
  if (!sameOwner(claim?.value, ownership)) return;
  return recoverOnce(flows, claim.value, environment);
}

function recoverOnce(flows, owner, environment) {
  const { token } = owner;
  const pending = recovering.get(token);
  if (pending) return pending;
  const recovery = recoverOwnedMerge(flows, owner, environment).finally(() => recovering.delete(token));
  recovering.set(token, recovery);
  return recovery;
}

async function recoverOwnedMerge(flows, owner, environment) {
  const { projectStores: stores } = flows.service;
  const receipt = await readAttemptFinish(stores, owner);
  if (receipt) return recoverSavedFinish(flows, stores, owner, receipt);
  if (owner.runnerId === stores.runnerId) return recoverObservedMerge(flows, owner, environment);
}

async function recoverSavedFinish(flows, stores, owner, receipt) {
  if ((await stores.commands(owner)).length || flows.active.has(owner.issueId)) return;
  flows.service.ownServer();
  return confirmAttemptFinish(stores, flows.store, owner, receipt);
}

async function recoverObservedMerge(flows, owner, environment) {
  const { issueId } = owner;
  const { flow } = await flows.service.projectStores.readIssue(issueId);
  const outcome = await recoverOutcome(flows, flow, owner, environment);
  if (!outcome || flows.active.has(issueId)) return;
  flows.service.ownServer();
  return finishRecoveredOutcome(flows, flow, owner, outcome);
}

async function finishRecoveredOutcome(flows, flow, owner, outcome) {
  const result = await recoverBatchResult(flows, flow, outcome.result);
  if (!result || flows.active.has(owner.issueId)) return;
  const saved = await retainRecoveredMergeEvidence(flows, flows.service.projectStores, flow, owner, {
    ...outcome,
    result,
  });
  if (!flows.active.has(owner.issueId)) return finishMergeConfirmation(flows, owner, saved);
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

function canInspectMerge(flows, observed, owner, stores, status) {
  if (!owner) return false;
  return [!status?.unavailable, stores, !flows.active.has(owner.issueId), ownedMerge(observed, owner)].every(Boolean);
}
