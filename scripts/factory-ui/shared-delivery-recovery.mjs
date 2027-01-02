import { matchesDeliveredMerge } from './issue-resolution.mjs';
import { isDeepStrictEqual } from 'node:util';
import { memberReceiptError } from './block-errors.mjs';
import { commitIdentity } from './flow-merge-identity.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget, flowPullRequestNumber, latestCurrentAttempt } from './flow-block-data.mjs';
import { flowHumanInput } from './flow-human-input.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { deliveryManifest } from './shared-delivery.mjs';

export const sharedPause = 'The shared PR paused. Resume the lead issue before continuing.';
export const memberRecovery = Symbol('memberRecovery');

export function pausedSharedMerge(block) {
  if (block?.kind !== 'merge') return false;
  const last = latestCurrentAttempt(block);
  if ([!last, last !== block.attempts.at(-1)].some(Boolean)) return false;
  return resumableAttempt(block, last);
}

export function missingMemberMerge(flow) {
  const merge = flow.blocks.find((b) => b.kind === 'merge');
  if (merge?.attempts.length !== 0) return;
  const publish = flow.blocks.find((b) => b.kind === 'publish');
  if (publish && sharedAttempt(publish, flow.issueId)) return publish;
}

function sharedAttempt(publish, issueId) {
  const last = latestCurrentAttempt(publish);
  if (!last || last !== publish.attempts.at(-1)) return false;
  return memberAttempt(last, issueId);
}

function memberAttempt(last, issueId) {
  const { confirmationFailure = {} } = last;
  if (confirmationFailure.status === 'blocked')
    return last.status === 'uncertain' && confirmationFailure.summary === sharedPause;
  const { result = {}, sharedMember } = last;
  const { sharedDelivery: { members = [] } = {} } = result;
  return [['completed', 'uncertain'].includes(last.status), sharedMember || members.includes(issueId)].every(Boolean);
}

function databaseTimeout({ postgresReason, summary }) {
  if (postgresReason) return ['pool-timeout', 'connection-timeout'].includes(postgresReason);
  return (
    summary === 'Factory timed out waiting for a free database connection while running "Read Factory store record".'
  );
}

function storeTimeout(block, attempt) {
  return [
    block.kind === 'merge',
    attempt.status === 'blocked',
    attempt.operationalBlocker === 'STORE_UNAVAILABLE',
    databaseTimeout(attempt),
  ].every(Boolean);
}

function resumableAttempt(block, last) {
  if (last.status === 'blocked') return last.summary === sharedPause || storeTimeout(block, last);
  return ['running', 'uncertain'].includes(last.status);
}

export function recoveryHeld(flows, issueId) {
  const playback = flows.autoplay.get(issueId);
  return [
    playback?.userPaused,
    ['playing', 'waiting'].includes(playback?.mode),
    flows.service.fixer?.isIssueHeld?.(issueId),
    flows.active.has(issueId),
    flows.mergeResumes.has(issueId),
  ].some(Boolean);
}

export function sharedPublication(flow) {
  const publish = flow.blocks.find((block) => block.kind === 'publish');
  if (!publish) return;
  const saved = latestCurrentAttempt(publish);
  if (saved?.status !== 'completed') return;
  return saved.result;
}

function publicationForMember(flow) {
  const publication = sharedPublication(flow);
  const manifest = publication?.sharedDelivery;
  if (!manifest) return;
  if (
    [
      manifest.members.length > 1,
      manifest.members.includes(flow.issueId),
      deliveryTarget(flow).branch === manifest.branch,
      publication.pr === flowPullRequestNumber(flow, flow.workspace),
    ].every(Boolean)
  )
    return publication;
}

function workChecks(work) {
  return work?.result?.focusedTests ?? [];
}

export function selectedCheckout(workspace, candidate) {
  const head = commitIdentity(workspace, 'HEAD');
  return [workspace.branch === candidate.branch, head.commit === candidate.commit, head.tree === candidate.tree].every(
    Boolean
  );
}

function matchesSource({ workspace, sourceCheckpoint }, candidate) {
  if (!sourceCheckpoint) return selectedCheckout(workspace, candidate);
  return [sourceCheckpoint.head === candidate.commit, sourceCheckpoint.tree === candidate.tree].every(Boolean);
}

export function recoveryCandidate(receipt, issueId, candidate) {
  if (receipt.sharedDelivery.leader !== issueId) return candidate;
  return { ...candidate, commit: receipt.head, tree: receipt.tree };
}

function currentSelection(flow, group) {
  const selected = group.selected.find((row) => row.issue === flow.issueId);
  if (!selected) return false;
  const works = flow.blocks.filter((block) => block.kind === 'work').map(latestCurrentAttempt);
  const { candidate } = selected;
  return [
    candidate.branch === flow.workspace.branch,
    matchesSource(flow, recoveryCandidate(group.receipt, flow.issueId, candidate)) || matchesSource(flow, candidate),
    candidate.workHead === works.at(-1)?.result?.head,
    isDeepStrictEqual(candidate.checks, works.flatMap(workChecks)),
  ].every(Boolean);
}

function matchesReceipt(group = {}, publication) {
  const receipt = group.receipt;
  if (!receipt?.delivered) return false;

  return [
    receipt.pr === publication.pr,
    receipt.url === publication.url,
    isDeepStrictEqual(deliveryManifest(group), publication.sharedDelivery),
    isDeepStrictEqual(receipt.sharedDelivery, publication.sharedDelivery),
    matchesDeliveredMerge(receipt),
  ].every(Boolean);
}

function currentAttempt(flow, kind) {
  const block = flow.blocks.findLast((row) => row.kind === kind);
  return block && latestCurrentAttempt(block);
}

function selectedWork(flow, group) {
  const work = currentAttempt(flow, 'work');
  const { candidate } = group.selected.find((row) => row.issue === flow.issueId) ?? {};
  if (![candidate, work?.result].every(Boolean)) return false;
  return [
    work.status === 'completed',
    work.id,
    candidate.workAttempt === work.id,
    candidate.workHead === work.result.head,
    candidate.workHead,
    [candidate.workHead !== candidate.commit, candidate.tree === work.result.tree].some(Boolean),
  ].every(Boolean);
}

function matchesIntent({ mergeIntent, branch, receipt }, attempt) {
  if (!mergeIntent) return true;
  const expected = { ...receipt, branch, attempt };
  return ['attempt', 'pr', 'url', 'branch', 'head', 'target', 'tree', 'sharedDelivery'].every((key) =>
    isDeepStrictEqual(mergeIntent[key], expected[key])
  );
}

export function verifiedSharedLeader(group, leaderFlow, memberFlow, owner) {
  if (![group.receipt, leaderFlow.issueId === group.leader].every(Boolean)) return false;
  const { leader, receipt, memberAttempts = {}, pr } = group;
  const last = currentAttempt(leaderFlow, 'merge');
  if (![last?.result, pr].every(Boolean)) return false;
  return [
    last.id,
    last.status === 'completed',
    memberAttempts[leader] === last.id,
    leader !== owner.issueId,
    memberAttempts[owner.issueId] === owner.attemptId,
    group.members.includes(leader),
    matchesIntent(group, last.id),
    matchesReceipt(group, pr),
    pr.head === receipt.head,
    pr.target === group.branch,
    isDeepStrictEqual(sharedPublication(memberFlow), pr),
    isDeepStrictEqual(sharedPublication(leaderFlow), pr),
    selectedWork(memberFlow, group),
    Object.entries(receipt).every(([key, value]) => isDeepStrictEqual(last.result[key], value)),
  ].every(Boolean);
}

function unrelatedBlocker(flow, block, publication = {}) {
  const last = latestCurrentAttempt(block);
  return [
    last.stopRequested,
    last.result?.mergeConfirmation,
    last.confirmationFailure,
    last.operationalBlocker && !storeTimeout(block, last),
    last.pauseRequestedAt,
    last.factoryBlocker,
    flowHumanInput(flow),
    mergedDelivery(flow),
    flow.bossBatchKilled,
    flow.bossBatch,
    flow.bossContribution,
    flow.bossRepair,
    flow.reopen?.deferredBatch,
    flow.blockingErrors?.some(
      (error) => !error.resolvedAt && !error.resolution && !memberReceiptError(error, flow.issueId, publication.pr)
    ),
  ].some(Boolean);
}

function interruptedMember(group, issueId, attempt) {
  if (attempt.recoveringDelivery) return attempt.recoveringDelivery === group.id;
  const { mergeIntent = {}, memberAttempts = {} } = group;
  if (issueId === group.leader) return mergeIntent.attempt === attempt.id;
  return [attempt.summary === sharedPause, memberAttempts[issueId] === attempt.id].some(Boolean);
}

function publishedMember(group, id, publication, block) {
  const last = latestCurrentAttempt(block);
  if (storeTimeout(block, last))
    return [
      id !== group.leader,
      publication.target === group.branch,
      publication.head === group.receipt.head,
      isDeepStrictEqual(group.pr, publication),
    ].every(Boolean);
  if (block.kind !== 'publish') return true;
  return group.leader !== id && isDeepStrictEqual(group.pr, publication);
}

export async function memberReceipt(stores, flow, block) {
  const publication = publicationForMember(flow);
  if ([!publication, unrelatedBlocker(flow, block, publication)].some(Boolean)) return;
  const group = await archivedGroup(stores, flow.issueId, latestCurrentAttempt(block).id, publication.sharedDelivery);
  if (!matchesReceipt(group, publication)) return;

  if (
    [
      publishedMember(group, flow.issueId, publication, block),
      interruptedMember(group, flow.issueId, latestCurrentAttempt(block)),
      currentSelection(flow, group),
    ].every(Boolean)
  )
    return group.receipt;
}

async function archivedGroup(stores, issueId, attempt, { repository, branch, selected }) {
  const member = selected.find((row) => row.issue === issueId);
  if (!member) return;
  const boss = new BossDelivery(stores.coordination, repository, branch);
  const group = await boss.deliveryGroup({ issueId, attempt, candidate: member.candidate });
  if (group?.state === 'delivered') return group;
}
