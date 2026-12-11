import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat } from './common.mjs';

export const mergedIssueMessage = 'This issue has merged and is read-only. Close it when ready.';
const batchDeliveryPendingMessage = 'Integrated into the Boss batch. Delivery is pending.';

export function predatesIssueCapture(issueId, timestamp) {
  const capture = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})-[a-f0-9]{16}$/.exec(issueId);
  if (!capture) return false;
  const [, year, month, day, hour, minute, second, ms] = capture;
  return Date.parse(timestamp) < Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}Z`);
}

export function staleObservedMerge(flow) {
  const receipt = flow.merged;
  if (!receipt || receipt.pr === flow.destination?.pr) return false;
  return predatesIssueCapture(flow.issueId, receipt.mergedAt);
}

export function observedMergeReceipt(pr) {
  if (!pr?.mergedAt) return null;
  const { number, url, head, branch, mergedAt, revision } = pr;
  return { pr: number, url, head, branch, mergedAt, revision };
}

function confirmedMerge(attempt) {
  if (attempt.status !== 'completed') return false;
  const result = attempt.result;
  return Boolean(result?.revision) && Number.isSafeInteger(result.pr);
}

export function confirmedFlowMerge(flow) {
  const attempts = [...flow.blocks, ...(flow.retiredBlocks || [])]
    .filter((block) => block.kind === 'merge')
    .flatMap((block) => block.attempts);
  const confirmed = attempts.findLast((attempt) => attempt.reopenId === flow.reopen?.id && confirmedMerge(attempt));
  return confirmed ? confirmed.result : null;
}

export function mergedDelivery(flow) {
  const observed = staleObservedMerge(flow) ? null : flow.merged;
  return observed ?? confirmedFlowMerge(flow);
}

export function individualBossContribution(flow) {
  return !flow.bossBatch && Boolean(flow.bossContribution || mergedDelivery(flow)?.batch);
}

export const isKilledBossBatch = (flow) => Boolean(flow?.bossBatch && flow.bossBatchKilled?.at);

function savedMergedDelivery(root, issueId) {
  requireThat(typeof issueId === 'string' && /^[\w-]+$/.test(issueId), 'Choose a saved issue.');
  const path = join(root, '.issues/flows', issueId, 'flow.json');
  return existsSync(path) ? mergedDelivery(JSON.parse(readFileSync(path, 'utf8'))) : null;
}

export function requireUnmergedIssue(root, issueId) {
  requireThat(!savedMergedDelivery(root, issueId), mergedIssueMessage);
}

export function mergedIssueState(flow, bossBatch) {
  const merged = mergedDelivery(flow);
  const batchDeliveryPending = awaitingBatchDelivery(merged, bossBatch);
  const readOnly = Boolean(merged) || batchDeliveryPending;
  const canReworkBossContribution = canRework(merged?.batch, bossBatch, flow.reopen);
  return {
    readOnly,
    batchDeliveryPending,
    canReworkBossContribution,
    readOnlyReason: readOnlyReason(readOnly, batchDeliveryPending, bossBatch),
    readOnlyActions: canReworkBossContribution ? [...mergedReadActions, 'rework-boss-contribution'] : mergedReadActions,
  };
}

function canRework(receipt = {}, batch = {}, reopen = {}) {
  return [
    batch.status === 'Deferred',
    batch.deferralId,
    receipt.issue === batch.issue,
    reopen.from !== batch.deferralId,
  ].every(Boolean);
}

function readOnlyReason(readOnly, batchDeliveryPending, bossBatch = {}) {
  if (!readOnly) return null;
  if (!batchDeliveryPending) return mergedIssueMessage;
  return bossBatch.reason ?? batchDeliveryPendingMessage;
}

function awaitingBatchDelivery(merged, bossBatch = {}) {
  if (!merged?.batch) return ['Integrated', 'Waiting for next batch', 'Removed from batch'].includes(bossBatch.status);
  return ![matchesBossBatch(merged.batch, bossBatch), bossBatch.status === 'Delivered'].every(Boolean);
}

export function matchesBossBatch(receipt, batch = {}) {
  return !receipt || receipt.issue === (batch.sourceIssue ?? batch.issue);
}

const mergedReadActions = [
  'open-block',
  'live-proof-authorize',
  'live-proof-attach',
  'open-worktree',
  'delete-worktree',
  'restate-artifact',
  'reveal-definition',
  'reveal-flow',
  'destination-branches',
  'pause',
  'stop',
  'cancel-confirmation',
  'branch-repair-stop',
  'retry-closure',
  'skip-retro',
  'cleanup-again',
];
const readActions = new Set(mergedReadActions);

export function allowsMergedAction(action) {
  return readActions.has(action);
}
