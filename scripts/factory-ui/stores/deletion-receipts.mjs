import { assertStoreState, inputDigest, sealCoordination } from './coordination.mjs';

const stagePattern =
  /^(?:cleanup-plan\/[\da-f-]{36}|artifact-cleanup-started|cleanup-error(?:\/[\da-f-]{36}|-[\da-f]{16}))$/;

async function confirmedDeletion(coordination, operationId) {
  const operation = await coordination.get('operations/' + encodeURIComponent(operationId));
  const value = operation?.value;
  assertStoreState(
    value?.kind === 'delete-issue' && value.status === 'confirmed',
    'STORE_DELETE_NOT_CONFIRMED',
    'The final issue deletion record must confirm success before retiring a cleanup receipt.'
  );
  await requireDeletionTombstone(coordination, value);
  return operation;
}

async function requireDeletionTombstone(coordination, value) {
  const catalog = await coordination.get('catalog/' + value.input.issueId);
  assertStoreState(
    catalog?.value.state === 'deleted' && catalog.value.deletionOperation === value.id,
    'STORE_DELETE_NOT_CONFIRMED',
    'The deleted issue must have a matching catalog tombstone.'
  );
}

function requireCleanupRecord(records, operation) {
  const [record] = records;
  assertStoreState(
    records.length === 1 &&
      record.key === operation.key &&
      record.value.inputHash === operation.value.inputHash &&
      record.value.cleanup,
    'STORE_INVALID_OPERATION',
    'Choose an intermediate receipt containing this deletion’s cleanup state.'
  );
  return record;
}

async function releasePayload(project, ref) {
  const registry = project.assetUploadRegistry?.();
  const store = project.artifactStores.get(ref.storeId);
  assertStoreState(
    registry && store?.kind === 's3',
    'STORE_UNCONFIGURED',
    'Configure the retained Coordination artifact home and upload registry before retiring its receipt.'
  );
  await registry.registerArtifactUpload(await store.describeUpload(ref), { released: true });
}

async function retireCleanupReceipt(project, operation, receiptId, retirementId) {
  const receipt = await project.records.retainedReceipt(receiptId);
  if (!receipt) return { retired: [] };
  const record = requireCleanupRecord(receipt.records, operation);
  const payloads = [receipt.payloadRef, record.payloadRef].filter((ref) => ref?.purpose === 'coordination');
  for (const ref of payloads) await releasePayload(project, ref);
  const { id, identity, inputDigest: digest } = receipt;
  return project.records.retireReceipts({
    operationId: retirementId,
    deletionId: operation.value.id,
    issueId: operation.value.input.issueId,
    receipts: [{ id, inputDigest: digest, identity }],
  });
}

function cleanupStage(operationId, receiptId) {
  if (!operationId || typeof receiptId !== 'string' || !receiptId.startsWith(operationId + '/')) return '';
  return receiptId.slice(operationId.length + 1);
}

export async function retireDeletionCleanupReceipt(project, { operationId, receiptId }) {
  assertStoreState(
    stagePattern.test(cleanupStage(operationId, receiptId)),
    'STORE_INVALID_OPERATION',
    'Choose a cleanup receipt for the selected deletion operation.'
  );
  const { coordination } = project;
  const operation = await confirmedDeletion(coordination, operationId);
  const id = 'retire-delete-cleanup/' + inputDigest(receiptId);
  const seal = await sealCoordination(coordination, {
    id,
    role: 'retire-delete-cleanup',
    operationId: id,
    expected: [{ key: operation.key, revision: operation.revision }],
  });
  try {
    return await retireCleanupReceipt(project, operation, receiptId, id);
  } finally {
    const gate = await coordination.get('project/migration');
    if (gate?.value.token === seal.token)
      await coordination.commit(
        id + '/release/' + seal.token,
        [{ key: gate.key, revision: gate.revision }],
        [{ key: gate.key, value: null }],
        seal.token
      );
  }
}
