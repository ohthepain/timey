import { redactValue } from './activity.mjs';
import { digest } from './common.mjs';
import { requestData } from './flow-block-data.mjs';

export const factoryRecoveryKind = 'boss-factory-recovery';

export function eligibleFactoryBlocker(issue, flow, block) {
  const type = requestData(flow).fields?.type ?? issue.request_type ?? flow.routeType;
  return [type === 'bug', !issue.closed, !flow.bossRepair, ['work', 'merge'].includes(block.kind)].every(Boolean);
}

export function factoryBlockerReport({ factoryBug, blocker, humanInput, input, liveProofRequirements }) {
  if ([typeof factoryBug === 'string', !blocker, !humanInput, !input, !liveProofRequirements?.length].every(Boolean))
    return redactValue(factoryBug).trim().slice(0, 1200) || undefined;
}

function awaitsOtherResolution(attempt) {
  const { humanInput, mergeConfirmation, deliveryRecovery, liveProofRequirements } = attempt.result ?? {};
  return [
    attempt.inputRequestedAt,
    humanInput,
    mergeConfirmation,
    deliveryRecovery,
    liveProofRequirements?.length,
  ].some(Boolean);
}

export function recordFactoryBlocker(issue, flow, block, attempt, report, runnerId = null) {
  const eligible = [
    eligibleFactoryBlocker(issue, flow, block),
    attempt.status === 'blocked',
    !attempt.bossRestartId,
    !awaitsOtherResolution(attempt),
  ].every(Boolean);
  if (!eligible) return;
  const reason = factoryBlockerReport(report);
  if (reason) attempt.factoryBlocker = { reason, runnerId };
}

export function factoryRestartRequest(issue, flow, block, attempt = {}, runnerId = null) {
  const { reason: summary, runnerId: origin } = attempt.factoryBlocker ?? {};
  if (
    ![summary, origin === runnerId, attempt.status === 'blocked', eligibleFactoryBlocker(issue, flow, block)].every(
      Boolean
    )
  )
    return;
  const { id: issueId } = issue;
  const { id: blockId, kind } = block;
  const { id: attemptId, endedAt: createdAt, evidence = [] } = attempt;
  const id = digest(JSON.stringify([issueId, blockId, attemptId]));
  const repairIssueId = createdAt.replace(/[-:.Z]/g, '') + '-' + id.slice(0, 16);
  return { id, issueId, blockId, kind, attemptId, summary, evidence, repairIssueId, createdAt, runnerId };
}
