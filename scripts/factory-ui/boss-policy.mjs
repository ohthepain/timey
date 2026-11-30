import { randomUUID } from 'node:crypto';
import { requireThat } from './common.mjs';
import { eligibleAutomaticUpload } from './stores/asset-cleanup.mjs';

const idPattern = /^[a-f0-9-]{36}$/;
const cleanupKind = 'boss-automatic-asset-cleanup';

function requireOperationId(id) {
  requireThat(idPattern.test(id), 'Use a stable coordination operation identity.');
}

export function approveBossPolicy(boss, { id, branchAssignments, automaticCleanup }) {
  requireOperationId(id);
  requireThat(
    [branchAssignments, automaticCleanup].every((value) => typeof value === 'boolean'),
    'Choose the standing policy permissions.'
  );
  return boss.update((target) => {
    requireThat(target.managed, 'Enable coordination for this target before approving its standing policy.');
    if (target.policy?.id === id) return;
    target.policy = {
      id,
      issuer: 'Project operator',
      recipient: 'The Boss',
      scope: boss.scope,
      reason: 'Approved standing policy',
      branchAssignments,
      automaticCleanup,
      approvedAt: boss.store.now(),
    };
  });
}

async function allowedPolicy(boss, permission) {
  const policy = (await boss.store.get(boss.key))?.value.policy;
  requireThat(policy?.[permission], 'This action requires an approved Boss standing policy.');
  return policy;
}

async function existingOperation(store, id) {
  return store.get('operations/' + encodeURIComponent(id));
}

export async function scheduleBossAssetCleanup(boss, project, { id, sha256, bytes }) {
  requireOperationId(id);
  requireThat(
    /^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(bytes) && bytes >= 0,
    'Choose the exact asset digest and byte count.'
  );
  const operation = await existingOperation(boss.store, id);
  const policy = await allowedPolicy(boss, 'automaticCleanup');
  const candidate = operation
    ? operation.value.input.candidate
    : await eligibleAutomaticUpload(project, project.assetUploadRegistry(), { sha256, bytes });
  requireThat(candidate, 'The exact S3 asset is not currently eligible for automatic deletion.');
  return boss.store.operation(id, cleanupKind, {
    issuer: 'Project operator',
    recipient: 'The Boss',
    scope: boss.scope,
    reason: 'Schedule already-eligible automatic asset cleanup',
    policy: policy.id,
    targetKey: boss.key,
    asset: { sha256, bytes },
    candidate,
  });
}

async function cleanupAuthorized(store, input) {
  const record = await store.get(input.targetKey);
  const policy = record?.value.policy;
  return [policy?.automaticCleanup, policy?.id === input.policy].every(Boolean);
}

export async function runBossAssetCleanups(store, registry, collect) {
  const operations = await store.listPendingOperations((row) =>
    row.value.kind === cleanupKind && row.value.status === 'pending' ? row : undefined
  );
  for (const operation of operations) await runAssetCleanup(store, registry, operation, collect);
}

async function saveCleanup(store, record, changes) {
  const { key, revision, value } = record;
  try {
    const saved = await store.commit(
      value.id + '/' + randomUUID(),
      [{ key, revision }],
      [{ key, value: { ...value, ...changes } }]
    );
    return saved.records.find((row) => row.key === key);
  } catch (error) {
    if (error.code !== 'STORE_CONFLICT') throw error;
  }
}

function finishCleanup(store, claimed, result) {
  return saveCleanup(store, claimed, { status: 'confirmed', result, confirmedAt: store.now() });
}

async function observedDeletion(registry, { asset, candidate }) {
  const key = candidate.key.replace('artifact-uploads/', 'asset-deletions/');
  const record = await registry.get(key);
  const deleted = record?.value.object;
  return [deleted?.sha256 === asset.sha256, deleted?.bytes === asset.bytes].every(Boolean);
}

function confirmedDeletion() {
  return { status: 'deleted', reason: 'The automatic collector confirmed deletion.' };
}

async function runAssetCleanup(store, registry, record, collect) {
  const { ownership } = record.value;
  if (ownership) return reconcileCleanup(store, registry, record);
  const expiresAt = new Date(Date.parse(store.now()) + 10 * 60_000).toISOString();
  const claimed = await saveCleanup(store, record, { ownership: { runnerId: store.runnerId, expiresAt } });
  if (claimed) await collectClaimedCleanup(store, registry, claimed, collect);
}

async function reconcileCleanup(store, registry, record) {
  const { input, ownership } = record.value;
  if (ownership.expiresAt > store.now()) return;
  const result = (await observedDeletion(registry, input))
    ? confirmedDeletion()
    : { status: 'interrupted', reason: 'The original collector stopped. The exact deletion remains unconfirmed.' };
  return finishCleanup(store, record, result);
}

async function collectClaimedCleanup(store, registry, claimed, collect) {
  const { input } = claimed.value;
  const authorize = () => ownsAuthorizedCleanup(store, claimed);
  const authorized = await authorize();
  const removed = authorized ? await collect(input.candidate, authorize) : 0;
  if (removed === null) return saveCleanup(store, claimed, { ownership: null });
  const result = await cleanupOutcome(registry, input, authorized, removed);
  return finishCleanup(store, claimed, result);
}

async function cleanupOutcome(registry, input, authorized, removed) {
  if (removed || (await observedDeletion(registry, input))) return confirmedDeletion();
  return { status: 'skipped', reason: cleanupReason(authorized) };
}

async function ownsAuthorizedCleanup(store, claimed) {
  const current = await store.get(claimed.key);
  if (current?.revision !== claimed.revision) return false;
  if (claimed.value.ownership.expiresAt <= store.now()) return false;
  return cleanupAuthorized(store, claimed.value.input);
}

function cleanupReason(authorized) {
  return authorized
    ? 'The selected upload no longer passed the automatic cleanup checks.'
    : 'Standing authorization changed.';
}

export async function assignBossBranch(boss, { id, issueId, revision }, assign) {
  requireOperationId(id);
  const policy = await allowedPolicy(boss, 'branchAssignments');
  const operation = await boss.store.operation(id, 'boss-assign-branch', {
    issuer: 'Project operator',
    recipient: 'The Boss',
    scope: boss.scope,
    reason: 'Apply an approved branch assignment',
    policy: policy.id,
    issueId,
    revision,
  });
  if (operation.value.status === 'confirmed') return operation.value.result;
  const result = await assign();
  await boss.store.updateOperation(
    operation,
    { status: 'confirmed', result, confirmedAt: boss.store.now() },
    'complete'
  );
  return result;
}
