import { retainedContentReferences } from '../project-asset-retained-content.mjs';
import { inputDigest } from './coordination.mjs';
import { evidenceArtifactRefs } from './evidence.mjs';

export const assetIdentity = ({ sha256, bytes }) => sha256 + ':' + bytes;

function countsAsOwner(record) {
  return !record.key.startsWith('artifact-locations/') && record.value?.kind !== 'move-issue';
}

export async function collectAssetReferences(project, uploads, { onReference, skipStoreId, signal } = {}) {
  const objects =
    uploads &&
    new Map(uploads.map(({ value }) => [assetIdentity(value), { sha256: value.sha256, bytes: value.bytes }]));
  signal?.throwIfAborted();
  const edges = new Map();
  const releases = new Map();
  for (const { key, value } of await project.coordination.list('artifact-releases/')) {
    const owner = 'evidence/' + key.split('/')[1];
    const files = releases.get(owner) || new Set();
    files.add(JSON.stringify([value.path, value.sha256]));
    releases.set(owner, files);
  }
  function ownedRefs(record) {
    const released = releases.get(record.key);
    if (!released || !Array.isArray(record.value?.files)) return record.refs;
    const retired = new Set();
    const surviving = new Set();
    for (const file of record.value.files) {
      const group = released.has(JSON.stringify([file.path, file.sha256])) ? retired : surviving;
      for (const ref of evidenceArtifactRefs(file)) group.add(assetIdentity(ref));
    }
    return record.refs.filter((ref) => !retired.has(assetIdentity(ref)) || surviving.has(assetIdentity(ref)));
  }
  const add = (owner, refs) => {
    for (const ref of refs) {
      const identity = assetIdentity(ref);
      const object = objects ? objects.get(identity) : { sha256: ref.sha256, bytes: ref.bytes };
      if (!object || (ref.key && ref.key !== project.projectId + '/sha256/' + ref.sha256)) continue;
      if (onReference) {
        onReference(owner, object.sha256);
        continue;
      }
      const key = 'asset-references/' + identity + '/' + inputDigest(owner);
      edges.set(key, { owner, object, ...(ref.label && { label: ref.label }) });
    }
  };
  const sources = new Map([...project.issueStores, ...project.recordStores]);
  sources.set(project.records.id, project.records);
  if (skipStoreId) sources.delete(skipStoreId);
  for (const store of sources.values()) {
    await store.retainedPayloads({
      excludeArtifactInventory: true,
      referencesOnly: true,
      decodeOwner: (key) => releases.has(key),
      onRecord(record) {
        signal?.throwIfAborted();
        if (countsAsOwner(record)) add(['record', record.key], ownedRefs(record));
        else if (record.payloadRef) add(['record-payload', record.key], [record.payloadRef]);
      },
      onReceipt(receipt) {
        signal?.throwIfAborted();
        for (const record of receipt.records) {
          if (countsAsOwner(record)) add(['receipt', receipt.id, record.key], ownedRefs(record));
          else if (record.payloadRef) add(['receipt-record-payload', receipt.id, record.key], [record.payloadRef]);
        }
        if (receipt.payloadRef) add(['receipt-payload', receipt.id], [receipt.payloadRef]);
      },
    });
  }
  const content = await retainedContentReferences(project.root, { signal });
  signal?.throwIfAborted();
  if (content.unavailable) return null;
  for (const ref of content.refs) add([ref.owner[0], project.runnerId, ...ref.owner.slice(1)], [ref]);
  return edges;
}

function localOwner(owner) {
  return owner[0] === 'report' || owner[0] === 'discussion-attachment';
}

async function referenceChanges(registry, runner, edges, signal) {
  const previous = new Map();
  const before = new Set();
  const after = new Set();
  for (const { object } of edges.values()) after.add(assetIdentity(object));
  await registry.list('asset-references/', ({ key, revision, value }) => {
    signal?.throwIfAborted();
    const identity = assetIdentity(value.object);
    if (localOwner(value.owner) && value.owner[1] !== runner) after.add(identity);
    else {
      previous.set(key, revision);
      before.add(identity);
    }
  });
  return { previous, before, after };
}

export async function reconcileAssetReferences(project, registry, uploads, token, signal) {
  const edges = await collectAssetReferences(project, uploads, { signal });
  if (!edges) return false;
  const { previous, before, after } = await referenceChanges(registry, project.runnerId, edges, signal);
  for (const { value } of uploads) {
    signal?.throwIfAborted();
    if (!value.released && before.has(assetIdentity(value)) && !after.has(assetIdentity(value)))
      await registry.registerArtifactUpload(value, { released: true });
  }
  const writes = [];
  for (const [key, value] of edges) {
    if (previous.delete(key)) continue;
    writes.push({ key, revision: null, value });
  }
  for (const [key, revision] of previous) writes.push({ key, revision, value: null });
  for (let offset = 0; offset < writes.length; offset += 8) {
    signal?.throwIfAborted();
    const batch = writes.slice(offset, offset + 8);
    await registry.commit({
      operationId: 'reconcile-asset-references/' + token + '/' + inputDigest(batch),
      expected: batch.map(({ key, revision }) => ({ key, revision })),
      writes: batch.map(({ key, value }) => ({ key, value })),
    });
  }
  return true;
}

export async function referencedAssetIdentities(registry, signal) {
  const identities = new Set();
  await registry.list('asset-references/', ({ value }) => {
    signal?.throwIfAborted();
    identities.add(assetIdentity(value.object));
  });
  return identities;
}
