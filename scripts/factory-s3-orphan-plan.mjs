import { writeFile } from 'node:fs/promises';
import { GetBucketVersioningCommand, ListObjectsV2Command, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import { collectAssetReferences } from './factory-ui/stores/asset-references.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { retainedIssueIds } from './factory-ui/stores/deletion-retention.mjs';
import { createFactoryPool } from './factory-ui/stores/postgres-connection.mjs';
import { inspectProjectStores } from './factory-ui/stores/runtime.mjs';

const uploadQuietMs = 30 * 60 * 1000;

function nextInventoryCursor(page, versioned) {
  const cursor = versioned
    ? { KeyMarker: page.NextKeyMarker, VersionIdMarker: page.NextVersionIdMarker }
    : { ContinuationToken: page.NextContinuationToken };
  if (!Object.values(cursor).some(Boolean)) throw Error('The S3 inventory cannot advance.');
  return cursor;
}

function addInventoryEntry(objects, bucket, prefix, versioned, entry, deleteMarker) {
  const { Key, LastModified, Size, ETag, VersionId } = entry;
  if (!Key?.startsWith(prefix)) return;
  const sha256 = Key.slice(prefix.length);
  if (!/^[a-f0-9]{64}$/.test(sha256)) return;
  if (versioned && typeof VersionId !== 'string') throw Error('The S3 version inventory is incomplete.');
  const object = objects.get(Key) ?? { bucket, key: Key, sha256, entries: [] };
  object.entries.push({ versionId: VersionId, etag: ETag, modifiedAt: LastModified, bytes: Size, deleteMarker });
  objects.set(Key, object);
}

export async function inventory(store, Prefix) {
  const Bucket = store.bucket;
  const { Status } = await store.client.send(new GetBucketVersioningCommand({ Bucket }));
  const objects = new Map();
  let cursor = {};
  for (;;) {
    const params = { Bucket, Prefix, ...cursor };
    const page = await store.client.send(
      Status ? new ListObjectVersionsCommand(params) : new ListObjectsV2Command(params)
    );
    for (const entry of page.Contents ?? page.Versions ?? [])
      addInventoryEntry(objects, Bucket, Prefix, Status, entry, false);
    for (const marker of page.DeleteMarkers ?? []) addInventoryEntry(objects, Bucket, Prefix, Status, marker, true);
    if (!page.IsTruncated) break;
    cursor = nextInventoryCursor(page, Status);
  }
  return { bucket: Bucket, prefix: Prefix, versioning: Status ?? 'Unversioned', objects: [...objects.values()] };
}

async function listInventories(root, config) {
  const stores = config.stores.filter(({ kind, roles }) => kind === 's3' && roles.includes('artifact'));
  if (!stores.length) throw Error('This project has no configured S3 Artifact store.');
  const seen = new Set();
  const inventories = [];
  for (const definition of stores) {
    const store = await openArtifactStore(definition, { root, projectId: config.projectId, readOnly: true });
    try {
      const prefix = store.objectKey({ key: config.projectId + '/sha256/' });
      const identity = JSON.stringify([store.bucket, prefix]);
      if (seen.has(identity)) continue;
      seen.add(identity);
      inventories.push(await inventory(store, prefix));
    } finally {
      store.client.destroy();
    }
  }
  return inventories;
}

export async function savedLocalReferences(root, config, registry) {
  const coordination = config.stores.find(({ id }) => id === config.coordination);
  const localOwner = ({ owner }) => ['report', 'discussion-attachment'].includes(owner[0]);
  if (coordination.kind !== 'postgres')
    return registry.list('asset-references/', ({ value }) => (localOwner(value) ? value.object.sha256 : undefined));
  const pool = createFactoryPool(coordination, { root });
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT value#>>'{value,object,sha256}' AS sha256
       FROM factory.store_records WHERE project_id=$1 AND store_id=$2
       AND key >= 'asset-references/' AND key < 'asset-references0'
       AND (value#>>'{value,owner,0}' IN ('report','discussion-attachment')
            OR value->>'encoding' IS DISTINCT FROM 'json')`,
      [config.projectId, 'artifact-uploads:' + config.coordination]
    );
    if (rows.some(({ sha256 }) => !sha256)) throw Error('A saved runner-local reference could not be decoded.');
    return rows.map(({ sha256 }) => sha256);
  } finally {
    await pool.end();
  }
}

async function archivedIssueIds(project) {
  const catalogs = (await project.displayCatalogs()).filter(({ value }) => value.state === 'active');
  const archived = new Set();
  for (let offset = 0; offset < catalogs.length; offset += 8) {
    const heads = await Promise.all(
      catalogs.slice(offset, offset + 8).map(({ value }) => project.issueStores.get(value.storeId).read(value.id))
    );
    for (const head of heads) {
      if (!head) throw Error('An active issue catalog entry has no authoritative report.');
      if (head.location === 'archive') archived.add(head.id);
    }
  }
  return archived;
}

async function references(root, config, cutoff) {
  return inspectProjectStores(root, config, async (project) => {
    const registry = project.assetUploadRegistry();
    const names = ['saved runner-local references', 'upload registry', 'archived issue list'];
    const outcomes = await Promise.allSettled([
      savedLocalReferences(root, config, registry),
      registry.list('artifact-uploads/'),
      archivedIssueIds(project),
    ]);
    const failures = outcomes.flatMap((outcome, index) =>
      outcome.status === 'rejected' ? [names[index] + ' (' + (outcome.reason.code ?? outcome.reason.name) + ')'] : []
    );
    if (failures.length) throw Error('Reference sources could not be read: ' + failures.join(', '));
    const [saved, uploads, archivedIssues] = outcomes.map(({ value }) => value);
    const retain = new Set(saved);
    const archiveReferences = new Set();
    console.error('Loaded the upload registry and archive list. Scanning retained reference sources.');
    const fresh = await collectAssetReferences(project, undefined, {
      onReference(owner, sha256) {
        const key = {
          record: owner[1],
          receipt: owner[2],
          'record-payload': owner[1],
          'receipt-record-payload': owner[2],
        }[owner[0]];
        const ids = key ? retainedIssueIds({ key }) : [];
        const target = ids.length && ids.every((id) => archivedIssues.has(id)) ? archiveReferences : retain;
        target.add(sha256);
      },
    });
    if (!fresh) throw Error('A runner-local reference source is unavailable.');
    const recent = new Set(
      uploads
        .filter(({ value }) => !value.released && !(Date.parse(value.touchedAt) <= cutoff))
        .map(({ value }) => value.sha256)
    );
    return { retain, recent, archiveReferences, archivedIssues };
  });
}

async function main(output) {
  if (!output) throw Error('Supply a new path for the JSON manifest.');
  const root = process.cwd();
  const config = readStoreConfig(root);
  const startedAt = Date.now();
  const cutoff = startedAt - uploadQuietMs;
  const inventories = await listInventories(root, config);
  const objects = inventories.flatMap(({ objects }) => objects);
  console.error('Listed %d project keys. Reading retained references.', objects.length);
  const { retain, recent, archiveReferences, archivedIssues } = await references(root, config, cutoff);
  const candidates = [];
  const archiveOnly = [];
  let referencedKeys = 0;
  let heldKeys = 0;
  for (const object of objects) {
    if (retain.has(object.sha256)) referencedKeys++;
    else if (recent.has(object.sha256) || object.entries.some(({ modifiedAt }) => !(modifiedAt?.getTime() <= cutoff)))
      heldKeys++;
    else if (archiveReferences.has(object.sha256)) archiveOnly.push(object);
    else candidates.push(object);
  }
  const summary = {
    listedKeys: objects.length,
    listedEntries: objects.reduce((total, { entries }) => total + entries.length, 0),
    referencedKeys,
    heldKeys,
    archivedIssues: archivedIssues.size,
    archiveOnlyKeys: archiveOnly.length,
    candidateKeys: candidates.length,
    candidateEntries: candidates.reduce((total, { entries }) => total + entries.length, 0),
    candidateBytes: candidates.reduce(
      (total, { entries }) => total + entries.reduce((sum, { bytes }) => sum + (bytes ?? 0), 0),
      0
    ),
  };
  const manifest = {
    projectId: config.projectId,
    startedAt: new Date(startedAt),
    finishedAt: new Date(),
    scope: inventories.map(({ bucket, prefix, versioning }) => ({ bucket, prefix, versioning })),
    archivedIssues: [...archivedIssues],
    summary,
    candidates,
    archiveOnly,
  };
  await writeFile(output, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(summary));
}

if (import.meta.main)
  main(process.argv[2]).catch((error) => {
    console.error('S3 orphan manifest failed (%s): %s', error.code ?? error.name, error.message);
    process.exitCode = 1;
  });
