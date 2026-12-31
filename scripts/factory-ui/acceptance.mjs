import { statSync } from 'node:fs';
import { mergedDelivery } from './merged-issue.mjs';
import { digest, requireThat } from './common.mjs';
import { requireClosingChecks } from './closure-approval.mjs';
import { recordedResult, validateRecordedEvidence } from './recorded-result.mjs';
import { missingHostedObservation } from './flow-delivery.mjs';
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
      issue.issue_group,
      issue.memberships,
      issue.membership,
      flow.reopen,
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

function failureGuidance(error) {
  if (error.targetChanged) return ['review', 'Review the current delivery again.'];
  const unavailable =
    /unavailable|timeout|timed out|in progress|cooldown|pending|rate limit|retry close|could not|cannot load/i.test(
      error.message
    );
  return unavailable
    ? ['review', 'Verification unavailable. Review again when evidence is accessible.']
    : ['blocked', 'Resolve this requirement and review again.'];
}

export function reviewFailure(error, previous) {
  if (error.missingChecks)
    return { ...assessment('review', error.message, previous), missingChecks: error.missingChecks };
  const [state, guidance] = failureGuidance(error);
  return assessment(state, error.message + ' ' + guidance, failedReview(error.failedRun, previous));
}

function failedReview(original, previous) {
  if (previous) return { ...previous, stale: true };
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

function hostedBasis(rows) {
  return digest(JSON.stringify(rows.map(({ check, attemptId, head, tree }) => [check, attemptId, head, tree])));
}

function validException(input, gap) {
  return !input.automatic && gap?.hostedBasis && gap.hostedBasis === input.hostedProofException;
}

function needsHostedDecision(input, rows) {
  return (
    (input.resolution ?? 'fixed') === 'fixed' && (input.hostedProofException || rows.some(missingHostedObservation))
  );
}

function hostedRows({ outstandingHosted = [] } = {}) {
  return outstandingHosted;
}

export function hostedProofDecision(input, proof) {
  const rows = hostedRows(proof);
  if (!needsHostedDecision(input, rows)) return;
  const gap = featureGap(proof);
  requireThat(
    validException(input, gap),
    'Review the current outstanding hosted proof and explicitly accept the exception in Close.'
  );
  requireThat(
    typeof input.reason === 'string' && input.reason.trim(),
    'Enter a reason for the hosted proof exception.'
  );
  return { resolution: 'fixed', reason: input.reason.trim(), outstandingHosted: rows };
}

function featureGap({ outstandingHosted = [], outstandingBrowser = [], current = {} } = {}) {
  const missing = outstandingBrowser.map((item) => item.check);
  if (missing.length)
    return assessment('blocked', 'Record required proof for ' + missing.join(', ') + '. Then review again.');
  const checks = current.checks?.filter((item) => item.status !== 'passed') ?? [];
  if (checks.length)
    return assessment('review', 'Review required checks: ' + checks.map((item) => item.command.join(' ')).join(', '));
  return hostedGap(outstandingHosted);
}

function hostedGap(outstandingHosted) {
  if (!outstandingHosted.length) return;
  if (!outstandingHosted.every(missingHostedObservation))
    return assessment('blocked', 'Resolve the outstanding verification requirements before accepting.');
  return {
    ...assessment(
      'review',
      'Review the outstanding hosted proof. To accept an exception, confirm it and enter a reason in Close.'
    ),
    requiresConfirmation: true,
    hostedBasis: hostedBasis(outstandingHosted),
  };
}

function reviewedProof(groupProof, repairReview) {
  if (groupProof.scopeUnavailable)
    return assessment('blocked', 'Restore the sealed Boss batch contribution list before accepting.', repairReview);
  return (
    childDecision(groupProof, repairReview) ?? featureGap(groupProof.featureProof) ?? confirmedChecks(repairReview)
  );
}

function childDecision(groupProof, repairReview) {
  if (hostedRows(groupProof.featureProof).some(missingHostedObservation)) return;
  if (outstandingChildProof(groupProof).length)
    return {
      ...assessment('review', 'Review the outstanding child proof and confirm any exception.', repairReview),
      requiresConfirmation: true,
    };
}
function confirmedChecks(repairReview) {
  const reason = repairReview
    ? repairReview.matched + ' previously failing tests passed on the verified repair. Confirm acceptance.'
    : 'Required checks passed. Confirm acceptance in Close.';
  return assessment('ready', reason, repairReview);
}
