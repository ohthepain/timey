import { isDeepStrictEqual } from 'node:util';
import { requireThat } from './common.mjs';

export function ownedMergeAttempt(flow, owner) {
  if (!owner) return;
  return flow?.blocks
    .find((block) => block.kind === 'merge' && block.attempts.at(-1)?.id === owner.attemptId)
    ?.attempts.at(-1);
}

export function mergeCheckpointBasis(flow, owner) {
  const attempt = ownedMergeAttempt(flow, owner);
  if (attempt)
    return {
      attempt,
      workspace: flow.workspace,
      destination: flow.destination,
      merged: flow.merged,
      workspaceRunnerId: flow.workspaceRunnerId,
    };
}

export function currentMergeAttempt(flow, owner) {
  const attempt = ownedMergeAttempt(flow, owner);
  if ([attempt, !attempt?.invalidatedAt, !attempt?.cancelledByEdit].every(Boolean)) return attempt;
}

function appendedOutput(base = '', local, shared) {
  if (![local, shared].every((text) => typeof text === 'string' && text.startsWith(base))) return;
  return (shared + local.slice(base.length)).slice(-64000);
}

function applyCheckpointField(result, key, base, local, shared) {
  const output = key === 'output' ? appendedOutput(base.output, local.output, shared.output) : undefined;
  if (output !== undefined) {
    result.output = output;
    return;
  }
  requireThat(
    [base[key], local[key]].some((value) => isDeepStrictEqual(value, shared[key])),
    'The same Merge field changed concurrently. Reconcile the saved attempt before continuing.'
  );
  if (Object.hasOwn(local, key)) result[key] = local[key];
  else delete result[key];
}

function overlayCheckpoint(base, local, shared) {
  const result = { ...shared };
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    if (isDeepStrictEqual(base[key], local[key]) || isDeepStrictEqual(shared[key], local[key])) continue;
    applyCheckpointField(result, key, base, local, shared);
  }
  return result;
}

export function rebaseMergeCheckpoint(pending, shared) {
  const { owner, mergeBasis } = pending;
  const result = structuredClone(shared);
  const current = currentMergeAttempt(result, owner);
  requireThat(current?.status === 'running', 'The Merge attempt is no longer current.');
  for (const key of ['workspace', 'destination', 'merged', 'workspaceRunnerId']) {
    requireThat(isDeepStrictEqual(mergeBasis[key], shared[key]), 'The saved Merge destination or checkout changed.');
    if (!isDeepStrictEqual(mergeBasis[key], pending.flow[key])) result[key] = pending.flow[key];
  }
  const block = result.blocks.find((entry) => entry.attempts.at(-1) === current);
  block.attempts[block.attempts.length - 1] = overlayCheckpoint(
    mergeBasis.attempt,
    ownedMergeAttempt(pending.flow, owner),
    current
  );
  return result;
}
