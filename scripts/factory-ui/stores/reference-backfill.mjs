import { randomUUID } from 'node:crypto';
import { assertStoreState, sealCoordination } from './coordination.mjs';

export const retentionIndexPolicyKey = 'project/require-retention-index';
const gateKey = 'project/migration';

export async function backfillRetentionIndex(project, progress = () => {}, pausedArchiveId) {
  const { coordination, records } = project;
  assertStoreState(
    records.indexedRetention && project.assetUploadRegistry,
    'STORE_UNSUPPORTED',
    'Select PostgreSQL for Coordination before rebuilding the reference index.'
  );
  const operationId = 'backfill-retention-index-' + randomUUID();
  if (pausedArchiveId) await requirePausedArchive(project, pausedArchiveId);
  const seal = await sealCoordination(coordination, {
    id: operationId,
    role: 'backfill-retention-index',
    operationId: pausedArchiveId ?? operationId,
  });
  try {
    progress('Rebuilding PostgreSQL reference sources and asset counts.');
    await records.rebuildRetentionIndex();
    const roles = await coordination.get('project/store-roles');
    const catalogs = await project.displayCatalogs();
    const selected = catalogs.filter(
      ({ value }) =>
        value.state === 'active' &&
        value.storeId === records.id &&
        project.artifactStores.get(value.artifactStoreId)?.kind === 's3'
    );
    await markIndexed(project, selected, roles, seal);
    const policy = await coordination.get(retentionIndexPolicyKey);
    if (!policy)
      await coordination.commit(
        operationId + '/policy',
        [{ key: retentionIndexPolicyKey, revision: null }],
        [{ key: retentionIndexPolicyKey, value: { required: true } }],
        seal.token
      );
    return { indexed: selected.length };
  } finally {
    const gate = await coordination.get(gateKey);
    if (gate?.value.token === seal.token)
      await coordination.commit(
        operationId + '/release',
        [{ key: gate.key, revision: gate.revision }],
        [{ key: gate.key, value: null }],
        seal.token
      );
  }
}

async function requirePausedArchive(project, operationId) {
  const record = await project.coordination.get('operations/' + encodeURIComponent(operationId));
  const operation = record?.value;
  assertStoreState(
    operation?.kind === 'delete-issue' &&
      operation.status === 'pending' &&
      operation.input.purpose === 'archive' &&
      operation.pausedAt &&
      !operation.cleanup,
    'STORE_PENDING',
    'Only an archived deletion paused before preparation can wait for the reference backfill.'
  );
  const issue = await project.readIssue(operation.input.issueId);
  assertStoreState(issue.location === 'archive', 'STORE_CONFLICT', 'The paused issue must still be archived.');
}

async function markIndexed(project, catalogs, roles, seal) {
  for (let offset = 0; offset < catalogs.length; offset += 32) {
    const batch = catalogs.slice(offset, offset + 32);
    await project.coordination.commit(
      seal.id + '/mark/' + offset,
      [
        { key: 'project/store-roles', revision: roles?.revision ?? null },
        ...batch.map(({ key, revision }) => ({ key, revision })),
      ],
      batch.map(({ key, value }) => ({
        key,
        value: { ...value, retentionIndex: { homeEpoch: value.epoch, storeRolesRevision: roles?.revision ?? null } },
      })),
      seal.token
    );
  }
}
