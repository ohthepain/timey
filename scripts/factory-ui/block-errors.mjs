import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { redactValue } from './activity.mjs';
import { missingSharedReceipt } from './github-failure.mjs';

export function memberReceiptError({ operation, blockId, github }, issueId, pr) {
  if (!github) return false;
  return [
    operation === 'play',
    blockId === null,
    github.issueId === issueId,
    Number.isSafeInteger(pr),
    github.pr === pr,
    !github.branch,
    github.category === 'identity',
    github.retry === 0,
    github.diagnostic === missingSharedReceipt,
  ].every(Boolean);
}

const failed = new Set(['failed', 'blocked', 'uncertain']);
const admitted = new Set([
  'running',
  'in-progress',
  'stopping',
  'stopped',
  'awaiting-input',
  'completed',
  'succeeded',
  'success',
  'skipped',
  ...failed,
]);
const retriedOperations = new Set([
  'start',
  'continue',
  'play',
  'run-request',
  'Publish',
  'preview-publish',
  'confirm-publish',
]);

function matchesRetry(error, blockId, includeRoute) {
  if (error.blockId) return error.blockId === blockId && retriedOperations.has(error.operation);
  return includeRoute && error.operation === 'play';
}

function allowsBlockRetry(error) {
  return !error.github?.branch;
}

function retainedRetryErrors(flow, blockId, includeRoute) {
  return (flow.blockingErrors || [])
    .filter(allowsBlockRetry)
    .filter((error) => !errorResolution(error) && matchesRetry(error, blockId, includeRoute));
}

export function resolveMemberReceiptErrors(flow, archived, result, resolution) {
  if (![archived, result].every(Boolean)) return;
  const { deliveryReceipt, ...receipt } = result;
  if (![deliveryReceipt?.sha256, isDeepStrictEqual(receipt, archived)].every(Boolean)) return;
  resolveMatchingErrors(
    flow.blockingErrors,
    (error) => memberReceiptError(error, flow.issueId, archived.pr),
    resolution
  );
}

export function resolveRetryErrors(
  flow,
  blockId,
  includeRoute,
  resolution = { status: 'fixed', at: new Date().toISOString(), method: 'Successful retry' }
) {
  for (const error of retainedRetryErrors(flow, blockId, includeRoute)) resolveError(error, resolution);
}

export function retryingBlocker(flow, block, includeRoute) {
  const retained = retainedRetryErrors(flow, block.id, includeRoute).at(-1);
  const error = attemptErrors(block).at(-1) || retained;
  return error && { name: error.blockLabel || '' };
}

export function retainBlockingError(flow, { action, blockId, error, model, at = new Date().toISOString() }) {
  const block = flow.blocks.find((entry) => entry.id === blockId);
  const record = {
    id: randomUUID(),
    operation: action,
    blockId: block?.id || null,
    blockLabel: block?.label || null,
    model: model || null,
    message: redactValue(error.message),
    github: error.mergeFailure,
    at,
  };
  flow.blockingErrors = [...(flow.blockingErrors || []), record];
  return record;
}

function lookupIdentity(pr, branch) {
  if (branch) return { key: 'branch', value: branch, method: 'GitHub checked the issue branch' };
  if (Number.isSafeInteger(pr)) return { key: 'pr', value: pr, method: 'GitHub confirmed the linked PR' };
}

export function resolveMergeFailures({ blockingErrors = [] }, pr, at, branch) {
  const lookup = lookupIdentity(pr, branch);
  if (!lookup) return false;
  const { key, value, method } = lookup;
  const matching = blockingErrors.filter(
    (error) => error.github?.[key] === value && !errorResolution(error) && error.at <= at
  );
  if (!matching.length) return false;
  const resolution = { status: 'fixed', at, method };
  for (const error of matching) resolveError(error, resolution);
  return true;
}

export function resolveBlockingErrors(
  flow,
  blockId,
  operations = [],
  resolution = { status: 'resolved', at: new Date().toISOString(), method: null }
) {
  resolveMatchingErrors(
    flow.blockingErrors,
    (error) => matchesBlockingResolution(error, blockId, operations),
    resolution
  );
}

export function resolveAttemptErrors(flow, block, attempt, resolution) {
  const index = block.attempts.findIndex((entry) => entry.id === attempt.id);
  if (index < 0 || !successfulAttempt(attempt)) return;
  const childId = attempt.sequentialChild?.id;
  resolveMatchingErrors(
    block.attempts.slice(0, index),
    (previous) => failed.has(previous.status) && previous.sequentialChild?.id === childId,
    resolution
  );
  resolveMatchingErrors(
    flow.blockingErrors,
    (error) => allowsBlockRetry(error) && error.blockId === block.id,
    resolution
  );
}

export function handleBlockErrors(flow, block, resolution) {
  resolveMatchingErrors(block.attempts, (attempt) => failed.has(attempt.status), resolution);
  resolveMatchingErrors(flow.blockingErrors, (error) => error.blockId === block.id, resolution);
}

export function markBlockRetired(flow, block, method) {
  const at = block.retiredAt || new Date().toISOString();
  block.retiredAt ??= at;
  block.retiredMethod ??= method;
  handleBlockErrors(flow, block, { status: 'handled', at, method: block.retiredMethod });
}

function resolveMatchingErrors(errors = [], matches, resolution) {
  for (const error of errors) if (!errorResolution(error) && matches(error)) resolveError(error, resolution);
}

function matchesBlockingResolution(error, blockId, operations) {
  if (blockId) return error.blockId === blockId;
  return !error.blockId && operations.includes(error.operation);
}

function successfulAttempt(attempt) {
  return attempt.status === 'completed' && !attempt.invalidatedAt;
}

function resolveError(error, resolution) {
  error.resolution = { ...resolution };
  error.resolvedAt = resolution.at;
}

function errorResolution(error) {
  if (error.resolution) return error.resolution;
  if (error.resolvedAt) return { status: 'resolved', at: error.resolvedAt, method: null };
  return null;
}
export function lastBlockingError(flow) {
  const blocks = new Map(flow.blocks.map((block) => [block.id, block]));
  const errors = (flow.blockingErrors || []).filter(
    (error) => !errorResolution(error) && (!error.blockId || blocks.has(error.blockId))
  );
  for (const block of visibleBlocks(flow)) errors.push(...attemptErrors(block));
  if (flow.closing?.error && !flow.closing.complete)
    errors.push({
      operation: 'Close',
      message: flow.closing.error,
      at: flow.closing.errorAt || flow.closing.startedAt,
    });
  return errors.sort((a, b) => (a.at || '').localeCompare(b.at || '')).at(-1) || null;
}

export function issueErrorHistory(flow, blockingError) {
  const errors = [...(flow.blockingErrors || []).map(issueBlockerError), ...failedAttemptErrors(flow)];
  appendCurrentBlockingError(errors, blockingError);
  const unique = uniqueHistoryErrors(errors);
  return {
    errors: unique,
    unresolvedCount: unique.filter(isUnresolved).length,
    latest: unique[0] || null,
    latestStart: latestAttemptStart(flow),
  };
}

function failedAttemptErrors(flow) {
  const retiredBlocks = new Set(flow.retiredBlocks || []);
  return allFlowBlocks(flow).flatMap((block) =>
    (block.attempts || [])
      .filter((attempt) => failed.has(attempt.status))
      .map((attempt) => attemptError(block, attempt, retiredBlocks.has(block)))
  );
}

function allFlowBlocks(flow) {
  return [...flow.blocks, ...(flow.retiredBlocks || [])];
}

function appendCurrentBlockingError(errors, blockingError) {
  if (!blockingError) return;
  if (errors.some((error) => sameError(error, blockingError))) return;
  errors.push(issueBlockerError(blockingError));
}

function sameError(left, right) {
  if (right.id) return left.id === right.id;
  return left.source === 'issue' && left.at === right.at && left.message === right.message;
}

function uniqueHistoryErrors(errors) {
  return [...new Map(errors.map((error) => [error.id || `${error.at}:${error.message}`, error])).values()]
    .reverse()
    .sort((left, right) => (right.at || '').localeCompare(left.at || ''));
}

function isUnresolved(error) {
  return !error.resolution;
}

function latestAttemptStart(flow) {
  return (
    allFlowBlocks(flow)
      .flatMap(({ attempts = [] }) =>
        attempts.filter((attempt) => admitted.has(attempt.status)).map(({ startedAt }) => startedAt)
      )
      .filter(Boolean)
      .sort()
      .at(-1) || ''
  );
}

function visibleBlocks(flow) {
  return flow.closing?.skipRetro ? flow.blocks.filter(({ kind }) => kind !== 'retro') : flow.blocks;
}

function currentAttempt(attempt) {
  return !attempt.invalidatedAt && admitted.has(attempt.status);
}

function attemptErrors(block) {
  const attempts = (block.attempts || []).filter(currentAttempt);
  const latest = new Map(attempts.map((attempt) => [attempt.sequentialChild?.id, attempt]));
  return [...latest.values()]
    .filter((attempt) => failed.has(attempt.status) && !errorResolution(attempt))
    .map((attempt) => attemptError(block, attempt));
}

function attemptError(block, attempt, retired) {
  const resolution = resolutionForAttempt(block, attempt, retired);
  return {
    id: attempt.id,
    source: 'attempt',
    attemptId: attempt.id,
    childTitle: attempt.sequentialChild?.title,
    blockId: block.id,
    blockLabel: block.label,
    model: attempt.modelSettings?.model,
    message: [attempt.summary, 'This operation could not complete.'].find(Boolean),
    at: [attempt.endedAt, attempt.lastActiveAt, attempt.startedAt].find(Boolean),
    resolution,
  };
}

function resolutionForAttempt(block, attempt, retired) {
  return errorResolution(attempt) || retiredResolution(block, retired) || inferredRetryResolution(block, attempt);
}

function retiredResolution(block, retired) {
  if (!retired) return null;
  return { status: 'handled', at: block.retiredAt || null, method: block.retiredMethod || null };
}

function issueBlockerError(error) {
  return {
    ...error,
    source: 'issue',
    resolution: errorResolution(error),
  };
}

function inferredRetryResolution(block, attempt) {
  const childId = attempt.sequentialChild?.id;
  const retry = successfulRetryAfter(block, attempt, childId);
  return retry ? { status: 'fixed', at: retry.endedAt || null, method: null } : null;
}

function successfulRetryAfter(block, attempt, childId) {
  const index = block.attempts.indexOf(attempt);
  return block.attempts.slice(index + 1).find((candidate) => isSuccessfulRetry(candidate, childId));
}

function isSuccessfulRetry(attempt, childId) {
  return successfulAttempt(attempt) && Boolean(attempt.retryingBlocker) && attempt.sequentialChild?.id === childId;
}
