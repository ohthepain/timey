import { randomUUID } from 'node:crypto';
import { atMorningCutoff } from './boss-handoff.mjs';

export const batchBranchPrefix = 'boss/batch/';
export const bossBatchTarget = 'number_2';
export const usesBossBatches = (target) => target.managed && target.branch === bossBatchTarget;

export function batchForIssue(target, issue) {
  return target.batches?.find((batch) => Object.hasOwn(batch.included, issue));
}

export function deferredContribution(target, issue) {
  if (batchForIssue(target, issue)) return;
  const batch = target.batches?.findLast((entry) => Object.hasOwn(entry.deferrals ?? {}, issue));
  if (batch) return { ...batch.deferrals[issue], batch };
}

export function assignBatch(target, entry, now) {
  const batch = batchForIssue(target, entry.issue) ?? openBatch(target, now);
  const previous = target.batches.find(({ id }) => id === entry.batch);
  if (previous && previous !== batch) rememberRollover(previous, entry);
  entry.batch = batch.id;
}

function rememberRollover(previous, entry) {
  if (!previous.rolledOver.includes(entry.issue)) previous.rolledOver.push(entry.issue);
  (entry.previousBranches ??= []).push(previous.branch);
}

function openBatch(target, now) {
  const batches = (target.batches ??= []);
  const current = batches.at(-1);
  if (current && !current.sealedAt) return current;
  const id = randomUUID();
  const batch = {
    id,
    branch: batchBranchPrefix + id,
    issue: now.replace(/[-:.Z]/g, '') + '-' + id.replaceAll('-', '').slice(0, 16),
    openedAt: now,
    base: previousBatchTip(batches),
    included: {},
    rolledOver: [],
    repairs: [],
  };
  batches.push(batch);
  return batch;
}

export function reserveBatchWork(target, issueId, generation, now) {
  if (!usesBossBatches(target)) return null;
  sealBatch(target, now);
  const batch = openBatch(target, now);
  (batch.workReservations ??= {})[issueId] = generation;
  return { id: batch.id, branch: batch.branch, base: batch.base };
}

function previousBatchTip(batches) {
  const previous = batches.findLast(({ tip, included }) => tip && Object.keys(included).length);
  if (previous && !previous.delivery) return previous.tip;
  return null;
}

export function sealBatch(target, now) {
  const batch = target.batches?.at(-1);
  noteCutoff(target, batch, now);
  if (!canSealBatch(target, batch)) return;
  batch.sealedAt = now;
  batch.reason = batch.closing ?? 'drain';
  if (batch.closing) batch.rolledOver = waitingIssues(target);
}

function noteCutoff(target, batch, now) {
  if (!unrecordedCutoff(target, now)) return;
  target.batchCutoff = target.handoff.id;
  if (isOpenBatch(batch)) batch.closing = 'cutoff';
}

function unrecordedCutoff(target, now) {
  return atMorningCutoff(target, now) && target.handoff.id !== target.batchCutoff;
}

function isOpenBatch(batch) {
  return batch && !batch.sealedAt;
}

function waitingIssues(target) {
  return target.queue
    .filter(
      ({ batchFinal, issue, state }) => !batchFinal && (state !== 'paused' || !deferredContribution(target, issue))
    )
    .map(({ issue }) => issue);
}

function canSealBatch(target, batch) {
  return [
    isOpenBatch(batch),
    readyToSeal(target, batch),
    target.active.length === 0,
    Object.keys(target.writes).length === 0,
  ].every(Boolean);
}

function readyToSeal(target, batch = {}) {
  const { included = {}, closing, workReservations } = batch;
  const canDrain = !workReservations || Object.keys(included).length > 0;
  return closing || [canDrain, waitingIssues(target).length === 0].every(Boolean);
}

export function recordBatchLanding(target, attempt, result) {
  if (!result?.revision) return;
  const entry = target.queue.find((item) => item.attempt === attempt);
  const batch = assignedBatch(target, entry);
  if (batch) addContribution(batch, entry.issue, attempt, result);
}

function addContribution(batch, issue, attemptId, result) {
  if (!Object.hasOwn(batch.included, issue)) {
    batch.included[issue] = contributionRecord(attemptId, result);
    batch.tip = result.revision;
  }
  if (result.repaired && !batch.repairs.includes(issue)) batch.repairs.push(issue);
}

function contributionRecord(attemptId, { pr, revision, head, rejoin, mergedAt, slotWait, deliveryReceipt, batch }) {
  const proof = batch?.proof;
  return { pr, revision, head, attemptId, mergedAt, slotWait, receiptSha256: deliveryReceipt?.sha256, rejoin, proof };
}

export function assignedBatch(target, entry) {
  if (entry?.batch) return target.batches.find(({ id }) => id === entry.batch);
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
  for (const batch of batches) {
    const issues = [...Object.keys(batch.included), ...Object.keys(batch.workReservations ?? {}), batch.issue];
    for (const issue of issues) byIssue.set(issue, batch);
  }
  return byIssue;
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
