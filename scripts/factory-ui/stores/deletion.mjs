import { retainBatchProof } from './boss-proof-retention.mjs';
import { requireDeletionGate } from './deletion-gate.mjs';
import { deletionContext } from './deletion-context.mjs';
import { groupReportMetadata } from '../issue-group-metadata.mjs';
import { individualBossContribution, isKilledBossBatch, mergedDelivery } from '../merged-issue.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { parse } from 'yaml';
import {
  artifactLocationKey,
  assertStoreState,
  deletionBlockers,
  inputDigest,
  sealCoordination,
  storeFailure,
  withExclusiveDeletionGate,
} from './coordination.mjs';
import { planRetirement, redactDeletedMove } from './deletion-retention.mjs';
import { deletedFilePlanner, removeDeletedFiles } from './deletion-files.mjs';
import { retainedContentReferences } from '../project-asset-retained-content.mjs';
import { queueIndexedIssueAssets, queueReleasedIssueAssets } from './asset-cleanup.mjs';
import { retentionIndexPolicyKey } from './reference-backfill.mjs';
import {
  annotationPrefix,
  incomingKey,
  incomingReferences,
  membershipType,
  namedReference,
} from '../issue-annotation-references.mjs';
import { membershipRecords } from '../issue-memberships.mjs';
import { planOpenDeletionMaster, tombstoneWithMaster } from './open-issue-deletion.mjs';

const chunks = (values) =>
  Array.from({ length: Math.ceil(values.length / 90) }, (_, i) => values.slice(i * 90, i * 90 + 90));
const identity = (ref) => ref.sha256 + ':' + ref.bytes;

async function usedStores(project) {
  const ids = new Set([project.records.id]);
  const catalogs = await project.coordination.list('catalog/');
  for (const record of catalogs) if (record.value.state !== 'deleted') ids.add(record.value.storeId);
  const recordedHomes = await project.coordination.list('operations/', ({ value }) => {
    const homes = (value.sources || []).map((source) => source.storeId);
    if (value.kind === 'move-project-store' && value.input.role === 'coordination') {
      assertStoreState(
        value.sourceStoreId,
        'STORE_RETENTION_UNKNOWN',
        'The prior Coordination home must be recorded before deleting evidence.'
      );
      homes.push(value.sourceStoreId, value.input.storeId);
    }
    return homes.length ? homes : undefined;
  });
  for (const homes of recordedHomes) for (const id of homes) ids.add(id);
  const stores = new Map([[project.records.id, project.records]]);
  for (const id of ids) {
    const store = stores.get(id) || project.recordStores.get(id) || project.issueStores.get(id);
    assertStoreState(
      store && id,
      'STORE_RETENTION_UNKNOWN',
      'Configure every retained storage home before deleting evidence.'
    );
    stores.set(id, store);
  }
  return stores;
}

async function outgoingAnnotationPairs(coordination, issueId) {
  const rows = await coordination.list(annotationPrefix(issueId));
  const pairs = [];
  for (const row of rows) {
    const key = incomingKey(row.value);
    if (!key || row.value.cleared) continue;
    const reference = await coordination.get(key);
    assertStoreState(
      reference?.value.id === row.value.id,
      'STORE_RETENTION_UNKNOWN',
      'Reconcile the outgoing issue reference before deleting its source.'
    );
    pairs.push(await annotationReferenceRecords(coordination, row, reference));
  }
  return pairs;
}

async function annotationReferenceRecords(coordination, row, reference) {
  const records = [row, reference];
  const requirement = reference.value.requirement;
  if (requirement) {
    const attachment = await coordination.get(annotationPrefix(requirement.issueId) + requirement.id);
    assertStoreState(
      attachment?.value.dependencyId === row.value.id && !attachment.value.cleared,
      'STORE_RETENTION_UNKNOWN',
      'Reconcile the Factory version requirement before deleting its source.'
    );
    records.push(attachment);
  }
  return records.map(({ key, revision }) => ({ key, revision }));
}

async function requireNoIncoming(project, issueId, masterId) {
  const references = (await incomingReferences(project.coordination, issueId)).filter(
    ({ issueId, type }) => type !== membershipType || issueId !== masterId
  );
  if (!references.length) return;
  const named = await Promise.all(
    references.map((reference) => namedReference((id) => project.readIssue(id), reference))
  );
  const holders = named.map(({ issueId, title, type, id, note }) => {
    const source = title && title !== issueId ? `${title} (${issueId})` : issueId;
    const label = type === membershipType ? 'Contains sub-issue' : type;
    return `${source}, ${label} ${id}${note ? ' — ' + note : ''}`;
  });
  throw storeFailure('STORE_ISSUE_REFERENCED', 'Active issue references prevent deletion. ' + holders.join('; '), {
    referenceIssueIds: named.map(({ issueId }) => issueId),
  });
}

async function retirementScopes(project, operation, files, annotationPairs, seal, indexed) {
  const { issueId } = operation.value.input;
  const options = { operationKey: operation.key };
  const scopes = [];
  const refs = new Map();
  const surviving = new Set();
  const pairedKeys = new Set(annotationPairs.flat().map(({ key }) => key));
  let checkAfter = performance.now() + 100;
  async function checkPreparation() {
    if (performance.now() < checkAfter) return;
    await deletionContext.getStore()?.checkpoint();
    checkAfter = performance.now() + 100;
    requireDeletionSeal(await project.coordination.get('project/migration'), seal);
  }
  const stores = indexed ? [[project.records.id, project.records]] : await usedStores(project);
  for (const [id, store] of stores) {
    await checkPreparation();
    const scope = { id, records: [], receipts: [], replacements: [] };
    const retainPlan = (plan) => {
      scope.records.push(...plan.records.filter(({ key }) => id !== project.records.id || !pairedKeys.has(key)));
      scope.receipts.push(...plan.receipts);
      for (const { key, revision } of plan.replacements) scope.replacements.push({ key, revision });
      files?.own(plan.values);
      for (const ref of plan.refs) {
        if (ref.key === project.projectId + '/sha256/' + ref.sha256)
          refs.set(JSON.stringify([ref.storeId, ref.key, ref.sha256, ref.bytes, ref.purpose]), ref);
      }
      for (const ref of plan.survivingRefs) surviving.add(ref.sha256);
    };
    await store.retainedPayloads({
      ...(indexed && { issueId, referencesOnly: true, decodeOwner: isOperationRecord }),
      excludeArtifactInventory: true,
      async onRecord(record) {
        await checkPreparation();
        const plan = planRetirement({ records: [record], receipts: [] }, issueId, options);
        retainPlan(plan);
        if (!plan.records.length) files?.retain(plan.replacements[0]?.value || record.value);
      },
      async onReceipt(receipt) {
        await checkPreparation();
        const plan = planRetirement({ records: [], receipts: [receipt] }, issueId, options);
        retainPlan(plan);
        if (!plan.receipts.length) for (const record of receipt.records) files?.retain(record.value);
      },
    });
    scopes.push(scope);
  }
  return {
    scopes,
    refs: [...refs.values()].filter((ref) => !surviving.has(ref.sha256)),
  };
}

function isOperationRecord(key) {
  return key.startsWith('operations/');
}

function candidates(refs) {
  const result = new Map();
  for (const ref of refs) {
    const key = JSON.stringify([identity(ref), ref.purpose]);
    if (!result.has(key))
      result.set(key, [
        ref.sha256,
        ref.bytes,
        ref.mediaType || 'application/octet-stream',
        [],
        ...(ref.purpose ? [ref.purpose] : []),
      ]);
    const item = result.get(key);
    if (!item[3].includes(ref.storeId)) item[3].push(ref.storeId);
  }
  return [...result.values()];
}

function requireDeletionTarget(current, { expectedRevision, expectedFlowRevision, purpose }) {
  assertStoreState(
    current.revision === expectedRevision,
    'STORE_CONFLICT',
    'The shared issue changed. Refresh before deleting.'
  );
  assertStoreState(
    purpose !== 'archive' || current.location === 'archive',
    'STORE_CONFLICT',
    'Only an archived issue can be permanently deleted.'
  );
  if (purpose === 'proposal') requireUnopenedProposal(current, expectedFlowRevision);
  if (purpose === 'open') requireOpenDeletion(current, expectedFlowRevision);
  if (purpose === 'killed-boss-batch') requireKilledBatchDeletion(current, expectedFlowRevision);
  if (purpose !== 'archive') requireUnmergedDeletion(current.flow);
}

function requireKilledBatchDeletion(current, expectedFlowRevision) {
  assertStoreState(isKilledBossBatch(current.flow), 'STORE_CONFLICT', 'Choose an issue for a killed Boss batch.');
  assertStoreState(
    current.flow.discarded && !current.flow.discarding,
    'STORE_CONFLICT',
    'Finish rewinding the killed Boss batch before deleting it.'
  );
  requireOpenDeletion(current, expectedFlowRevision);
}

function requireOpenDeletion(current, expectedFlowRevision, allowWorkspace = false) {
  assertStoreState(
    current.location === 'open' && (allowWorkspace || !current.flow?.workspace),
    'STORE_CONFLICT',
    'Choose an open issue without a workspace.'
  );
  assertStoreState(
    (current.flow?.revision ?? 0) === expectedFlowRevision,
    'STORE_CONFLICT',
    'The issue Flow changed. Review it before deleting.'
  );
}

function requireUnmergedDeletion(flow) {
  assertStoreState(
    !flow || !mergedDelivery(flow),
    'STORE_MERGED',
    'Archive the merged issue before permanently deleting it.'
  );
}

function proposalReport(report) {
  const header = report.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
  return parse(header)?.state === 'needs-approval';
}

function isUnopenedProposal(current) {
  return current.location === 'open' && !current.flow?.workspace && proposalReport(current.report);
}

function requireUnopenedProposal(current, expectedFlowRevision) {
  assertStoreState(
    isUnopenedProposal(current),
    'STORE_CONFLICT',
    'This issue is no longer an unopened proposal awaiting approval.'
  );
  assertStoreState(
    expectedFlowRevision === undefined || (current.flow?.revision ?? 0) === expectedFlowRevision,
    'STORE_CONFLICT',
    'This proposal changed. Review it before deleting.'
  );
}

async function canUseRetentionIndex(project, current) {
  const { retentionIndex, epoch } = current.catalog;
  if (
    !project.records.indexedRetention ||
    !project.assetUploadRegistry ||
    !retentionIndex ||
    retentionIndex?.homeEpoch !== epoch ||
    current.storeId !== project.records.id ||
    project.artifactStores.get(current.artifactStoreId)?.kind !== 's3'
  )
    return false;
  const storeRoles = await project.coordination.get('project/store-roles');
  return retentionIndex.storeRolesRevision === (storeRoles?.revision ?? null);
}

async function indexedRetentionForDeletion(project, current) {
  const indexed = await canUseRetentionIndex(project, current);
  if (!indexed && project.artifactStores.get(current.artifactStoreId)?.kind === 's3') {
    const policy = await project.coordination.get(retentionIndexPolicyKey);
    assertStoreState(
      !policy?.value.required,
      'STORE_RETENTION_INDEX_REQUIRED',
      'Rebuild the issue’s reference index before permanently deleting evidence.'
    );
  }
  return indexed;
}

function readDeletionTarget(project, { issueId, purpose }) {
  return purpose === 'archive' ? project.readIssueReport(issueId) : project.readIssue(issueId);
}

async function archivedContribution(project, current) {
  if (current.location !== 'archive') return {};
  const flow = { blocks: [], ...(await localDeletionFlow(project, current)) };
  if (!individualBossContribution(flow)) return {};
  const batchIssue = mergedDelivery(flow)?.batch?.issue;
  return { batchIssue, ...archivedAcceptance(current.report) };
}

function archivedAcceptance(report) {
  const { closure } = groupReportMetadata(report);
  if (closure?.reason !== 'fixed' || !closure.delivered) return {};
  const { commit, tree } = closure.delivered;
  assertStoreState(
    [commit, tree].every((value) => typeof value === 'string' && value.length > 0),
    'STORE_BOSS_PROOF_REQUIRED',
    'Restore the delivered commit and tree for this Fixed Boss contribution before deleting it.'
  );
  return { fixedDelivery: { commit, tree } };
}

async function prepare(project, operation, seal) {
  const { issueId, purpose, masterId } = operation.value.input;
  const current = await readDeletionTarget(project, operation.value.input);
  requireDeletionTarget(current, operation.value.input);
  const master = purpose === 'open' && (await planOpenDeletionMaster(project, current, masterId));
  await requireNoIncoming(project, issueId, master ? masterId : undefined);
  const annotationPairs = await outgoingAnnotationPairs(project.coordination, issueId);
  const memberships = await membershipRecords(project.coordination, issueId);
  const indexed = await indexedRetentionForDeletion(project, current);
  const files = indexed ? null : deletedFilePlanner(project.root, issueId);
  const { scopes, refs } = await retirementScopes(project, operation, files, annotationPairs, seal, indexed);
  const cleanup = {
    phase: 'prepared',
    ...(await archivedContribution(project, current)),
    ...(master && { master }),
    ...(indexed && { indexed }),
    annotationPairs,
    memberships: memberships?.map(({ id, targetIssueId }) => ({ id, targetIssueId })),
    scopes,
    candidates: candidates(refs),
    localFiles: files ? await planLocalFiles(files, project, current) : [],
    removed: 0,
    retained: 0,
  };
  const { coordination } = project;
  const gate = await coordination.get('project/migration');
  requireDeletionSeal(gate, seal);
  const saved = await coordination.commit(
    operation.value.id + '/cleanup-plan/' + seal.token + '/' + operation.revision,
    [
      { key: operation.key, revision: operation.revision },
      { key: gate.key, revision: gate.revision },
    ],
    [{ key: operation.key, value: { ...operation.value, status: 'pending', cleanup } }],
    seal.token
  );
  return saved.records[0];
}

async function localDeletionFlow(project, { id, flow }) {
  if (flow !== undefined) return flow;
  const stored = await project.coordination.get('flows/' + id);
  return stored?.value ?? null;
}

function readLocalFlow(root, id) {
  const path = join(root, '.issues/flows', id, 'flow.json');
  try {
    const bytes = readFileSync(path);
    return { path, bytes, flow: JSON.parse(bytes.toString()) };
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

async function planLocalFiles(files, project, current) {
  const local = readLocalFlow(project.root, current.id);
  if (local && inputDigest(local.flow) === inputDigest(await localDeletionFlow(project, current)))
    files.own({ path: local.path, sha256: createHash('sha256').update(local.bytes).digest('hex') });
  return files.finish();
}

async function removeAnnotationPairs(coordination, { value, seal }) {
  for (const [index, expected] of chunks((value.cleanup.annotationPairs ?? []).flat()).entries()) {
    const remaining = await Promise.all(expected.map(({ key }) => coordination.get(key)));
    if (!remaining.some(Boolean)) continue;
    const gate = await coordination.get('project/migration');
    requireDeletionSeal(gate, seal);
    await coordination.commit(
      value.id + '/remove-annotation-pairs/' + index + '/' + seal.token,
      [...expected, { key: gate.key, revision: gate.revision }],
      expected.map(({ key }) => ({ key, value: null })),
      seal.token
    );
  }
}

async function releaseMembershipReferences(coordination, { value, seal }) {
  const masterId = value.input.issueId;
  for (const [index, members] of chunks(value.cleanup.memberships ?? []).entries()) {
    const catalogs = await Promise.all(
      members.map(async ({ id, targetIssueId }) => {
        const catalog = await coordination.get('catalog/' + targetIssueId);
        const reference = catalog?.value.membership;
        return reference?.id === id && reference.issueId === masterId ? catalog : null;
      })
    );
    const expected = [];
    const writes = [];
    for (const catalog of catalogs.filter(Boolean)) {
      const { key, revision, value } = catalog;
      const { membership: _membership, ...remaining } = value;
      expected.push({ key, revision });
      writes.push({ key, value: remaining });
    }
    if (writes.length)
      await coordination.commit(
        value.id + '/release-memberships/' + index + '/' + seal.token,
        expected,
        writes,
        seal.token
      );
  }
}

async function eraseRecords(project, operation, stores) {
  const catalogKey = 'catalog/' + operation.value.input.issueId;
  const catalog = await project.coordination.get(catalogKey);
  if (catalog.value.state !== 'deleted') {
    await saveTombstone(project, operation, catalog);
  } else {
    assertStoreState(
      catalog.value.deletionOperation === operation.value.id,
      'STORE_CONFLICT',
      'Another deletion owns this issue’s cleanup.'
    );
  }
  await deletionContext.getStore()?.deleted();
  await removeAnnotationPairs(project.coordination, operation);
  await releaseMembershipReferences(project.coordination, operation);
  for (const scope of operation.value.cleanup.scopes) {
    await deletionContext.getStore()?.checkpoint(true);
    const store = stores.get(scope.id);
    for (const replacement of scope.replacements) {
      const current = await store.get(replacement.key);
      if (current.value.deletedIssueIds?.includes(operation.value.input.issueId)) continue;
      assertStoreState(
        current.revision === replacement.revision,
        'STORE_CONFLICT',
        'A retained group history changed during deletion.'
      );
      const value = redactDeletedMove(current, operation.value.input.issueId);
      assertStoreState(value, 'STORE_RETENTION_UNKNOWN', 'The retained group history cannot be safely redacted.');
      await store.commit({
        operationId: operation.value.id + '/redact/' + inputDigest([scope.id, replacement.key]),
        expected: [{ key: current.key, revision: current.revision }],
        writes: [{ key: current.key, value }],
      });
    }
    for (const [index, expected] of chunks(scope.records).entries())
      await store.removeRecords({
        operationId: operation.value.id + '/remove-records/' + scope.id + '/' + index,
        expected,
      });
    for (const [index, receipts] of chunks(scope.receipts).entries())
      await store.retireReceipts({
        operationId: operation.value.id + '/retire/' + scope.id + '/' + index,
        issueId: operation.value.input.issueId,
        deletionId: operation.value.id,
        receipts,
      });
  }
}

async function saveTombstone(project, operation, catalog) {
  const { id, number, storeId } = catalog.value;
  const { master, fixedDelivery } = operation.value.cleanup;
  const tombstone = {
    key: catalog.key,
    value: {
      id,
      number,
      storeId,
      state: 'deleted',
      deletionOperation: operation.value.id,
      ...(fixedDelivery && { fixedDelivery }),
      deletedAt: new Date().toISOString(),
    },
  };
  await deletionContext.getStore()?.checkpoint();
  if (master) return tombstoneWithMaster(project, { operation, catalog, tombstone, seal: operation.seal, master });
  const expected = [{ key: catalog.key, revision: catalog.revision }];
  const writes = [tombstone];
  const { batchIssue } = operation.value.cleanup;
  if (batchIssue) await retainBatchProof(project, id, batchIssue, expected, writes);
  return project.coordination.commit(operation.value.id + '/tombstone', expected, writes, operation.seal.token);
}

async function scanRetainedArtifacts(stores, retain, retainLocal) {
  const yieldScan = scanCheckpoint();
  for (const store of stores.values()) {
    await deletionContext.getStore()?.checkpoint(true);
    await store.retainedPayloads({
      excludeArtifactInventory: true,
      async onRecord(record) {
        await yieldScan();
        retainLocal(record);
        if (!record.key.startsWith('artifact-locations/')) retain(record.refs);
      },
      async onReceipt(receipt) {
        await yieldScan();
        receipt.records.forEach(retainLocal);
        if (!receipt.records.length || !receipt.records.every((record) => record.key.startsWith('artifact-locations/')))
          retain(receipt.refs);
      },
    });
  }
}

async function retainedArtifacts(project, stores, operation, files) {
  const { candidates } = operation.value.cleanup;
  const supplemental = new Map([...project.issueStores, ...project.recordStores]);
  for (const id of stores.keys()) supplemental.delete(id);
  const candidateHashes = new Set(candidates.map(([sha256]) => sha256));
  const hashes = new Set();
  const retain = (refs) => {
    for (const { sha256 } of refs) if (candidateHashes.has(sha256)) hashes.add(sha256);
  };
  const retainLocal = ({ key, value }) => {
    if (key !== operation.key) files.retain(value);
  };
  await scanRetainedArtifacts(stores, retain, retainLocal);
  const readable = await scanRetainedArtifacts(supplemental, retain, retainLocal).then(
    () => true,
    () => false
  );
  const content = await retainedContentReferences(project.root);
  retain(content.refs);
  files.retain(content.refs);
  return { hashes, incomplete: !readable || content.unavailable };
}

function artifactHomes(project) {
  const physical = new Map(project.artifactStores);
  for (const [id, store] of project.artifacts.stores || []) physical.set(id, store);
  const active = project.artifacts.physical || project.artifacts;
  physical.set(active.id, active);
  return physical;
}

async function localArtifactHome(root, store) {
  const localDirectory = await store.localDirectory?.();
  if (!localDirectory) return false;
  const directory = await realpath(localDirectory).catch(() => null);
  return directory?.startsWith(root + sep);
}

async function artifactRemoval(
  project,
  root,
  physical,
  migratedHomes,
  removeS3,
  keepLocal,
  [sha256, bytes, mediaType, locations, purpose]
) {
  const ref = { key: project.projectId + '/sha256/' + sha256, sha256, bytes, mediaType, ...(purpose && { purpose }) };
  const alias = await project.coordination.get(artifactLocationKey(ref));
  const ids = new Set([...locations, ...migratedHomes, ...(alias ? [alias.value.ref.storeId] : [])]);
  const local = [];
  const s3 = [];
  for (const id of ids) {
    const store = physical.get(id);
    assertStoreState(
      store,
      'STORE_UNCONFIGURED',
      'Configure the evidence’s retained Artifact home before deleting it.'
    );
    if (store.kind === 's3') {
      if (removeS3) s3.push(store);
    } else if (!keepLocal && (await localArtifactHome(root, store))) local.push(store);
  }
  const stores = s3.length + local.length === ids.size ? [...s3, ...local] : s3;
  if (!stores.length) return null;
  return {
    ref,
    stores,
    alias: stores.some(({ id }) => id === alias?.value.ref.storeId) ? alias : null,
  };
}

async function planArtifactRemovals(project, candidates, retained, seal) {
  const root = await realpath(project.root);
  const physical = artifactHomes(project);
  const removeS3 =
    [...physical.values()].some((store) => store.kind === 's3') &&
    (seal.role !== 'delete-proposal' || (await project.coordination.list('claims/')).length === 0);
  const migratedHomes = (
    await project.coordination.list('operations/', ({ value }) =>
      value.kind === 'move-project-store' && value.input.role === 'artifacts'
        ? [value.sourceStoreId, value.input.storeId]
        : undefined
    )
  )
    .flat()
    .filter(Boolean);
  const removals = [];
  const yieldScan = scanCheckpoint();
  for (const candidate of candidates) {
    await yieldScan();
    const keepLocal = retained.hashes.has(candidate[0]);
    if (keepLocal && !removeS3) continue;
    const removal = await artifactRemoval(project, root, physical, migratedHomes, removeS3, keepLocal, candidate);
    if (removal) removals.push(removal);
  }
  return removals;
}

async function removeArtifactCopies(project, operationId, removals, token) {
  for (let offset = 0; offset < removals.length; offset += 8) {
    await deletionContext.getStore()?.checkpoint(true);
    const batch = removals.slice(offset, offset + 8);
    const outcomes = await Promise.allSettled(
      batch.map(async ({ ref, stores }) => {
        for (const store of stores) if (store.kind !== 's3') await store.remove({ ...ref, storeId: store.id });
      })
    );
    const failed = outcomes.find(({ status }) => status === 'rejected');
    if (failed) throw failed.reason;
    for (const { alias } of batch.filter(
      ({ alias, stores }) =>
        alias && stores.some((store) => store.kind !== 's3' && store.id === alias.value.ref.storeId)
    )) {
      await project.coordination.commit(
        operationId + '/remove-alias/' + alias.key.slice('artifact-locations/'.length),
        [{ key: alias.key, revision: alias.revision }],
        [{ key: alias.key, value: null }],
        token
      );
    }
  }
}

async function eraseArtifacts(project, operation, stores, seal) {
  const { cleanup } = operation.value;
  const queuedUploads = operation.value.input.scoped ? new Set() : undefined;
  if (cleanup.indexed) {
    const queued = await queueIndexedIssueAssets(project, cleanup.candidates, queuedUploads);
    return { removed: 0, queued, retained: cleanup.candidates.length - queued, ...queuedUploadResult(queuedUploads) };
  }
  const { issueId } = operation.value.input;
  const files = deletedFilePlanner(project.root, issueId);
  files.own(cleanup.localFiles);
  const retained = await retainedArtifacts(project, stores, operation, files);
  assertStoreState(
    !retained.incomplete || (cleanup.phase !== 'pending' && !deletionContext.getStore()),
    'STORE_RETENTION_UNKNOWN',
    'Restore access to the retained reference sources before resuming artifact cleanup.'
  );
  const removals = retained.incomplete ? [] : await planArtifactRemovals(project, cleanup.candidates, retained, seal);
  if (removals.length && cleanup.phase !== 'pending')
    await project.coordination.updateOperation(
      operation,
      { cleanup: { ...cleanup, phase: 'pending' } },
      'artifact-cleanup-started',
      seal.token
    );
  await removeArtifactCopies(project, operation.value.id, removals, seal.token);
  const queued = project.assetUploadRegistry
    ? await queueReleasedIssueAssets(
        project.assetUploadRegistry(),
        { operationId: operation.value.id, scopes: cleanup.scopes, retained: retained.hashes, queuedUploads },
        removals
      )
    : 0;
  const removed = removals.filter(({ stores }) => stores.every((store) => store.kind !== 's3')).length;
  const local = removeDeletedFiles(project.root, files.finish(), { issueId });
  return {
    removed,
    queued,
    retained: cleanup.candidates.length - removed - queued,
    local,
    ...queuedUploadResult(queuedUploads),
  };
}

function queuedUploadResult(uploads) {
  return uploads?.size ? { queuedUploads: [...uploads] } : {};
}

function proposalTarget({ purpose, issueId }) {
  return purpose === 'proposal' ? issueId : undefined;
}

function deletionScope(input) {
  if (!input.scoped) return { issueId: proposalTarget(input) };
  return { issueIds: [...new Set([input.issueId, input.masterId].filter(Boolean))] };
}

function deletionStores(project, scopes) {
  return new Map(
    scopes.map(({ id }) => {
      const store = project.recordStores.get(id) || project.issueStores.get(id);
      const selected = project.records.id === id ? project.records : store;
      assertStoreState(
        selected,
        'STORE_UNCONFIGURED',
        'Configure the evidence’s retained storage home before resuming deletion.'
      );
      return [id, selected];
    })
  );
}

async function needsPreparation(project, operation) {
  const { input, cleanup } = operation.value;
  if (!cleanup) return true;
  if (!proposalTarget(input) && !deletionContext.getStore()) return false;
  const catalog = await project.coordination.get('catalog/' + input.issueId);
  return catalog.value.state !== 'deleted';
}

function requireDeletionSeal(gate, seal) {
  assertStoreState(
    gate?.value.token === seal.token,
    'STORE_CONFLICT',
    'The deletion lock changed. Review its status before continuing.'
  );
}

async function releaseDeletionSeal(coordination, operation, value, stage, seal) {
  const gate = await coordination.get('project/migration');
  requireDeletionSeal(gate, seal);
  await coordination.commit(
    operation.value.id + '/' + stage + '/' + seal.token,
    [
      { key: operation.key, revision: operation.revision },
      { key: gate.key, revision: gate.revision },
    ],
    [
      { key: operation.key, value },
      { key: gate.key, value: null },
    ],
    seal.token
  );
}

async function finishDelete(project, operation, seal) {
  if (await needsPreparation(project, operation)) operation = await prepare(project, operation, seal);
  const stores = deletionStores(project, operation.value.cleanup.scopes);
  await eraseRecords(project, { ...operation, seal }, stores);
  const counts = await exclusivelyIfLocalEvidence(project, operation, seal, () =>
    eraseArtifacts(project, operation, stores, seal)
  );
  const result = { status: 'confirmed', deleted: true, issueId: operation.value.input.issueId, ...counts };
  const current = await project.coordination.get(operation.key);
  const { cleanup, ...value } = current.value;
  await releaseDeletionSeal(
    project.coordination,
    current,
    { ...value, status: 'confirmed', confirmedAt: new Date().toISOString(), result },
    'complete-delete',
    seal
  );
  return result;
}

async function exclusivelyIfLocalEvidence(project, operation, seal, run) {
  const { cleanup, input } = operation.value;
  if (!seal.issueIds || cleanup.indexed) return run();
  const root = await realpath(project.root);
  const flow = join(root, '.issues/flows', input.issueId, 'flow.json');
  if (!(cleanup.localFiles ?? []).some(({ path }) => path !== flow)) {
    const removals = await planArtifactRemovals(project, cleanup.candidates, { hashes: new Set() }, seal);
    if (!removals.some(({ stores }) => stores.some(({ kind }) => kind !== 's3'))) return run();
  }
  const { coordination } = project;
  const gate = await coordination.get('project/migration');
  requireDeletionSeal(gate, seal);
  return withExclusiveDeletionGate(coordination, gate, run);
}

async function retainDeleteFailure(coordination, current, error, seal) {
  const { input, cleanup } = current.value;
  const changes = {
    error: String(error.message),
    ...(cleanup && { cleanup: { ...cleanup, phase: 'pending' } }),
  };
  if (proposalTarget(input) || deletionContext.getStore()) {
    await releaseDeletionSeal(coordination, current, { ...current.value, ...changes }, 'cleanup-error', seal);
    return;
  }
  await coordination.updateOperation(
    current,
    changes,
    'cleanup-error-' + inputDigest(String(error.message)).slice(0, 16),
    seal.token
  );
}

async function deleteFailure(project, operation, error, seal) {
  const { coordination } = project;
  const current = await coordination.get(operation.key);
  if (current?.value.status === 'confirmed') return current.value.result;
  const gate = await coordination.get('project/migration');
  if (gate?.value.token !== seal.token && current?.value.pausedAt) {
    throw Object.assign(storeFailure('STORE_CONFLICT', 'The deletion was paused.'), { pending: true });
  }
  requireDeletionSeal(gate, seal);
  const operationId = operation.value.id;
  if (
    deletionContext.getStore() &&
    (await coordination.get('catalog/' + current.value.input.issueId))?.value.state !== 'deleted'
  ) {
    const { cleanup, ...prior } = current.value;
    await releaseDeletionSeal(coordination, current, { ...prior, status: 'retryable' }, 'interrupt', seal);
    throw error;
  }
  if (['STORE_ISSUE_REFERENCED', 'STORE_BOSS_PROOF_REQUIRED'].includes(error.code)) {
    const { cleanup, ...prior } = current.value;
    await releaseDeletionSeal(coordination, current, { ...prior, status: 'retryable' }, 'references-blocked', seal);
    throw Object.assign(error, { operationId, pending: false });
  }
  const stale = ['STORE_CONFLICT', 'STORE_MERGED', 'STORE_RETENTION_INDEX_REQUIRED'].includes(error.code);
  if (stale && (await needsPreparation(project, current))) {
    await releaseDeletionSeal(
      coordination,
      current,
      { ...current.value, status: 'rejected', errorCode: error.code, error: String(error.message) },
      'reject-delete',
      seal
    );
    throw Object.assign(error, { operationId, rejected: true, pending: false });
  }
  await retainDeleteFailure(coordination, current, error, seal).catch(() => {});
  throw Object.assign(error, { operationId, pending: true });
}

async function sealedDeletion(project, operation) {
  const { id, token, input } = operation.value;
  const issueId = proposalTarget(input);
  try {
    const gate = await project.coordination.get('project/migration');
    const role = issueId ? 'delete-proposal' : 'delete-evidence';
    await requireDeletionGate(project.coordination.records, gate, { role, owner: operation.value });
    const seal = await sealCoordination(project.coordination, {
      id: token,
      role,
      operationId: id,
      ...deletionScope(input),
      expected: [{ key: operation.key, revision: operation.revision }],
    });
    return { seal };
  } catch (error) {
    const current = await project.coordination.get(operation.key);
    if (current?.value.status === 'confirmed') return { result: current.value.result };
    throw error;
  }
}

export async function pauseProposalDelete(project, { operationId }) {
  const { coordination } = project;
  const [operation, gate] = await Promise.all([
    coordination.get('operations/' + encodeURIComponent(operationId)),
    coordination.get('project/migration'),
  ]);
  assertStoreState(
    operation?.value.kind === 'delete-issue' &&
      operation.value.status === 'pending' &&
      proposalTarget(operation.value.input) &&
      !operation.value.cleanup,
    'STORE_DELETE_PAUSE_UNAVAILABLE',
    'Only a proposal deletion that has not finished preparing can be paused.'
  );
  if (!gate && operation.value.pausedAt) return { status: 'paused' };
  assertStoreState(
    gate?.value.role === 'delete-proposal' &&
      gate.value.operationId === operationId &&
      gate.value.id === operation.value.token,
    'STORE_CONFLICT',
    'The proposal deletion lock changed. Refresh before pausing.'
  );
  await releaseDeletionSeal(
    coordination,
    operation,
    { ...operation.value, pausedAt: coordination.now() },
    'pause-delete',
    gate.value
  );
  return { status: 'paused' };
}

export async function resumeDelete(project, { operationId }) {
  if (operationId?.startsWith('background-delete-')) requireJobClaim(operationId);
  const operation = await project.coordination.get('operations/' + encodeURIComponent(operationId));
  assertStoreState(
    operation?.value.kind === 'delete-issue',
    'STORE_OPERATION_MISSING',
    'Choose a recorded issue deletion.'
  );
  if (operation.value.status === 'confirmed') return operation.value.result;
  if (operation.value.status === 'rejected')
    throw Object.assign(Error(operation.value.error), { code: operation.value.errorCode, rejected: true });
  const { seal, result } = await sealedDeletion(project, operation);
  if (result) return result;
  return finishDelete(project, operation, seal).catch((error) => deleteFailure(project, operation, error, seal));
}

async function requireIdleForDeletion(coordination, input) {
  await requireDeletionGate(coordination.records, await coordination.get('project/migration'));
  const { claims, pending } = await deletionBlockers(coordination, deletionScope(input));
  assertStoreState(
    !claims,
    'STORE_BUSY',
    proposalTarget(input)
      ? 'Finish or explicitly reconcile the proposal’s claim before deleting it.'
      : input.scoped
        ? 'Finish or explicitly reconcile the affected issue’s claim before deleting it.'
        : 'Finish or explicitly reconcile project work before permanently deleting evidence.'
  );
  if (pending)
    throw storeFailure(
      'STORE_PENDING',
      `Reconcile the pending ${pending.kind} operation (${pending.id}) before permanently deleting evidence.`
    );
}

export async function checkOpenDeletionBeforeRewind(project, { id, revision, reportBasis, masterId }, { scoped } = {}) {
  await requireIdleForDeletion(project.coordination, { issueId: id, masterId, scoped });
  const issue = await project.readIssue(id);
  requireOpenDeletion(issue, revision, true);
  assertStoreState(
    createHash('sha256').update(issue.report).digest('hex') === reportBasis,
    'STORE_CONFLICT',
    'The issue report changed. Review it again before deleting.'
  );
  requireUnmergedDeletion(issue.flow);
  await requireNoIncoming(project, id, masterId);
  await indexedRetentionForDeletion(project, issue);
}

export async function deleteIssue(
  project,
  { issueId, expectedRevision, expectedFlowRevision, operationId, purpose = 'pending', owner, masterId, scoped }
) {
  assertStoreState(!owner, 'STORE_BUSY', 'Finish the running attempt before permanently deleting its evidence.');
  assertStoreState(
    ['archive', 'killed-boss-batch', 'open', 'pending', 'proposal'].includes(purpose),
    'STORE_INVALID_OPERATION',
    'Choose a valid deletion purpose.'
  );
  const existing = await project.coordination.get('operations/' + encodeURIComponent(operationId));
  const input = {
    issueId,
    expectedRevision,
    purpose,
    ...((existing ? existing.value.input?.scoped : scoped) && { scoped: true }),
    ...(masterId && { masterId }),
    ...(expectedFlowRevision !== undefined && { expectedFlowRevision }),
  };
  if (!existing) {
    await requireIdleForDeletion(project.coordination, input);
    const issue = await readDeletionTarget(project, input);
    requireDeletionTarget(issue, input);
    await indexedRetentionForDeletion(project, issue);
  }
  const initialStatus = deletionContext.getStore() ? 'retryable' : 'pending';
  await project.coordination.operation(operationId, 'delete-issue', input, { initialStatus });
  return resumeDelete(project, { operationId });
}

function scanCheckpoint() {
  let next = performance.now() + 100;
  return async () => {
    if (performance.now() < next) return;
    await deletionContext.getStore()?.checkpoint(true);
    next = performance.now() + 100;
  };
}

function requireJobClaim(operationId) {
  const owner = deletionContext.getStore();
  assertStoreState(
    owner && operationId.startsWith('background-delete-' + owner.id + '-'),
    'STORE_BUSY',
    'Manage this deletion in Actions → Background Jobs.'
  );
}
