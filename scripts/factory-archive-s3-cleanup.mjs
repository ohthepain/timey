import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { inventory, savedLocalReferences } from './factory-s3-orphan-plan.mjs';
import { assetCleanupRole } from './factory-ui/stores/asset-cleanup.mjs';
import { collectAssetReferences } from './factory-ui/stores/asset-references.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { sealCoordination } from './factory-ui/stores/coordination.mjs';
import { createFactoryPool } from './factory-ui/stores/postgres-connection.mjs';
import { retentionIndexPolicyKey } from './factory-ui/stores/reference-backfill.mjs';
import { openProjectStores } from './factory-ui/stores/runtime.mjs';

async function survivingDigests(project, config, digests) {
  const definition = config.stores.find(({ id }) => id === project.records.id);
  const pool = createFactoryPool(definition, { root: project.root });
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT split_part(asset_id,':',1) AS sha256 FROM factory.store_asset_counts
       WHERE project_id=$1 AND ref_count>0 AND split_part(asset_id,':',1)=ANY($2::text[])`,
      [project.projectId, [...digests]]
    );
    const local = await savedLocalReferences(project.root, config, project.assetUploadRegistry());
    const surviving = new Set([...local, ...rows.map(({ sha256 }) => sha256)]);
    const retained = await collectAssetReferences(project, undefined, {
      skipStoreId: project.records.id,
      onReference(_owner, sha256) {
        if (digests.has(sha256)) surviving.add(sha256);
      },
    });
    if (!retained) throw Error('A runner-local reference source is unavailable.');
    return surviving;
  } finally {
    await pool.end();
  }
}

function objectIdentifier(key, { versionId, etag }, versioned) {
  if (versioned) return { Key: key, VersionId: versionId };
  if (typeof etag !== 'string' || !etag.length || etag.replaceAll('"', '') === '*')
    throw Error('The S3 object inventory has no usable ETag.');
  return { Key: key, ETag: etag };
}

export async function eraseInventoryObjects(store, objects, versioned) {
  const entries = objects.flatMap(({ key, entries }) =>
    entries.map((entry) => objectIdentifier(key, entry, versioned))
  );
  for (let offset = 0; offset < entries.length; offset += 1000) {
    const result = await store.client.send(
      new DeleteObjectsCommand({
        Bucket: store.bucket,
        Delete: { Quiet: true, Objects: entries.slice(offset, offset + 1000) },
      })
    );
    if (result.Errors?.length)
      throw Error(
        'S3 declined archive object deletions (' + [...new Set(result.Errors.map(({ Code }) => Code))].join(', ') + ').'
      );
  }
  return entries.length;
}

async function cleanStore(project, definition, eligible, unverified) {
  const store = await openArtifactStore(definition, { root: project.root, projectId: project.projectId });
  try {
    const prefix = store.objectKey({ key: project.projectId + '/sha256/' });
    const before = await inventory(store, prefix);
    const unverifiedKeys = before.objects.filter(({ sha256 }) => unverified.has(sha256)).length;
    const objects = before.objects.filter(({ sha256 }) => eligible.has(sha256));
    if (!objects.length) return { keys: 0, entries: 0, unverifiedKeys, removed: [] };
    const entries = await eraseInventoryObjects(store, objects, before.versioning !== 'Unversioned');
    const after = await inventory(store, prefix);
    if (after.objects.some(({ sha256 }) => eligible.has(sha256)))
      throw Error('An archive object is still present in S3.');
    return {
      keys: objects.length,
      entries,
      unverifiedKeys,
      removed: objects.map(({ bucket, key, sha256 }) => ({ bucket, key, sha256 })),
    };
  } finally {
    store.client.destroy();
  }
}

async function evidenceUploads(project, digests) {
  const uploads = await project
    .assetUploadRegistry()
    .list('artifact-uploads/', (record) => (digests.has(record.value.sha256) ? record : undefined));
  const stores = [...project.artifactStores.values()].filter(({ kind }) => kind === 's3');
  const matched = [];
  for (const upload of uploads) {
    for (const store of stores) {
      const target = await store.describeUpload(upload.value);
      if (target.bucket === upload.value.bucket && target.objectKey === upload.value.objectKey) {
        if (upload.value.deletingBy || upload.value.writers?.length)
          throw Error('Wait for the active artifact upload or background cleanup before deleting archive objects.');
        matched.push(upload);
        break;
      }
    }
  }
  return matched;
}

async function retireUploadLedger(registry, matched, seal) {
  const deleted = new Map((await registry.list('asset-deletions/')).map((record) => [record.key, record.revision]));
  for (let offset = 0; offset < matched.length; offset += 32) {
    const batch = matched.slice(offset, offset + 32);
    const expected = [];
    const writes = [];
    for (const { key, revision, value } of batch) {
      const marker = key.replace('artifact-uploads/', 'asset-deletions/');
      expected.push({ key, revision }, { key: marker, revision: deleted.get(marker) ?? null });
      writes.push(
        { key, value: null },
        {
          key: marker,
          value: {
            object: { sha256: value.sha256, bytes: value.bytes },
            location: { bucket: value.bucket, key: value.objectKey },
            status: 'deleted',
          },
        }
      );
    }
    await registry.commit({ operationId: seal.id + '/upload-ledger/' + offset, expected, writes });
  }
}

async function retireLocationAliases(project, eligible, seal) {
  const { coordination } = project;
  const aliases = await coordination.list('artifact-locations/', (record) =>
    !record.value.ref.purpose &&
    eligible.has(record.value.ref.sha256) &&
    project.artifactStores.get(record.value.ref.storeId)?.kind === 's3'
      ? record
      : undefined
  );
  for (let offset = 0; offset < aliases.length; offset += 32) {
    const batch = aliases.slice(offset, offset + 32);
    await coordination.commit(
      seal.id + '/clear-aliases/' + offset,
      batch.map(({ key, revision }) => ({ key, revision })),
      batch.map(({ key }) => ({ key, value: null })),
      seal.token
    );
  }
}

export async function cleanupReleasedS3(project, config, targets) {
  const { coordination } = project;
  const policy = await coordination.get(retentionIndexPolicyKey);
  if (!policy?.value.required || targets.projectId !== project.projectId)
    throw Error('Verify the indexed archive purge first.');
  const catalogs = await project.displayCatalogs(targets.issues);
  if (catalogs.length !== targets.issues.length || catalogs.some(({ value }) => value.state !== 'deleted'))
    throw Error('Finish permanently deleting the archived issue records first.');
  const digests = new Set(targets.assets.map((id) => id.split(':')[0]));
  if ([...digests].some((sha256) => !/^[a-f0-9]{64}$/.test(sha256))) throw Error('Invalid archive candidate digest.');
  const id = 'bulk-archive-s3-' + randomUUID();
  const gateKey = 'project/migration';
  const seal = await sealCoordination(coordination, { id, operationId: id, role: assetCleanupRole });
  try {
    const surviving = await survivingDigests(project, config, digests);
    const uploads = await evidenceUploads(project, digests);
    const released = new Set(uploads.filter(({ value }) => value.released).map(({ value }) => value.sha256));
    const unreferenced = [...digests].filter((sha256) => !surviving.has(sha256));
    const eligible = new Set(unreferenced.filter((sha256) => released.has(sha256)));
    const unverified = new Set(unreferenced.filter((sha256) => !released.has(sha256)));
    const results = [];
    for (const definition of config.stores.filter(({ kind, roles }) => kind === 's3' && roles.includes('artifact')))
      results.push(await cleanStore(project, definition, eligible, unverified));
    await retireLocationAliases(project, eligible, seal);
    await retireUploadLedger(
      project.assetUploadRegistry(),
      uploads.filter(({ value }) => eligible.has(value.sha256)),
      seal
    );
    const receipt = {
      issues: targets.issues.length,
      candidates: digests.size,
      shared: digests.size - unreferenced.length,
      awaitingReleaseProof: unverified.size,
      stores: results,
    };
    await writeFile(join(project.root, '.issues/evidence', id + '.json'), JSON.stringify(receipt) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    console.log(
      JSON.stringify({
        ...receipt,
        stores: results.map(({ keys, entries, unverifiedKeys }) => ({ keys, entries, unverifiedKeys })),
      })
    );
  } finally {
    const gate = await coordination.get(gateKey);
    if (gate?.value.token === seal.token)
      await coordination.commit(
        id + '/release',
        [{ key: gateKey, revision: gate.revision }],
        [{ key: gateKey, value: null }],
        seal.token
      );
  }
}

if (import.meta.main) {
  const root = process.cwd();
  const config = readStoreConfig(root);
  const targets = JSON.parse(await readFile(join(root, '.issues/evidence/archive-purge-s3-targets.json'), 'utf8'));
  const storage = await openProjectStores(root, { allowPending: true });
  try {
    await cleanupReleasedS3(storage.stores, config, targets);
  } finally {
    await storage.close();
  }
}
