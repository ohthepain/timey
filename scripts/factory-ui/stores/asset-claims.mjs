import { randomUUID } from 'node:crypto';
import { artifactLocationKey, inputDigest, storeFailure } from './coordination.mjs';

const uploadKey = ({ bucket, objectKey }) => 'artifact-uploads/' + inputDigest([bucket, objectKey]);
const deletionKey = (key) => key.replace('artifact-uploads/', 'asset-deletions/');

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
  if (value.deletingBy) return value.deletingBy === owner.runnerId ? entry : null;
  return takeDeletionClaim(registry, key, revision, { ...value, writers: [], deletingBy: owner.runnerId });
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

async function reserve(registry, upload, writer, uploading) {
  const key = uploadKey(upload);
  for (;;) {
    const current = (await registry.get(key)) ?? { key, revision: null, value: freshUpload(upload) };
    const value = reservationValue(current.value, upload, writer, uploading);
    if (await update(registry, [{ ...current, value }])) return key;
  }
}

async function releaseChanges(registry, key, writer, uploaded) {
  const current = await registry.get(key);
  const writers = current.value.writers.filter(({ token }) => token !== writer.token);
  const changes = [{ ...current, value: { ...current.value, writers } }];
  const status = uploaded && (await registry.get(deletionKey(key)));
  if (status) changes.push({ ...status, value: null });
  return changes;
}

async function release(registry, key, writer, uploaded) {
  for (;;) {
    if (await update(registry, await releaseChanges(registry, key, writer, uploaded))) return;
  }
}

async function verifyAfterDeletion(registry, key, verify) {
  if (verify && (await registry.get(deletionKey(key)))) await verify();
}

async function reserveReferences(registry, uploads, writer, { acquired, held, uploading }) {
  for (const { upload, verify } of uploads) {
    if (held.has(uploadKey(upload))) continue;
    const key = await reserve(registry, upload, writer, uploading);
    acquired.push(key);
    await verifyAfterDeletion(registry, key, verify);
  }
}

function rememberReservations(held, acquired, registry, writer) {
  for (const key of acquired.splice(0)) held.set(key, () => release(registry, key, writer, false));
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
    await Promise.all(acquired.map((key) => release(registry, key, writer, uploaded)));
  }
}

export function withProtectedUpload(registry, owner, upload, work) {
  return withReservations(registry, owner, [{ upload }], work, { uploading: true });
}

async function referenceUpload(project, ref) {
  const location = await project.coordination.get(artifactLocationKey(ref));
  const mapped = location ? location.value.ref : ref;
  const store = project.artifactStores.get(mapped.storeId);
  if (store?.kind !== 's3') return null;
  return { upload: await store.describeUpload(mapped), verify: () => store.get(mapped) };
}

export async function withProtectedReferences(project, registry, owner, refs, work, held) {
  const uploads = new Map();
  for (const ref of refs) {
    const target = await referenceUpload(project, ref);
    if (target) uploads.set(uploadKey(target.upload), target);
  }
  return withReservations(registry, owner, uploads.values(), work, { held });
}
