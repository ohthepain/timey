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
  const last = block.attempts.at(-1) ?? {};
  return [last.status === 'blocked', last.summary === sharedPause, last === latestCurrentAttempt(block)].every(Boolean);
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

function sharedPublication(flow) {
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
      manifest.leader !== flow.issueId,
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

function currentSelection(flow, group) {
  const selected = group.selected.find((row) => row.issue === flow.issueId);
  if (!selected) return false;
  const works = flow.blocks.filter((block) => block.kind === 'work').map(latestCurrentAttempt);
  const { candidate } = selected;
  return [
    candidate.branch === flow.workspace.branch,
    matchesSource(flow, candidate),
    candidate.workHead === works.at(-1)?.result?.head,
    isDeepStrictEqual(candidate.checks, works.flatMap(workChecks)),
  ].every(Boolean);
}

function matchesReceipt(group, publication) {
  const receipt = group.receipt;
  if (!receipt?.delivered) return false;
  const { delivered, revision, head, target, tree } = receipt;
  return [
    receipt.pr === publication.pr,
    receipt.url === publication.url,
    isDeepStrictEqual(deliveryManifest(group), publication.sharedDelivery),
    isDeepStrictEqual(receipt.sharedDelivery, publication.sharedDelivery),
    revision,
    delivered.commit === revision,
    tree,
    delivered.tree === tree,
    isDeepStrictEqual(delivered.parents, [target, head]),
  ].every(Boolean);
}

function unrelatedBlocker(flow, block, publication = {}) {
  const last = latestCurrentAttempt(block);
  return [
    last.stopRequested,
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

export async function memberReceipt(stores, flow, block) {
  const publication = publicationForMember(flow);
  if ([!publication, unrelatedBlocker(flow, block, publication)].some(Boolean)) return;
  const group = await archivedGroup(stores, flow.issueId, latestCurrentAttempt(block).id, publication.sharedDelivery);
  if (!group) return;
  if ([matchesReceipt(group, publication), currentSelection(flow, group)].every(Boolean)) return group.receipt;
}

async function archivedGroup(stores, issueId, attempt, { repository, branch, selected }) {
  const member = selected.find((row) => row.issue === issueId);
  if (!member) return;
  const boss = new BossDelivery(stores.coordination, repository, branch);
  const group = await boss.deliveryGroup({ issueId, attempt, candidate: member.candidate });
  if (group?.state === 'delivered') return group;
}
