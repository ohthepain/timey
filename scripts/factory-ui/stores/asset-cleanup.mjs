import { retainedContentReferences } from '../project-asset-retained-content.mjs';
import { artifactLocationKey, inputDigest, sealCoordination } from './coordination.mjs';
import {
  assetIdentity,
  assetReconciliationNeeded,
  collectAssetReferences,
  reconcileAssetReferences,
  referencedAssetIdentities,
} from './asset-references.mjs';
import { retentionIndexPolicyKey } from './reference-backfill.mjs';

export const assetCleanupRole = 'collect-s3-assets';
const uploadQuietMs = 30 * 60 * 1000;
const sweepLimit = 64;
const sweepBatch = 8;

export async function stageReportAssets(project, registry, ids) {
  const { refs } = await retainedContentReferences(project.root, { reportIds: new Set(ids) });
  const stores = [...project.artifactStores.values()].filter((store) => store.kind === 's3');
  for (const store of stores) {
    for (const ref of refs) {
      const upload = await store.describeUpload(ref);
      await registry.registerArtifactUpload(upload, { released: true });
    }
  }
}

function eligible({ value }, cutoff) {
  return value.released || !value.touchedAt || Date.parse(value.touchedAt) <= cutoff;
}

function s3Stores(project) {
  return [...project.artifactStores.values()].filter((store) => store.kind === 's3');
}

async function shouldCollect(project, registry, { id, existing, cutoff }) {
  if (existing && existing.value.id !== id) return false;
  if (existing) return true;
  const uploads = await registry.list('artifact-uploads/');
  return (
    uploads.length > 0 && assetReconciliationNeeded(project, registry, uploads, (entry) => eligible(entry, cutoff))
  );
}

async function removeUpload(stores, coordination, { key, revision, value }) {
  const aliases = await Promise.all(
    [undefined, 'coordination'].map((purpose) => coordination.get(artifactLocationKey({ ...value, purpose })))
  );
  for (const store of stores) {
    if (!(await store.removeRegisteredUpload(value))) continue;
    for (const alias of aliases) {
      if (alias?.value.ref.storeId !== store.id) continue;
      const location = await store.describeUpload(alias.value.ref);
      if (location.objectKey === value.objectKey) return { key, revision, value, alias };
    }
    return { key, revision, value };
  }
  return null;
}

async function sweepUploads(stores, coordination, ready) {
  const removed = [];
  let failure;
  for (let index = 0; index < ready.length && removed.length < sweepLimit; index += sweepBatch) {
    const outcomes = await Promise.allSettled(
      ready.slice(index, index + sweepBatch).map((entry) => removeUpload(stores, coordination, entry))
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') failure ||= outcome;
      else if (outcome.value) removed.push(outcome.value);
    }
    if (failure) break;
  }
  return { removed, failure };
}

async function clearLocations(coordination, id, seal, removed) {
  for (const { alias } of removed) {
    if (!alias) continue;
    await coordination.commit(
      id + '/clear-location/' + seal.token + '/' + alias.key.slice('artifact-locations/'.length),
      [{ key: alias.key, revision: alias.revision }],
      [{ key: alias.key, value: null }],
      seal.token
    );
  }
}

async function dropUploadRecords(registry, id, seal, removed) {
  for (let offset = 0; offset < removed.length; offset += sweepBatch) {
    const batch = removed.slice(offset, offset + sweepBatch);
    const expected = [];
    const writes = [];
    for (const { key, revision, value } of batch) {
      const statusKey = key.replace('artifact-uploads/', 'asset-deletions/');
      const current = await registry.get(statusKey);
      expected.push({ key, revision }, { key: statusKey, revision: current?.revision ?? null });
      writes.push(
        {
          key: statusKey,
          value: {
            object: { sha256: value.sha256, bytes: value.bytes },
            location: { bucket: value.bucket, key: value.objectKey },
            status: 'deleted',
          },
        },
        { key, value: null }
      );
    }
    await registry.commit({
      operationId: id + '/collect/' + seal.token + '/' + inputDigest(expected),
      expected,
      writes,
    });
  }
}

async function finalizeSweep(project, registry, stores, id, seal, ready) {
  const { removed, failure } = await sweepUploads(stores, project.coordination, ready);
  await clearLocations(project.coordination, id, seal, removed);
  await dropUploadRecords(registry, id, seal, removed);
  if (failure) throw failure.reason;
  return removed.length;
}

async function releaseCleanupSeal(coordination, gateKey, id, seal) {
  const gate = await coordination.get(gateKey);
  if (gate?.value.token !== seal.token) return;
  await coordination.commit(
    id + '/release/' + seal.token,
    [{ key: gateKey, revision: gate.revision }],
    [{ key: gateKey, value: null }],
    seal.token
  );
}

async function collectSealedUploads(project, registry, stores, { id, cutoff, seal }) {
  const uploads = await registry.list('artifact-uploads/');
  if (!(await reconcileAssetReferences(project, registry, uploads, seal.token))) return 0;
  const retained = await referencedAssetIdentities(registry);
  const ready = (await registry.list('artifact-uploads/')).filter((entry) => {
    const identity = assetIdentity(entry.value);
    return eligible(entry, cutoff) && !retained.has(identity);
  });
  return finalizeSweep(project, registry, stores, id, seal, ready);
}

async function collectIndexedUploads(project, registry, stores, { id, seal }) {
  const released = await registry.releasedArtifactUploads(sweepLimit);
  if (!released.length) return 0;
  const retained = new Set();
  const scanned = await collectAssetReferences(project, released, {
    skipStoreId: project.records.id,
    onReference(_owner, sha256) {
      retained.add(sha256);
    },
  });
  if (!scanned) return 0;
  const ready = [];
  for (const entry of released) {
    if (retained.has(entry.value.sha256)) continue;
    const savedLocal = await registry.list('asset-references/' + assetIdentity(entry.value) + '/', ({ value }) =>
      ['report', 'discussion-attachment'].includes(value.owner[0]) ? true : undefined
    );
    if (!savedLocal.length) ready.push(entry);
  }
  return finalizeSweep(project, registry, stores, id, seal, ready);
}

function retiredOwners(scopes) {
  const records = new Set(scopes.flatMap((scope) => scope.records.map(({ key }) => key)));
  const receipts = new Set(scopes.flatMap((scope) => scope.receipts.map(({ id }) => id)));
  return ([kind, id]) =>
    kind === 'record' || kind === 'record-payload' ? records.has(id) : kind.startsWith('receipt') && receipts.has(id);
}

async function queueReleasedAsset(registry, { operationId, retired, retained }, { ref, stores }) {
  const remote = stores.filter(({ kind }) => kind === 's3');
  if (!remote.length) return false;
  const references = await registry.list('asset-references/' + assetIdentity(ref) + '/');
  const released = references.filter(({ value }) => retired(value.owner));
  for (let offset = 0; offset < released.length; offset += sweepBatch) {
    const expected = released.slice(offset, offset + sweepBatch).map(({ key, revision }) => ({ key, revision }));
    await registry.commit({
      operationId: operationId + '/release-asset/' + inputDigest(expected),
      expected,
      writes: expected.map(({ key }) => ({ key, value: null })),
    });
  }
  if (retained.has(ref.sha256) || released.length !== references.length) return false;
  for (const store of remote)
    await registry.registerArtifactUpload(await store.describeUpload(ref), { released: true });
  return true;
}

export async function queueReleasedIssueAssets(registry, { operationId, scopes, retained }, removals) {
  const selection = { operationId, retired: retiredOwners(scopes), retained };
  let queued = 0;
  for (let offset = 0; offset < removals.length; offset += sweepBatch) {
    const grouped = Map.groupBy(removals.slice(offset, offset + sweepBatch), ({ ref }) => assetIdentity(ref));
    const outcomes = await Promise.allSettled(
      [...grouped.values()].map(async (items) => {
        let count = 0;
        for (const item of items) if (await queueReleasedAsset(registry, selection, item)) count++;
        return count;
      })
    );
    const failure = outcomes.find(({ status }) => status === 'rejected');
    if (failure) throw failure.reason;
    for (const { value } of outcomes) queued += value;
  }
  return queued;
}

export async function queueIndexedIssueAssets(project, candidates) {
  const registry = project.assetUploadRegistry();
  const counts = await project.records.assetCounts(
    candidates.map(([sha256, bytes]) => assetIdentity({ sha256, bytes }))
  );
  const ready = candidates.filter(([sha256, bytes]) => counts.get(assetIdentity({ sha256, bytes })) === 0);
  let queued = 0;
  for (let offset = 0; offset < ready.length; offset += sweepBatch) {
    const results = await Promise.allSettled(
      ready.slice(offset, offset + sweepBatch).map(async ([sha256, bytes, , locations, purpose]) => {
        const stores = locations.map((id) => project.artifactStores.get(id)).filter((store) => store?.kind === 's3');
        for (const store of stores)
          await registry.registerArtifactUpload(await store.describeUpload({ sha256, bytes, purpose }), {
            released: true,
          });
        return stores.length > 0;
      })
    );
    const failure = results.find(({ status }) => status === 'rejected');
    if (failure) throw failure.reason;
    queued += results.filter(({ value }) => value).length;
  }
  return queued;
}

export async function collectS3Uploads(project, registry, { now = Date.now() } = {}) {
  const stores = s3Stores(project);
  if (!stores.length) return 0;
  const { coordination } = project;
  const id = assetCleanupRole + ':' + project.runnerId;
  const gateKey = 'project/migration';
  const cutoff = now - uploadQuietMs;
  const existing = await coordination.get(gateKey);
  const indexed = (await coordination.get(retentionIndexPolicyKey))?.value.required;
  if (indexed) {
    if (existing && existing.value.id !== id) return 0;
    if (!existing && !(await registry.releasedArtifactUploads(1)).length) return 0;
  } else if (!(await shouldCollect(project, registry, { id, existing, cutoff }))) return 0;
  const seal = await sealCoordination(coordination, { id, role: assetCleanupRole, operationId: id });
  try {
    return indexed
      ? await collectIndexedUploads(project, registry, stores, { id, seal })
      : await collectSealedUploads(project, registry, stores, { id, cutoff, seal });
  } finally {
    await releaseCleanupSeal(coordination, gateKey, id, seal);
  }
}
