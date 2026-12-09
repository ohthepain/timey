import { randomUUID } from 'node:crypto';
import { atMorningCutoff } from './boss-handoff.mjs';

export const batchBranchPrefix = 'boss/batch/';
export const batchFinalBranch = (id) => 'boss/final/' + id;
export const bossBatchTarget = 'number_2';
export const usesBossBatches = (target) => target.managed && target.branch === bossBatchTarget;

export function batchForIssue(target, issue) {
  return target.batches?.find((batch) => !batch.killed && Object.hasOwn(batch.included, issue));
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
  if (!previous.sealedAt && !previous.rolledOver.includes(entry.issue)) previous.rolledOver.push(entry.issue);
  (entry.previousBranches ??= []).push(previous.branch);
}

function openBatch(target, now) {
  const batches = (target.batches ??= []);
  const current = batches.at(-1);
  if (acceptsAssignments(current)) return current;
  const batch = newBatch(now);
  batches.push(batch);
  return batch;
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
  if (!usesBossBatches(target)) return null;
  noteBatchCutoff(target, now);
  const batch = openBatch(target, now);
  (batch.workReservations ??= {})[issueId] = generation;
  return { id: batch.id, branch: batch.branch, base: batch.base };
}

export function sealBatch(target, batch, now) {
  if (batch.sealedAt) return;
  batch.sealedAt = now;
  batch.reason = batch.closing ?? 'drain';
  batch.sealedMembers = Object.keys(batch.included);
  if (batch.closing) batch.rolledOver = [...new Set([...batch.rolledOver, ...waitingIssues(target, batch)])];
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
  return batch && !batch.sealedAt && !batch.closed && !batch.closing;
}

function waitingIssues(target, batch) {
  return target.queue.filter((entry) => awaitsContribution(target, batch, entry)).map(({ issue }) => issue);
}

function awaitsContribution(target, batch, { batchFinal, issue, state, batch: assigned }) {
  return [
    !batchFinal,
    !Object.hasOwn(batch.included, issue),
    belongsToBatch(target, batch, issue, assigned),
    !(state === 'paused' && deferredContribution(target, issue)),
  ].every(Boolean);
}

function belongsToBatch(target, batch, issue, assigned) {
  if (assigned) return assigned === batch.id;
  return batch === target.batches.at(-1) || Object.hasOwn(batch.workReservations ?? {}, issue);
}

export function readyForFinalMerge(target, batch) {
  return [
    !batch.closed,
    !batch.killed,
    !batch.delivery,
    Object.keys(batch.included).length,
    batch.sealedAt || batch.closing || !waitingIssues(target, batch).length,
  ].every(Boolean);
}

export function killBatchMembership(target, batch, at) {
  sealBatch(target, batch, at);
  const carriedIssueIds = Object.keys(batch.included);
  batch.killed = { at, successorIssueId: null, carriedIssueIds };
  if (carriedIssueIds.length) batch.carryoverDrain = 'waiting';
  return batch.killed;
}

export function waitingForBatchCarryover(target, issue) {
  return target.batches?.some((batch) => batch.carryoverDrain && batch.killed.carriedIssueIds.includes(issue));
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
  const successor = {
    ...newBatch(at),
    closing: 'carryover',
    base: batch.tip,
    tip: batch.tip,
    included: { ...batch.included },
    repairs: batch.repairs.filter((issueId) => Object.hasOwn(batch.included, issueId)),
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
  if (result.repaired && !batch.repairs.includes(issue)) batch.repairs.push(issue);
}

function contributionRecord(attemptId, { pr, revision, head, rejoin, mergedAt, slotWait, deliveryReceipt, batch }) {
  const { proof, projected } = batch ?? {};
  return {
    pr,
    revision,
    head,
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
  return [...Object.keys(batch.included), ...Object.keys(batch.workReservations ?? {})];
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
