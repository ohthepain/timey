import { randomUUID } from 'node:crypto';
import { atMorningCutoff } from './boss-handoff.mjs';

export const batchBranchPrefix = 'boss/batch/';
export const batchFinalBranch = (id) => 'boss/final/' + id;
export const batchIssueTitle = (id) => 'Boss batch · ' + id.slice(0, 8);
export const bossBatchTarget = 'number_2';
export const usesBossBatches = (target) =>
  target.branch === bossBatchTarget && (target.batching === true || Boolean(target.batches?.length));

export function directMaster(issue, flow) {
  return Boolean(issue.issue_group && !flow.bossContribution && !flow.reopen?.deferredBatch);
}

export function directDelivery(service, issue, flow) {
  if ([flow.bossContribution, flow.reopen?.deferredBatch, flow.bossBatch].some(Boolean)) return false;
  return [issue.issue_group, service.flows?.bossBatches === false].some(Boolean);
}

export function contributionEntry(entry) {
  return !entry.batchFinal && !entry.directMaster;
}

export function batchForIssue(target, issue) {
  return target.batches?.find((batch) => !batch.killed && Object.hasOwn(batch.included, issue));
}

export function deferredContribution(target, issue) {
  if (batchForIssue(target, issue)) return;
  const batch = target.batches?.findLast((entry) => Object.hasOwn(entry.deferrals ?? {}, issue));
  if (batch) return { ...batch.deferrals[issue], batch };
}

export function removedBossContribution(target = {}, issue) {
  if (Object.hasOwn(target.removedContributions ?? {}, issue)) return target.removedContributions[issue];
}

export function contributionOrigin({ issue, branch, carriedFrom }, { importedFrom, importedIssue } = {}) {
  const origin = carriedFrom ?? { issue, branch };
  return { issue: importedIssue ?? origin.issue, branch: importedFrom ?? origin.branch };
}

function batchRoute(target, issue) {
  return (
    target.batching === true ||
    target.batches?.some((batch) =>
      [
        batch.workReservations?.[issue],
        batch.manualAssignments?.includes(issue),
        batch.included[issue],
        batch.deferrals?.[issue],
      ].some(Boolean)
    )
  );
}

export function assignBatch(target, entry, now) {
  if (!entry.batch && !batchRoute(target, entry.issue)) return;
  assignToBatch(target, destinationBatch(target, entry.issue, now), entry);
}

export function assignToBatch(target, batch, entry) {
  for (const previous of target.batches) {
    if (previous !== batch && priorWorkBatch(previous, entry.issue, entry.batch)) {
      rememberRollover(previous, entry);
    }
  }
  entry.batch = batch.id;
}

function destinationBatch(target, issue, now) {
  return existingContributionBatch(target, issue) ?? openBatch(target, now, issue);
}

export function existingContributionBatch(target, issue) {
  return batchForIssue(target, issue) ?? manualBatchForIssue(target, issue) ?? acceptingBatch(target, issue);
}

function priorWorkBatch(batch, issue, assigned) {
  return (
    batch.id === assigned ||
    Object.hasOwn(batch.workReservations ?? {}, issue) ||
    batch.removedIssueIds?.includes(issue)
  );
}

function rememberRollover(previous, entry) {
  if (!previous.sealedAt) previous.rolledOver = includeOnce(previous.rolledOver, entry.issue);
  entry.previousBranches = includeOnce(entry.previousBranches ?? [], previous.branch);
}

const includeOnce = (values, value) => (values.includes(value) ? values : [...values, value]);

function openBatch(target, now, issue) {
  const current = acceptingBatch(target, issue);
  if (current) return current;
  const batches = (target.batches ??= []);
  const batch = newBatch(now);
  batches.push(batch);
  return batch;
}

function acceptingBatch(target, issue) {
  const current = target.batches?.at(-1);
  if (acceptsAssignments(current) && !current.removedIssueIds?.includes(issue)) return current;
}

function newBatch(now) {
  const id = randomUUID();
  return {
    id,
    branch: batchBranchPrefix + id,
    issue: now.replace(/[-:.Z]/g, '') + '-' + id.replaceAll('-', '').slice(0, 16),
    openedAt: now,
    base: null,
    included: {},
    rolledOver: [],
    repairs: [],
  };
}

export function reserveBatchWork(target, issueId, generation, now) {
  if (![usesBossBatches(target), batchRoute(target, issueId)].every(Boolean)) return null;
  noteBatchCutoff(target, now);
  const batch = manualBatchForIssue(target, issueId) ?? openBatch(target, now, issueId);
  (batch.workReservations ??= {})[issueId] = generation;
  return { id: batch.id, branch: batch.branch, base: batch.base };
}

export function sealBatch(target, batch, now) {
  if (batch.sealedAt) return;
  rollOverPendingContributions(target, batch);
  batch.sealedAt = now;
  batch.reason = batch.closing ?? 'drain';
  batch.sealedMembers = Object.keys(batch.included);
}

function rollOverPendingContributions(target, batch) {
  const pending = pendingContributions(target, batch);
  const paused = pausedContributions(target, pending);
  const rollover = batch.closing ? pending : paused;
  batch.rolledOver = [...new Set([...(batch.rolledOver ?? []), ...rollover.map(({ issue }) => issue)])];
  for (const { issue } of paused) clearPendingBatchAssignment(batch, issue);
}

export function sealedBatchMembership(batch) {
  return Object.fromEntries(
    batch.sealedMembers.map((id) => [id, batch.included[id] ?? batch.deferrals[id].contribution])
  );
}

export function noteBatchCutoff(target, now) {
  if (!unrecordedCutoff(target, now)) return;
  target.batchCutoff = target.handoff.id;
  const batch = target.batches?.at(-1);
  if (acceptsAssignments(batch)) batch.closing = 'cutoff';
}

function unrecordedCutoff(target, now) {
  return atMorningCutoff(target, now) && target.handoff.id !== target.batchCutoff;
}

function acceptsAssignments(batch) {
  return canEditBatchMembership(batch) && !batch.closing;
}

export const canEditBatchMembership = (batch) =>
  Boolean(batch) && [batch.sealedAt, batch.closed, batch.killed, batch.delivery].every((state) => !state);

export function manualBatchForIssue(target, issue) {
  return target.batches?.find(
    (batch) => !batch.killed && !batch.closed && !batch.sealedAt && batch.manualAssignments?.includes(issue)
  );
}

export function pendingBatchIssueIds(batch) {
  return [...new Set([...(batch.manualAssignments ?? []), ...Object.keys(batch.workReservations ?? {})])].filter(
    (id) => !Object.hasOwn(batch.included, id)
  );
}

function pendingContributions(target, batch) {
  return target.queue.filter((entry) => awaitsContribution(target, batch, entry));
}

function pausedContributions(target, entries) {
  return entries.filter(({ state, attempt }) => state === 'paused' && !Object.hasOwn(target.writes, attempt));
}

function awaitsContribution(target, batch, entry) {
  const { issue, state, batch: assigned } = entry;
  return [
    contributionEntry(entry),
    !Object.hasOwn(batch.included, issue),
    belongsToBatch(target, batch, issue, assigned),
    !(state === 'paused' && deferredContribution(target, issue)),
  ].every(Boolean);
}

function belongsToBatch(target, batch, issue, assigned) {
  const selected = assigned ?? manualBatchForIssue(target, issue)?.id;
  if (selected) return selected === batch.id;
  return defaultBatchMembership(target, batch, issue);
}

function defaultBatchMembership(target, batch, issue) {
  if (batch.removedIssueIds?.includes(issue)) return false;
  return batch === target.batches.at(-1) || Object.hasOwn(batch.workReservations ?? {}, issue);
}

function pendingRun(target, batch, { issueId, batchTarget, state }) {
  return [
    batchTarget === target.branch,
    ['queued', 'granted', 'handoff'].includes(state),
    !Object.hasOwn(batch.included, issueId),
    runBatch(target, issueId) === batch,
  ].every(Boolean);
}

function runBatch(target, issue) {
  return (
    batchForIssue(target, issue) ??
    manualBatchForIssue(target, issue) ??
    target.batches.findLast(
      (batch) => acceptsAssignments(batch) && Object.hasOwn(batch.workReservations ?? {}, issue)
    ) ??
    acceptingBatch(target, issue)
  );
}

export function readyForFinalMerge(target, batch, runs = []) {
  return [
    !batch.closed,
    !batch.killed,
    !batch.delivery,
    Object.keys(batch.included).length,
    [batch.sealedAt, batch.closing, batchDrained(target, batch, runs)].some(Boolean),
  ].every(Boolean);
}

function batchDrained(target, batch, runs) {
  if (runs === null) return false;
  const pending = pendingContributions(target, batch);
  return (
    pending.length === pausedContributions(target, pending).length &&
    !runs.some((entry) => pendingRun(target, batch, entry))
  );
}

export function killBatchMembership(target, batch, at) {
  sealBatch(target, batch, at);
  const carriedIssueIds = Object.keys(batch.included);
  batch.killed = { at, successorIssueId: null, carriedIssueIds };
  if (carriedIssueIds.length) batch.carryoverDrain = 'waiting';
  return batch.killed;
}

export function waitingForBatchCarryover(target, issue) {
  return target.batches?.find((batch) => batch.carryoverDrain && batch.killed.carriedIssueIds.includes(issue));
}

export function armBatchCarryovers(batches) {
  for (const batch of batches) if (batch.carryoverDrain === 'waiting') batch.carryoverDrain = 'armed';
}

export function carryDrainedBatches(target, at) {
  const ready = target.batches?.filter(({ carryoverDrain }) => carryoverDrain === 'armed') ?? [];
  for (const batch of ready) {
    batch.killed.successorIssueId = carryBatchContributions(target, batch, at).issue;
    delete batch.carryoverDrain;
  }
}

function carryBatchContributions(target, batch, at) {
  const included = Object.fromEntries(batch.killed.carriedIssueIds.map((id) => [id, batch.included[id]]));
  const successor = {
    ...newBatch(at),
    closing: 'carryover',
    base: batch.tip,
    tip: batch.tip,
    included,
    membershipEdited: batch.membershipEdited || Object.keys(included).length !== Object.keys(batch.included).length,
    repairs: batch.repairs.filter((issueId) => Object.hasOwn(included, issueId)),
    carriedFrom: batch.carriedFrom ?? { issue: batch.issue, branch: batch.branch },
  };
  target.batches.splice(target.batches.indexOf(batch) + 1, 0, successor);
  return successor;
}

export function recordBatchLanding(target, attempt, result) {
  const entry = target.queue.find((item) => item.attempt === attempt);
  const batch = assignedBatch(target, entry);
  if ([result?.revision, batch, !batch?.sealedAt].every(Boolean)) addContribution(batch, entry.issue, attempt, result);
}

function addContribution(batch, issue, attemptId, result) {
  if (!Object.hasOwn(batch.included, issue)) {
    batch.included[issue] = contributionRecord(attemptId, result);
    batch.tip = result.revision;
  }
  clearPendingBatchAssignment(batch, issue);
  if (result.repaired && !batch.repairs.includes(issue)) batch.repairs.push(issue);
}

export function clearPendingBatchAssignment(batch, issue) {
  if (batch.manualAssignments) batch.manualAssignments = batch.manualAssignments.filter((id) => id !== issue);
}

function contributionRecord(
  attemptId,
  { pr, revision, head, tree, rejoin, mergedAt, slotWait, deliveryReceipt, batch }
) {
  const { proof, projected } = batch ?? {};
  return {
    pr,
    revision,
    head,
    ...(tree && { tree }),
    attemptId,
    mergedAt,
    slotWait,
    receiptSha256: deliveryReceipt?.sha256,
    rejoin,
    proof,
    projected,
  };
}

export function assignedBatch(target, entry) {
  if (entry?.batch) return target.batches.find(({ id }) => id === entry.batch);
}

export function queueBatchMembership({ batches = [], queue }) {
  const byIssue = indexBatchIssues(batches.toSorted((a, b) => Number(Boolean(b.closed)) - Number(Boolean(a.closed))));
  const byId = new Map(batches.map((batch) => [batch.id, batch]));
  for (const entry of queue) {
    const batch = byId.get(entry.batchFinal ?? entry.batch);
    if (currentQueueAssignment(batch, byIssue.get(entry.issue))) byIssue.set(entry.issue, batch);
  }
  return byIssue;
}

function currentQueueAssignment(assignment, membership) {
  return assignment && (!assignment.closed || !membership || membership.closed);
}

export function withBatchQueues(targets, runEntries) {
  const runBatches = new Map();
  const views = targets.map((target) => withDeliveryQueues(target, runBatches));
  for (const entry of runEntries) runBatches.get(entry.issueId)?.runQueue.push(entry);
  return views;
}

function withDeliveryQueues(target, runBatches) {
  const batches = target.batches?.map((batch) => ({ ...batch, runQueue: [], deliveryQueue: [] }));
  if (!batches?.length) return target;
  const byIssue = indexBatchIssues(batches);
  addDeliveryEntries(batches, byIssue, target.queue);
  addRunAssignments(runBatches, byIssue);
  return { ...target, batches };
}

function indexBatchIssues(batches) {
  const byIssue = new Map();
  for (const batch of batches)
    for (const issue of [batch.issue, ...activeBatchIssues(batch)]) byIssue.set(issue, batch);
  return byIssue;
}

function activeBatchIssues(batch) {
  if (batch.killed) return [];
  return [...Object.keys(batch.included), ...pendingBatchIssueIds(batch)];
}

function addDeliveryEntries(batches, byIssue, entries) {
  const byId = new Map(batches.map((batch) => [batch.id, batch]));
  for (const entry of entries) {
    const assigned = byId.get(entry.batchFinal ?? entry.batch);
    if (assigned) byIssue.set(entry.issue, assigned);
    byIssue.get(entry.issue)?.deliveryQueue.push(entry);
  }
}

function addRunAssignments(runBatches, byIssue) {
  for (const [issue, batch] of byIssue) {
    if (!runBatches.has(issue) || runBatches.get(issue).openedAt <= batch.openedAt) runBatches.set(issue, batch);
  }
}
