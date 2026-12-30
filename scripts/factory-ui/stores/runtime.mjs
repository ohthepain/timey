import { registerGitHubCoordination } from '../github-quota.mjs';
import { mergeStoreContext } from '../merge-store-failures.mjs';
import { runMetadataOperation } from './metadata-operation.mjs';
import { beginActivity, observeActivity, diagnosticContext, countStoreRead } from '../diagnostic-activity.mjs';
import { mergedDelivery } from '../merged-issue.mjs';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  realpathSync,
} from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { git } from '../common.mjs';
import { closedIssueState } from '../data.mjs';
import { checkGitCheckout, checkRunner, queueReports, checkImportGroups } from './git-activation.mjs';
import { gitCoordination, requireProfile, readStoreConfig, writeStoreConfig } from './config.mjs';
import { openIssueStore, openRecordStore } from './providers.mjs';
import { openArtifactStore } from './artifacts.mjs';
import { backfillSequentialMemberships } from './sequential-membership.mjs';
import { createProjectStores } from './project-stores.mjs';
import { createArtifactRouter, inputDigest, assertStoreState as assertStore } from './coordination.mjs';
import { registerProjectStores, registeredProjectStores } from './report-access.mjs';
import { readSnapshot } from './snapshots.mjs';
import { listStoredIssues, moveStoredIssue, reportMetadata } from '../issue-report-storage.mjs';
import { queueIssueNumbers } from '../issue-numbers.mjs';
import { sharedIssueQueueEnabled } from '../shared-issue-config.mjs';
import {
  assertEvidenceManifest,
  collectEvidence,
  hydrateEvidence,
  materializeEvidenceFile,
  registerEvidenceResolver,
} from './evidence.mjs';
import { activateStorageProfiles, persistStorageProfiles } from './profile-activation.mjs';
import { assetCleanupRole, collectReleasedUploads, collectS3Uploads, stageReportAssets } from './asset-cleanup.mjs';
import { assetIdentity } from './asset-references.mjs';
import { withProtectedReferences, withProtectedUpload } from './asset-claims.mjs';
import { startBackgroundAction } from '../server-action-inventory.mjs';

const runtimes = new WeakMap();
const transactionReservations = new AsyncLocalStorage();

function artifactOwner(runtime) {
  return { runnerId: runtime.project.runnerId, session: (runtime.assetSession ??= randomUUID()) };
}

function protectUpload(runtime, upload, write) {
  return withProtectedUpload(artifactUploadRegistry(runtime), artifactOwner(runtime), upload, async () => {
    const gate = await runtime.project.coordination.get('project/migration');
    assertStore(
      gate?.value.role !== assetCleanupRole,
      'ARTIFACT_BUSY',
      'Wait for the checked archive cleanup before uploading artifacts.'
    );
    return write();
  });
}
const bootstrapKey = 'project/bootstrap';
const methods = {
  issue: ['read', 'list', 'commit', 'commitGroup', 'history', 'retainedPayloads', 'retireReceipts', 'removeRecords'],
  records: [
    'get',
    'list',
    'activityRecords',
    'listPendingOperations',
    'commit',
    'retainedPayloads',
    'retainedReceipt',
    'retireReceipts',
    'removeRecords',
    'registerArtifactUpload',
  ],
  artifact: ['put', 'get', 'inspect', 'list', 'remove', 'open', 'probe', 'objectIdentity'],
};

const additionalMethods = {
  issue: { files: ['readSnapshot'], git: ['readSnapshot'], postgres: ['readSnapshot', 'readMany'] },
  records: {
    files: ['readSnapshot'],
    git: ['readSnapshot', 'transaction'],
    postgres: [
      'readSnapshot',
      'getMany',
      'listBossMessages',
      'bossMessageVersion',
      'assetCounts',
      'rebuildRetentionIndex',
      'releasedArtifactUploads',
    ],
  },
  artifact: {
    files: ['localDirectory'],
    s3: ['describeUpload', 'matchesRegisteredUpload', 'removeRegisteredUpload', 'removeRegisteredUploads'],
  },
};
function providerMethods(kind, config) {
  return [...methods[kind], ...(additionalMethods[kind]?.[config.kind] || [])];
}

function lazyProvider(runtime, kind, config) {
  const key = kind + ':' + config.id;
  if (runtime.providers.has(key)) return runtime.providers.get(key);
  let pending;
  const open = () => {
    pending ||= (async () => {
      const options = {
        root: runtime.service.root,
        projectId: runtime.config.projectId,
        artifacts: runtime.artifacts,
        ...(config.kind === 'git' &&
          config.id === runtime.config.coordination && { importContext: runtime.importContext }),
        readOnly: runtime.readOnly,
        inspectQueue: runtime.inspectQueue,
        ...(config.id.startsWith('artifact-uploads:') && config.kind !== 'dynamodb' && { inlinePayloads: true }),
        ...(!runtime.readOnly &&
          kind === 'artifact' &&
          config.kind === 's3' && {
            withUpload: (upload, work) => protectUpload(runtime, upload, work),
          }),
        ...(!runtime.readOnly &&
          kind !== 'artifact' &&
          !config.id.startsWith('artifact-uploads:') &&
          runtime.config.stores.some((store) => store.kind === 's3') && {
            protectReferences: (refs, work) =>
              withProtectedReferences(
                runtime.project,
                artifactUploadRegistry(runtime),
                artifactOwner(runtime),
                refs,
                work,
                transactionReservations.getStore()
              ),
          }),
      };
      const create = { issue: openIssueStore, records: openRecordStore, artifact: openArtifactStore }[kind];
      const provider = await create(config, options);
      runtime.opened.add(provider);
      return provider;
    })().catch((error) => {
      pending = null;
      throw error;
    });
    return pending;
  };
  const proxy = {
    id: config.id,
    ...(kind !== 'artifact' && config.kind === 'postgres' && { indexedRetention: true }),
    ...(kind !== 'issue' && { kind: config.kind }),
    ...(kind === 'issue' && { supportsCoordinatedCommit: true }),
  };
  const role = { issue: 'issue', records: 'coordination', artifact: 'artifact' }[kind];
  for (const name of providerMethods(kind, config))
    proxy[name] = (...args) =>
      mergeStoreContext({ role }, async () => {
        const provider = await open();
        assertStore(
          typeof provider[name] === 'function',
          'STORE_UNSUPPORTED',
          'The configured store does not support this operation.'
        );
        if (name === 'transaction' && !transactionReservations.getStore()) {
          const held = new Map();
          try {
            return await transactionReservations.run(held, () => provider.transaction(...args));
          } finally {
            await Promise.all([...held.values()].map((release) => release()));
          }
        }
        return provider[name](...args);
      });
  runtime.providers.set(key, proxy);
  return proxy;
}

function artifactUploadRegistry(runtime) {
  const { coordination, stores } = runtime.config;
  const config = stores.find(({ id }) => id === coordination);
  assertStore(config, 'STORE_UNCONFIGURED', 'Configure the Coordination store before uploading S3 artifacts.');
  return lazyProvider(runtime, 'records', { ...config, id: 'artifact-uploads:' + config.id });
}

export async function stageReportDeletionAssets(service, ids) {
  const runtime = runtimes.get(service);
  if (!runtime?.project || !Array.isArray(ids)) return;
  await stageReportAssets(runtime.project, artifactUploadRegistry(runtime), ids);
}

export async function s3ReferenceStatus(service, { sha256, bytes }) {
  assertStore(
    /^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(bytes) && bytes >= 0,
    'STORE_INVALID',
    'Supply an S3 object digest and size.'
  );
  if (service.reviewMode === 'preview') return { object: { sha256, bytes }, refCount: 0, status: 'unknown' };
  const object = { sha256, bytes };
  const identity = assetIdentity(object);
  return inspectProjectStores(service.root, readStoreConfig(service.root), async (project) => {
    const registry = project.assetUploadRegistry();
    const [references, registered, deleted] = await Promise.all([
      registry.list('asset-references/' + identity + '/'),
      registry.list('artifact-uploads/', ({ value }) => (assetIdentity(value) === identity ? true : undefined)),
      registry.list('asset-deletions/', ({ value }) => (assetIdentity(value.object) === identity ? true : undefined)),
    ]);
    return {
      object,
      refCount: references.length,
      status: registered.length ? 'registered' : deleted.length ? 'deleted' : 'unknown',
    };
  });
}

function cleanupCanRun(state, idleOnly) {
  if (!state) return true;
  if (state.phase !== 'idle') return false;
  return !idleOnly || [state.actions, state.operations].every((count) => count === 0);
}

export async function cleanReleasedIssueUploads(service, keys) {
  service.assetSweep?.stop('Permanent Delete');
  const runtime = runtimes.get(service);
  return collectReleasedUploads(runtime.project, artifactUploadRegistry(runtime), {
    keys,
    session: artifactOwner(runtime).session,
  });
}

async function cleanupRuntime(service) {
  let runtime = runtimes.get(service);
  if (!runtime?.ready) {
    if (runtime?.pending || !readStoreConfig(service.root).stores.some((store) => store.kind === 's3')) return null;
    await ensureProjectStores(service, { allowPending: true });
    runtime = runtimes.get(service);
  }
  return runtime;
}

export async function cleanProjectAssetUploads(service, { only, authorize, idleOnly = false } = {}) {
  if (service.assetCleanupStopped && !only) return 0;
  if (!cleanupCanRun(service.serverControl?.status(), idleOnly)) return only ? null : 0;
  const runtime = await cleanupRuntime(service);
  if (!runtime?.ready || runtime.assetCleanup || runtime.pending) return only ? null : 0;
  if (![...runtime.project.artifactStores.values()].some((store) => store.kind === 's3')) return 0;
  if (!cleanupCanRun(service.serverControl?.status(), idleOnly)) return only ? null : 0;
  return runAssetSweep(service, runtime, only, authorize);
}

function startAssetSweep(service) {
  const task = startBackgroundAction('asset-cleanup', randomUUID(), 'Artifact cleanup', basename(service.root));
  const controller = new AbortController();
  task.summary = 'Checking retained references before deleting S3 objects.';
  task.canStop = true;
  function stop(reason) {
    if (!task.canStop) return;
    task.canStop = false;
    task.status = 'stopping';
    task.summary = 'Stopping after the current storage operation for ' + reason + '.';
    controller.abort();
    service.flowChanges?.notify('actions');
  }
  return { task, signal: controller.signal, stop };
}

async function runAssetSweep(service, runtime, only, authorize) {
  service.ownServer();
  service.assetSweep = startAssetSweep(service);
  const { task, signal } = service.assetSweep;
  service.issueStorageTasks ||= new Set();
  service.issueStorageTasks.add(task);
  service.flowChanges?.notify('actions');
  const pending = observeActivity('stores', 'Artifact cleanup', diagnosticContext(service.root), () =>
    collectS3Uploads(runtime.project, artifactUploadRegistry(runtime), {
      session: artifactOwner(runtime).session,
      only,
      authorize,
      signal,
      onProgress({ removed, total, failed }) {
        task.canStop = false;
        task.summary = `Removed ${removed} of ${total} queued S3 objects.`;
        if (failed) task.summary += ` ${failed} will retry.`;
      },
    })
  );
  runtime.assetCleanup = pending;
  try {
    const removed = await pending;
    task.canStop = false;
    if (removed) service.assetCleanupResult = { ...task, endedAt: Date.now(), status: 'completed' };
    return removed;
  } catch (error) {
    task.canStop = false;
    if (signal.aborted && error === signal.reason) {
      const summary = service.assetCleanupStopped
        ? 'Automatic cleanup stopped until Factory restarts.'
        : 'Cleanup deferred.';
      service.assetCleanupResult = { ...task, endedAt: Date.now(), status: 'stopped', summary };
      return only ? null : 0;
    }
    service.assetCleanupResult = { ...task, endedAt: Date.now(), status: 'failed', summary: error.message };
    throw error;
  } finally {
    service.assetSweep = null;
    runtime.assetCleanup = null;
    service.issueStorageTasks.delete(task);
    service.flowChanges?.notify('actions');
  }
}

function providersFor(runtime, role, kind) {
  return new Map(
    runtime.config.stores
      .filter((store) => store.roles.includes(role))
      .map((store) => [store.id, lazyProvider(runtime, kind, store)])
  );
}

function buildProject(runtime, config, runnerId) {
  runtime.importContext ??= new AsyncLocalStorage();
  const previous = runtime.config;
  runtime.config = config;
  const artifactStores = providersFor(runtime, 'artifact', 'artifact');
  const active = artifactStores.get(config.artifacts);
  if (!runtime.artifacts)
    runtime.artifacts = createArtifactRouter({
      active,
      stores: artifactStores,
      records: () => runtime.inspectionRecords ?? runtime.project?.records,
    });
  else {
    for (const [id, store] of artifactStores) runtime.artifacts.stores.set(id, store);
    runtime.artifacts.select(active);
  }
  const recordStores = providersFor(runtime, 'coordination', 'records');
  const issueStores = providersFor(runtime, 'issue', 'issue');
  if (runtime.project && previous.coordination === config.coordination && previous.artifacts === config.artifacts) {
    runtime.project.issueStores = issueStores;
    runtime.project.recordStores = recordStores;
    runtime.project.artifactStores = artifactStores;
    return;
  }
  runtime.project = createProjectStores({
    root: runtime.service.root,
    projectId: config.projectId,
    runnerId,
    records: recordStores.get(config.coordination),
    issueStores,
    artifacts: runtime.artifacts,
    artifactStores,
    recordStores,
  });
  registerGitHubCoordination(runtime.service.root, runtime.project.coordination);
  runtime.project.assetUploadRegistry = () => artifactUploadRegistry(runtime);
  if (runtime.service.projectStores) runtime.service.projectStores = runtime.project;
}

async function inspectionRecordAccess(records) {
  const prefix = 'artifact-locations/';
  try {
    const snapshot = await records.list(prefix);
    const locations = new Map(snapshot.map((record) => [record.key, record]));
    return {
      get: (key) => (key.startsWith(prefix) ? (locations.get(key) ?? null) : records.get(key)),
    };
  } catch {
    return records;
  }
}

export async function inspectProjectStores(root, config, inspect) {
  const service = { root };
  const runtime = { service, providers: new Map(), opened: new Set(), readOnly: true };
  buildProject(runtime, config, randomUUID());
  try {
    runtime.inspectionRecords = await inspectionRecordAccess(runtime.project.records);
    return await inspect(runtime.project);
  } finally {
    await closeProviders(runtime);
  }
}

function legacyReports(root) {
  const numberPath = join(root, '.issues/issue-numbers.json');
  const numbers = existsSync(numberPath) ? JSON.parse(readFileSync(numberPath, 'utf8')).issues : {};
  const used = new Set();
  const reports = [];
  for (const location of ['open', 'closed', 'archive', 'github'])
    for (const path of listStoredIssues(root, location)) {
      const id = basename(path, '.md');
      assertStore(
        !used.has(id),
        'STORE_IMPORT_CONFLICT',
        'An issue exists in more than one legacy location. Reconcile it before enabling stores.'
      );
      used.add(id);
      const report = readFileSync(path, 'utf8');
      const metadata = reportMetadata(report);
      assertStore(metadata?.id === id, 'STORE_INVALID_REPORT', 'A legacy report identity differs from its filename.');
      const flowPath = join(root, '.issues/flows', id, 'flow.json');
      const flowBytes = existsSync(flowPath) ? readFileSync(flowPath, 'utf8') : null;
      const flow = flowBytes ? JSON.parse(flowBytes) : null;
      reports.push({
        id,
        number: numbers?.[id],
        state: metadata.state,
        location,
        report,
        flow,
        path,
        flowPath,
        flowBytes,
      });
    }
  return reports;
}

function verifyLegacyBytes(reports) {
  for (const source of reports) {
    assertStore(
      existsSync(source.path) ? readFileSync(source.path, 'utf8') === source.report : source.remoteOnly,
      'STORE_IMPORT_CONFLICT',
      'A legacy report changed during import. Keep it as a draft and reconcile the import.'
    );
    assertStore(
      (existsSync(source.flowPath) ? readFileSync(source.flowPath, 'utf8') : null) === source.flowBytes,
      'STORE_IMPORT_CONFLICT',
      'Legacy attempt history changed during import. Stop its old runner and reconcile the import.'
    );
  }
}

function hasLiveAttempt(flow) {
  const blocks = [...(flow?.blocks || []), ...(flow?.retiredBlocks || [])];
  const merged = flow && mergedDelivery(flow);
  return (
    !merged &&
    blocks.some((block) => block.attempts?.some((attempt) => ['running', 'stopping'].includes(attempt.status)))
  );
}

function reconcileLegacyLocations(root, reports, locked) {
  const closed = closedIssueState(root);
  assertStore(
    !reports.some(({ location, state }) => location === 'closed' && (!closed || state !== closed)),
    'STORE_IMPORT_CONFLICT',
    'Reconcile the lifecycle state of reports in Closed before enabling stores.'
  );
  const misplaced = reports.filter(({ location, state }) => location === 'open' && closed && state === closed);
  if (!misplaced.length) return reports;
  assertStore(
    !locked && !sharedIssueQueueEnabled(root) && !registeredProjectStores(root),
    'STORE_IMPORT_CONFLICT',
    'Reconcile closed reports in the original queue before resuming the import.'
  );
  const tracked = new Set(git(root, 'ls-files', '-z', '--', '.issues/').split('\0'));
  for (const { id } of misplaced)
    assertStore(
      !tracked.has('.issues/' + id + '.md') && !tracked.has('.issues/closed/' + id + '.md'),
      'STORE_IMPORT_CONFLICT',
      'Move tracked report ' + id + ' to Closed through review before enabling stores.'
    );
  for (const { id, report } of misplaced) moveStoredIssue(root, id, 'open', 'closed', { expectedContent: report });
  return legacyReports(root);
}

async function prepareLegacy(runtime, marker) {
  const service = runtime.service;
  assertStore(
    !service.flows?.active.size && !service.lifecycleTasks?.size,
    'STORE_BUSY',
    'Stop active issue work before enabling shared stores.'
  );
  if (gitCoordination(runtime.config) && sharedIssueQueueEnabled(service.root)) {
    assertStore(
      service.legacyImportAllowed !== false,
      'STORE_BOOTSTRAP_REQUIRED',
      'Open Factory to verify and import the existing shared queue before using this command.'
    );
  }
  const claims = join(service.root, '.issues/shared-issue-claims');
  assertStore(
    !existsSync(claims) || !readdirSync(claims).some((name) => name.endsWith('.json')),
    'STORE_BUSY',
    'Recover existing legacy claims before enabling shared stores.'
  );
  const local = legacyReports(service.root);
  const seedReports = queueReports(service.root, runtime.seed, local);
  const reports = seedReports ?? local;
  for (const source of reports) {
    if (source.remoteOnly) source.state = reportMetadata(source.report).state;
  }
  if (gitCoordination(runtime.config))
    checkImportGroups(reports, requireProfile(runtime.config, runtime.config.profileDefault));
  assertStore(
    !reports.some(({ flow }) => hasLiveAttempt(flow)),
    'STORE_BUSY',
    'Recover active legacy attempts before enabling shared stores.'
  );
  assertStore(
    !reports.some(({ id }) => service.sharedIssues?.view(id)?.claimed),
    'STORE_BUSY',
    'Recover existing remote claims before enabling shared stores.'
  );
  if (runtime.readOnly) return;
  return {
    reports: reconcileLegacyLocations(service.root, reports, marker || seedReports),
    seeded: Boolean(seedReports),
  };
}

function reserveLegacyNumbers(root, reports) {
  const numbers = queueIssueNumbers(
    root,
    reports.map(({ id }) => id)
  );
  for (const report of reports) report.number = numbers[report.id];
}

async function importLegacy(runtime) {
  const records = runtime.project.records;
  let marker = await records.get(bootstrapKey);
  if (marker?.value.status === 'confirmed') return;
  const { reports, seeded } = await prepareLegacy(runtime, marker);
  if (!marker && !seeded) reserveLegacyNumbers(runtime.service.root, reports);
  const manifest = inputDigest(
    reports.map(({ id, number, location, report, flow }) => ({ id, number: number ?? null, location, report, flow }))
  );
  if (!marker) {
    await records.commit({
      operationId: 'bootstrap/' + manifest,
      expected: [{ key: bootstrapKey, revision: null }],
      writes: [
        { key: bootstrapKey, value: { version: 1, status: 'pending', manifest, runnerId: runtime.project.runnerId } },
      ],
    });
    marker = await records.get(bootstrapKey);
  }
  assertStore(
    marker.value.manifest === manifest,
    'STORE_IMPORT_CONFLICT',
    'Another legacy import has a different snapshot. Resume it from its original runner.'
  );
  await importLegacyReports(runtime, reports, manifest);
  verifyLegacyBytes(reports);
  marker = await records.get(bootstrapKey);
  const roles = await records.get('project/store-roles');
  if (!roles)
    await records.commit({
      operationId: 'bootstrap/' + manifest + '/roles',
      expected: [{ key: 'project/store-roles', revision: null }],
      writes: [
        {
          key: 'project/store-roles',
          value: {
            version: 1,
            coordination: runtime.config.coordination,
            artifacts: runtime.config.artifacts,
            migrations: {},
          },
        },
      ],
    });
  await records.commit({
    operationId: 'bootstrap/' + manifest + '/confirmed',
    expected: [{ key: bootstrapKey, revision: marker.revision }],
    writes: [
      { key: bootstrapKey, value: { ...marker.value, status: 'confirmed', imported: reports.map(({ id }) => id) } },
    ],
  });
}

async function importLegacyReports(runtime, reports, manifest) {
  const records = runtime.project.records;
  const profile = gitCoordination(runtime.config)
    ? requireProfile(runtime.config, runtime.config.profileDefault)
    : { issueStore: 'files', artifactStore: runtime.config.artifacts };
  const importReport = async (source) => {
    const catalog = await records.get('catalog/' + source.id);
    if (catalog?.value.state === 'active') {
      const current = await runtime.project.readIssue(source.id);
      assertStore(
        current.report === source.report &&
          current.location === source.location &&
          inputDigest(current.flow) === inputDigest(source.flow),
        'STORE_IMPORT_CONFLICT',
        'The existing shared issue differs from its legacy import.'
      );
    } else
      await runtime.project.importIssue({
        id: source.id,
        number: source.number,
        report: source.report,
        flow: source.flow,
        location: source.location,
        storeId: profile.issueStore,
        artifactStoreId: profile.artifactStore,
        operationId: 'bootstrap/' + manifest + '/' + source.id,
      });
    await retainLegacyEvidence(runtime, source, manifest);
  };
  const { coordination } = runtime.config;
  if (
    gitCoordination(runtime.config) &&
    coordination === profile.issueStore &&
    coordination === profile.artifactStore
  ) {
    for (let offset = 0; offset < reports.length; offset += 4) {
      const batch = reports.slice(offset, offset + 4);
      await runtime.importContext.run(new AsyncLocalStorage(), () =>
        records.transaction(async () => {
          for (const source of batch) await importReport(source);
        })
      );
    }
  } else {
    for (const source of reports) await importReport(source);
  }
}

async function retainLegacyEvidence(runtime, source, manifest) {
  if (!source.flow) return;
  const records = runtime.project.records;
  const key = 'evidence/' + source.id;
  if (await records.get(key)) return;
  const value = await collectEvidence({
    root: runtime.service.root,
    flow: source.flow,
    artifacts: await runtime.project.issueArtifacts(source.id),
    originId: 'legacy-' + runtime.config.projectId + '-' + source.id,
    allowedRoots: [join(runtime.service.root, '.issues')],
  });
  await records.commit({
    operationId: 'bootstrap/' + manifest + '/evidence/' + source.id,
    expected: [{ key, revision: null }],
    writes: [{ key, value }],
  });
}

function configuredDestination(runtime, id, role) {
  const configured = runtime.config.stores.find((store) => store.id === id && store.roles.includes(role));
  assertStore(
    configured,
    'STORE_UNCONFIGURED',
    `Configure the destination ${role} store named by the completed project migration before continuing.`
  );
  return configured;
}

function verifiedRoleReceipt(receipt, role, storeId, operationId, token) {
  const value = receipt?.value;
  assertStore(
    value?.status === 'confirmed' &&
      value.kind === 'move-project-store' &&
      value.id === operationId &&
      value.input?.role === role &&
      value.input.storeId === storeId &&
      value.token === token,
    'STORE_MIGRATION_VERIFY',
    'The shared project store change does not have a matching confirmed migration receipt.'
  );
}

function adoptRoles(runtime, changes) {
  const { revision, ...config } = runtime.config;
  buildProject(
    runtime,
    writeStoreConfig(
      runtime.service.root,
      { ...config, ...changes },
      { expectedRevision: revision, allowRoleChange: true }
    )
  );
}

async function followCoordination(runtime) {
  const visited = new Set();
  for (let count = 0; count < 8; count++) {
    assertStore(
      !visited.has(runtime.config.coordination),
      'STORE_MIGRATION_VERIFY',
      'The Coordination store migration redirects form a cycle.'
    );
    visited.add(runtime.config.coordination);
    const gate = await runtime.project.records.get('project/migration');
    if (gate?.value.state !== 'redirected') return;
    const moved = gate.value;
    const configured = configuredDestination(runtime, moved.destinationStoreId, 'coordination');
    const target = lazyProvider(runtime, 'records', configured);
    const receipt = await target.get('operations/' + encodeURIComponent(moved.operationId));
    verifiedRoleReceipt(receipt, 'coordination', configured.id, moved.operationId, moved.id);
    adoptRoles(runtime, { coordination: configured.id });
  }
  throw Object.assign(Error('Too many Coordination store redirects. Reconcile the project storage history.'), {
    code: 'STORE_MIGRATION_VERIFY',
  });
}

async function followProjectRoles(runtime) {
  await followCoordination(runtime);
  const roles = (await runtime.project.records.get('project/store-roles'))?.value;
  if (!roles) return;
  const changes = {};
  for (const role of ['coordination', 'artifacts']) {
    const storeId = roles[role];
    if (!storeId || storeId === runtime.config[role]) continue;
    configuredDestination(runtime, storeId, role === 'artifacts' ? 'artifact' : role);
    const migration = roles.migrations?.[role];
    const receipt =
      migration && (await runtime.project.records.get('operations/' + encodeURIComponent(migration.operationId)));
    verifiedRoleReceipt(receipt, role, storeId, migration?.operationId, migration?.token);
    changes[role] = storeId;
  }
  if (Object.keys(changes).length) adoptRoles(runtime, changes);
}

function activate(runtime) {
  runtime.service.sharedIssues?.close();
  runtime.service.sharedIssues = null;
  runtime.unregister?.();
  runtime.unregister = registerProjectStores(runtime.service.root, runtime.project, {
    ownerForIssue: (id) => runtime.service.flows?.active.get(id)?.storeOwner,
    mergedForIssue: (id) => runtime.service.flows?.active.get(id)?.mergedReceipt,
  });
  runtime.registeredProject = runtime.project;
}

function synchronizeGrouped(runtime, fresh, scope) {
  const run = () => synchronize(runtime, fresh, scope);
  return runtime.ready ? runMetadataOperation(runtime.project, run) : run();
}

async function synchronize(runtime, fresh, scope) {
  await followProjectRoles(runtime);
  await importLegacy(runtime);
  await activateStorageProfiles(runtime.project, runtime.config);
  await backfillSequentialMemberships(runtime.project);
  persistStorageProfiles(runtime.service.root);
  if (runtime.registeredProject !== runtime.project) activate(runtime);
  if (fresh) await runtime.project.refresh(scope ? { issueIds: [...scope] } : undefined);
  runtime.ready = true;
  runtime.service.storeStatus = {
    phase: 'ready',
    available: true,
    unavailable: false,
    checkedAt: readSnapshot(runtime.service.root)?.capturedAt,
  };
  return runtime.project;
}

function synchronizeOnce(runtime, fresh, scope) {
  if (!runtime.pending) {
    runtime.pendingFresh = fresh;
    runtime.pendingScope = scope;
    runtime.lastRefresh = Date.now();
    runtime.pending = observeActivity('stores', 'Refresh stores', diagnosticContext(runtime.service.root), () =>
      synchronizeGrouped(runtime, fresh, scope)
    )
      .catch((error) => {
        runtime.service.storeStatus = {
          phase: 'unavailable',
          available: false,
          unavailable: true,
          warning: [
            'Shared storage is unavailable. Cached data is read-only; local drafts are retained.',
            error.postgresExplanation,
          ]
            .filter(Boolean)
            .join(' '),
          postgresExplanation: error.postgresExplanation,
          checkedAt: readSnapshot(runtime.service.root)?.capturedAt,
        };
        throw error;
      })
      .finally(() => {
        runtime.pending = null;
        runtime.lastRefresh = Date.now();
      });
  }
  return runtime.pending;
}

function needsInitialSnapshot(runtime) {
  return !runtime.ready || readSnapshot(runtime.service.root)?.projectId !== runtime.config.projectId;
}

function snapshotRefreshNeeded(runtime, { fresh, display, allowPending }) {
  return fresh || display || (!allowPending && needsInitialSnapshot(runtime));
}

function refreshCoversScope(runtime, scope) {
  const pendingScope = runtime.pendingScope;
  return runtime.pendingFresh && (!pendingScope || (scope && [...scope].every((id) => pendingScope.has(id))));
}

async function awaitStoreRefresh(runtime, pending) {
  const wait = beginActivity('stores', 'Wait for stores', diagnosticContext(runtime.service.root));
  try {
    await pending;
    wait('Completed');
  } catch (error) {
    wait('Failed');
    throw error;
  }
}

async function waitForStoreRefresh(runtime, fresh, scope) {
  let satisfied;
  do {
    if (runtime.pending) countStoreRead(runtime.service.root, 'Joined refreshes');
    const pending = synchronizeOnce(runtime, fresh, scope);
    satisfied = !fresh || refreshCoversScope(runtime, scope);
    await awaitStoreRefresh(runtime, pending);
  } while (!satisfied);
  return runtime.project;
}

async function verifyGitActivation(service, config) {
  await checkGitCheckout(service.root, config);
  const probe = {
    service: {
      root: service.root,
      legacyImportAllowed: service.legacyImportAllowed,
      flows: service.flows,
      lifecycleTasks: service.lifecycleTasks,
    },
    readOnly: true,
    providers: new Map(),
    opened: new Set(),
    inspectQueue(head) {
      probe.seed = head;
    },
  };
  buildProject(probe, config, randomUUID());
  try {
    const confirmed = await probe.project.records.transaction(() => checkRunner(probe.project, service.root, config));
    if (confirmed) return null;
    await prepareLegacy(probe);
    return probe.seed;
  } finally {
    await closeProviders(probe);
  }
}

async function projectRuntime(service) {
  let runtime = runtimes.get(service);
  if (!runtime) {
    runtime = { service, providers: new Map(), opened: new Set(), ready: false };
    runtimes.set(service, runtime);
    service.testStoreConnection = (storeId) => testStoreConnection(service, storeId);
    service.closeProjectStores = () => closeProjectStores(service);
  }
  const config = readStoreConfig(service.root);
  if (runtime.config?.revision !== config.revision) {
    runtime.seed = gitCoordination(config) ? await verifyGitActivation(service, config) : null;
    const current = readStoreConfig(service.root, { persistIdentity: true });
    assertStore(
      current.revision === config.revision,
      'STORE_BUSY',
      'Storage changed during activation. Retry with the current destinations.'
    );
    buildProject(runtime, current);
  }
  return runtime;
}

export async function ensureProjectCoordination(service) {
  if (service.reviewMode === 'preview') return service.projectStores?.coordination;
  const runtime = await projectRuntime(service);
  await followCoordination(runtime);
  return runtime.project.coordination;
}

export async function ensureProjectStores(
  service,
  { fresh = false, allowCached = false, allowPending = false, display = false, issueIds } = {}
) {
  if (service.reviewMode === 'preview') return service.projectStores || null;
  const runtime = await projectRuntime(service);
  service.projectStores = runtime.project;
  service.artifacts = runtime.artifacts;
  const { config } = runtime;
  const snapshot = ((display && !fresh) || issueIds?.length) && readSnapshot(service.root);
  if (display && !fresh && snapshot?.projectId === config.projectId) {
    if (runtime.registeredProject !== runtime.project) activate(runtime);
    if (!runtime.ready && !service.storeStatus)
      service.storeStatus = {
        phase: 'cached',
        available: true,
        unavailable: false,
        checkedAt: snapshot.capturedAt,
      };
    countStoreRead(service.root, 'Cached views');
    return runtime.project;
  }
  if (display && !fresh && runtime.lastRefresh && !runtime.pending && !runtime.ready) return runtime.project;
  fresh = snapshotRefreshNeeded(runtime, { fresh, display, allowPending });
  const scope = issueIds?.length && snapshot?.projectId === config.projectId ? new Set(issueIds) : null;
  try {
    return await waitForStoreRefresh(runtime, fresh, scope);
  } catch (error) {
    if (allowCached && readSnapshot(service.root)) return runtime.project;
    throw error;
  }
}

export async function testStoreConnection(service, storeId) {
  const config = readStoreConfig(service.root);
  const selected = config.stores.find(({ id }) => id === storeId);
  assertStore(selected, 'STORE_UNCONFIGURED', 'Choose a configured store.');
  let runtime = runtimes.get(service);
  if (!runtime) {
    runtime = { service, providers: new Map(), opened: new Set(), ready: false };
    runtimes.set(service, runtime);
  }
  if (runtime.config?.revision !== config.revision) buildProject(runtime, config);
  if (selected.roles.includes('coordination') || selected.roles.includes('issue')) {
    const records = lazyProvider(runtime, 'records', selected);
    await records.list('connection-test/');
  } else await lazyProvider(runtime, 'artifact', selected).probe();
  return { ok: true, message: 'Store connection verified.' };
}

function closeProviders(runtime) {
  return Promise.allSettled([...runtime.opened].map((provider) => provider.close?.()));
}

export async function closeProjectStores(service) {
  const runtime = runtimes.get(service);
  if (!runtime) return;
  await runtime.assetCleanup?.catch(() => {});
  runtime.unregister?.();
  await closeProviders(runtime);
  for (const evidence of runtime.evidence?.values() || []) evidence.unregister();
  runtimes.delete(service);
}

export async function openProjectStores(root, options = {}) {
  const service = { root, legacyImportAllowed: false, ownServer() {} };
  const stores = await ensureProjectStores(service, { fresh: true, ...options });
  return { stores, service, close: () => closeProjectStores(service) };
}

function evidenceCache(root, id) {
  assertStore(/^[\w-]+$/.test(id), 'STORE_INVALID_ID', 'The evidence issue identity is invalid.');
  return join(root, '.issues/store-runtime/evidence', id);
}

function cachedEvidenceRecord(root, id) {
  try {
    const record = JSON.parse(readFileSync(join(evidenceCache(root, id), 'manifest.json'), 'utf8'));
    assertEvidenceManifest(record.value);
    if (record.key === 'evidence/' + id) return record;
  } catch {
    /* Unavailable cached manifests remain evidence gaps. */
  }
}

function cacheEvidenceRecord(root, record) {
  assertEvidenceManifest(record.value);
  const id = record.key.slice('evidence/'.length);
  const directory = evidenceCache(root, id);
  if (cachedEvidenceRecord(root, id)?.revision === record.revision) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertStore(
    lstatSync(directory).isDirectory(),
    'STORE_EVIDENCE_GAP',
    'The evidence cache requires a real directory.'
  );
  const path = join(directory, 'manifest.json');
  const pending = path + '.' + randomUUID();
  writeFileSync(pending, JSON.stringify(record), { mode: 0o600 });
  renameSync(pending, path);
}

async function issueEvidenceRecord(service, issueId) {
  const runtime = runtimes.get(service);
  if (!runtime || !service.projectStores) return;
  if (service.storeStatus?.unavailable) return cachedEvidenceRecord(service.root, issueId);
  const record = await runtime.project.records.get('evidence/' + issueId);
  if (record) cacheEvidenceRecord(service.root, record);
  return record;
}

export async function projectEvidenceManifest(service, issueId) {
  return (await issueEvidenceRecord(service, issueId))?.value;
}

function retainedMaterialization(runtime, record) {
  const id = record.key.slice('evidence/'.length);
  return {
    id,
    directory: evidenceCache(runtime.service.root, id),
    artifacts: {
      get: async (ref) => (await runtime.project.issueArtifacts(id)).get(ref),
    },
  };
}

async function hydrateManifest(runtime, record) {
  const { id, directory, artifacts } = retainedMaterialization(runtime, record);
  runtime.evidence ||= new Map();
  const cached = runtime.evidence.get(id);
  if (cached?.revision === record.revision && cached.resolver.files.length === record.value.files.length)
    return cached.resolver;
  const resolver = await hydrateEvidence({ manifest: record.value, directory, artifacts });
  cached?.unregister();
  const unregister = registerEvidenceResolver(runtime.service.root, resolver, { originId: 'issue-' + id });
  runtime.evidence.set(id, { revision: record.revision, resolver, unregister });
  return resolver;
}

async function evidenceRecords(service, issueId) {
  const runtime = runtimes.get(service);
  if (!runtime || !service.projectStores) return [];
  if (issueId) {
    const record = await issueEvidenceRecord(service, issueId);
    return record ? [record] : [];
  }
  if (!service.storeStatus?.unavailable) return runtime.project.records.list('evidence/');
  const directory = join(service.root, '.issues/store-runtime/evidence');
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((child) => child.isDirectory())
    .map((child) => cachedEvidenceRecord(service.root, child.name))
    .filter(Boolean);
}

function cachedEvidenceLocator(root, path) {
  const absolute = resolve(root, path);
  for (const project of new Set([root, realpathSync(root)])) {
    const [id, sha256, ...rest] = relative(join(project, '.issues/store-runtime/evidence'), absolute).split(sep);
    if (/^[\w-]+$/.test(id) && /^[a-f0-9]{64}$/.test(sha256 ?? '') && !rest.length)
      return { key: 'evidence/' + id, sha256 };
  }
}

function matchesEvidencePath(record, file, path, cached) {
  return cached
    ? record.key === cached.key && file.sha256 === cached.sha256
    : file.path === path || file.path === resolve(record.value.root, path);
}

function findRetainedEvidence(records, path, sha256, cached) {
  let found;
  let known = false;
  for (const record of records) {
    const matches = (file) => matchesEvidencePath(record, file, path, cached);
    const files = record.value.files.filter(matches);
    known ||= files.length > 0 || record.value.gaps.some(matches);
    for (const file of files) {
      if (sha256 && file.sha256 !== sha256) continue;
      assertStore(
        !found || found.file.sha256 === file.sha256,
        'STORE_EVIDENCE_GAP',
        'The retained evidence path is ambiguous.'
      );
      found ??= { record, file };
    }
  }
  if (!known && !cached) return;
  assertStore(found, 'STORE_EVIDENCE_GAP', 'The retained evidence file is unavailable.');
  return found;
}

export async function openProjectEvidence(service, issueId, path, sha256, selection) {
  if (typeof path !== 'string' || !path || path.length >= 8192 || path.includes('\0')) return;
  const cached = cachedEvidenceLocator(service.root, path);
  const records = selection
    ? selection.manifest
      ? [{ key: 'evidence/' + issueId, value: selection.manifest }]
      : []
    : await evidenceRecords(service, issueId ?? cached?.key.slice('evidence/'.length));
  const found = findRetainedEvidence(records, path, sha256, cached);
  if (!found) return;
  const { record, file } = found;
  if (!selection) cacheEvidenceRecord(service.root, record);
  try {
    const options = retainedMaterialization(runtimes.get(service), record);
    return (await materializeEvidenceFile({ ...options, file })).localPath;
  } catch (cause) {
    throw Object.assign(Error('The retained evidence file is unavailable or corrupt.', { cause }), {
      code: 'STORE_EVIDENCE_GAP',
    });
  }
}

export async function hydrateProjectEvidence(service, issueId, { path } = {}) {
  const runtime = runtimes.get(service);
  const records = await evidenceRecords(service, issueId);
  const cached = path && cachedEvidenceLocator(service.root, path);
  const selected = path
    ? records.filter((record) =>
        [...record.value.files, ...record.value.gaps].some((file) => matchesEvidencePath(record, file, path, cached))
      )
    : records;
  return Promise.all(
    selected.map((record) => {
      cacheEvidenceRecord(service.root, record);
      return hydrateManifest(runtime, record);
    })
  );
}
