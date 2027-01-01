import { existsSync } from 'node:fs';
import { readAttemptFinish } from './flow-merge-recovery.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { flowHumanInput } from './flow-human-input.mjs';
import { publishTarget } from './shared-publish-admission.mjs';
import { completionCurrent, currentTicketChecks } from './route-playback.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { archivePending } from './flow-store.mjs';
import { memberReceipt, missingMemberMerge, recoveryHeld, sharedPause } from './shared-delivery-recovery.mjs';
import { sameOwner, cloneRecord, inputDigest } from './stores/coordination.mjs';

function uncertainPublish(flow) {
  const block = flow.blocks.find((b) => b.kind === 'publish');
  if (!block) return;
  const last = latestCurrentAttempt(block);
  if ([last?.status === 'uncertain', last === block.attempts.at(-1)].every(Boolean)) return block;
}

function pausedResult(pending, publication) {
  const restored = cloneRecord(pending.flow);
  const block = uncertainPublish(restored);
  if (!block) return;
  const attempt = latestCurrentAttempt(block);
  const { confirmationFailure: failure = {} } = attempt;
  if (
    ![
      failure.message,
      failure.status === 'blocked',
      failure.summary === sharedPause,
      attempt.summary === 'Result confirmation failed: ' + failure.message,
      Number.isSafeInteger(publication.generation),
      pending.generation === publication.generation + 1,
      attempt.endedAt,
      !attempt.result,
      !attempt.publicationReceipt,
      !attempt.stopRequested,
      !attempt.pauseRequestedAt,
      !attempt.inputRequestedAt,
      !attempt.reconciledAt,
    ].every(Boolean)
  )
    return;
  delete attempt.confirmationFailure;
  Object.assign(attempt, { status: 'blocked', summary: sharedPause });
  if (equal(restored, publication.flow)) return attempt;
}

function originalResult(pending, publication) {
  const restored = cloneRecord(pending.flow);
  const block = missingMemberMerge(restored);
  const attempt = block && latestCurrentAttempt(block);
  if (!lostConfirmation(attempt)) return;
  const { status, summary } = attempt.confirmationFailure;
  delete attempt.confirmationFailure;
  Object.assign(attempt, { status, summary });
  if (equal(restored, publication.flow)) return { ...attempt, recoveredPublication: attempt.result.sharedDelivery.id };
}

function lostConfirmation({ status, confirmationFailure } = {}) {
  return status === 'uncertain' && confirmationFailure?.status === 'completed';
}

function compatibleOwner(snapshot, owner) {
  if (!owner) return false;
  if (!snapshot.owner) return true;
  return sameClaim(snapshot.owner, owner);
}

function sameClaim(claim, owner) {
  return sameOwner(claim, owner) && claim.issueId === owner.issueId;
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
  if (!sameClaim(claim, owner)) return;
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
  const { flow, closed } = await stores.readIssue(owner.issueId);
  if (![!closed, currentPublish(flow, result.id), ready()].every(Boolean)) return;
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
    equal(work(flow), work(saved)),
    equal(flow.sourceCheckpoint, saved.sourceCheckpoint),
    equal(flow.target, saved.target),
    !flow.merged,
    !flow.discarded,
    !flow.blockingErrors?.some((error) => !error.resolvedAt && !error.resolution),
  ].every(Boolean);
}

function matchingPublication(flow, saved) {
  return [
    saved.destination,
    matchingSource(flow, saved),
    equal({ ...flow.workspace, pr: saved.workspace.pr }, saved.workspace),
  ].every(Boolean);
}

async function restoreDestination(stores, owner, flow, publication) {
  const { workspace, destination, revision } = publication.flow;
  if (!matchingPublication(flow, publication.flow)) return;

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

function sameRunningPublish(flow, checkpoint, result) {
  const block = flow.blocks.find((b) => b.kind === 'publish');
  if (!currentPublish(flow, result.id)) return;
  const last = latestCurrentAttempt(block);
  const { destination = {}, workspace = {} } = flow;
  const saved = checkpoint.blocks.find((b) => b.kind === 'publish');
  if (
    [
      block.id === saved.id,
      flow.revision === checkpoint.revision,
      matchingSource(flow, checkpoint),
      equal(flow.destination, checkpoint.destination),
      workspace.branch,
      equal(flow.workspace, checkpoint.workspace),
      !destination.pr,
      !workspace.pr,
      !flowHumanInput(flow),
      !last.inputRequestedAt,
      !last.endedAt,
      !last.result,
      !last.publicationReceipt,
      last.startedAt === result.startedAt,
      last.playbackGeneration === result.playbackGeneration,
      saved.attempts.at(-1).id === result.id,
    ].every(Boolean)
  )
    return block;
}

async function pauseChecks(stores, flow, saved, result, target) {
  const block = sameRunningPublish(flow, saved, result);
  if (!block) return;
  const running = latestCurrentAttempt(block);
  if (
    ![
      flow.issueId === saved.issueId,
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

function pausedMember({ deliveries = [], deliveryGroups = {} } = {}, flow, owner) {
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
    group.id === entry.groupId,
    !group.pr,
    !group.receipt,
  ].every(Boolean);
}

function checkpointResult(pending, publication) {
  return pausedResult(pending, publication) ?? originalResult(pending, publication);
}

async function pendingRecovery(flows, id, pending) {
  const { store, service } = flows;
  const stores = service.projectStores;

  const publication = store.flowPublication(id);
  const result = checkpointResult(pending, publication);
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
  const { publication, owner } = recovery;
  const target = await publishTarget(flows, publication.flow);
  if (!pausedMember(target?.value, publication.flow, owner)) return;
  if (await safePause(flows.service.projectStores, target.value, recovery)) return { ...recovery, target };
}

async function safePause(stores, { deliveries, deliveryGroups, writes = {} }, { pending, publication, owner }) {
  const entry = deliveries.find((e) => e.issue === owner.issueId);
  const group = deliveryGroups[entry.groupId];
  if (writes[owner.attemptId]) return false;
  if (group.publicationPending) return [pending.owner, publication.owner].every(Boolean);
  const dispatches = await stores.coordination.list('delivery-dispatch/');
  return !dispatches.some(({ value }) => value.attempt === owner.attemptId);
}

export function needsMemberConfirmation(store, row) {
  const block = missingMemberMerge(row) ?? uncertainPublish(row);
  if (!block) return false;
  const attempt = latestCurrentAttempt(block);
  if (attempt.status === 'completed') return Boolean(attempt.recoveredPublication);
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
