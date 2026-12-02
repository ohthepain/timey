import { randomUUID } from 'node:crypto';
import { atMorningCutoff } from './boss-handoff.mjs';

export const batchBranchPrefix = 'boss/batch/';
export const usesBossBatches = (target) => target.managed && target.branch === 'number_2';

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
    batch?.closing ?? waitingIssues(target).length === 0,
    target.active.length === 0,
    Object.keys(target.writes).length === 0,
  ].every(Boolean);
}

export function recordBatchLanding(target, attempt, result) {
  if (!result?.revision) return;
  const entry = target.queue.find((item) => item.attempt === attempt);
  const batch = assignedBatch(target, entry);
  if (batch) addContribution(batch, entry.issue, result);
}

function addContribution(batch, issue, { pr, revision, head, repaired, rejoin }) {
  if (!Object.hasOwn(batch.included, issue)) {
    batch.included[issue] = contributionRecord({ pr, revision, head }, rejoin);
    batch.tip = revision;
  }
  if (repaired && !batch.repairs.includes(issue)) batch.repairs.push(issue);
}

function contributionRecord(identity, rejoin) {
  return rejoin ? { ...identity, rejoin } : identity;
}

export function assignedBatch(target, entry) {
  if (entry?.batch) return target.batches.find(({ id }) => id === entry.batch);
}
