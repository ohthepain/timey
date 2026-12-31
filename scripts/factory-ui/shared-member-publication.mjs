import { existsSync } from 'node:fs';
import { readAttemptFinish } from './flow-merge-recovery.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { archivePending } from './flow-store.mjs';
import { memberReceipt, missingMemberMerge, recoveryHeld } from './shared-delivery-recovery.mjs';
import { sameOwner, cloneRecord, inputDigest } from './stores/coordination.mjs';

function originalResult(pending, publication) {
  const restored = cloneRecord(pending.flow);
  const block = missingMemberMerge(restored);
  const attempt = block && latestCurrentAttempt(block);
  if (!lostConfirmation(attempt)) return;
  const { status, summary } = attempt.confirmationFailure;
  delete attempt.confirmationFailure;
  Object.assign(attempt, { status, summary });
  if (equal(restored, publication.flow)) return attempt;
}

function lostConfirmation({ status, confirmationFailure } = {}) {
  return status === 'uncertain' && ['blocked', 'completed'].includes(confirmationFailure?.status);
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

async function finishPublication(stores, owner, publication, result, operationId, ready) {
  if (!(await stillOwned(stores, owner))) return;
  const { flow } = await stores.readIssue(owner.issueId);
  if (![currentPublish(flow, result.id), ready()].every(Boolean)) return;
  const saved = await publicationFlow(stores, owner, flow, publication, result);
  if ([saved, ready()].every(Boolean))
    await stores.finishAttempt(owner, { result, operationId, recoveryRevision: saved.revision });
}

function publicationFlow(stores, owner, flow, publication, result) {
  if (result.status === 'blocked') return flow.revision === publication.flow.revision ? flow : undefined;
  return restoreDestination(stores, owner, flow, publication);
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

async function pausedMember(flows, flow, owner) {
  const { repository } = flows.deliveryProvider(flow).config;
  const boss = new BossDelivery(flows.service.projectStores.coordination, repository, deliveryTarget(flow).branch);
  const target = await boss.store.get(boss.key);
  return target && matchingMember(target.value, owner);
}

function matchingMember({ deliveries = [], deliveryGroups = {} }, owner) {
  const entry = deliveries.find((item) => item.issue === owner.issueId);
  const group = deliveryGroups[entry?.groupId];
  if (!group) return false;
  return [
    entry.state === 'member',
    entry.attempt === owner.attemptId,
    entry.runner === owner.runnerId,
    entry.claim === inputDigest(owner.token),
    group.members.includes(owner.issueId),
    deliveries.some((item) => item.issue === group.leader && item.state === 'paused'),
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
  if (await validPublication(flows, publication.flow, owner, result))
    return { owner, pending, publication, result: recoveryResult(result) };
}

function recoveryResult(attempt) {
  if (attempt.status === 'blocked') return attempt;
  return { ...attempt, recoveredPublication: attempt.result.sharedDelivery.id };
}

function validPublication(flows, flow, owner, result) {
  if (result.status === 'blocked') return pausedMember(flows, flow, owner);
  return memberReceipt(flows.service.projectStores, flow, missingMemberMerge(flow));
}

export function needsMemberConfirmation(store, row) {
  const block = missingMemberMerge(row);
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

async function confirmPublication(stores, store, { owner, pending, publication, result }, ready) {
  const id = owner.issueId;
  const operationId = 'finish-' + result.id;
  const finish = () => readAttemptFinish(stores, owner);
  if (!(await finish())) await finishPublication(stores, owner, publication, result, operationId, ready);
  const receipt = await finish();
  if (!confirmed(receipt, result)) return;
  await stores.refresh({ issueIds: [id] });
  if (ready()) archivePending(store, id, { pending, publication, recovery: { operationId } });
}

function confirmed(receipt, result) {
  return receipt?.status === 'confirmed' && equal(receipt.input.result, result);
}
