import { statSync } from 'node:fs';
import { mergedDelivery } from './merged-issue.mjs';
import { digest } from './common.mjs';
import { requireClosingChecks } from './closure-approval.mjs';
import { recordedResult, validateRecordedEvidence } from './recorded-result.mjs';
import { outstandingChildProof } from './flow-group-closure.mjs';

const states = {
  unchecked: ['Acceptance not checked', 'Review acceptance'],
  review: ['Review required', 'Review acceptance'],
  ready: ['Ready to accept', 'Review and close'],
  blocked: ['Acceptance blocked', 'View blocker'],
};

function assessment(state, reason, repairReview) {
  const [label, action] = states[state];
  return { state, label, action, reason, repairReview };
}

function attemptInfo(block, attempt) {
  if (!attempt) return;
  const { id, status, summary, startedAt, endedAt } = attempt;
  return { blockId: block.id, attemptId: id, status, summary, startedAt, endedAt };
}

export function deliveryFacts(flow, delivered) {
  const merge = flow.blocks.find((b) => b.kind === 'merge');
  const historicalAttempt =
    delivered && merge
      ? attemptInfo(
          merge,
          merge.attempts.findLast((a) => a.status === 'blocked')
        )
      : undefined;
  const activeBlockers = delivered
    ? []
    : flow.blocks.flatMap((block) => {
        const last = block.attempts.at(-1);
        return last?.status === 'blocked' && !last.invalidatedAt ? [attemptInfo(block, last)] : [];
      });
  return { delivered, historicalAttempt, activeBlockers };
}

export function acceptanceBasis(issue, flow) {
  return digest(
    JSON.stringify([
      issue.content,
      issue.human_checks,
      issue.plan_verification,
      flow.revision,
      flow.target,
      flow.destination,
      mergedDelivery(flow),
    ])
  );
}

function outstanding(issue) {
  try {
    requireClosingChecks(issue);
  } catch (error) {
    return assessment('blocked', error.message + ' Record the required results before accepting.');
  }
}

export function acceptanceStatus(issue, flow, historicalAttempt, review) {
  if (review?.acceptance) return reviewedStatus(issue, flow, review);
  return outstanding(issue) ?? initialStatus(historicalAttempt);
}
function reviewedStatus(issue, flow, review) {
  if (!stillCurrent(review, issue, flow))
    return assessment('review', 'The target or evidence changed. Review the current delivery again.');
  return review.acceptance;
}
function initialStatus(historicalAttempt) {
  if (historicalAttempt)
    return assessment('review', 'Check whether the current target covers the previous Merge failure.');
  return assessment('unchecked', 'Review the delivered checks and evidence before accepting.');
}

function stamp(path) {
  const file = statSync(path, { throwIfNoEntry: false });
  return file && [file.ino, file.size, file.ctimeMs].join('/');
}

export function watchEvidence(paths) {
  const stamps = paths.map(stamp);
  return () => paths.every((path, index) => stamp(path) === stamps[index]);
}

function stillCurrent(review, issue, flow) {
  return review.basis === acceptanceBasis(issue, flow) && review.current();
}

export function reviewFailure(error, previous) {
  const unavailable =
    /unavailable|timeout|timed out|in progress|cooldown|pending|rate limit|retry close|could not|cannot load/i.test(
      error.message
    );
  const guidance = unavailable
    ? 'Verification unavailable. Review again when evidence is accessible.'
    : 'Resolve this requirement and review again.';
  return assessment(
    unavailable ? 'review' : 'blocked',
    error.message + ' ' + guidance,
    previous ? { ...previous, stale: true } : failedReview(error.failedRun)
  );
}

function failedReview(original) {
  if (original) return { original };
}

function checkRecorded(service, issue, flow, groupProof) {
  if (flow.workspace?.checkout || groupProof) return [];
  const queue = { root: service.root, actions: [] };
  const artifact = recordedResult(queue, issue);
  validateRecordedEvidence(queue, artifact);
  return artifact.evidence.map((file) => file.path);
}

export async function assessClosure(service, issue, flow, preview, previous, paths = []) {
  try {
    const { repairReview, groupProof } = await preview();
    paths.push(...checkRecorded(service, issue, flow, groupProof));
    const missing = outstanding(issue);
    if (missing) return { ...missing, repairReview };
    return reviewedProof(groupProof ?? {}, repairReview);
  } catch (error) {
    return reviewFailure(error, previous);
  }
}

function featureGap({ outstandingHosted = [], outstandingBrowser = [], current = {} } = {}) {
  const missing = [...outstandingHosted, ...outstandingBrowser].map((item) => item.check);
  if (missing.length)
    return assessment('blocked', 'Record required proof for ' + missing.join(', ') + '. Then review again.');
  const checks = current.checks?.filter((item) => item.status !== 'passed') ?? [];
  if (checks.length)
    return assessment('review', 'Review required checks: ' + checks.map((item) => item.command.join(' ')).join(', '));
}

function reviewedProof(groupProof, repairReview) {
  if (groupProof.scopeUnavailable)
    return assessment('blocked', 'Restore the sealed Boss batch contribution list before accepting.', repairReview);
  if (outstandingChildProof(groupProof).length)
    return {
      ...assessment('review', 'Review the outstanding child proof and confirm any exception.', repairReview),
      requiresConfirmation: true,
    };
  return featureGap(groupProof.featureProof) ?? confirmedChecks(repairReview);
}
function confirmedChecks(repairReview) {
  const reason = repairReview
    ? repairReview.matched + ' previously failing tests passed on the verified repair. Confirm acceptance.'
    : 'Required checks passed. Confirm acceptance in Close.';
  return assessment('ready', reason, repairReview);
}
