import { isDeepStrictEqual } from 'node:util';
import { redactValue } from './activity.mjs';

export function phaseReporter(flows, issueId, attemptId) {
  const active = flows.active.get(issueId);
  return (code, details) => {
    if (flows.active.get(issueId) !== active) return;
    try {
      if (reportPhase(active, attemptId, code, details)) flows.service.flowChanges?.notify('inbox');
    } catch (error) {
      console.warn('Could not display the current operation for ' + attemptId + ': ' + error.message);
    }
  };
}

function phaseDetails(previous, { detail, pr, pendingChecks, trackingIssueId }) {
  return {
    detail: detail && redactValue(detail).slice(0, 240),
    pr: pr ?? previous?.pr,
    pendingChecks: pendingChecks?.slice(0, 24).map((name) => redactValue(name).slice(0, 100)),
    trackingIssueId,
  };
}

function phaseStart(previous, code) {
  return previous?.code === code ? previous.startedAt : new Date().toISOString();
}

function acceptsPhase(active, attemptId) {
  return active?.attemptId === attemptId && !active.controller?.signal.aborted;
}

export function reportPhase(active, attemptId, code, details = {}) {
  if (!code || !acceptsPhase(active, attemptId)) return false;
  const { phase: previous, storeOwner = {} } = active;
  const phase = {
    attemptId,
    acquiredAt: storeOwner.acquiredAt,
    owner: storeOwner.runnerId,
    code,
    startedAt: phaseStart(previous, code),
    ...phaseDetails(previous, details),
  };
  if (isDeepStrictEqual(previous, phase)) return false;
  active.phase = phase;
  return true;
}

export function checkpointPhase(active, attempt) {
  if (attempt.status !== 'running') delete attempt.phase;
  else if (active?.phase?.attemptId === attempt.id) attempt.phase = active.phase;
}
