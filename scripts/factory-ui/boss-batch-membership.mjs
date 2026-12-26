import {
  assignToBatch,
  batchForIssue,
  bossBatchTarget,
  canEditBatchMembership,
  clearPendingBatchAssignment,
  contributionOrigin,
  directMaster,
  manualBatchForIssue,
  pendingBatchIssueIds,
  removedBossContribution,
  usesBossBatches,
  waitingForBatchCarryover,
} from './boss-batches.mjs';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { flowOwnsIssue } from './flow-ownership.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { assertStoreState, validIdentity } from './stores/coordination.mjs';

const carryoverIssueIds = (batch) => (batch.carryoverDrain ? batch.killed.carriedIssueIds : []);
const bossRunKey = 'boss/run';
const queueMembership = (target, issue) => target.queue.find((entry) => entry.issue === issue);
const claimKey = (issue) => 'claims/' + issue;
const flowKey = (issue) => 'flows/' + issue;
const catalogKey = (issue) => 'catalog/' + issue;

function busyDeliveryQueue(target, issue) {
  const entry = queueMembership(target, issue);
  return entry && [entry.batchFinal, entry.state !== 'paused', target.writes[entry.attempt]].some(Boolean);
}

export function bossBatchMembershipView(target, batch, flow, issues, { claims, runRequests, bossBatches }) {
  if (!batch) return;
  const idle = (id) => idleIssue(target, claims, runRequests, id);
  const canEdit = editableBatch(batch, flow) && idle(batch.issue);
  const assignedIds = visiblePendingIds(batch);
  const ids = editableMemberIds(batch, canEdit, assignedIds);
  return {
    canAdd: [bossBatches !== false, canEdit, !batch.closing].every(Boolean),
    assignedIssues: assignedIds.map((id) => assignedIssue(issues, id)),
    removableIssueIds: ids.filter(idle),
    pendingCarryoverIssueIds: carryoverIssueIds(batch),
    successorCarryoverRemovals: successorCarryoverRemovals(target, batch, issues, idle),
  };
}

function successorCarryoverRemovals(target, batch, issues, idle) {
  if (!batch.killed?.successorIssueId) return {};
  return Object.fromEntries(
    [...successorBatches(target.batches, batch)]
      .filter((owner) => idle(owner.issue))
      .flatMap((owner) =>
        carryoverIssueIds(owner)
          .filter((id) => Object.hasOwn(batch.included, id) && idle(id))
          .map((id) => [id, assignedIssue(issues, owner.issue)])
      )
  );
}

function successorBatches(batches, batch) {
  const seen = new Set([batch]);
  let successor = nextSuccessor(batches, batch);
  while (successor && !seen.has(successor)) {
    seen.add(successor);
    successor = nextSuccessor(batches, successor);
  }
  seen.delete(batch);
  return seen;
}

const nextSuccessor = (batches, { killed }) => batches.find(({ issue }) => issue === killed?.successorIssueId);

const visiblePendingIds = (batch) => (canEditBatchMembership(batch) ? pendingBatchIssueIds(batch) : []);

function editableMemberIds(batch, canEdit, pending) {
  return canEdit ? [...Object.keys(batch.included), ...pending] : carryoverIssueIds(batch);
}

function assignedIssue(issues, id) {
  const { title = id, issueNumber } = issues.find((entry) => entry.id === id) ?? {};
  return { id, title, issueNumber };
}

function idleIssue(target, claims, runRequests, issue) {
  return ![claims.has(issue), runRequests.has(issue), busyDeliveryQueue(target, issue)].some(Boolean);
}

const editableBatch = (batch, flow = {}) =>
  canEditBatchMembership(batch) && ![flow.workspace, flow.destination?.pr].some(Boolean);

export function bossBatchAssignable(target, issue, flow, masterId) {
  return eligibleSourceIssue(issue, flow) && availableToAssign(target, issue.id, flow, masterId);
}

function eligibleSourceIssue(issue, flow) {
  const issueKind = [issue.closed, flow.bossBatch, flow.bossRepair, directMaster(issue, flow)];
  return !issueKind.some(Boolean) && deliveryTarget(flow).branch === bossBatchTarget;
}

function availableToAssign(target, issue, flow, masterId) {
  if (!target || !usesBossBatches(target)) return false;
  const assignments = [
    busyDeliveryQueue(target, issue),
    batchForIssue(target, issue),
    manualBatchForIssue(target, issue),
  ];
  return !assignments.some(Boolean) && transferableContribution(target, issue, flow, masterId);
}

function transferableContribution(target, issue, flow, masterId) {
  return ![masterId, mergedDelivery(flow)].some(Boolean) || Boolean(retainedContribution(target, issue));
}

function retainedContribution(target, issue) {
  const removed = removedBossContribution(target, issue);
  if (removed) return removed;
  const killed = waitingForBatchCarryover(target, issue);
  if (killed) return sourceContribution(killed, issue);
}

function sourceContribution(batch, issue) {
  const contribution = batch.included[issue];
  return { contribution, batchId: batch.id, ...contributionOrigin(batch, contribution) };
}

export async function changeBossBatchMembership(service, { action, batchIssueId, issueId, confirmed }) {
  validIdentity(batchIssueId, 'Boss batch issue');
  validIdentity(issueId);
  requireConfirmedMembershipEdit(action, confirmed);
  assertStoreState(
    action !== 'add' || service.flows?.bossBatches !== false,
    'BOSS_BATCH_DISABLED',
    'Boss batches are disabled for this project.'
  );
  const boss = membershipBoss(service);
  const edit = { action, batchIssueId, issueId };
  while (!(await saveMembership(service, boss, edit))) {}
  service.flowChanges?.notify('flow', batchIssueId);
  service.flowChanges?.notify('flow', issueId);
  return { batchIssueId, issueId };
}

function requireConfirmedMembershipEdit(action, confirmed) {
  assertStoreState(
    ['add', 'remove'].includes(action) && (action !== 'remove' || confirmed === true),
    'BOSS_BATCH_CONFIRMATION',
    'Confirm removal from the Boss batch before continuing.'
  );
}

function membershipBoss(service) {
  const config = bossDeliveryConfig(service.root);
  const store = service.projectStores?.coordination;
  assertStoreState(config && store, 'BOSS_BATCH_UNAVAILABLE', 'Boss coordination is unavailable.');
  service.ownServer();
  return new BossDelivery(store, config.repository, bossBatchTarget);
}

async function saveMembership(service, boss, { action, batchIssueId, issueId }) {
  const keys = [
    boss.key,
    claimKey(batchIssueId),
    claimKey(issueId),
    bossRunKey,
    flowKey(issueId),
    catalogKey(issueId),
    flowKey(batchIssueId),
  ];
  const records = await boss.store.getMany(keys);
  const [delivery, batchClaim, claim, run = {}, savedFlow = {}, , batchFlow = {}] = records.map(
    (record) => record ?? undefined
  );
  const { target, batch } = membershipTarget(delivery, batchIssueId);
  if (alreadyUpdated(action, batch, issueId)) return true;
  requireEditableMembership(batch, batchFlow.value, action, issueId);
  requireIdleMembershipIssues(service, target, run.value, [
    [batchIssueId, batchClaim],
    [issueId, claim],
  ]);
  if (action === 'add') addToBatch(service, target, batch, issueId, savedFlow.value);
  else removeFromBatch(target, batch, issueId);
  const expected = keys.slice(1).map((key, index) => ({ key, revision: records[index + 1]?.revision ?? null }));
  return boss.save(delivery.revision, target, expected);
}

function membershipTarget(delivery, batchIssueId) {
  const target = delivery?.value;
  const batch = target?.batches?.find(({ issue }) => issue === batchIssueId);
  assertStoreState(batch && usesBossBatches(target), 'BOSS_BATCH_UNAVAILABLE', 'Choose a saved Boss batch.');
  return { target, batch };
}

function requireEditableMembership(batch, flow, action, issueId) {
  assertStoreState(
    canChangeMembership(batch, flow, action, issueId),
    'BOSS_BATCH_SEALED',
    'This Boss batch has frozen its delivery membership.'
  );
}

function canChangeMembership(batch, flow, action, issueId) {
  if (action === 'add') return editableBatch(batch, flow) && !batch.closing;
  return editableBatch(batch, flow) || carryoverIssueIds(batch).includes(issueId);
}

function requireIdleMembershipIssues(service, target, { entries = [] } = {}, issues) {
  assertStoreState(
    issues.every(([id, claim]) => !busyMembershipIssue(service, target, entries, id, claim)),
    'BOSS_BATCH_BUSY',
    'Wait for the active issue or Boss batch operation to finish before changing membership.'
  );
}

function busyMembershipIssue(service, target, entries, id, claim) {
  return [
    claim,
    flowOwnsIssue(service, id),
    busyDeliveryQueue(target, id),
    entries.some(({ issueId }) => issueId === id),
  ].some(Boolean);
}

function alreadyUpdated(action, batch, issueId) {
  if (action === 'add') return explicitMembership(batch, issueId);
  if (batch.killed) return !batch.killed.carriedIssueIds.includes(issueId);
  return ![Object.hasOwn(batch.included, issueId), pendingBatchIssueIds(batch).includes(issueId)].some(Boolean);
}

function explicitMembership(batch, issueId) {
  return Object.hasOwn(batch.included, issueId) || batch.manualAssignments?.includes(issueId);
}

function addToBatch(service, target, batch, id, savedFlow) {
  const issue = service.flows.selected(id);
  const flow = savedFlow ?? service.flows.read(issue);
  assertStoreState(
    bossBatchAssignable(target, issue, flow, service.flows.groups.masterId(id)),
    'BOSS_BATCH_INELIGIBLE',
    'Choose an idle open issue on the Boss delivery target. Remove it from its current batch first.'
  );
  clearExclusion(batch, id);
  const retained = retainedContribution(target, id);
  if (!retained) {
    addBatchAssignment(target, batch, id);
    return;
  }
  importContribution(target, batch, id, retained);
}

function addBatchAssignment(target, batch, id) {
  (batch.manualAssignments ??= []).push(id);
  const entry = queueMembership(target, id);
  if (entry) assignToBatch(target, batch, entry);
}

function clearExclusion(batch, id) {
  if (batch.removedIssueIds) batch.removedIssueIds = batch.removedIssueIds.filter((issueId) => issueId !== id);
}

function importContribution(target, batch, id, { contribution, batchId, branch, issue }) {
  const old = waitingForBatchCarryover(target, id);
  if (old) removeCarryover(old, id);
  if (target.removedContributions) delete target.removedContributions[id];
  const provenance = { branch, issue };
  const entry = importEntry(batch, batchId, contribution, provenance);
  batch.included = { ...batch.included, [id]: entry };
}

function importEntry(batch, sourceBatchId, contribution, { branch, issue }) {
  if (sourceBatchId === batch.id) return contribution;
  batch.membershipEdited = true;
  return { ...contribution, importedFrom: branch, importedIssue: issue };
}

function removeFromBatch(target, batch, id) {
  if (Object.hasOwn(batch.included, id)) retainExcludedContribution(target, batch, id);
  if (!batch.killed) removeBatchAssignment(target, batch, id);
}

function removeBatchAssignment(target, batch, id) {
  clearPendingBatchAssignment(batch, id);
  clearWorkReservation(batch, id);
  (batch.removedIssueIds ??= []).push(id);
  const entry = queueMembership(target, id);
  if (entry?.batch === batch.id) delete entry.batch;
}

function clearWorkReservation({ workReservations }, id) {
  if (workReservations) delete workReservations[id];
}

function retainExcludedContribution(target, batch, id) {
  target.removedContributions = { ...target.removedContributions, [id]: sourceContribution(batch, id) };
  if (batch.killed) removeCarryover(batch, id);
  else {
    delete batch.included[id];
    batch.membershipEdited = true;
  }
}

function removeCarryover(batch, id) {
  batch.killed.carriedIssueIds = batch.killed.carriedIssueIds.filter((issue) => issue !== id);
  if (!batch.killed.carriedIssueIds.length) delete batch.carryoverDrain;
}
