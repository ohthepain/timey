import { isDeepStrictEqual } from 'node:util';
import { deliveryTargetKey } from './boss-ready-delivery.mjs';
import { deliveryTarget, flowPullRequestNumber } from './flow-block-data.mjs';
import { flowHumanInput } from './flow-human-input.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { suspendAdmission } from './merge-ownership.mjs';
import { sharedPublication } from './shared-delivery-recovery.mjs';
import { checkDeliveryMembers, deliveryManifest } from './shared-delivery.mjs';
import { assertStoreState } from './stores/coordination.mjs';

function pausedLeader(target, group, flow) {
  const entry = target.deliveries.find((item) => item.issue === flow.issueId);
  const saved = sharedPublication(flow);
  if (!entry || !saved) return false;
  return [
    entry.state === 'paused',
    entry.groupId === group.id,
    group.leader === flow.issueId,
    group.members.includes(flow.issueId),
    !group.receipt,
    !group.mergeIntent,
    !group.recovery,
    !group.failingChecks?.length,
    !target.hold,
    !suspendAdmission(target),
    saved.pr === group.pr.pr,
    saved.url === group.pr.url,
    flowPullRequestNumber(flow, flow.workspace) === group.pr.pr,
    deliveryTarget(flow).branch === group.branch,
    isDeepStrictEqual(saved.sharedDelivery, deliveryManifest(group)),
  ].every(Boolean);
}

function retryableAttempt(attempt = {}) {
  return [
    ['blocked', 'failed'].includes(attempt.status),
    !attempt.pauseRequestedAt,
    !attempt.stopRequested,
    !attempt.factoryBlocker,
    !attempt.operationalBlocker,
    !attempt.result?.mergeConfirmation,
    !attempt.confirmationFailure,
  ].every(Boolean);
}

function canRetry(flows, issue, flow) {
  const playback = flows.autoplay.get(issue.id) ?? {};
  return [
    retryableAttempt(flows.sharedRetry(issue, flow)),
    !flowHumanInput(flow),
    !mergedDelivery(flow),
    !flow.blockingErrors?.some((error) => !error.resolution && !error.resolvedAt),
    !flow.bossBatch,
    !flow.bossContribution,
    !flow.bossBatchKilled,
    !playback.userPaused,
    !['playing', 'waiting'].includes(playback.mode),
    !flows.active.has(issue.id),
    !flows.service.fixer?.isIssueHeld?.(issue.id),
    !flows.service.lifecycleTasks?.has(issue.id),
    !flows.service.issueChats?.active?.has(issue.id),
  ].every(Boolean);
}

function memberAvailable(flows, id) {
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const playback = flows.autoplay.get(id) ?? {};
  const block = flow.blocks.find((item) => item.kind === 'merge');
  const last = block?.attempts.at(-1) ?? {};
  return ![
    issue.closed,
    issue.state === 'needs-approval',
    playback.userPaused,
    playback.mode === 'waiting',
    flowHumanInput(flow),
    last.stopRequested,
    last.pauseRequestedAt,
    last.status === 'stopped',
  ].some(Boolean);
}

async function available(flows, group) {
  const id = group.leader;
  if (!group.members.every((member) => memberAvailable(flows, member))) return;
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  if (!canRetry(flows, issue, flow)) return;
  await checkDeliveryMembers(flows.service, group);
  const input = { action: 'play', issueId: id, revision: flow.revision };
  await flows.requireActionOwnership(input);
  if (await flows.runCapacity.queue().find(id)) return;
  return { flow, input };
}

async function openPR(flows, flow, group) {
  const { pr, remoteError, remotePending } = await flows.observer.observe(flow, { backgroundRemote: true });
  if (!pr) return false;
  return [
    !remoteError,
    !remotePending,
    pr.number === group.pr.pr,
    pr.head,
    pr.head === group.pr.head,
    pr.url === group.pr.url,
    pr.branch === group.branch,
    pr.state === 'open',
    !pr.mergedAt,
  ].every(Boolean);
}

export async function sharedResume(flows, group) {
  if ([group.state !== 'paused', !group.pr, flows.mergeResumes.has(group.leader)].some(Boolean)) return;
  try {
    const store = flows.service.projectStores.coordination;
    const record = await store.get(deliveryTargetKey(group));
    const current = record.value.deliveryGroups[group.id];
    if (current.leader !== group.leader) return;
    const ready = await available(flows, current);
    return await offerForLeader(flows, current, ready, record);
  } catch {
    // A missing route, unavailable store or failed admission check cannot authorize Resume.
    return;
  }
}

async function offerForLeader(flows, current, ready, record) {
  if (!ready) return;
  if (!pausedLeader(record.value, current, ready.flow)) return;
  if (await openPR(flows, ready.flow, current))
    return { ...ready.input, sharedResume: { id: current.id, targetRevision: record.revision } };
}

function requireCurrent(ok) {
  assertStoreState(
    ok,
    'SHARED_RESUME_CHANGED',
    'Shared delivery changed or is unavailable. Refresh Queue and inspect the lead.'
  );
}

function leadManifest(flow, input) {
  const { sharedDelivery: manifest = {} } = sharedPublication(flow) ?? {};
  if (input.sharedResume)
    requireCurrent(
      [
        manifest.id,
        input.sharedResume.id === manifest.id,
        flow.issueId === manifest.leader,
        input.revision === flow.revision,
      ].every(Boolean)
    );
  if (manifest.leader === flow.issueId) return manifest;
}

export async function guardSharedResume(flows, flow, input) {
  const manifest = leadManifest(flow, input);
  const token = input.sharedResume;
  if (!manifest || !flows.service.projectStores) {
    requireCurrent(!token);
    return;
  }
  const { key, record, group } = await currentGroup(flows, manifest);
  if (!token) return;
  requireCurrent(group.pr);
  requireCurrent(record.revision === token.targetRevision);
  requireCurrent(pausedLeader(record.value, group, flow));
  const ready = await available(flows, group);
  requireCurrent(ready);
  requireCurrent(ready.flow.revision === flow.revision);
  requireCurrent(await openPR(flows, flow, group));
  return { key, revision: record.revision };
}

async function currentGroup(flows, manifest) {
  const key = deliveryTargetKey(manifest);
  const record = await flows.service.projectStores.coordination.get(key);
  const group = record?.value.deliveryGroups?.[manifest.id] ?? {};
  requireCurrent(!group.mergeIntent);
  requireCurrent(!group.recovery);
  return { key, record, group };
}
