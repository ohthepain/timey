import { deletionContext } from './deletion-context.mjs';
import { randomUUID } from 'node:crypto';
import { artifactLocationKey, inputDigest, storeFailure } from './coordination.mjs';

export const uploadKey = ({ bucket, objectKey }) => 'artifact-uploads/' + inputDigest([bucket, objectKey]);
const deletionKey = (key) => key.replace('artifact-uploads/', 'asset-deletions/');
const reservationBatchSize = 64;

function readBatch(store, keys) {
  return store.getMany?.(keys) ?? Promise.all(keys.map((key) => store.get(key)));
}

async function update(registry, changes) {
  try {
    await registry.commit({
      operationId: 'asset-queue/' + randomUUID(),
      expected: changes.map(({ key, revision }) => ({ key, revision })),
      writes: changes.map(({ key, value }) => ({ key, value })),
    });
    return true;
  } catch (error) {
    if (error.code !== 'STORE_CONFLICT') throw error;
    return false;
  }
}

function activeWriters({ writers = [] }, owner) {
  return writers.filter((writer) => writer.runnerId !== owner.runnerId || writer.session === owner.session);
}

export async function claimUploadDeletion(registry, entry, owner) {
  const { key, revision, value } = entry;
  if (activeWriters(value, owner).length) return null;
  const deletingBy = cleanupOwner(owner);
  if (value.deletingBy) return value.deletingBy === deletingBy ? entry : null;
  return takeDeletionClaim(registry, key, revision, { ...value, writers: [], deletingBy });
}

async function takeDeletionClaim(registry, key, revision, value) {
  return (await update(registry, [{ key, revision, value }])) ? registry.get(key) : null;
}

async function deletionRecord(registry, key, value) {
  const status = deletionKey(key);
  return {
    key: status,
    revision: (await registry.get(status))?.revision ?? null,
    value: {
      object: { sha256: value.sha256, bytes: value.bytes },
      location: { bucket: value.bucket, key: value.objectKey },
      status: 'deleted',
    },
  };
}

export async function settleUploadDeletion(registry, { key, revision, value }, deleted) {
  const { deletingBy: _owner, ...rest } = value;
  const changes = [{ key, revision, value: deleted ? null : rest }];
  if (deleted) changes.push(await deletionRecord(registry, key, value));
  if (!(await update(registry, changes)))
    throw storeFailure('STORE_CONFLICT', 'The artifact cleanup queue changed while recording its result.');
}

function requireWritableUpload(value, upload) {
  if (value.sha256 !== upload.sha256 || value.bytes !== upload.bytes)
    throw storeFailure('ARTIFACT_INVALID', 'The S3 artifact identity changed.');
  if (value.deletingBy)
    throw storeFailure('ARTIFACT_BUSY', 'This artifact is being reclaimed. Retry after artifact cleanup.');
}

const freshUpload = (upload) => ({ ...upload, released: false, touchedAt: new Date().toISOString() });

function reservationValue(value, upload, writer, uploading) {
  requireWritableUpload(value, upload);
  return {
    ...(uploading ? freshUpload(upload) : value),
    writers: [...activeWriters(value, writer), writer],
  };
}

async function reserveBatch(registry, uploads, writer, uploading) {
  const keys = uploads.map(({ upload }) => uploadKey(upload));
  for (;;) {
    const records = await readBatch(registry, keys);
    const changes = uploads.map(({ upload }, index) => {
      const current = records[index] ?? { key: keys[index], revision: null, value: freshUpload(upload) };
      return { ...current, value: reservationValue(current.value, upload, writer, uploading) };
    });
    if (await update(registry, changes)) return keys;
  }
}

function releaseChange(current, writer) {
  const writers = current.value.writers.filter(({ token }) => token !== writer.token);
  return { ...current, value: { ...current.value, writers } };
}

async function releaseChanges(registry, keys, writer, uploaded) {
  const records = await readBatch(registry, keys);
  const changes = records.map((record) => releaseChange(record, writer));
  if (!uploaded) return changes;
  const deletions = await readBatch(registry, keys.map(deletionKey));
  return changes.concat(deletions.filter(Boolean).map((deletion) => ({ ...deletion, value: null })));
}

async function releaseBatch(registry, keys, writer, uploaded) {
  for (;;) {
    if (await update(registry, await releaseChanges(registry, keys, writer, uploaded))) return;
  }
}

async function verifyAfterDeletion(registry, keys, batch) {
  const marked = await readBatch(registry, keys.map(deletionKey));
  for (const [index, record] of marked.entries()) if (record) await batch[index].verify?.();
}

async function reserveReferences(registry, uploads, writer, { acquired, held, uploading }) {
  const pending = Array.from(uploads).filter(({ upload }) => !held.has(uploadKey(upload)));
  for (let offset = 0; offset < pending.length; offset += reservationBatchSize) {
    const batch = pending.slice(offset, offset + reservationBatchSize);
    const keys = await reserveBatch(registry, batch, writer, uploading);
    acquired.push(...keys);
    if (!uploading) await verifyAfterDeletion(registry, keys, batch);
  }
}

function rememberReservations(held, acquired, registry, writer) {
  for (const key of acquired.splice(0)) held.set(key, () => releaseBatch(registry, [key], writer, false));
}

async function withReservations(registry, owner, uploads, work, { uploading = false, held } = {}) {
  const writer = { ...owner, token: randomUUID() };
  const acquired = [];
  let uploaded = false;
  try {
    await reserveReferences(registry, uploads, writer, { acquired, held: held ?? new Map(), uploading });
    if (held) {
      rememberReservations(held, acquired, registry, writer);
    }
    const result = await work();
    uploaded = uploading;
    return result;
  } finally {
    for (let offset = 0; offset < acquired.length; offset += reservationBatchSize)
      await releaseBatch(registry, acquired.slice(offset, offset + reservationBatchSize), writer, uploaded);
  }
}

export function withProtectedUpload(registry, owner, upload, work) {
  return withReservations(registry, owner, [{ upload }], work, { uploading: true });
}

async function referenceUpload(project, ref, location) {
  const mapped = location ? location.value.ref : ref;
  const store = project.artifactStores.get(mapped.storeId);
  if (store?.kind !== 's3') return null;
  return { upload: await store.describeUpload(mapped), verify: () => store.get(mapped) };
}

export async function withProtectedReferences(project, registry, owner, refs, work, held) {
  const uploads = new Map();
  for (let offset = 0; offset < refs.length; offset += reservationBatchSize) {
    const batch = refs.slice(offset, offset + reservationBatchSize);
    const locations = await readBatch(project.coordination, batch.map(artifactLocationKey));
    const targets = await Promise.all(batch.map((ref, index) => referenceUpload(project, ref, locations[index])));
    for (const target of targets) {
      if (target) uploads.set(uploadKey(target.upload), target);
    }
  }
  return withReservations(registry, owner, uploads.values(), work, { held });
}

function cleanupOwner(owner) {
  const context = deletionContext.getStore();
  return context ? 'background/' + context.id : owner.runnerId;
}
