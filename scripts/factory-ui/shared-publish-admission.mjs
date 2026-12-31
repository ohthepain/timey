import { isDeepStrictEqual } from 'node:util';
import { BossDelivery } from './boss-delivery.mjs';
import { git, requireThat } from './common.mjs';
import { blockDefinitionId, deliveryTarget, flowPullRequestNumber, latestCurrentAttempt } from './flow-block-data.mjs';
import { flowHumanInput } from './flow-human-input.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { retireRecoveredPending } from './flow-store.mjs';
import { readAttemptFinish, savedAttemptFinish } from './flow-merge-recovery.mjs';
import { recoveryHeld, selectedCheckout, sharedPause } from './shared-delivery-recovery.mjs';
import { requireMemberOwner, requirePublishHead } from './shared-delivery.mjs';
import { inputDigest, sameOwner } from './stores/coordination.mjs';

export const sharedPublish = Symbol('sharedPublish');

export function blockedPublish(block) {
  if (block.kind !== 'publish') return false;
  const last = latestCurrentAttempt(block);
  return [
    ['blocked', 'running', 'uncertain'].includes(last?.status),
    last === block.attempts.at(-1),
    last?.summary !== sharedPause,
  ].every(Boolean);
}

function recoverableLead(attempt, group) {
  return (
    !attempt.sharedPublishRetry &&
    [
      attempt.operationalBlocker === 'STORE_UNAVAILABLE',
      attempt.summary === 'Selected member ownership changed.',
      attempt.publicationReceipt,
      group?.publicationIntent?.automatic && group.publicationIntent.attempt === attempt.id,
    ].some(Boolean)
  );
}

export async function recoverPublishLead(flows, issueId, signal) {
  if (recoveryHeld(flows, issueId)) return;
  const flow = flows.read(flows.selected(issueId));
  const block = flow.blocks.find(blockedPublish);
  if (!block) return;
  return resumePausedLeader(flows, flow, signal);
}

async function resumePausedLeader(flows, flow, signal) {
  const { issueId } = flow;
  const { coordination } = flows.service.projectStores;
  const { repository } = flows.deliveryProvider(flow).config;
  const boss = new BossDelivery(coordination, repository, deliveryTarget(flow).branch);
  const target = await coordination.get(boss.key);
  if (!target) return;
  const block = flow.blocks.find(blockedPublish);
  const last = latestCurrentAttempt(block);
  if (last.status !== 'blocked') {
    const entry = dispatchedPublication(target.value, issueId, last.id);
    if ([!entry, signal.aborted].some(Boolean)) return;
    return finishDisconnectedPublish(flows, entry, last, boss, signal);
  }
  return retrySelectedLead(flows, flow, target.value, signal);
}

function dispatchedPublication({ deliveries = [], deliveryGroups = {} }, issueId, attempt) {
  const entry = deliveries.find((row) => row.issue === issueId);
  if (!entry) return;
  const { publicationIntent: intent = {} } = deliveryGroups[entry.groupId] ?? {};
  if ([intent.automatic, intent.attempt === attempt].every(Boolean)) return entry;
}

async function requireDisconnectedOwner(stores, owner, id) {
  requireThat(
    !(await stores.commands(owner)).length && !(await savedAttemptFinish(stores, id)),
    'Check pending commands and the original Publish confirmation before recovery.'
  );
}

async function finishDisconnectedPublish(flows, entry, last, boss, signal) {
  const stores = flows.service.projectStores;
  const owner = (await stores.coordination.get('claims/' + entry.issue))?.value;
  if (!owner) return;
  if (
    ![
      owner.runnerId === stores.runnerId,
      owner.attemptId === last.id,
      entry.attempt === last.id,
      inputDigest(owner.token) === entry.claim,
      !owner.stopRequested,
      !last.pauseRequestedAt,
      !last.stopRequested,
    ].every(Boolean)
  )
    return false;
  return reconcileDisconnectedClaim(flows, entry, owner, boss, signal);
}

const interrupted = 'Factory disconnected during publication. Verify the dispatched operation on GitHub.';

async function reconcileDisconnectedClaim(flows, entry, owner, boss, signal) {
  const stores = flows.service.projectStores;
  const { attemptId, issueId } = owner;
  const operationId = 'finish-' + attemptId;
  try {
    await requireDisconnectedOwner(stores, owner, attemptId);
    flows.service.ownServer();
    await boss.releaseDelivery(attemptId);
    await stores.finishAttempt(owner, { operationId, result: { status: 'blocked', summary: interrupted } });
  } catch (error) {
    if (!(await competingFinish(stores, owner, signal))) throw error;
    forgetCompetingPublication(flows.store, owner);
    await stores.refresh({ issueIds: [issueId] });
    return;
  }
  retireRecoveredPending(flows.store, owner, { operationId });
  await stores.refresh({ issueIds: [issueId] });
  return recoverPublishLead(flows, entry.issue, signal);
}

function forgetCompetingPublication(store, owner) {
  const pending = store.staged.get(owner.issueId);
  if (sameOwner(pending?.owner, owner)) store.staged.delete(owner.issueId);
}

async function competingFinish(stores, owner, signal) {
  for (const ms of [0, 1000, 2000, 4000]) {
    await delay(ms, undefined, { signal });
    const saved = await readAttemptFinish(stores, owner);
    if (saved?.status === 'confirmed') return saved.input.result.summary === interrupted;
  }
  return false;
}

function retrySelectedLead(flows, { issueId, blocks }, { deliveries = [], deliveryGroups = {} }, signal) {
  const entry = deliveries.find((item) => item.issue === issueId);
  const group = deliveryGroups[entry?.groupId];
  if (!group) return;
  if (
    [
      !recoverableLead(latestCurrentAttempt(blocks.find(blockedPublish)), group),
      entry.state !== 'paused',
      group.leader !== issueId,
      [group.members.length < 2, !group.publicationIntent].every(Boolean),
      group.pr,
      group.receipt,
      signal.aborted,
    ].some(Boolean)
  )
    return;
  return flows.resumeSharedPublish(entry, group, signal);
}

async function requireFinish(stores, entry, attempt) {
  const op = await savedAttemptFinish(stores, entry.attempt);
  requireThat(op?.input, 'Restore the blocked Publish receipt before retrying.');
  const { owner = {}, result = {} } = op.input;
  requireThat(
    [
      op.id === 'finish-' + entry.attempt,
      op.kind === 'finish-attempt',
      op.status === 'confirmed',
      owner.issueId === entry.issue,
      owner.runnerId === entry.runner,
      owner.attemptId === entry.attempt,
      owner.token && inputDigest(owner.token) === entry.claim,
      !owner.stopRequested,
      [undefined, entry.attempt].includes(result.id),
      result.status === 'blocked',
      result.summary === attempt.summary,
      !result.stopRequested,
      !result.pauseRequestedAt,
    ].every(Boolean),
    'Confirm the original blocked Publish finish before retrying.'
  );
}

export function confirmedWork(flow, candidate) {
  const block = flow.blocks.findLast((item) => item.kind === 'work');
  const work = block && latestCurrentAttempt(block);
  if (!work?.result) return false;
  return [
    candidate.workAttempt,
    candidate.commit,
    candidate.tree,
    work.status === 'completed',
    work.id === candidate.workAttempt,
    !work.confirmationFailure,
    !work.pauseRequestedAt,
    !work.stopRequested,
    !work.verificationOrigin,
    !work.result.uncommitted,
    work.result.head === candidate.commit,
    work.result.tree === candidate.tree,
    candidate.workHead === candidate.commit,
  ].every(Boolean);
}

function requireWork(flow, candidate, group, leader) {
  const checks = flow.blocks
    .filter((item) => item.kind === 'work')
    .flatMap((item) => latestCurrentAttempt(item)?.result?.focusedTests ?? []);
  requireThat(
    confirmedWork(flow, candidate) && isDeepStrictEqual(candidate.checks, checks),
    'Work changed. Restore the selected Work attempt and tree before resuming Publish.'
  );
  const { workspace } = flow;
  requireThat(workspace?.branch === candidate.branch, 'Restore the selected Work branch before retrying Publish.');
  requireThat(
    !git(workspace.checkout, 'status', '--porcelain'),
    'Restore the clean selected branch before retrying Publish.'
  );
  if (leader) return requirePublishHead(workspace, group);
  requireThat(selectedCheckout(workspace, candidate), 'Restore the selected Work checkout before retrying Publish.');
}

function requireBlockedPublish(block, entry, leader, group) {
  const last = block && latestCurrentAttempt(block);
  requireThat(last, 'Publish was stopped or withdrawn. Review this issue before resuming.');
  requireThat(
    [
      block.kind === 'publish',
      block.id === entry.blockId,
      blockDefinitionId(block) === 'publish',
      last.id === entry.attempt,
      last === block.attempts.at(-1),
      last.status === 'blocked',
      !last.stopRequested,
      !last.pauseRequestedAt,
      !last.factoryBlocker,
      leader ? recoverableLead(last, group) : last.summary === sharedPause,
    ].every(Boolean),
    'Publish was stopped, withdrawn or changed. Review this issue before resuming.'
  );
  return last;
}

export async function publishRetry(flows, issue, flow, block, entry, group) {
  const leader = group.leader === issue.id;
  const last = requireBlockedPublish(block, entry, leader, group);
  requireThat(
    ![
      recoveryHeld(flows, issue.id),
      issue.closed,
      issue.state === 'needs-approval',
      issue.issue_group,
      flowHumanInput(flow),
      flow.sourceUnavailable,
      flow.bossBatch,
      flow.bossContribution,
      flow.bossRepair,
      flow.reopen?.deferredBatch,
      flow.merged,
      ![undefined, group.publicationIntent?.pr].includes(flowPullRequestNumber(flow, flow.workspace)),
    ].some(Boolean),
    'Review approval and the paused or withdrawn issue before resuming Publish.'
  );
  requireThat(
    [
      group.branch === deliveryTarget(flow).branch,
      group.repository === flows.deliveryProvider(flow).config.repository.toLowerCase(),
      group.members.includes(issue.id),
      isDeepStrictEqual(group.selected.find((row) => row.issue === issue.id)?.candidate, entry.candidate),
    ].every(Boolean),
    'Restore the original shared PR selection and destination.'
  );
  await requireFinish(flows.service.projectStores, entry, last);
  requireWork(flow, entry.candidate, group, leader);
  await requireMemberOwner(flows, issue, entry.candidate.owner);
  const { attempt, runner, claim } = entry;
  return { groupId: group.id, attempt, runner, claim, leader };
}
