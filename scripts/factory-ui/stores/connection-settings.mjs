import { requireThat } from '../common.mjs';
import { testS3ArtifactConnection } from './artifacts.mjs';
import { readStoreConfig, safeStoreView, validateDraftConnection, writeStoreConfig } from './config.mjs';
import { testFactoryDatabaseServer } from './postgres-connection.mjs';
import { openRecordStore } from './providers.mjs';
import { inspectProjectStores } from './runtime.mjs';

export async function testDraftConnection(root, input) {
  const config = readStoreConfig(root);
  const store = validateDraftConnection(config, input);
  const options = { root, projectId: config.projectId, readOnly: true };
  const tests = { postgres: testPostgresDraft, s3: testS3ArtifactConnection };
  return (tests[store.kind] || testRecordConnection)(store, options);
}

async function testPostgresDraft(store, { root }) {
  const { exists } = await testFactoryDatabaseServer({ root, config: store });
  return {
    ok: exists,
    message: exists ? 'Postgres connection verified.' : 'Reached Postgres. The configured database does not exist.',
  };
}

async function testRecordConnection(store, options) {
  const records = await openRecordStore(store, options);
  try {
    await records.list('connection-test/');
    return { ok: true, message: 'Connection verified.' };
  } finally {
    await records.close?.();
  }
}

function requireUnusedSelection(config, id) {
  requireThat(config.coordination !== id, 'This connection is used for Coordination.');
  requireThat(config.artifacts !== id, 'This connection is used for Coordination files.');
  const profile = config.profiles.find(({ issueStore, artifactStore }) => issueStore === id || artifactStore === id);
  requireThat(!profile, 'This connection is used by the storage profile ' + profile?.label + '.');
}

function requireIdle(service) {
  const state = service.serverControl?.status();
  if (!state) return;
  requireThat(
    [state.actions, state.chats, state.approvals, state.operations, state.uncertain, state.locks.length].every(
      (count) => count === 0
    ),
    'Wait for Factory work to finish before removing a connection.'
  );
}

function mentionsConnection(value, id) {
  if (value === id) return true;
  return Boolean(
    value && typeof value === 'object' && Object.values(value).some((item) => mentionsConnection(item, id))
  );
}

function rejectReference(value, id, source) {
  requireThat(!mentionsConnection(value, id), 'This connection is referenced by ' + source + '.');
}

async function checkRetainedReferences(provider, id, label) {
  await provider.retainedPayloads({
    onRecord(record) {
      rejectReference(record, id, label + ' record ' + record.key);
    },
    onReceipt(receipt) {
      rejectReference(receipt, id, label + ' receipt ' + receipt.id);
    },
    onUnreadable() {
      throw Error('Factory could not verify retained references in ' + label + '.');
    },
  });
}

function retainedSourceIds(config, catalog) {
  return new Set([
    config.coordination,
    ...catalog.map(({ value }) => value.storeId).filter(Boolean),
    ...config.profiles.map(({ issueStore }) => issueStore),
  ]);
}

function checkRetainedSource(project, config, source, id) {
  const provider = project.recordStores.get(source) || project.issueStores.get(source);
  const label = config.stores.find((store) => store.id === source)?.label ?? source;
  requireThat(provider, 'Factory could not read the saved connection ' + label + '.');
  return checkRetainedReferences(provider, id, label);
}

async function checkProjectReferences(project, config, id) {
  const catalog = await project.records.list('catalog/');
  for (const { key, value } of catalog) rejectReference(value, id, 'issue ' + key.slice('catalog/'.length));
  for (const source of retainedSourceIds(config, catalog)) await checkRetainedSource(project, config, source, id);
  if (config.stores.some((store) => store.kind === 's3'))
    await checkRetainedReferences(project.assetUploadRegistry(), id, 'the artifact registry');
}

export async function removeConnection(service, { storeId, revision }) {
  const config = readStoreConfig(service.root);
  requireThat(config.revision === revision, 'The store configuration changed. Refresh before removing a connection.');
  requireThat(
    config.stores.some(({ id, kind }) => id === storeId && kind !== 'files'),
    'Choose a saved data connection.'
  );
  requireUnusedSelection(config, storeId);
  requireIdle(service);
  await inspectProjectStores(service.root, config, (project) => checkProjectReferences(project, config, storeId));
  requireIdle(service);
  const { revision: expectedRevision, ...next } = config;
  next.stores = next.stores.filter(({ id }) => id !== storeId);
  writeStoreConfig(service.root, next, { expectedRevision, removedStoreId: storeId });
  return { ...safeStoreView(service.root), configurationChanged: true };
}
