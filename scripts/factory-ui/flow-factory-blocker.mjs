import { redactValue } from './activity.mjs';
import { factoryVersionStatus } from './runtime.mjs';
import { digest } from './common.mjs';
import { requestData } from './flow-block-data.mjs';

export const factoryRecoveryKind = 'boss-factory-recovery';
export const factoryRecoveryBlockLabels = { work: 'Work', merge: 'Merge', investigate: 'Investigate' };

function isBugIssue(issue, flow) {
  const type = requestData(flow).fields?.type ?? issue.request_type ?? flow.routeType;
  return type === 'bug';
}

export function eligibleFactoryBlocker(issue, flow, block, { investigation, verificationOrigin } = {}) {
  return [
    !issue.closed,
    issue.location !== 'archive',
    issue.state !== 'needs-approval',
    !flow.bossRepair,
    investigation?.mode !== 'discussion',
    !verificationOrigin,
    block.kind === 'investigate' || (['work', 'merge'].includes(block.kind) && isBugIssue(issue, flow)),
  ].every(Boolean);
}

export function factoryBlockerReport({
  factoryBug,
  blocker,
  humanInput,
  input,
  liveProofRequirements,
  liveVerification,
}) {
  if (
    [
      typeof factoryBug === 'string',
      !blocker,
      !humanInput,
      !input,
      !liveProofRequirements?.length,
      !liveVerification,
    ].every(Boolean)
  )
    return redactValue(factoryBug).trim().slice(0, 1200) || undefined;
}

function awaitsOtherResolution(attempt) {
  const {
    humanInput,
    mergeConfirmation,
    deliveryRecovery,
    liveProofRequirements,
    liveVerification,
    verificationRequestError,
  } = attempt.result ?? {};
  return [
    attempt.inputRequestedAt,
    humanInput,
    mergeConfirmation,
    deliveryRecovery,
    liveProofRequirements?.length,
    liveVerification,
    verificationRequestError,
  ].some(Boolean);
}

export function recordFactoryBlocker(issue, flow, block, attempt, report, runnerId = null) {
  const eligible = [
    eligibleFactoryBlocker(issue, flow, block, attempt),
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
    ![
      summary,
      origin === runnerId,
      attempt.status === 'blocked',
      eligibleFactoryBlocker(issue, flow, block, attempt),
    ].every(Boolean)
  )
    return;
  const { id: issueId } = issue;
  const { id: blockId, kind } = block;
  const { id: attemptId, endedAt: createdAt, evidence = [] } = attempt;
  const id = recoveryId(issueId, blockId, attemptId);
  const repairIssueId = createdAt.replace(/[-:.Z]/g, '') + '-' + id.slice(0, 16);
  return { id, issueId, blockId, kind, attemptId, summary, evidence, repairIssueId, createdAt, runnerId };
}

function recoveryId(issueId, blockId, attemptId) {
  return digest(JSON.stringify([issueId, blockId, attemptId]));
}

export async function workRepair(service, issueId, blockId, attempt) {
  const key = recoveryId(issueId, blockId, attempt.id);
  const record = await service.projectStores?.coordination.get('operations/' + key);
  if (record?.value.kind !== factoryRecoveryKind) return {};
  const { delivery = {}, error = 'Waiting for the Factory repair to merge.' } = record.value;
  const { revision } = delivery;
  if (!revision) return { wait: { code: 'waiting-repair', detail: error } };
  return runningRepair(service.runtimeIdentity, revision);
}

function runningRepair(identity, revision) {
  const { status } = factoryVersionStatus(identity, revision);
  if (status === 'available') return { revision };
  if (status === 'restart-or-deploy')
    return { wait: { code: 'restart', detail: 'Restart Factory on a revision containing ' + revision + '.' } };
  return {
    wait: { code: 'unconfirmed', detail: 'Cannot confirm that Factory is running the repair ' + revision + '.' },
  };
}
