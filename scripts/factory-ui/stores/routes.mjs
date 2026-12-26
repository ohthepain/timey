import { checkGitMove } from './git-activation.mjs';
import { groupChildScopes } from '../issue-group.mjs';
import { requireThat } from '../common.mjs';
import { safeStoreView, writeStoreConfig, readStoreConfig, requireStore } from './config.mjs';
import { resolveIssueStorage } from './settings.mjs';
import { removeConnection, testDraftConnection } from './connection-settings.mjs';
import { testEnvironmentArtifactBucket } from './artifacts.mjs';
import { readSnapshot } from './snapshots.mjs';
import { reconcileSupersededFlowSave } from './recovery.mjs';
import { createFactoryPool, ensureFactoryDatabase, testFactoryDatabaseServer } from './postgres-connection.mjs';
import { parse } from 'yaml';
const pendingViews = new WeakMap();
const moveKinds = new Set(['move-issue', 'move-project-store']);

function migrationRequested(input) {
  return Boolean(input.migrationStoreId || input.migrationStorageProfile);
}

function sameStorage(left, right) {
  return left.storeId === right.storeId && left.artifactStoreId === right.artifactStoreId;
}

function requestedStorageMatches(operation, input) {
  return !input.targetStorage || sameStorage(operation, input.targetStorage);
}

function resumableIssueMove(operation, input) {
  return (
    operation.kind === 'move-issue' &&
    operation.issueIds.includes(input.issueId) &&
    requestedStorageMatches(operation, input)
  );
}

function requestedIssueOperation(operation, input) {
  return (
    operation.kind === 'move-issue' &&
    operation.input.ids.includes(input.issueId) &&
    requestedStorageMatches(operation.input, input)
  );
}

async function linkedStoreOperations(records, input, saved) {
  const gate = await records.get('project/migration');
  const linked = [gate?.value.operationId, saved?.catalog?.migrationId].filter(Boolean);
  const ids = [...new Set([...linked, input.operationId].filter(Boolean))];
  const operations = (await Promise.all(ids.map((id) => records.get('operations/' + encodeURIComponent(id))))).filter(
    Boolean
  );
  return operations.filter(
    ({ value }) => value.id !== input.operationId || linked.includes(value.id) || requestedIssueOperation(value, input)
  );
}

function operationSubject({ kind, input = {} }) {
  const { issueId, owner, storeId, artifactStoreId, ids, role } = input;
  switch (kind) {
    case 'save-flow':
      return { issueId, ownerBound: Boolean(owner) };
    case 'move-issue':
      return { storeId, artifactStoreId, issueIds: ids };
    case 'move-project-store':
      return { storeId, role };
    default:
      return { issueId };
  }
}

function pendingStoreOperation({ value }) {
  if (value.status !== 'pending') return undefined;
  return {
    operationId: value.id,
    kind: value.kind,
    status: value.status,
    ...operationSubject(value),
    ...(value.kind === 'delete-issue' &&
      value.input?.purpose === 'proposal' &&
      !value.cleanup && {
        canPause: true,
      }),
    createdAt: value.createdAt,
  };
}

async function pendingStoreOperations(service, input, saved) {
  if (service.storeStatus?.unavailable) return pendingViews.get(service) || [];
  const records = service.projectStores?.records;
  if (!records?.list) return [];
  const pending =
    input.discoverMigrations === true || input.discoverMigrations === 'true'
      ? await records.list('operations/', pendingStoreOperation)
      : (await linkedStoreOperations(records, input, saved)).map(pendingStoreOperation).filter(Boolean);
  pending.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  pendingViews.set(service, pending);
  return pending;
}

async function savedIssueHome(service, issueId) {
  if (!issueId) return null;
  if (service.storeStatus?.unavailable) {
    const cached = readSnapshot(service.root)?.issues.find(({ id }) => id === issueId);
    requireThat(cached?.catalog?.storeId, 'The saved Issue store is unavailable in the cached snapshot.');
    return cached;
  }
  if (!service.projectStores) return null;
  const catalog = await service.projectStores.records.get('catalog/' + issueId);
  requireThat(catalog?.value?.storeId, 'The issue is not registered in the authoritative catalog.');
  return { catalog: catalog.value };
}

async function moveGroup(service, input, pending) {
  if (!input.issueId) return undefined;
  const resumed = pending.find((operation) => resumableIssueMove(operation, input));
  if (resumed) return { issueIds: resumed.issueIds, resuming: true };
  if (!migrationRequested(input)) return undefined;
  const reports =
    !service.storeStatus?.unavailable && service.projectStores
      ? await service.projectStores.listIssues()
      : readSnapshot(service.root)?.issues || [];
  for (const issue of reports) {
    const metadata = parse(String(issue.report).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || '');
    const children =
      issue.memberships?.map(({ targetIssueId }) => targetIssueId) ??
      groupChildScopes(metadata ?? {})
        .filter((child) => !child.detachedAt)
        .map(({ id }) => id);
    if (!children.length) continue;
    const ids = [issue.id, ...children];
    if (ids.includes(input.issueId)) return { issueIds: ids, masterId: issue.id, masterTitle: metadata?.title };
  }
  return { issueIds: [input.issueId] };
}

function catalogStorage(saved) {
  if (!saved?.catalog) return null;
  const { storeId, artifactStoreId } = saved.catalog;
  requireThat(artifactStoreId, 'The saved Artifact store is unavailable. Complete storage migration first.');
  return { storeId, artifactStoreId };
}

function profileMatchesStorage(profile, storage) {
  return (
    !profile.retired && sameStorage({ storeId: profile.issueStore, artifactStoreId: profile.artifactStore }, storage)
  );
}

function savedProfileSelection(view, savedStorage) {
  const matching = view.profiles.find((profile) => profileMatchesStorage(profile, savedStorage));
  return { savedStorage, selected: matching?.id || '', source: 'Saved issue destinations' };
}

function inheritedProfileSelection(root, folder) {
  try {
    const inherited = resolveIssueStorage(root, { folder });
    return { selected: inherited.profileId, source: inherited.source };
  } catch (error) {
    return { selected: '', source: 'Invalid profile default', selectionError: error.message };
  }
}

function requestedTarget(root, profileId) {
  if (!profileId) return undefined;
  const { storeId, artifactStoreId } = resolveIssueStorage(root, { profileId });
  return { storeId, artifactStoreId };
}

function unavailableStatus(service) {
  return service.storeStatus?.unavailable ? service.storeStatus : {};
}

export async function issueStoresView(service, input = {}) {
  const view = safeStoreView(service.root);
  if (input.view === 'configuration') return view;
  const saved = await savedIssueHome(service, input.issueId);
  const targetStorage = requestedTarget(service.root, input.migrationStorageProfile);
  const pending = await pendingStoreOperations(service, { ...input, targetStorage }, saved);
  const migrations = pending.filter(({ kind }) => moveKinds.has(kind));
  const savedStorage = catalogStorage(saved);
  const selection = savedStorage
    ? savedProfileSelection(view, savedStorage)
    : inheritedProfileSelection(service.root, input.folder);
  return {
    ...view,
    ...selection,
    pendingMigrations: migrations,
    pendingDeletions: pending.filter(({ kind }) => kind === 'delete-issue'),
    pendingUpdates: pending.filter(({ kind }) => !moveKinds.has(kind) && kind !== 'delete-issue'),
    moveGroup: await moveGroup(service, { ...input, targetStorage }, migrations),
    targetStorage,
    ...unavailableStatus(service),
  };
}

export async function postgresDiskUsage(service, storeId) {
  const { root } = service;
  const store = readStoreConfig(root).stores.find(({ id }) => id === storeId);
  requireThat(store?.kind === 'postgres', 'Choose a configured Postgres store.');
  const pool = createFactoryPool(store, { root, operation: 'Read Postgres disk usage' });
  try {
    const { rows } = await pool.query(
      `WITH table_sizes AS (
        SELECT relname AS name, pg_total_relation_size(pg_class.oid) AS bytes
        FROM pg_class
        JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE nspname = $1 AND relkind = 'r'
          AND relname IN ('store_records', 'store_operations', 'artifact_objects')
      )
      SELECT pg_size_pretty(pg_database_size(current_database())) AS total,
        COALESCE((
          SELECT json_agg(json_build_object('name', name, 'size', pg_size_pretty(bytes)) ORDER BY bytes DESC, name)
          FROM table_sizes
        ), '[]'::json) AS tables`,
      [store.schema]
    );
    return rows[0];
  } finally {
    await pool.end();
  }
}

function configuredInput(value) {
  const {
    revision,
    pendingMigrations: _pending,
    pendingDeletions: _deletions,
    pendingUpdates: _updates,
    moveGroup: _group,
    savedStorage: _savedStorage,
    targetStorage: _targetStorage,
    selected: _selected,
    source: _source,
    selectionError: _selectionError,
    available: _available,
    unavailable: _unavailable,
    warning: _warning,
    ...config
  } = value;
  return {
    config: {
      ...config,
      stores: config.stores.map((store) => {
        const next = { ...store };
        delete next.references;
        return next;
      }),
    },
    revision,
  };
}

async function configure(service, input) {
  const { config, revision } = configuredInput(input.config);
  writeStoreConfig(service.root, config, { expectedRevision: input.revision || revision });
  return { ...safeStoreView(service.root), ...unavailableStatus(service), configurationChanged: true };
}

async function moveRole(service, input, stores) {
  const config = readStoreConfig(service.root);
  const selectedRole = input.role === 'artifacts' ? 'artifact' : input.role;
  requireThat(['coordination', 'artifact'].includes(selectedRole), 'Choose Coordination or Artifact storage.');
  const destination = requireStore(config, input.storeId, selectedRole);
  requireThat(
    (destination.kind === 'files') === (config.mode === 'local'),
    'Choose a destination compatible with the project storage mode.'
  );
  const roleKey = selectedRole === 'artifact' ? 'artifacts' : 'coordination';
  if (roleKey === 'coordination') await checkGitMove(stores, config, destination, input.operationId);
  return migrateRole(service, input, stores, roleKey);
}
function migrateRole(service, input, stores, roleKey) {
  return stores.moveProjectStore({
    role: roleKey,
    storeId: input.storeId,
    operationId: input.operationId,
    onCutover: () => {
      const latest = readStoreConfig(service.root);
      const { revision, ...next } = latest;
      writeStoreConfig(
        service.root,
        { ...next, [roleKey]: input.storeId },
        { expectedRevision: revision, allowRoleChange: true }
      );
    },
  });
}

function testConnection(service, input) {
  requireStore(readStoreConfig(service.root), input.storeId, input.role || 'issue');
  requireThat(typeof service.testStoreConnection === 'function', 'Store connection testing is not initialized.');
  return service.testStoreConnection(input.storeId);
}

async function resumeIssueMove(stores, input) {
  const record = await stores.records.get('operations/' + encodeURIComponent(input.operationId));
  const operation = record?.value;
  requireThat(
    operation?.kind === 'move-issue' && operation.input.ids.includes(input.issueId),
    'Choose a retained storage move for this issue.'
  );
  requireThat(
    operation.input.artifactStoreId,
    'The retained move has no Artifact destination. Reconcile it before continuing.'
  );
  return stores.moveIssue({
    issueId: input.issueId,
    issueIds: operation.input.ids,
    storeId: operation.input.storeId,
    artifactStoreId: operation.input.artifactStoreId,
    operationId: input.operationId,
  });
}

function moveSelectedIssue(service, input, stores) {
  requireThat(input.storageProfile, 'Choose an Issue storage profile.');
  const selected = resolveIssueStorage(service.root, { profileId: input.storageProfile });
  if (input.expectedStorage)
    requireThat(
      sameStorage(input.expectedStorage, selected),
      'The storage profile changed. Review the destinations before moving the issue.'
    );
  return stores.moveIssue({
    issueId: input.issueId,
    issueIds: input.issueIds,
    storeId: selected.storeId,
    artifactStoreId: selected.artifactStoreId,
    operationId: input.operationId,
  });
}

function postgresSetupStore(service, input) {
  const store = requireStore(readStoreConfig(service.root), input.storeId, 'coordination');
  requireThat(store.kind === 'postgres', 'Choose a Postgres Coordination store.');
  return store;
}

async function testPostgresServer(service, input) {
  const store = postgresSetupStore(service, input);
  return testFactoryDatabaseServer({ root: service.root, config: store });
}

async function createPostgresDatabase(service, input) {
  const store = postgresSetupStore(service, input);
  const result = await ensureFactoryDatabase({ root: service.root, config: store });
  await service.testStoreConnection(store.id);
  return { ...result, verified: true };
}

export async function handleStoreAction(service, input) {
  requireThat(input && typeof input.action === 'string', 'Choose a storage action.');
  if (input.action === 'test-s3-environment')
    return testEnvironmentArtifactBucket(service.root, readStoreConfig(service.root).projectId);
  if (input.action === 'test-draft-connection') return testDraftConnection(service.root, input.draft);
  service.ownServer();
  if (input.action === 'remove-connection') return removeConnection(service, input);
  if (input.action === 'configure') return configure(service, input);
  if (input.action === 'test') return testConnection(service, input);
  if (input.action === 'test-postgres-server') return testPostgresServer(service, input);
  if (input.action === 'create-postgres-database') return createPostgresDatabase(service, input);
  const stores = service.projectStores;
  const actions = new Map([
    ['reconcile-flow-save', () => reconcileSupersededFlowSave(service, input)],
    ['resume-delete', () => stores.resumeDelete({ operationId: input.operationId })],
    ['pause-proposal-delete', () => stores.pauseProposalDelete({ operationId: input.operationId })],
    ['resume-move', () => resumeIssueMove(stores, input)],
    ['move-issue', () => moveSelectedIssue(service, input, stores)],
    ['move-role', () => moveRole(service, input, stores)],
  ]);
  const action = actions.get(input.action);
  requireThat(action, 'Choose a supported storage action.');
  requireThat(stores, 'Project storage is not initialized. Refresh before moving storage.');
  requireThat(
    typeof input.operationId === 'string' && input.operationId.length <= 120 && input.operationId.length > 0,
    'Keep a stable operation ID when changing storage.'
  );
  return action();
}
