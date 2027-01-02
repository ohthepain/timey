import { deletionContext } from './deletion-context.mjs';
import { retainedContentReferences } from '../project-asset-retained-content.mjs';
import { randomUUID } from 'node:crypto';
import { artifactLocationKey, inputDigest } from './coordination.mjs';
import { claimUploadDeletion, settleUploadDeletion, uploadKey } from './asset-claims.mjs';
import {
  assetIdentity,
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

async function clearLocations(project, uploads) {
  const { coordination } = project;
  for (const {
    entry: { value },
  } of uploads) {
    for (const purpose of [undefined, 'coordination']) {
      const key = artifactLocationKey({ ...value, purpose });
      const alias = await coordination.get(key);
      const store = alias && project.artifactStores.get(alias.value.ref.storeId);
      if (store?.kind !== 's3') continue;
      const location = await store.describeUpload(alias.value.ref);
      if (location.bucket !== value.bucket || location.objectKey !== value.objectKey) continue;
      await coordination.commit(
        'asset-cleanup/clear-location/' + alias.revision,
        [{ key, revision: alias.revision }],
        [{ key, value: null }]
      );
    }
  }
}

async function retainedUploads(project, registry, uploads, indexed, signal) {
  const retained = new Set();
  const scanned = await collectAssetReferences(project, uploads, {
    signal,
    skipStoreId: indexed ? project.records.id : undefined,
    onReference(_owner, sha256) {
      retained.add(sha256);
    },
  });
  if (!scanned) throw Error('Artifact cleanup could not verify retained reports or attachments.');
  if (indexed) {
    const counts = await project.records.assetCounts(uploads.map(({ value }) => assetIdentity(value)));
    for (const { value } of uploads) {
      if (counts.get(assetIdentity(value)) > 0) retained.add(value.sha256);
    }
  }
  for (const { value } of uploads) {
    signal?.throwIfAborted();
    const savedLocal = await registry.list('asset-references/' + assetIdentity(value) + '/', ({ value }) =>
      ['report', 'discussion-attachment'].includes(value.owner[0]) && value.owner[1] !== project.runnerId
        ? true
        : undefined
    );
    if (savedLocal.length) retained.add(value.sha256);
  }
  return retained;
}

async function claimAvailableUploads(registry, stores, candidates, owner, signal) {
  const selected = [];
  for (const entry of candidates) {
    if (signal?.aborted || selected.length >= sweepLimit) break;
    for (const store of stores) {
      if (!(await store.matchesRegisteredUpload(entry.value))) continue;
      const claimed = await claimUploadDeletion(registry, entry, owner);
      if (claimed) selected.push({ entry: claimed, store, retry: Boolean(entry.value.deletingBy) });
      break;
    }
  }
  return selected;
}

async function removeClaimedUploads(project, registry, claimed, onProgress) {
  let removed = 0;
  const errors = [];
  for (const group of Map.groupBy(claimed, ({ entry }) => entry.value.bucket).values()) {
    await deletionContext.getStore()?.checkpoint(true);
    const uploads = group.map(({ entry }) => entry.value);
    const outcomes = await group[0].store
      .removeRegisteredUploads(uploads)
      .catch((error) => new Map(uploads.map(({ objectKey }) => [objectKey, error])));
    for (const item of group) {
      const error = outcomes.get(item.entry.value.objectKey);
      if (error !== null) {
        errors.push(error || Error('S3 did not return an outcome for a queued artifact.'));
        continue;
      }
      try {
        await clearLocations(project, [item]);
        await settleUploadDeletion(registry, item.entry, true);
        removed++;
      } catch (error) {
        errors.push(error);
      }
    }
    onProgress?.({ removed, failed: errors.length, total: claimed.length });
  }
  if (errors.length) {
    throw new AggregateError(
      errors,
      `Artifact cleanup removed ${removed} objects. ${errors.length} will retry. ${errors[0].message}`
    );
  }
  return removed;
}

function retiredOwners(scopes) {
  const records = new Set(scopes.flatMap((scope) => scope.records.map(({ key }) => key)));
  const receipts = new Set(scopes.flatMap((scope) => scope.receipts.map(({ id }) => id)));
  return ([kind, id]) =>
    kind === 'record' || kind === 'record-payload' ? records.has(id) : kind.startsWith('receipt') && receipts.has(id);
}

async function queueUpload(registry, store, ref, queuedUploads) {
  const upload = await store.describeUpload(ref);
  await registry.registerArtifactUpload(upload, { released: true });
  queuedUploads?.add(uploadKey(upload));
}

async function queueReleasedAsset(registry, { operationId, retired, retained, queuedUploads }, { ref, stores }) {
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
  for (const store of remote) await queueUpload(registry, store, ref, queuedUploads);
  return true;
}

export async function queueReleasedIssueAssets(registry, { operationId, scopes, retained, queuedUploads }, removals) {
  const selection = { operationId, retired: retiredOwners(scopes), retained, queuedUploads };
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

export async function queueIndexedIssueAssets(project, candidates, queuedUploads) {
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
        for (const store of stores) await queueUpload(registry, store, { sha256, bytes, purpose }, queuedUploads);
        return stores.length > 0;
      })
    );
    const failure = results.find(({ status }) => status === 'rejected');
    if (failure) throw failure.reason;
    queued += results.filter(({ value }) => value).length;
  }
  return queued;
}

async function releaseUnstarted(registry, claimed) {
  for (const { entry, retry } of claimed) {
    if (!retry) await settleUploadDeletion(registry, entry, false);
  }
}

async function cleanupGateOpen(project) {
  const { coordination } = project;
  const gate = await coordination.get('project/migration');
  if (!gate) return true;
  if (gate.value.id !== assetCleanupRole + ':' + project.runnerId || gate.value.role !== assetCleanupRole) return false;
  // Recover the interrupted seal left by the previous collector for this runner.
  await coordination.commit(
    gate.value.id + '/release/' + gate.value.token,
    [{ key: gate.key, revision: gate.revision }],
    [{ key: gate.key, value: null }],
    gate.value.token
  );
  return true;
}

async function scanCandidates(project, registry, cutoff, signal) {
  const uploads = await registry.list('artifact-uploads/', ({ value }) => {
    signal?.throwIfAborted();
    const { bucket, objectKey, sha256, bytes, released } = value;
    return { value: { bucket, objectKey, sha256, bytes, released } };
  });
  if (!uploads.length) return [];
  if (!(await reconcileAssetReferences(project, registry, uploads, randomUUID(), signal)))
    throw Error('Artifact cleanup could not verify retained reports or attachments.');
  const retained = await referencedAssetIdentities(registry, signal);
  return registry.list('artifact-uploads/', (entry) => {
    signal?.throwIfAborted();
    if (eligible(entry, cutoff) && !retained.has(assetIdentity(entry.value))) return entry;
  });
}

async function recheckClaims(project, registry, claimed, indexed, signal) {
  try {
    signal?.throwIfAborted();
    if (!(await project.coordination.get('project/migration')))
      return await retainedUploads(
        project,
        registry,
        claimed.map(({ entry }) => entry),
        indexed,
        signal
      );
  } catch (error) {
    await releaseUnstarted(registry, claimed);
    throw error;
  }
  await releaseUnstarted(registry, claimed);
  return null;
}

async function readyUploads(registry, claimed, retained) {
  const ready = [];
  for (const item of claimed) {
    if (!retained.has(item.entry.value.sha256)) ready.push(item);
    else if (!item.retry) await settleUploadDeletion(registry, item.entry, false);
    else throw Error('Artifact cleanup found a retained reference to an interrupted deletion.');
  }
  return ready;
}

async function automaticCandidates(project, registry, now, indexed, signal) {
  if (indexed) return registry.releasedArtifactUploads(sweepLimit);
  return scanCandidates(project, registry, now - uploadQuietMs, signal);
}

export async function eligibleAutomaticUpload(project, registry, { sha256, bytes }, now = Date.now()) {
  if (!(await cleanupGateOpen(project))) return;
  const indexed = Boolean((await project.coordination.get(retentionIndexPolicyKey))?.value.required);
  const candidates = await automaticCandidates(project, registry, now, indexed);
  const candidate = candidates.find(({ value }) => value.sha256 === sha256 && value.bytes === bytes);
  if (!candidate) return;
  return { key: candidate.key, revision: candidate.revision };
}

function selectedCandidates(candidates, only) {
  if (!only) return candidates;
  return candidates.filter(({ key, revision }) => key === only.key && revision === only.revision);
}

async function sweep(project, registry, stores, { now, session, onProgress, only, authorize, signal }) {
  if (!(await cleanupGateOpen(project))) return 0;
  const indexed = Boolean((await project.coordination.get(retentionIndexPolicyKey))?.value.required);
  const candidates = selectedCandidates(await automaticCandidates(project, registry, now, indexed, signal), only);
  signal?.throwIfAborted();
  const claimed = await claimAvailableUploads(
    registry,
    stores,
    candidates,
    { runnerId: project.runnerId, session },
    signal
  );
  if (!claimed.length) {
    signal?.throwIfAborted();
    return 0;
  }
  const retained = await recheckClaims(project, registry, claimed, indexed, signal);
  if (!retained) return 0;
  const ready = await readyUploads(registry, claimed, retained);
  if ((authorize && !(await authorize())) || signal?.aborted) {
    await releaseUnstarted(registry, ready);
    signal?.throwIfAborted();
    return 0;
  }
  onProgress?.({ removed: 0, failed: 0, total: ready.length });
  return removeClaimedUploads(project, registry, ready, onProgress);
}

async function sweepReleased(project, registry, stores, { keys, session }) {
  if (!(await cleanupGateOpen(project))) throw Error('S3 cleanup is waiting for a project storage operation.');
  const indexed = Boolean((await project.coordination.get(retentionIndexPolicyKey))?.value.required);
  let removed = 0;
  for (let offset = 0; offset < keys.length; offset += sweepLimit) {
    await deletionContext.getStore()?.checkpoint(true);
    const records = await Promise.all(
      keys.slice(offset, offset + sweepLimit).map((key) => releasedUpload(registry, key))
    );
    const candidates = records.filter((entry) => entry?.value.released);
    if (!candidates.length) continue;
    if ((await retainedContentReferences(project.root)).unavailable)
      throw Error('Artifact cleanup could not verify retained reports or attachments.');
    const claimed = await claimAvailableUploads(registry, stores, candidates, { runnerId: project.runnerId, session });
    const retained = await recheckClaims(project, registry, claimed, indexed);
    if (!retained) throw Error('S3 cleanup is waiting for a project storage operation.');
    removed += await removeClaimedUploads(project, registry, await readyUploads(registry, claimed, retained));
    if (claimed.length < candidates.length)
      throw Error('Some S3 objects are still in use or claimed by another runner. Cleanup will retry.');
  }
  return removed;
}

const activeSweeps = new WeakMap();

export async function collectS3Uploads(
  project,
  registry,
  { now = Date.now(), session, onProgress, only, authorize, signal } = {}
) {
  const stores = s3Stores(project);
  if (!stores.length || activeSweeps.has(registry)) return 0;
  const pending = sweep(project, registry, stores, { now, session, onProgress, only, authorize, signal });
  activeSweeps.set(registry, pending);
  try {
    return await pending;
  } finally {
    activeSweeps.delete(registry);
  }
}

export async function collectReleasedUploads(project, registry, { keys, session }) {
  while (activeSweeps.has(registry)) await activeSweeps.get(registry).catch(() => {});
  const pending = sweepReleased(project, registry, s3Stores(project), { keys, session });
  activeSweeps.set(registry, pending);
  try {
    return await pending;
  } finally {
    activeSweeps.delete(registry);
  }
}

async function releasedUpload(registry, key) {
  const entry = await registry.get(key);
  if (!entry && deletionContext.getStore()) {
    const receipt = await registry.get(key.replace('artifact-uploads/', 'asset-deletions/'));
    if (receipt?.value.status !== 'deleted')
      throw Error('S3 cleanup confirmation is missing. Restore the upload registry to retry.');
  }
  return entry;
}
