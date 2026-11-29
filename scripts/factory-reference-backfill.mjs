import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openProjectStores } from './factory-ui/stores/runtime.mjs';
import { backfillRetentionIndex } from './factory-ui/stores/reference-backfill.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { createFactoryPool } from './factory-ui/stores/postgres-connection.mjs';

async function saveArchiveCandidates(project, archived, path) {
  const root = project.root;
  const config = readStoreConfig(root);
  const definition = config.stores.find(({ id }) => id === project.records.id);
  const pool = createFactoryPool(definition, { root });
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ref.asset_id FROM factory.store_reference_sources AS source
       JOIN factory.store_asset_references AS ref USING (project_id,store_id,kind,source_id)
       WHERE source.project_id=$1 AND source.store_id=$2 AND source.issue_ids && $3::text[]`,
      [project.projectId, project.records.id, archived.map(({ id }) => id)]
    );
    const previous = await readFile(path, 'utf8').then(JSON.parse, (error) => {
      if (error.code === 'ENOENT') return { projectId: project.projectId, issues: [], assets: [] };
      throw error;
    });
    if (previous.projectId !== project.projectId) throw Error('The S3 candidate file belongs to another project.');
    const saved = {
      projectId: project.projectId,
      issues: [...new Set([...previous.issues, ...archived.map(({ id }) => id)])],
      assets: [...new Set([...previous.assets, ...rows.map(({ asset_id }) => asset_id)])],
    };
    const temporary = path + '.' + process.pid;
    await writeFile(temporary, JSON.stringify(saved) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    console.error('Saved %s indexed S3 candidates for archive verification.', saved.assets.length);
  } finally {
    await pool.end();
  }
}

async function archivedReports(project) {
  const archived = [];
  for (const { value } of await project.displayCatalogs()) {
    if (value.state !== 'active') continue;
    const head = await project.issueStores.get(value.storeId).read(value.id);
    if (!head) throw Error('An active issue catalog entry has no authoritative report.');
    if (head.location !== 'archive') continue;
    if (!value.retentionIndex) throw Error('Rebuild the reference index before purging the archive.');
    archived.push({ id: value.id, revision: head.revision, number: value.number });
  }
  return archived.sort((a, b) => a.number - b.number);
}

async function resumeArchivePurge(project, operationId, candidatePath) {
  if (!operationId) return null;
  const pending = await project.coordination.get('operations/' + encodeURIComponent(operationId));
  const operation = pending?.value;
  if (operation?.status === 'confirmed') return null;
  const manifest = JSON.parse(await readFile(candidatePath, 'utf8'));
  if (
    operation?.kind !== 'delete-issue' ||
    operation.input.purpose !== 'archive' ||
    manifest.projectId !== project.projectId ||
    !manifest.issues.includes(operation.input.issueId)
  )
    throw Error('Choose a recorded operation for an issue in the archive purge.');
  const result = await project.resumeDelete({ operationId });
  console.log(JSON.stringify(result));
  return operation.input.issueId;
}

async function purgeArchive(project, pausedArchiveId) {
  const archived = await archivedReports(project);
  const candidatePath = join(project.root, '.issues/evidence/archive-purge-s3-targets.json');
  await saveArchiveCandidates(project, archived, candidatePath);
  const gate = await project.coordination.get('project/migration');
  const resumed = await resumeArchivePurge(project, gate?.value.operationId ?? pausedArchiveId, candidatePath);
  for (const issue of archived) {
    if (issue.id === resumed) continue;
    console.error('Deleting archived issue #%s.', issue.number);
    const operationId = 'archive-purge-' + inputDigest([issue.id, issue.revision]);
    const result = await project.deleteIssue({
      issueId: issue.id,
      expectedRevision: issue.revision,
      operationId,
      purpose: 'archive',
    });
    console.log(JSON.stringify({ number: issue.number, ...result }));
  }
}

const mode = process.argv[2];
if (mode && mode !== '--purge-archive')
  throw Error('Choose --purge-archive or omit the argument to rebuild the index.');
const storage = await openProjectStores(process.cwd(), { allowPending: true });
try {
  const pausedId = process.env.FACTORY_PAUSED_ARCHIVE_DELETE_ID;
  if (mode === '--purge-archive') await purgeArchive(storage.stores, pausedId);
  else console.log(JSON.stringify(await backfillRetentionIndex(storage.stores, console.error, pausedId)));
} finally {
  await storage.close();
}
