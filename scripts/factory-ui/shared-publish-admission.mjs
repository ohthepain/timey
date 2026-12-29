import { isDeepStrictEqual } from 'node:util';
import { BossDelivery } from './boss-delivery.mjs';
import { git, requireThat } from './common.mjs';
import { blockDefinitionId, deliveryTarget, flowPullRequestNumber, latestCurrentAttempt } from './flow-block-data.mjs';
import { flowHumanInput } from './flow-human-input.mjs';
import { savedAttemptFinish } from './flow-merge-recovery.mjs';
import { recoveryHeld, selectedCheckout, sharedPause } from './shared-delivery-recovery.mjs';
import { requireMemberOwner, requireSelectedCommits } from './shared-delivery.mjs';
import { inputDigest } from './stores/coordination.mjs';

export const sharedPublish = Symbol('sharedPublish');

export function blockedPublish(block) {
  if (block.kind !== 'publish') return false;
  const last = latestCurrentAttempt(block);
  return [last?.status === 'blocked', last === block.attempts.at(-1), last?.summary !== sharedPause].every(Boolean);
}

function recoverableLead(attempt) {
  return (
    !attempt.sharedPublishRetry &&
    [
      attempt.operationalBlocker === 'STORE_UNAVAILABLE',
      attempt.summary === 'Selected member ownership changed.',
      attempt.publicationReceipt,
    ].some(Boolean)
  );
}

export async function recoverPublishLead(flows, issueId, signal) {
  if (recoveryHeld(flows, issueId)) return;
  const flow = flows.read(flows.selected(issueId));
  const block = flow.blocks.find(blockedPublish);
  if (!block || !recoverableLead(latestCurrentAttempt(block))) return;
  return resumePausedLeader(flows, flow, signal);
}

async function resumePausedLeader(flows, flow, signal) {
  const { issueId } = flow;
  const { coordination } = flows.service.projectStores;
  const { repository } = flows.deliveryProvider(flow).config;
  const boss = new BossDelivery(coordination, repository, deliveryTarget(flow).branch);
  const target = await coordination.get(boss.key);
  if (target) return retrySelectedLead(flows, issueId, target.value, signal);
}

function retrySelectedLead(flows, issueId, { deliveries = [], deliveryGroups = {} }, signal) {
  const entry = deliveries.find((item) => item.issue === issueId);
  const group = deliveryGroups[entry?.groupId];
  if (!group) return;
  if (
    [
      entry.state !== 'paused',
      group.leader !== issueId,
      group.members.length < 2,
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
  if (!selectedCheckout(workspace, candidate)) requireAssembly(workspace, group, leader);
}

function requireAssembly(workspace, group, leader) {
  requireThat(leader, 'Restore the selected Work checkout before retrying Publish.');
  if (!group.assembly) return requireSelectedCommits(workspace, group, 'HEAD');
  requireThat(
    selectedCheckout(workspace, { ...group.assembly, branch: workspace.branch }),
    'Restore the selected assembly before retrying Publish.'
  );
}

function requireBlockedPublish(block, entry, leader) {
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
      leader ? recoverableLead(last) : last.summary === sharedPause,
    ].every(Boolean),
    'Publish was stopped, withdrawn or changed. Review this issue before resuming.'
  );
  return last;
}

export async function publishRetry(flows, issue, flow, block, entry, group) {
  const leader = group.leader === issue.id;
  const last = requireBlockedPublish(block, entry, leader);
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
      flowPullRequestNumber(flow, flow.workspace),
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
