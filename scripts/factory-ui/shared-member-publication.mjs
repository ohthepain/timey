import { existsSync } from 'node:fs';
import { readAttemptFinish } from './flow-merge-recovery.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { publishTarget } from './shared-publish-admission.mjs';
import { completionCurrent, currentTicketChecks, publishedAttempt } from './route-playback.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { archivePending } from './flow-store.mjs';
import { memberReceipt, missingMemberMerge, recoveryHeld, sharedPause } from './shared-delivery-recovery.mjs';
import { sameOwner, cloneRecord, inputDigest } from './stores/coordination.mjs';

function restoreAttempt(restored) {
  const block = restored.blocks.find((b) => b.kind === 'publish');
  const attempt = block && latestCurrentAttempt(block);
  if (!attempt) return;
  if (![attempt.status === 'uncertain', attempt === block.attempts.at(-1), attempt.confirmationFailure].every(Boolean))
    return;
  const { status, summary } = attempt.confirmationFailure;
  delete attempt.confirmationFailure;
  Object.assign(attempt, { status, summary });
  return attempt;
}

function originalResult(pending, publication) {
  const restored = cloneRecord(pending.flow);
  const attempt = restoreAttempt(restored);
  if (![attempt, equal(restored, publication.flow)].every(Boolean)) return;
  const { status, summary } = attempt;
  if ([status === 'blocked', summary === sharedPause].every(Boolean)) return attempt;
  if ([status === 'completed', missingMemberMerge(restored)].every(Boolean))
    return { ...attempt, recoveredPublication: attempt.result.sharedDelivery.id };
}

function compatibleOwner(snapshot, owner) {
  return owner && (!snapshot.owner || sameOwner(snapshot.owner, owner));
}

async function originalClaim(stores, issueId, attemptId) {
  const begin = await stores.coordination.get('operations/attempt-' + attemptId);
  if (!begin) return;
  const { owner = {}, status, kind } = begin.value;
  if (
    [
      kind === 'begin-attempt',
      status === 'confirmed',
      owner.runnerId === stores.runnerId,
      owner.issueId === issueId,
      owner.attemptId === attemptId,
    ].every(Boolean)
  )
    return owner;
}

function unchanged(store, id, pending, publication) {
  return [
    !store.flushes.has(id),
    store.pendingFlow(id) === pending,
    equal(store.flowPublication(id), publication),
  ].every(Boolean);
}

async function stillOwned(stores, owner) {
  const { issueId } = owner;
  const claim = (await stores.coordination.get('claims/' + issueId))?.value;
  if (!sameOwner(claim, owner)) return;
  return !claim.stopRequested && !(await stores.commands(owner)).length;
}

function finishBasis(stores, flow, { owner, publication, result, target }) {
  return target
    ? pauseChecks(stores, flow, publication.flow, result, target)
    : restoreDestination(stores, owner, flow, publication);
}

async function finishPublication(stores, recovery, operationId, ready) {
  const { owner, result } = recovery;
  if (!(await stillOwned(stores, owner))) return;
  const { flow } = await stores.readIssue(owner.issueId);
  if (![currentPublish(flow, result.id), ready()].every(Boolean)) return;
  const basis = await finishBasis(stores, flow, recovery);
  if ([basis, ready()].every(Boolean))
    await stores.finishAttempt(owner, {
      result,
      operationId,
      recoveryRevision: basis.revision,
      recoveryChecks: basis.recoveryChecks,
    });
}

function currentPublish(flow, id) {
  const block = flow.blocks.find((b) => b.kind === 'publish');
  if (!block) return false;
  const last = latestCurrentAttempt(block);
  if (!last) return false;
  return [
    last.status === 'running',
    last === block.attempts.at(-1),
    last.id === id,
    !last.stopRequested,
    !last.pauseRequestedAt,
  ].every(Boolean);
}

function matchingSource(flow, saved) {
  const work = (entry) => entry.blocks.filter((block) => block.kind === 'work').map(latestCurrentAttempt);
  return [
    saved.destination,
    equal({ ...flow.workspace, pr: saved.workspace.pr }, saved.workspace),
    equal(work(flow), work(saved)),
    equal(flow.sourceCheckpoint, saved.sourceCheckpoint),
    equal(flow.target, saved.target),
    !flow.merged,
    !flow.discarded,
    !flow.blockingErrors?.some((error) => !error.resolvedAt && !error.resolution),
  ].every(Boolean);
}

async function restoreDestination(stores, owner, flow, publication) {
  const { workspace, destination, revision } = publication.flow;
  if (!matchingSource(flow, publication.flow)) return;

  if (
    [
      equal(flow.destination, destination),
      equal(flow.workspace, workspace),
      [revision, revision + 1].includes(flow.revision),
    ].every(Boolean)
  )
    return flow;
  if (flow.revision !== revision) return;
  return stores.saveFlow({
    issueId: owner.issueId,
    flow: { ...flow, workspace, destination },
    expectedRevision: revision,
    owner,
    operationId: 'restore-publish-' + owner.attemptId,
  });
}

async function pauseChecks(stores, flow, saved, result, target) {
  const block = flow.blocks.find((b) => b.kind === 'publish');
  const running = latestCurrentAttempt(block);
  if (
    ![
      flow.issueId === saved.issueId,
      flow.revision === saved.revision,
      block.id === saved.blocks.find((b) => b.kind === 'publish').id,
      running.startedAt === result.startedAt,
      running.playbackGeneration === result.playbackGeneration,
      equal(running.playbackChecks, result.playbackChecks),
      !result.stopRequested,
      !result.pauseRequestedAt,
      result.endedAt,
    ].every(Boolean)
  )
    return;
  return playbackBasis(stores, flow, running, target);
}

async function playbackBasis(stores, flow, running, target) {
  const checks = running.playbackChecks ?? [
    { key: 'route-playback/' + flow.issueId, generation: running.playbackGeneration ?? null },
  ];
  const expected = await currentTicketChecks(stores.coordination, checks);
  if ([expected, await completionCurrent(stores, flow, running)].every(Boolean))
    return { revision: flow.revision, recoveryChecks: [...expected, { key: target.key, revision: target.revision }] };
}

function pausedMember({ deliveries = [], deliveryGroups = {} }, flow, owner) {
  const entry = deliveries.find((e) => e.issue === owner.issueId);
  const group = deliveryGroups[entry?.groupId];
  if (!group) return;
  const lead = deliveries.find((e) => e.issue === group.leader);
  if (!lead) return;
  const block = flow.blocks.find((b) => b.kind === 'publish');
  return [
    entry.state === 'member',
    entry.attempt === owner.attemptId,
    entry.blockId === block.id,
    entry.runner === owner.runnerId,
    entry.claim === inputDigest(owner.token),
    entry.playbackGeneration === latestCurrentAttempt(block).playbackGeneration,
    group.members.includes(owner.issueId),
    lead.state === 'paused',
    lead.groupId === entry.groupId,
    !group.pr,
    !group.receipt,
  ].every(Boolean);
}

async function pendingRecovery(flows, id, pending) {
  const { store, service } = flows;
  const stores = service.projectStores;

  const publication = store.flowPublication(id);
  const result = originalResult(pending, publication);
  if (!result) return;
  const owner = await originalClaim(stores, id, result.id);
  if (![pending, publication].every((snapshot) => compatibleOwner(snapshot, owner))) return;
  const recovery = { owner, pending, publication, result };
  if (result.status === 'blocked') return pausedRecovery(flows, recovery);
  return completedRecovery(stores, recovery);
}

async function completedRecovery(stores, recovery) {
  const { publication } = recovery;
  const block = missingMemberMerge(publication.flow);
  return (await memberReceipt(stores, publication.flow, block)) ? recovery : undefined;
}

async function pausedRecovery(flows, recovery) {
  const { pending, publication, owner } = recovery;
  const id = owner.issueId;
  if (![pending, publication].every((snapshot) => snapshot.owner?.issueId === id && snapshot.flow.issueId === id))
    return;
  const target = await publishTarget(flows, publication.flow);
  if (target && pausedMember(target.value, publication.flow, owner)) return { ...recovery, target };
}

export function needsMemberConfirmation(store, row) {
  const { status, recoveredPublication } = publishedAttempt(row) ?? {};
  if (status === 'completed') return [recoveredPublication, missingMemberMerge(row)].every(Boolean);
  if (status !== 'uncertain') return false;
  return existsSync(store.publicationPath(row.issueId));
}

export async function recoverMemberPublication(flows, { id }, signal) {
  const candidate = flows.store.pendingFlow(id);
  if (![candidate, existsSync(flows.store.publicationPath(id))].every(Boolean)) return;
  const recovery = await pendingRecovery(flows, id, candidate);
  if (!recovery) return;
  const { pending, publication } = recovery;
  const { service, store } = flows;
  const stores = service.projectStores;
  const ready = () => !signal.aborted && !recoveryHeld(flows, id) && unchanged(store, id, pending, publication);
  if (!ready()) return;
  service.ownServer();
  return confirmPublication(stores, store, recovery, ready);
}

async function confirmPublication(stores, store, recovery, ready) {
  const { owner, pending, publication, result } = recovery;
  const id = owner.issueId;
  const operationId = 'finish-' + result.id;
  const finish = () => readAttemptFinish(stores, owner);
  if (!(await finish())) await finishPublication(stores, recovery, operationId, ready);
  const receipt = await finish();
  if (!confirmed(receipt, result)) return;
  await stores.refresh({ issueIds: [id] });
  if (ready()) archivePending(store, id, { pending, publication, recovery: { operationId } });
}

function confirmed(receipt, result) {
  return receipt?.status === 'confirmed' && equal(receipt.input.result, result);
}
