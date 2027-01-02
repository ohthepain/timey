import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { deliveryTargetKey } from '../boss-ready-delivery.mjs';
import { archivePending, flowSaveId } from '../flow-store.mjs';
import { savedGitConnection } from '../git-connection.mjs';
import { currentMergeAttempt } from '../merge-checkpoint.mjs';
import {
  memberReceipt,
  pausedSharedMerge,
  recoveryHeld,
  sharedPublication,
  verifiedSharedLeader,
} from '../shared-delivery-recovery.mjs';
import { assertStoreState, inputDigest, sameOwner, cloneRecord } from './coordination.mjs';

function requireEvidence(ok, reason) {
  assertStoreState(Boolean(ok), 'STORE_RECOVERY_HELD', 'Kept the shared Merge checkpoint. ' + reason);
}

function confirmed(record, owner) {
  if (!record) return false;
  const { value } = record;
  const { kind, status, id, input, inputHash } = value;
  return [
    kind === 'recover-attempt',
    status === 'confirmed',
    id === 'shared-recovery-' + owner.attemptId,
    value.runnerId === owner.runnerId,
    owner.runnerId,
    owner.token,
    owner.attemptId,
    input?.issueId === owner.issueId,
    sameOwner(owner, { ...input, token: input?.ownerToken }),
    inputHash === inputDigest({ kind, input }),
  ].every(Boolean);
}

function checkpointMatches(snapshot, owner, flow) {
  const local = structuredClone(snapshot.flow);
  const attempt = currentMergeAttempt(local, owner);
  const recovered = currentMergeAttempt(flow, owner);
  if (![attempt, snapshot.owner].every(Boolean)) return false;
  const block = local.blocks.find((b) => b.attempts.at(-1) === attempt);
  if (
    ![
      sameOwner(snapshot.owner, owner),
      snapshot.owner.issueId === owner.issueId,
      Number.isSafeInteger(snapshot.generation),
      snapshot.generation > 0,
      local.revision + 1 === flow.revision,
      pausedSharedMerge(block),
      ['running', 'blocked'].includes(attempt.status),
      !attempt.result,
      !attempt.stopRequested,
      !attempt.pauseRequestedAt,
      !attempt.inputRequestedAt,
      !attempt.confirmationFailure,
      !attempt.factoryBlocker,
      !snapshot.rebasedOn,
      !snapshot.owner.stopRequested,
      !attempt.reconciledAt,
      !attempt.reconciliation,
      !(attempt.status === 'running' && attempt.operationalBlocker),
    ].every(Boolean)
  )
    return false;
  restoreProgress(attempt, recovered);
  local.revision = flow.revision;
  return equal(local, flow);
}

function restoreProgress(attempt, recovered) {
  for (const key of [
    'status',
    'summary',
    'endedAt',
    'output',
    'operationalBlocker',
    'postgresReason',
    'lastActiveAt',
    'phase',
    'step',
    'stepStartedAt',
    'evidence',
  ]) {
    delete attempt[key];
    if (Object.hasOwn(recovered, key)) attempt[key] = recovered[key];
  }
  Object.assign(attempt, { reconciledAt: recovered.reconciledAt, reconciliation: recovered.reconciliation });
}

function read(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function localEvidence(store, issueId) {
  return {
    pending: read(join(store.root, '.issues/store-runtime/pending-flows', issueId + '.json')),
    publication: read(store.publicationPath(issueId)),
  };
}

function checkLocal(flows, pending, files, owner, flow) {
  const { issueId } = owner;
  requireEvidence(
    !recoveryHeld(flows, issueId) && !flows.store.flushes.has(issueId),
    'A pause, active runner or pending write prevents recovery.'
  );
  requireEvidence(
    flows.store.pendingFlow(issueId) === pending &&
      equal(cloneRecord(pending), files.pending) &&
      equal(files, localEvidence(flows.store, issueId)),
    'The checkpoint or its publication changed.'
  );
  requireEvidence(equal(read(flows.store.path(issueId)), flow), 'Refresh the authoritative flow before recovery.');
}

function evidenceKeys(owner, manifest, files) {
  const { issueId, attemptId } = owner;
  return [
    'operations/' + encodeURIComponent('shared-recovery-' + attemptId),
    'flows/' + issueId,
    'boss/deliveries/' + manifest.id,
    'flows/' + manifest.leader,
    deliveryTargetKey(manifest),
    'claims/' + issueId,
    'operations/' + encodeURIComponent('finish-' + attemptId),
    ...new Set(
      [files.pending, files.publication]
        .filter(Boolean)
        .map(({ flow }) => 'operations/' + flowSaveId(flow, flow.revision))
    ),
  ];
}

function checkPublication(files, owner, flow) {
  const { publication, pending } = files;
  if (publication)
    requireEvidence(
      [
        publication.generation <= pending.generation,
        checkpointMatches(publication, owner, flow),
        publication.generation !== pending.generation || equal(publication, pending),
      ].every(Boolean),
      'The in-flight publication differs.'
    );
}

function checkWrites(target, claim, finish, owner) {
  requireEvidence(target, 'Missing delivery target.');
  const state = target.value;
  requireEvidence(
    [
      state.writes,
      !claim,
      !finish,
      !state.writes?.[owner.attemptId],
      state.holder !== owner.attemptId,
      state.active?.includes(owner.attemptId) === false,
    ].every(Boolean),
    'A claim, finish or delivery write is outstanding.'
  );
}

function validate(records, files, owner) {
  const [recovery, current, archive, leader, target, claim, finish, ...saves] = records;
  requireEvidence(!saves.some((row) => row?.value.status === 'pending'), 'A flow save is still pending.');
  requireEvidence(confirmed(recovery, owner), 'Missing or mismatched confirmed recovery operation.');
  requireEvidence(current, 'Missing authoritative flow.');
  const flow = current.value;
  checkReconciliation(flow, owner, recovery);
  requireEvidence(checkpointMatches(files.pending, owner, flow), 'The pending flow has conflicting edits.');
  checkPublication(files, owner, flow);
  checkWrites(target, claim, finish, owner);
  requireEvidence([archive, leader].every(Boolean), 'Missing delivery archive or leader flow.');
  const group = archive.value;
  requireEvidence(
    [group.branch === target.value.branch, group.repository === target.value.repository].every(Boolean),
    'The destination changed.'
  );
  requireEvidence(
    verifiedSharedLeader(group, leader.value, flow, owner),
    'The archive, Work selection or leader result differs.'
  );
  return { flow, group, recovery, leader: leader.value };
}

function checkReconciliation(flow, owner, recovery) {
  const attempt = currentMergeAttempt(flow, owner);
  requireEvidence(
    [
      attempt?.status === 'uncertain',
      attempt?.reconciledAt,
      attempt?.reconciliation === recovery.value.input.reason,
    ].every(Boolean),
    'The authoritative Merge does not match recovery.'
  );
}

export async function reconcileSharedCheckpoint(flows, stores, issueId, signal) {
  const { store } = flows;
  const pending = store.pendingFlow(issueId);
  if (!pending) return false;
  const { sharedDelivery: manifest } = sharedPublication(pending.flow) ?? {};
  if (!manifest) return false;
  return checkOwner(flows, stores, { issueId, pending, manifest }, signal);
}

async function checkOwner(flows, stores, { issueId, pending, manifest }, signal) {
  if (manifest.leader === issueId) return false;
  const files = localEvidence(flows.store, issueId);
  requireEvidence(files.pending, 'Missing local checkpoint.');
  const { owner } = files.pending;
  requireEvidence([owner?.issueId === issueId, equal(owner, pending.owner)].every(Boolean), 'The local owner changed.');
  const { coordination } = stores;
  const claim = await coordination.get('claims/' + issueId);
  if (claim) {
    requireEvidence(
      [sameOwner(claim.value, owner), claim.value.issueId === issueId].every(Boolean),
      'Another attempt holds this issue.'
    );
    return false;
  }
  return retireShared(flows, stores, { manifest, files, owner, pending }, signal);
}

async function retireShared(flows, stores, { manifest, files, owner, pending }, signal) {
  const { issueId } = owner;
  const { store } = flows;
  const { coordination } = stores;
  const keys = evidenceKeys(owner, manifest, files);
  const records = await coordination.getMany(keys);
  const evidence = validate(records, files, owner);
  const { flow, group } = evidence;

  const block = flow.blocks.find((b) => b.kind === 'merge');
  requireEvidence(
    equal(await memberReceipt(stores, flow, block), group.receipt),
    'The delivery receipt or current candidate differs.'
  );
  const commands = await coordination.list('commands/' + issueId + '/');
  requireEvidence(
    !commands.some(({ value }) => value.attemptId === owner.attemptId && value.status === 'requested'),
    'The runner has pending commands.'
  );
  await stores.refresh({ issueIds: [issueId] });
  requireEvidence(
    equal(records, await coordination.getMany(keys)),
    'Ownership or shared evidence changed during recovery.'
  );
  signal.throwIfAborted();
  const issue = flows.selected(issueId);
  requireEvidence(
    [!issue.closed, issue.state !== 'needs-approval'].every(Boolean),
    'The issue closed or needs approval.'
  );
  requireEvidence(savedGitConnection(store.root)?.repository === group.repository, 'The repository changed.');
  checkLocal(flows, pending, files, owner, flow);
  archivePending(store, issueId, { ...files, ...evidence, pending });
  return true;
}
