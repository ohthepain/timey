import { fenceAdmission } from '../route-playback.mjs';
import { appendRouteHandoff } from '../route-handoff.mjs';
import { currentMergeAttempt } from '../merge-checkpoint.mjs';
import { bossRunQueue } from '../boss-run-queue.mjs';
import { groupChildScopes, groupReportMetadata } from '../issue-group-metadata.mjs';
import { mergedDelivery } from '../merged-issue.mjs';
import { retainedBranchNumberFloor } from '../issue-numbers.mjs';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { parse } from 'yaml';
import {
  createCoordination,
  createIssueArtifactRouter,
  cloneRecord,
  inputDigest,
  assertStoreState,
  sameOwner,
  storeFailure,
  validIdentity,
} from './coordination.mjs';
import {
  captureFlowGenerations,
  installSnapshot,
  readSnapshot,
  reusableFlows,
  snapshotIssueIndex,
} from './snapshots.mjs';
import { moveIssue, moveProjectStore } from './migrations.mjs';
import { deleteIssue, pauseProposalDelete, resumeDelete } from './deletion.mjs';
import {
  planSequentialActivation,
  planSequentialEdit,
  planSequentialPublication,
  planSequentialReports,
  projectedMemberships,
  sequentialReport,
} from './sequential-membership.mjs';
import { withRecordPayloads } from './providers/record-payloads.mjs';

const asMap = (value) => (value instanceof Map ? value : new Map(Object.entries(value || {})));
const reportText = (value) => (typeof value === 'string' ? value : Buffer.from(value).toString('utf8'));
const reuseFlows = Symbol('reuseFlows');
const flowKey = (id) => 'flows/' + validIdentity(id);
const catalogKey = (id) => 'catalog/' + validIdentity(id);
const storagePair = ({ storeId, artifactStoreId }) => JSON.stringify([storeId, artifactStoreId]);
const now = () => new Date().toISOString();

async function recoverLegacyMergeSlot(coordination, flow, owner, checks, writes) {
  if (!currentMergeAttempt(flow, owner) || flow.bossBatch) return;
  const attempt = owner.attemptId;
  const targets = await coordination.list('boss/targets/', (row) =>
    row.value.active.includes(attempt) && !row.value.queue.some((entry) => entry.attempt === attempt) ? row : undefined
  );
  for (const { key, revision, value } of targets) {
    assertStoreState(
      [!value.writes[attempt], value.holder !== attempt].every(Boolean),
      'STORE_RECOVERY_HELD',
      'Reconcile the outstanding Boss delivery before releasing this Merge claim.'
    );
    checks.push({ key, revision });
    writes.push({ key, value: { ...value, active: value.active.filter((id) => id !== attempt) } });
  }
}

function sharedMerge(flow) {
  const publication = flow.blocks.find(({ kind }) => kind === 'publish');
  if (!publication) return false;
  const { result = {} } = publication.attempts.at(-1) ?? {};
  return result.sharedDelivery?.members.length > 1;
}

function mergeRecoveryChecks(flow, claim, attemptId) {
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  if (![flow.bossBatch, sharedMerge(flow)].some(Boolean)) return [];
  if (merge?.attempts.at(-1)?.id !== attemptId) return [];
  assertStoreState(!claim.value.stopRequested, 'STORE_RECOVERY_HELD', 'Stop was requested for this Merge.');
  return [
    { key: 'operations/' + encodeURIComponent('finish-' + attemptId), revision: null },
    { key: claim.key, revision: claim.revision },
  ];
}

function requireActiveCatalog(record) {
  assertStoreState(Boolean(record), 'STORE_ISSUE_MISSING', 'The issue is not registered in the shared catalog.');
  assertStoreState(record.value.state !== 'deleted', 'STORE_DELETED', 'This issue was permanently deleted.');
  assertStoreState(record.value.state === 'active', 'STORE_MIGRATING', 'The issue is being created or moved.');
  return record;
}

function attachFlow(issue, record, memberships) {
  const current = { ...issue, flowRevision: record.revision, memberships };
  if (record.previous) return reuseDisplay(current, record.previous);
  return { ...current, flow: record.value };
}

function reuseDisplay(current, fragment) {
  const { issue: _provider, ...display } = current;
  if (inputDigest(display) === fragment.displayHash) return fragment.issue;
  return {
    ...current,
    get flow() {
      return fragment.issue.flow;
    },
  };
}

function catalogIssue({ value }, issue) {
  assertStoreState(Boolean(issue), 'STORE_ISSUE_MISSING', 'The authoritative issue report is missing.');
  return {
    ...issue,
    report: reportText(issue.report),
    id: value.id,
    issue,
    number: value.number,
    storeId: value.storeId,
    artifactStoreId: value.artifactStoreId,
    homeEpoch: value.epoch,
    catalog: value,
  };
}

function localRunner(root) {
  const path = join(root, '.issues/store-runtime/runner.json');
  if (existsSync(path)) return validIdentity(JSON.parse(readFileSync(path, 'utf8')).id, 'runner');
  mkdirSync(dirname(path), { recursive: true });
  const id = randomUUID();
  try {
    writeFileSync(path, JSON.stringify({ id }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return validIdentity(JSON.parse(readFileSync(path, 'utf8')).id, 'runner');
}

function validateReport(id, report) {
  const header = report.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  assertStoreState(Boolean(header), 'STORE_INVALID_REPORT', 'The issue report needs YAML frontmatter.');
  assertStoreState(
    parse(header)?.id === id,
    'STORE_INVALID_REPORT',
    'The report identity differs from the requested issue.'
  );
}

async function catalogRetentionIndex(project, storeId, homeEpoch) {
  if (!project.records.indexedRetention || storeId !== project.records.id) return { fields: {}, expected: [] };
  const key = 'project/store-roles';
  const revision = recordRevision(await project.coordination.get(key));
  return { fields: { retentionIndex: { homeEpoch, storeRolesRevision: revision } }, expected: [{ key, revision }] };
}

function merged(flow) {
  return flow ? mergedDelivery(flow) : null;
}

function retainedMerge(flow) {
  return flow.pastDeliveries?.at(-1)?.merged ?? null;
}

function preservesReopenedDelivery(before, after) {
  return inputDigest(retainedMerge(after)) === inputDigest(merged(before)) && !merged(after);
}

function permitsReopen(before, after, purpose) {
  if (purpose !== 'reopen' || !after.reopen?.from) return false;
  return preservesReopenedDelivery(before, after);
}

function permitsMergedFlowWrite(before, after, purpose) {
  if (purpose === 'delivered-replay')
    return inputDigest(replayProtectedFlow(before)) === inputDigest(replayProtectedFlow(after));
  return permitsClosure(before, after, purpose) || permitsReopen(before, after, purpose);
}

function replayProtectedFlow({ revision, updatedAt, liveProof, closing, blocks, ...flow }) {
  return {
    ...flow,
    liveProof: existingLiveProof(liveProof),
    closing: protectedCloseProof(closing),
    blocks: blocks.map(replayProtectedBlock),
  };
}

function existingLiveProof({ authorizations = [], attachments = [] } = {}) {
  const original = ({ source }) => source !== 'delivered-replay';
  return { authorizations: authorizations.filter(original), attachments: attachments.filter(original) };
}

function protectedCloseProof(record) {
  if (!record) return record;
  const { groupProof, ...saved } = record;
  return { ...saved, proofDecision: groupProof?.proofDecision };
}

function replayProtectedBlock(block) {
  if (block.kind !== 'close') return block;
  return {
    ...block,
    attempts: block.attempts.map(({ result, ...attempt }) => ({
      ...attempt,
      result: protectedCloseProof(result),
    })),
  };
}

function assertFlowVersion(record, expected) {
  if (typeof expected === 'number') {
    assertStoreState(
      (record?.value.revision ?? 0) === expected,
      'STORE_CONFLICT',
      'The shared flow changed. Refresh before editing.'
    );
    return;
  }
  assertStoreState(
    (record?.revision ?? null) === (expected ?? null),
    'STORE_CONFLICT',
    'The shared flow changed. Refresh before editing.'
  );
}

function sameFlow(record, flow) {
  return Boolean(record && inputDigest(record.value) === inputDigest(flow));
}

function validateFlowSave(record, flow, expectedRevision, purpose) {
  const unchanged = sameFlow(record, flow);
  assertStoreState(
    !merged(record?.value) || permitsMergedFlowWrite(record.value, flow, purpose) || unchanged,
    'STORE_MERGED',
    'This merged issue is read-only.'
  );
  assertFlowVersion(record, expectedRevision);
  return unchanged;
}

function movedGroupFlow(current, flow) {
  if (!flow) return [];
  const record = current.flow ? { value: current.flow } : null;
  validateFlowSave(record, flow, flow.revision, 'edit');
  return [{ key: flowKey(flow.issueId), value: updatedFlow(record, flow, now()) }];
}

function requireAttemptAllowed(currentFlow, flow, blockId, purpose) {
  const selected = flow?.blocks.find((entry) => entry.id === blockId);
  const closing = ['close', 'retro', 'cleanup'].includes(selected?.kind) && permitsClosure(currentFlow, flow, purpose);
  assertStoreState(!merged(currentFlow) || closing, 'STORE_MERGED', 'This merged issue is read-only.');
}

function requireApprovalReport(current, expected) {
  assertStoreState(current.report === expected, 'STORE_CONFLICT', 'The issue report changed. Refresh before starting.');
}

function approvalReport(project, current, { before, after }) {
  requireApprovalReport(current, before);
  validateReport(current.id, after);
  const provider = project.issueStore(current.storeId);
  return {
    homeEpoch: current.homeEpoch,
    provider: current.storeId === project.records.id && provider.supportsCoordinatedCommit ? provider : null,
    change: { issueId: current.id, report: after, expectedRevision: current.revision, location: current.location },
  };
}

function flowWithAttempt(record, preparedFlow, blockId, attempt) {
  const flow = cloneRecord(preparedFlow || record.value);
  const block = flow.blocks.find((entry) => entry.id === blockId);
  assertStoreState(Boolean(block), 'STORE_BLOCK_MISSING', 'Choose a saved flow block.');
  assertStoreState(
    !flow.blocks.some((entry) => entry.attempts.some((saved) => saved.id === attempt.id)),
    'STORE_ATTEMPT_EXISTS',
    'This attempt identity already exists.'
  );
  block.attempts.push({ ...cloneRecord(attempt), status: 'running' });
  flow.revision = record.value.revision + 1;
  return flow;
}

function confirmedFlowSave(coordination, operation, record, inputHash) {
  coordination.matchOperation(operation, inputHash);
  return operation.value.status === 'confirmed' ? { flow: record?.value ?? null } : null;
}

function flowSaveKeys(issueId, operationId) {
  assertStoreState(
    typeof operationId === 'string' && operationId.length > 0 && operationId.length < 500,
    'STORE_INVALID_OPERATION',
    'Supply a stable operation identity.'
  );
  return { key: 'operations/' + encodeURIComponent(operationId), claimKey: 'claims/' + validIdentity(issueId) };
}

function recordRevision(record) {
  return record?.revision ?? null;
}

function requireFlowSaveClaim(issueId, claim, owner) {
  if (!owner) {
    assertStoreState(!claim, 'STORE_CLAIMED', 'Another runner or attempt owns this issue.');
    return;
  }
  assertStoreState(
    owner.issueId === issueId && sameOwner(claim?.value, owner),
    'STORE_NOT_OWNER',
    'The exact issue claim is no longer owned by this attempt.'
  );
}

function updatedFlow(record, flow, at) {
  return { ...cloneRecord(flow), revision: (record?.value.revision || 0) + 1, updatedAt: at };
}

function flowSaveReceiptInput({ flow, ...input }) {
  const attemptIdentities = (blocks = []) =>
    blocks.map(({ attempts = [] }) => ({ attempts: attempts.map(({ id }) => ({ id })) }));
  return {
    ...input,
    flow: { blocks: attemptIdentities(flow.blocks), retiredBlocks: attemptIdentities(flow.retiredBlocks) },
  };
}

function confirmedReceipt(operationId, kind, input, inputHash, runnerId, at) {
  return {
    id: operationId,
    kind,
    input,
    inputHash,
    status: 'confirmed',
    createdAt: at,
    confirmedAt: at,
    runnerId,
    token: randomUUID(),
    result: {},
  };
}

async function finishRecoveredAttempt(project, owner, { result, operationId, recoveryRevision }) {
  const { coordination } = project;
  const { key } = flowSaveKeys(owner.issueId, operationId);
  const input = { owner, result };
  const kind = 'finish-attempt';
  const hash = inputDigest({ kind, input });
  const previous = await coordination.get(key);
  if (previous) {
    coordination.matchOperation(previous, hash);
    assertStoreState(
      previous.value.status === 'confirmed',
      'STORE_RECOVERY_HELD',
      'Reconcile the pending finish first.'
    );
    return (await project.readIssue(owner.issueId)).flow;
  }
  const claim = await coordination.owned(owner);
  assertStoreState(!claim.value.stopRequested, 'STORE_RECOVERY_HELD', 'Stop was requested for this attempt.');
  const record = await coordination.get(flowKey(owner.issueId));
  assertFlowVersion(record, recoveryRevision);
  const at = now();
  const flow = updatedFlow(record, record.value, at);
  const attempt = flow.blocks.map((block) => block.attempts.at(-1)).find((entry) => entry?.id === owner.attemptId);
  assertStoreState(Boolean(attempt), 'STORE_ATTEMPT_MISSING', 'The original attempt is no longer current.');
  Object.assign(attempt, cloneRecord(result));
  const receipt = confirmedReceipt(operationId, kind, input, hash, project.runnerId, at);
  await coordination.commit(
    operationId + '/atomic',
    [
      { key, revision: null },
      { key: record.key, revision: record.revision },
      { key: claim.key, revision: claim.revision },
    ],
    [
      { key, value: receipt },
      { key: record.key, value: flow },
      { key: claim.key, value: null },
    ]
  );
  project.journals.delete(owner.token);
  return flow;
}

function flowSaveTransaction(
  { catalog, record, claim, gate, unchanged, key, claimKey, operationId },
  input,
  inputHash,
  runnerId
) {
  const at = now();
  const flow = unchanged ? record.value : updatedFlow(record, input.flow, at);
  const value = confirmedReceipt(operationId, 'save-flow', flowSaveReceiptInput(input), inputHash, runnerId, at);
  return {
    flow,
    transaction: {
      operationId: operationId + '/atomic',
      expected: [
        { key: catalog.key, revision: catalog.revision },
        { key: flowKey(input.issueId), revision: recordRevision(record) },
        { key: claimKey, revision: recordRevision(claim) },
        { key: 'project/migration', revision: recordRevision(gate) },
        { key, revision: null },
      ],
      writes: [{ key, value }, ...(!unchanged ? [{ key: flowKey(input.issueId), value: flow }] : [])],
    },
  };
}

async function reconcileFlowSave(project, { key, issueId, inputHash, operationId }, error) {
  let recovered;
  try {
    recovered = await project.pinnedRead(async (view) => ({
      operation: await view.coordination.get(key),
      record: await view.coordination.get(flowKey(issueId)),
    }));
  } catch {
    throw Object.assign(error, { operationId, pending: true });
  }
  if (recovered.operation) {
    const confirmed = confirmedFlowSave(project.coordination, recovered.operation, recovered.record, inputHash);
    if (confirmed) return confirmed;
  }
  throw Object.assign(error, { operationId, pending: error.code !== 'STORE_CONFLICT' });
}

export function createProjectStores({
  root,
  projectId,
  records,
  issueStores,
  artifacts,
  runnerId,
  recordStores,
  artifactStores,
  onCutover,
}) {
  const project = {};

  project.root = root;
  project.projectId = validIdentity(projectId, 'project');
  project.runnerId = runnerId || localRunner(root);
  project.coordination = createCoordination(records, { runnerId: project.runnerId });
  project.issueStores = asMap(issueStores);
  project.artifacts = artifacts;
  project.recordStores = asMap(recordStores);
  project.artifactStores = asMap(artifactStores);
  project.onCutover = onCutover;
  project.journals = new Map();
  project.progressFlushes = new Map();

  return Object.defineProperties(
    project,
    Object.getOwnPropertyDescriptors({
      get records() {
        return this.coordination.records;
      },
      issueStore(id) {
        const store = this.issueStores.get(id);
        assertStoreState(Boolean(store), 'STORE_UNCONFIGURED', 'The selected Issue store is not configured.');
        return store;
      },
      async issueArtifacts(issueId) {
        const catalog = await this.coordination.get(catalogKey(issueId));
        const id = catalog?.value.artifactStoreId;
        assertStoreState(
          id,
          'STORE_PROFILE_MIGRATION_REQUIRED',
          'Migrate this issue’s saved Artifact destination before writing files.'
        );
        const active = this.artifactStores.get(id) || (this.artifacts.id === id && this.artifacts);
        assertStoreState(active, 'STORE_UNCONFIGURED', 'The saved issue Artifact store is not configured.');
        return createIssueArtifactRouter({
          active,
          stores: new Map(this.artifactStores),
          records: () => this.records,
        });
      },
      async catalog(issueId) {
        return requireActiveCatalog(await this.coordination.get(catalogKey(issueId)));
      },
      async readIssue(issueId) {
        const [projected] = await this.projectIssueFlows([await this.readIssueReport(issueId)]);
        return projected;
      },
      async readIssueReport(issueId) {
        const catalog = await this.catalog(issueId);
        return catalogIssue(catalog, await this.issueStore(catalog.value.storeId).read(issueId));
      },
      async readCatalogIssue(catalog, provider) {
        const issue = catalogIssue(catalog, await provider.read(catalog.value.id));
        const [projected] = await this.projectIssueFlows([issue]);
        return projected;
      },
      async projectIssueFlows(issues, reuse) {
        if (!issues.length) return [];
        const keys = issues.map(({ id }) => flowKey(id));
        const [flows, memberships] = await Promise.all([
          reuse && this.records.displayFlows ? this.records.displayFlows(keys, reuse) : this.coordination.getMany(keys),
          projectedMemberships(this.coordination, issues),
        ]);
        return issues.map((issue, index) =>
          attachFlow(issue, flows[index] ?? { revision: null, value: null }, memberships.get(issue.id))
        );
      },
      async pinnedRead(action) {
        const read = (records) => {
          const view = Object.create(this);
          view.coordination = createCoordination(records, { runnerId: this.runnerId });
          return action(view);
        };
        return typeof this.records.readSnapshot === 'function' ? this.records.readSnapshot(read) : read(this.records);
      },
      async displayCatalogs(issueIds) {
        if (!issueIds) return this.coordination.list('catalog/');
        return (await this.coordination.getMany(issueIds.map(catalogKey))).filter(Boolean);
      },
      async listCatalogReports({ location, issueIds } = {}, catalogs) {
        const entries = (catalogs ?? (await this.displayCatalogs(issueIds))).filter(
          (entry) => entry.value.state === 'active'
        );
        const groups = new Map();
        for (const entry of entries) {
          const key = entry.value.storeId;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(entry);
        }
        const batches = await Promise.all(
          [...groups].map(async ([storeId, catalogs]) => {
            const provider = this.issueStore(storeId);
            const ids = catalogs.map(({ value }) => value.id);
            const read = (pinned) => pinned.readMany?.(ids) ?? Promise.all(ids.map((id) => pinned.read(id)));
            const reports = await (provider.readSnapshot ? provider.readSnapshot(read) : read(provider));
            return catalogs.map((catalog, index) => catalogIssue(catalog, reports[index]));
          })
        );
        const selected = batches.flat().filter((issue) => !location || issue.location === location);
        return selected.sort((a, b) => a.number - b.number);
      },
      async listCatalogIssues(options = {}, catalogs) {
        return this.projectIssueFlows(await this.listCatalogReports(options, catalogs), options[reuseFlows]);
      },
      listIssues(options = {}) {
        return this.pinnedRead((view) => view.listCatalogIssues(options));
      },
      snapshot(options = {}) {
        return this.pinnedRead((view) => view.readDisplaySnapshot(options));
      },
      async displayClaims(scope) {
        const records = scope
          ? await this.coordination.getMany(scope.map((id) => 'claims/' + id))
          : await this.coordination.list('claims/');
        return records.filter(Boolean).map(({ value }) => value);
      },
      async displayCommands(scope) {
        const records = scope
          ? (await Promise.all(scope.map((id) => this.coordination.list('commands/' + id + '/')))).flat()
          : await this.coordination.list('commands/');
        return records.map(({ value }) => value);
      },
      async readDisplaySnapshot({ issueIds, ...options }) {
        const scope = issueIds?.length ? [...new Set(issueIds)] : undefined;
        const catalogs = await this.displayCatalogs(scope);
        const { issues, extraCatalogs, expanded } = await this.snapshotMembershipContext(scope, options, catalogs);
        const [claims, commands] = await Promise.all([this.displayClaims(expanded), this.displayCommands(expanded)]);
        const deletedIssueIds = [...catalogs, ...extraCatalogs]
          .filter((entry) => entry.value.state === 'deleted')
          .map((entry) => entry.value.id);
        return {
          version: 1,
          projectId: this.projectId,
          capturedAt: now(),
          issues,
          claims,
          commands,
          deletedIssueIds,
          ...(expanded && { issueIds: expanded }),
        };
      },
      async snapshotMembershipContext(scope, options, catalogs) {
        const issues = await this.listCatalogIssues(options, catalogs);
        const related = this.relatedMembershipIds(scope, issues);
        if (!related.length) return { issues, extraCatalogs: [], expanded: scope };
        const extraCatalogs = await this.displayCatalogs(related);
        issues.push(...(await this.listCatalogIssues(options, extraCatalogs)));
        return { issues, extraCatalogs, expanded: [...scope, ...related] };
      },
      relatedMembershipIds(scope, issues) {
        if (!scope) return [];
        const previous = snapshotIssueIndex(readSnapshot(this.root));
        const selected = new Set(scope);
        const stored = scope.map((id) => previous.get(id)).filter(Boolean);
        const related = [...issues, ...stored].flatMap(({ memberships, catalog }) => [
          ...(memberships ?? []).map(({ targetIssueId }) => targetIssueId),
          ...(catalog?.membership ? [catalog.membership.issueId] : []),
        ]);
        return [...new Set(related)].filter((id) => !selected.has(id));
      },
      async refresh(options = {}) {
        try {
          const flowGenerations = captureFlowGenerations(this.root, options.issueIds);
          const snapshot = await this.snapshot({ ...options, [reuseFlows]: reusableFlows(this.root, options) });
          return installSnapshot(this.root, snapshot, { flowGenerations });
        } catch (error) {
          if (!options.allowCached) throw error;
          const cached = readSnapshot(this.root);
          if (!cached) throw error;
          return {
            ...cached,
            unavailable: true,
            warning: 'The authoritative store is unavailable. Cached data is read-only.',
          };
        }
      },
      async createIssue(input) {
        await this.assertGroupStore(
          reportText(input.report),
          input.storeId,
          input.artifactStoreId || this.artifacts.id
        );
        return this.importIssue({
          ...input,
          id: input.issueId || input.id,
          capture: sequentialReport(reportText(input.report)),
        });
      },
      async importIssue({
        id,
        number,
        report,
        flow = null,
        location = 'open',
        storeId,
        artifactStoreId = this.artifacts.id,
        operationId,
        capture = false,
        groupOwner,
      }) {
        validIdentity(id);
        const text = reportText(report);
        validateReport(id, text);
        const op = await this.coordination.operation(operationId, 'create-issue', {
          id,
          number,
          report: text,
          flow,
          location,
          storeId,
          artifactStoreId,
          ...(capture && { capture }),
        });
        if (op.value.status === 'confirmed') return { status: 'confirmed', ...(await this.readIssue(id)) };
        try {
          await this.reserveCatalog(op);
          await groupClaimConditions(this.coordination, groupOwner);
          await this.publishImportedIssue(op, groupOwner);
          return { status: 'confirmed', ...(await this.readIssue(id)) };
        } catch (error) {
          await this.coordination.pending(op, error);
          throw Object.assign(error, { operationId, pending: true });
        }
      },
      legacyNextNumber() {
        const path = join(this.root, '.issues/issue-numbers.json');
        if (!existsSync(path)) return 1;
        const registry = JSON.parse(readFileSync(path, 'utf8'));
        return Math.max(registry.next || 1, ...Object.values(registry.issues || {}).map((number) => number + 1));
      },
      async reserveCatalog(op) {
        const input = op.value.input;
        const key = catalogKey(input.id);
        const existing = await this.coordination.get(key);
        if (existing) {
          assertStoreState(existing.value.state !== 'deleted', 'STORE_DELETED', 'This issue was permanently deleted.');
          assertStoreState(
            existing.value.creationOperation === op.value.id,
            'STORE_ISSUE_EXISTS',
            'Another operation already created this issue.'
          );
          return existing;
        }
        for (let attempt = 0; attempt < 8; attempt++) {
          try {
            return await this.allocateCatalog(op);
          } catch (error) {
            if (error.code !== 'STORE_CONFLICT') throw error;
          }
        }
        throw storeFailure('STORE_CONFLICT', 'Issue number allocation kept changing. Retry the same creation.');
      },
      async allocateCatalog(op) {
        const input = op.value.input;
        const counter = await this.coordination.get('project/numbers');
        const selected =
          input.number ??
          Math.max(counter?.value.next || 1, this.legacyNextNumber(), retainedBranchNumberFloor(this.root));
        assertStoreState(
          Number.isSafeInteger(selected) && selected > 0,
          'STORE_INVALID_NUMBER',
          'Choose a valid issue number.'
        );
        const catalogs = await this.coordination.list('catalog/');
        assertStoreState(
          !catalogs.some((record) => record.value.number === selected && record.value.id !== input.id),
          'STORE_NUMBER_CONFLICT',
          'Another issue already owns this number.'
        );
        const key = catalogKey(input.id);
        const index = await catalogRetentionIndex(this, input.storeId, op.value.token);
        const value = {
          id: input.id,
          number: selected,
          storeId: input.storeId,
          artifactStoreId: input.artifactStoreId,
          epoch: op.value.token,
          ...index.fields,
          state: 'creating',
          creationOperation: op.value.id,
        };
        await this.coordination.commit(
          op.value.id + '/reserve-' + (counter?.revision || 'new'),
          [{ key, revision: null }, { key: 'project/numbers', revision: counter?.revision ?? null }, ...index.expected],
          [
            { key, value },
            { key: 'project/numbers', value: { next: Math.max(selected + 1, counter?.value.next || 1) } },
          ]
        );
        return this.coordination.get(key);
      },
      async publishImportedIssue(op, groupOwner) {
        const { id, storeId, report, location, flow } = op.value.input;
        const provider = this.issueStore(storeId);
        let current = await provider.read(id);
        if (!current)
          current = await provider.commit({
            issueId: id,
            expectedRevision: null,
            operationId: op.value.id + '/issue',
            report,
            location,
          });
        assertStoreState(
          reportText(current.report) === report && current.location === location,
          'STORE_IMPORT_CONFLICT',
          'The destination report differs from the imported issue.'
        );
        const catalog = await this.coordination.get(catalogKey(id));
        const savedFlow = await this.coordination.get(flowKey(id));
        assertStoreState(
          !savedFlow || inputDigest(savedFlow.value) === inputDigest(flow),
          'STORE_IMPORT_CONFLICT',
          'The destination flow differs from the imported history.'
        );
        await this.activateImportedIssue(op, catalog, flow && !savedFlow ? flow : null, groupOwner);
      },
      async activateImportedIssue(op, catalog, initialFlow, groupOwner) {
        const operation = await this.coordination.get(op.key);
        const membership = await planSequentialActivation(this, op.value.input);
        const expected = [catalog, operation, ...membership.expected].map(({ key, revision }) => ({ key, revision }));
        expected.push(...(await groupClaimConditions(this.coordination, groupOwner)));
        const writes = [
          { key: catalog.key, value: { ...catalog.value, state: 'active' } },
          { key: op.key, value: { ...operation.value, status: 'confirmed', confirmedAt: now() } },
          ...membership.writes,
        ];
        if (initialFlow) {
          const key = flowKey(catalog.value.id);
          expected.push({ key, revision: null });
          writes.push({ key, value: initialFlow });
        }
        await this.coordination.commit(op.value.id + '/activate', expected, writes);
      },
      async groupMoveRecord(view, edit) {
        const { issueId, expectedContent, report, flow } = edit;
        const catalog = await view.catalog(issueId);
        const current = await view.readCatalogIssue(catalog, view.issueStore(catalog.value.storeId));
        const claim = await view.coordination.get('claims/' + issueId);
        assertStoreState(!claim, 'STORE_CLAIMED', 'Another runner or attempt owns this issue.');
        assertStoreState(current.location === 'open' && !merged(current.flow), 'STORE_MERGED', 'Choose an open issue.');
        assertStoreState(
          current.report === expectedContent,
          'STORE_CONFLICT',
          'An issue report changed. Refresh before moving.'
        );
        const expected = [
          { key: catalog.key, revision: catalog.revision },
          { key: flowKey(issueId), revision: current.flowRevision },
          { key: 'claims/' + issueId, revision: null },
        ];
        const writes = movedGroupFlow(current, flow);
        validateReport(issueId, report ?? expectedContent);
        return {
          storeId: current.storeId,
          artifactStoreId: current.artifactStoreId,
          expected,
          writes,
          report: { issueId, expectedRevision: current.revision, location: current.location, report },
          membershipEdit: {
            id: issueId,
            storeId: current.storeId,
            artifactStoreId: current.artifactStoreId,
            report,
            previous: current.report,
            flow: current.flow,
          },
        };
      },
      async moveIssueGroup(edits, operationId) {
        const state = await this.pinnedRead(async (view) => {
          const records = await Promise.all(edits.map((edit) => this.groupMoveRecord(view, edit)));
          const membership = await planSequentialReports(
            view,
            records.map(({ membershipEdit }) => membershipEdit)
          );
          return { records, membership, gate: await view.coordination.get('project/migration') };
        });
        const locations = new Set(state.records.map((record) => storagePair(record)));
        assertStoreState(
          locations.size === 1,
          'STORE_GROUP_MISMATCH',
          'The issues must share their Issue and Artifact stores.'
        );
        const [{ storeId }] = state.records;
        const provider = this.issueStore(storeId);
        assertStoreState(
          storeId === this.records.id && typeof provider.commitGroup === 'function',
          'STORE_UNSUPPORTED',
          'This Issue Store and Coordination Store cannot move a sub-issue in one transaction.'
        );
        const expected = [
          ...new Map(
            [
              { key: 'project/migration', revision: state.gate?.revision ?? null },
              ...state.records.flatMap(({ expected }) => expected),
              ...state.membership.expected,
            ].map((condition) => [condition.key, condition])
          ).values(),
        ];
        const writes = [...state.records.flatMap(({ writes }) => writes), ...state.membership.writes];
        this.coordination.requireGate(state.gate, undefined, expected, writes);
        await provider.commitGroup({
          reports: state.records.map(({ report }) => report),
          operationId,
          coordination: { expected, writes },
        });
        await this.refresh({ issueIds: edits.map(({ issueId }) => issueId) });
      },
      async atomicIssueSave(request) {
        const { issueId, operationId, owner, flow, purpose } = request;
        const kind = purpose === 'closure' ? 'close' : purpose === 'storage' ? 'storage' : (request.kind ?? 'edit');
        if (owner || flow !== undefined || kind !== 'edit') return null;
        const coordinationId = this.records.id;
        const state = await this.pinnedRead(async (view) => {
          const catalog = await view.catalog(issueId);
          const provider = this.issueStore(catalog.value.storeId);
          if (catalog.value.storeId !== coordinationId || !provider.supportsCoordinatedCommit) return null;
          const current = await view.readCatalogIssue(catalog, provider);
          const key = 'operations/' + encodeURIComponent(operationId);
          const [operation, claim, gate] = await Promise.all([
            view.coordination.get(key),
            view.coordination.get('claims/' + issueId),
            view.coordination.get('project/migration'),
          ]);
          const text = reportText(request.report);
          validateReport(issueId, text);
          const groups = await view.assertGroupStore(text, current.storeId, current.artifactStoreId);
          const membership = await planSequentialEdit(view, current, text, operation);
          return { catalog, provider, current, key, operation, claim, gate, groups, text, membership };
        });
        if (!state) return null;
        const { catalog, provider, current, key, operation, claim, gate, groups, text, membership } = state;
        const input = {
          issueId,
          report: text,
          location: request.location || current.location,
          expectedRevision: request.expectedRevision,
          storeId: current.storeId,
          homeEpoch: current.homeEpoch,
          kind,
          owner: null,
        };
        const inputHash = inputDigest({ kind: 'save-issue', input });
        if (operation) {
          this.coordination.matchOperation(operation, inputHash);
          return operation.value.status === 'confirmed' ? { status: 'confirmed', ...current } : null;
        }
        assertStoreState(
          typeof operationId === 'string' && operationId.length > 0 && operationId.length < 500,
          'STORE_INVALID_OPERATION',
          'Supply a stable operation identity.'
        );
        assertStoreState(!claim, 'STORE_CLAIMED', 'Another runner or attempt owns this issue.');
        assertStoreState(!merged(current.flow), 'STORE_MERGED', 'This merged issue is read-only.');
        const expected = new Map([
          [catalog.key, { key: catalog.key, revision: catalog.revision }],
          [flowKey(issueId), { key: flowKey(issueId), revision: current.flowRevision }],
          ['claims/' + issueId, { key: 'claims/' + issueId, revision: null }],
          ['project/migration', { key: 'project/migration', revision: gate?.revision ?? null }],
          [key, { key, revision: null }],
          ...groups.map((record) => [record.key, { key: record.key, revision: record.revision }]),
          ...membership.expected.map((condition) => [condition.key, condition]),
        ]);
        if (expected.size > 97) return null;
        const at = now();
        const value = {
          id: operationId,
          kind: 'save-issue',
          input,
          inputHash,
          status: 'confirmed',
          createdAt: at,
          confirmedAt: at,
          runnerId: this.runnerId,
          token: randomUUID(),
          claimAdmission: true,
          publicationStarted: true,
        };
        const writes = [{ key, value }, ...membership.writes];
        this.coordination.requireGate(gate, undefined, [...expected.values()], writes);
        let issue;
        try {
          issue = await provider.commit({
            issueId,
            report: text,
            location: input.location,
            expectedRevision: request.expectedRevision,
            operationId: operationId + '/atomic',
            coordination: { expected: [...expected.values()], writes },
          });
        } catch (error) {
          let saved;
          try {
            saved = await this.coordination.get(key);
          } catch {
            throw Object.assign(error, { operationId, pending: true });
          }
          if (saved) {
            this.coordination.matchOperation(saved, inputHash);
            if (saved.value.status === 'confirmed') return { status: 'confirmed', ...(await this.readIssue(issueId)) };
          }
          throw Object.assign(error, { operationId, pending: error.code !== 'STORE_CONFLICT' });
        }
        return { status: 'confirmed', ...current, ...issue, report: reportText(issue.report), issue };
      },
      async saveIssue({
        issueId,
        report,
        location,
        expectedRevision,
        operationId,
        flow,
        kind = 'edit',
        purpose,
        owner,
      }) {
        const atomic = await this.coordination.withWritableGate(() =>
          this.atomicIssueSave({
            issueId,
            report,
            location,
            expectedRevision,
            operationId,
            flow,
            kind,
            purpose,
            owner,
          })
        );
        if (atomic) return atomic;
        const text = reportText(report);
        const current = await this.readIssueSaveBase({ issueId, text, expectedRevision, purpose, flow });
        validateReport(issueId, text);
        await this.assertGroupStore(text, current.storeId, current.artifactStoreId);
        kind = purpose === 'closure' ? 'close' : purpose === 'storage' ? 'storage' : kind;
        await this.preflightIssueClaim(operationId, issueId, owner);
        const op = await this.coordination.operation(
          operationId,
          'save-issue',
          {
            issueId,
            report: text,
            location: location || current.location,
            expectedRevision,
            flow,
            storeId: current.storeId,
            homeEpoch: current.homeEpoch,
            kind,
            owner: owner || null,
          },
          { claimAdmission: true }
        );
        if (op.value.status === 'confirmed') return { status: 'confirmed', ...(await this.readIssue(issueId)) };
        const closing = kind === 'close' && Boolean(current.flow?.closing);
        const storage = kind === 'storage' && text === current.report && !flow;
        assertStoreState(
          !merged(current.flow) || closing || storage,
          'STORE_MERGED',
          'This merged issue is read-only.'
        );
        const claimOwner = await this.admitIssuePublication(op, issueId, owner);
        try {
          const membership = await planSequentialPublication(this, op, current);
          await this.publishIssueChange(op, claimOwner);
          if (owner) await this.coordination.confirmOwned(op, owner, membership.writes, membership.expected);
          else await this.coordination.finalize(op, claimOwner, membership.writes, membership.expected);
          return { status: 'confirmed', ...(await this.readIssue(issueId)) };
        } catch (error) {
          await this.coordination.pending(op, error);
          throw Object.assign(error, { operationId, pending: true });
        }
      },
      async readIssueSaveBase({ issueId, text, expectedRevision, purpose, flow }) {
        const current = await this.readIssueReport(issueId);
        if (
          [purpose === 'storage', !flow, current.report === text, current.revision === expectedRevision].every(Boolean)
        )
          return current;
        const [projected] = await this.projectIssueFlows([current]);
        return projected;
      },
      async publishIssueChange(op, owner) {
        const input = op.value.input;
        const catalog = await this.catalog(input.issueId);
        assertStoreState(
          catalog.value.epoch === input.homeEpoch,
          'STORE_MOVED',
          'The issue moved before its update was confirmed.'
        );
        await this.issueStore(input.storeId).commit({
          issueId: input.issueId,
          report: input.report,
          location: input.location,
          expectedRevision: input.expectedRevision,
          operationId: op.value.id + '/issue',
        });
        if (input.flow)
          await this.saveFlow({
            issueId: input.issueId,
            flow: input.flow,
            expectedRevision: input.flow.revision,
            owner,
            operationId: op.value.id + '/flow',
            purpose: input.kind === 'close' ? 'closure' : 'edit',
          });
      },
      async atomicFlowSave({ issueId, flow, expectedRevision, operationId, owner, purpose }) {
        flow = cloneRecord(flow);
        const { key, claimKey } = flowSaveKeys(issueId, operationId);
        const state = await this.pinnedRead(async (view) => {
          const [catalog, record, operation, claim, gate] = await view.coordination.getMany([
            catalogKey(issueId),
            flowKey(issueId),
            key,
            claimKey,
            'project/migration',
          ]);
          requireActiveCatalog(catalog);
          return { catalog, record, operation, claim, gate };
        });
        const { record, operation, claim, gate } = state;
        const input = { issueId, flow, expectedRevision, owner: owner || null, purpose };
        const inputHash = inputDigest({ kind: 'save-flow', input });
        if (operation) return confirmedFlowSave(this.coordination, operation, record, inputHash);
        const unchanged = validateFlowSave(record, flow, expectedRevision, purpose);
        requireFlowSaveClaim(issueId, claim, owner);
        const saved = flowSaveTransaction(
          { ...state, unchanged, key, claimKey, operationId },
          input,
          inputHash,
          this.runnerId
        );
        this.coordination.requireGate(gate, undefined, saved.transaction.expected, saved.transaction.writes);
        try {
          await this.records.commit(saved.transaction);
        } catch (error) {
          return reconcileFlowSave(this, { key, issueId, inputHash, operationId }, error);
        }
        return { flow: saved.flow };
      },
      async saveFlow({ issueId, flow, expectedRevision, operationId, owner, purpose = 'edit' }) {
        const atomic = await this.coordination.withWritableGate(() =>
          this.atomicFlowSave({ issueId, flow, expectedRevision, operationId, owner, purpose })
        );
        if (atomic) return atomic.flow;
        await this.catalog(issueId);
        const record = await this.coordination.get(flowKey(issueId));
        const op = await this.coordination.operation(operationId, 'save-flow', {
          issueId,
          flow,
          expectedRevision,
          owner: owner || null,
          purpose,
        });
        if (op.value.status === 'confirmed') return (await this.readIssue(issueId)).flow;
        validateFlowSave(record, flow, expectedRevision, purpose);
        const claimOwner = owner || this.coordination.owner(op, issueId);
        if (!owner) await this.coordination.acquire(claimOwner, operationId + '/claim');
        const claim = await this.coordination.owned(claimOwner);
        if (sameFlow(record, flow)) {
          if (owner) await this.coordination.confirmOwned(op, owner);
          else await this.coordination.finalize(op, claimOwner);
          return record.value;
        }
        const next = updatedFlow(record, flow, now());
        if (!owner)
          await this.coordination.finalize(
            op,
            claimOwner,
            [{ key: flowKey(issueId), value: next }],
            [{ key: flowKey(issueId), revision: record?.revision ?? null }]
          );
        else await this.commitOwnedFlow(op, claim, record, next);
        return next;
      },
      async commitOwnedFlow(op, claim, record, flow) {
        const operation = await this.coordination.get(op.key);
        await this.coordination.commit(
          op.value.id + '/flow',
          [
            { key: flowKey(flow.issueId), revision: record?.revision ?? null },
            { key: claim.key, revision: claim.revision },
            { key: op.key, revision: operation.revision },
          ],
          [
            { key: flowKey(flow.issueId), value: flow },
            { key: op.key, value: { ...operation.value, status: 'confirmed', confirmedAt: now() } },
          ]
        );
      },
      async beginAttempt({
        issueId,
        blockId,
        attempt,
        expectedRevision,
        operationId,
        flow: preparedFlow,
        purpose = 'edit',
        runSlot,
        approval,
      }) {
        const current = await this.readIssueReport(issueId);
        const claimKey = 'claims/' + issueId;
        const [existingFlow, existingClaim] = await this.coordination.getMany([flowKey(issueId), claimKey]);
        const currentFlow = existingFlow?.value;
        requireAttemptAllowed(currentFlow, preparedFlow || currentFlow, blockId, purpose);
        const op = await this.coordination.operation(operationId, 'begin-attempt', {
          issueId,
          blockId,
          attempt,
          expectedRevision,
          preparedFlow,
          purpose,
          ...(approval && { approvalDigest: inputDigest(approval) }),
        });
        assertStoreState(
          !op.value.runnerId || op.value.runnerId === this.runnerId,
          'STORE_ALREADY_STARTED',
          'This execution operation belongs to another runner and cannot transfer its process.'
        );
        const owner = this.coordination.owner(op, issueId, attempt.id);
        if (op.value.status === 'confirmed') return this.replayAdmission(op, current, approval);
        assertStoreState(
          Boolean(existingFlow || preparedFlow),
          'STORE_FLOW_MISSING',
          'Prepare the initial saved flow before admitting an attempt.'
        );
        const record = existingFlow || { key: flowKey(issueId), revision: null, value: { revision: 0 } };
        assertFlowVersion(record, expectedRevision);
        assertStoreState(!existingClaim, 'STORE_CLAIMED', 'Another attempt owns this issue.');
        const flow = flowWithAttempt(record, preparedFlow, blockId, attempt);
        const report = approval && approvalReport(this, current, approval);
        await this.commitAdmission({ operationId, record, claimKey, op, flow, owner, runSlot, report });

        this.openJournal(owner).admittedHere = true;
        return { owner, flow };
      },
      async replayAdmission(op, current, approval) {
        assertStoreState(
          op.value.owner.runnerId === this.runnerId,
          'STORE_ALREADY_STARTED',
          'This attempt was already admitted on another runner.'
        );
        if (approval) requireApprovalReport(current, approval.after);
        return { owner: op.value.owner, flow: (await this.readIssue(current.id)).flow, replayed: true };
      },
      async approveOwnedAttempt({ owner, operationId, report }) {
        if (!report || report.provider) return;
        try {
          await this.saveIssue({ ...report.change, owner, operationId: operationId + '/approval' });
        } catch (error) {
          await this.finishAttempt(owner, {
            result: { status: 'blocked', summary: 'Issue approval failed before execution.' },
            operationId: operationId + '/blocked',
          });
          throw error;
        }
      },
      async commitAdmission(admission) {
        for (;;) {
          try {
            await this.saveAdmission(admission);
            break;
          } catch (error) {
            if (!(await this.retryRunAdmission(admission, error))) {
              await this.rejectCancelledRun(admission.op, error);
              throw error;
            }
          }
        }
        await this.approveOwnedAttempt(admission);
      },
      async rejectCancelledRun(op, error) {
        if (error.code !== 'BOSS_RUN_CANCELLED') return;
        await this.coordination.updateOperation(
          op,
          {
            status: 'rejected',
            errorCode: error.code,
            error: error.message,
          },
          'cancelled'
        );
      },
      async retryRunAdmission({ runSlot, record, claimKey, report }, error) {
        if (![runSlot, error.code === 'STORE_CONFLICT'].every(Boolean)) return false;
        const current = await this.coordination.get(record.key);
        const claim = await this.coordination.get(claimKey);
        return [(current?.revision ?? null) === record.revision, !claim, await this.approvalCurrent(report)].every(
          Boolean
        );
      },
      async approvalCurrent(report) {
        if (!report) return true;
        const issue = await this.readIssueReport(report.change.issueId);
        return issue.revision === report.change.expectedRevision && issue.homeEpoch === report.homeEpoch;
      },
      async saveAdmission({ operationId, record, claimKey, op, flow, owner, runSlot, report }) {
        const operation = await this.coordination.get(op.key);
        const binding = runSlot && (await bossRunQueue(this.coordination).bind(runSlot, owner));
        const expected = [
          { key: record.key, revision: record.revision },
          { key: claimKey, revision: null },
          { key: op.key, revision: operation.revision },
        ];
        const writes = [
          { key: record.key, value: flow },
          { key: claimKey, value: owner },
          { key: op.key, value: { ...operation.value, status: 'confirmed', owner, confirmedAt: now() } },
        ];
        if (binding) {
          expected.push(binding.expected);
          writes.unshift(binding.write);
        }
        await fenceAdmission(this.coordination, op.value.input, flow, expected, writes);
        const id = operationId + '/admit';
        if (!report) return this.coordination.commit(id, expected, writes);
        return this.commitApprovedAdmission(id, report, expected, writes);
      },
      async commitApprovedAdmission(id, report, expected, writes) {
        const catalog = await this.catalog(report.change.issueId);
        assertStoreState(catalog.value.epoch === report.homeEpoch, 'STORE_MOVED', 'The issue moved before approval.');
        expected.push({ key: catalog.key, revision: catalog.revision });
        if (!report.provider) return this.coordination.commit(id, expected, writes);
        return this.coordination.withWritableGate(async () => {
          const gate = await this.coordination.get('project/migration');
          this.coordination.requireGate(gate, undefined, expected, writes);
          expected.push({ key: 'project/migration', revision: gate?.revision ?? null });
          return report.provider.commit({ ...report.change, operationId: id, coordination: { expected, writes } });
        });
      },
      openJournal(owner) {
        if (this.journals.has(owner.token)) return this.journals.get(owner.token);
        const path = join(this.root, '.issues/store-runtime/progress', validIdentity(owner.token, 'claim') + '.jsonl');
        mkdirSync(dirname(path), { recursive: true });
        const journal = { owner, path, sequence: 0 };
        if (existsSync(path)) journal.sequence = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length;
        this.journals.set(owner.token, journal);
        return journal;
      },
      recordProgress(owner, event) {
        const journal = this.journals.get(owner.token);
        assertStoreState(
          Boolean(journal) && sameOwner(journal.owner, owner),
          'STORE_NOT_OWNER',
          'This runner does not own the attempt journal.'
        );
        const value = { ...cloneRecord(event), sequence: ++journal.sequence, at: now() };
        appendFileSync(journal.path, JSON.stringify(value) + '\n', { mode: 0o600 });
        return value.sequence;
      },
      async flushProgress(owner, { drain = false } = {}) {
        if (drain) await this.progressFlushes.get(owner.token);
        if (this.progressFlushes.has(owner.token)) return this.progressFlushes.get(owner.token);
        const task = this.retryMergeWrite(owner, () => this.flushJournal(owner)).finally(() =>
          this.progressFlushes.delete(owner.token)
        );
        this.progressFlushes.set(owner.token, task);
        return task;
      },
      async retryMergeWrite(owner, write, reconcile = () => {}) {
        for (let retries = 0; ; retries++) {
          try {
            return await write();
          } catch (error) {
            if (![error.code === 'STORE_CONFLICT', retries < 5].every(Boolean)) throw error;
            const current = await this.mergeConflictRecord(owner, error);
            reconcile(current);
          }
        }
      },
      async mergeConflictRecord(owner, error) {
        const record = await this.coordination.get(flowKey(owner.issueId));
        if (!currentMergeAttempt(record?.value, owner)) throw error;
        const claim = await this.coordination.owned(owner);
        if (claim.value.stopRequested) throw error;
        this.openJournal(owner).mergeConflict = true;
        return record.value;
      },
      async flushJournal(owner) {
        const claim = await this.coordination.owned(owner);
        const journal = this.openJournal(owner);
        if (journal.published?.sequence === journal.sequence) return journal.published;
        if (!existsSync(journal.path)) return null;
        const published = await this.publishJournal(claim, journal, readFileSync(journal.path));
        journal.published = published;
        return published;
      },
      async publishJournal(claim, { owner, sequence }, body) {
        const key = `progress/${owner.issueId}/${owner.attemptId}`;
        const saved = await this.coordination.get(key);
        const { value: previous, revision } = saved ?? { value: null, revision: null };
        const { bytes: offset = 0, chunks = [] } = previous ?? {};
        if (body.length <= offset) return previous;
        const chunk = body.subarray(offset);
        const artifact = await (
          await this.issueArtifacts(owner.issueId)
        ).put({ body: chunk, mediaType: 'application/x-ndjson' });
        const value = {
          owner,
          bytes: body.length,
          sequence,
          chunks: [...chunks, { from: offset, to: body.length, artifact }],
          updatedAt: now(),
        };
        await this.coordination.commit(
          `progress:${owner.token}:${offset}:${body.length}`,
          [
            { key, revision },
            { key: claim.key, revision: claim.revision },
          ],
          [{ key, value }]
        );
        return value;
      },
      async finishAttempt(owner, options) {
        if (options.recoveryRevision !== undefined) return finishRecoveredAttempt(this, owner, options);
        return this.retryMergeWrite(owner, () => this.finishOwnedAttempt(owner, options));
      },
      async finishOwnedAttempt(owner, { result, operationId, mergeTimingTail, route }) {
        const op = await this.coordination.operation(operationId, 'finish-attempt', {
          owner,
          result,
          mergeTimingTail,
          route,
        });
        if (op.value.status === 'confirmed') return (await this.readIssue(owner.issueId)).flow;
        await this.flushProgress(owner);
        const record = await this.coordination.get(flowKey(owner.issueId));
        const flow = cloneRecord(record.value);
        const attempt = [...flow.blocks, ...(flow.retiredBlocks || [])]
          .flatMap((block) => block.attempts)
          .find((entry) => entry.id === owner.attemptId);
        assertStoreState(Boolean(attempt), 'STORE_ATTEMPT_MISSING', 'The owned attempt record is missing.');
        Object.assign(
          attempt,
          cloneRecord(result),
          cloneRecord({
            status: result.status || 'completed',
            endedAt: now(),
            mergeTimingTail,
          })
        );
        flow.revision++;
        const writes = [{ key: record.key, value: flow }];
        const expected = [{ key: record.key, revision: record.revision }];
        await appendRouteHandoff(this, op, flow, writes, expected);
        await this.coordination.finalize(op, owner, writes, expected);
        this.journals.delete(owner.token);
        return flow;
      },
      async requestStop({ issueId, attemptId, ownerToken, operationId }) {
        const claim = await this.coordination.get('claims/' + validIdentity(issueId));
        assertStoreState(
          claim?.value.attemptId === attemptId && claim.value.token === ownerToken,
          'STORE_NOT_OWNER',
          'The requested attempt is no longer owned by that runner.'
        );
        const op = await this.coordination.operation(operationId, 'request-stop', { issueId, attemptId, ownerToken });
        const key = `commands/${issueId}/${encodeURIComponent(operationId)}`;
        const previous = await this.coordination.get(key);
        if (previous) return previous.value;
        const value = {
          id: operationId,
          issueId,
          attemptId,
          ownerToken,
          runnerId: claim.value.runnerId,
          status: 'requested',
          requestedAt: op.value.createdAt,
        };
        await this.coordination.commit(
          operationId + '/request',
          [
            { key, revision: null },
            { key: claim.key, revision: claim.revision },
          ],
          [
            { key, value },
            { key: claim.key, value: { ...claim.value, stopRequested: true } },
          ]
        );
        await this.coordination.updateOperation(op, { status: 'confirmed' }, 'recorded');
        return value;
      },
      async commands(owner) {
        const claim = await this.coordination.owned(owner);
        if (!claim.value.stopRequested && this.journals.get(owner.token)?.admittedHere) return [];
        return (await this.coordination.list('commands/' + owner.issueId + '/'))
          .map((record) => record.value)
          .filter(
            (entry) =>
              entry.ownerToken === owner.token && entry.attemptId === owner.attemptId && entry.status === 'requested'
          );
      },
      async acknowledgeStop(owner, commandId) {
        const claim = await this.coordination.owned(owner);
        const key = `commands/${owner.issueId}/${encodeURIComponent(commandId)}`;
        const command = await this.coordination.get(key);
        assertStoreState(
          command?.value.ownerToken === owner.token && command.value.attemptId === owner.attemptId,
          'STORE_NOT_OWNER',
          'This Stop request belongs to another attempt.'
        );
        if (command.value.status === 'acknowledged') return command.value;
        const value = { ...command.value, status: 'acknowledged', acknowledgedAt: now() };
        await this.coordination.commit(
          commandId + '/acknowledge',
          [
            { key, revision: command.revision },
            { key: claim.key, revision: claim.revision },
          ],
          [{ key, value }]
        );
        return value;
      },
      async assertGroupStore(report, storeId, artifactStoreId) {
        const metadata = groupReportMetadata(report);
        if (metadata.issue_group?.sequential) return [];
        const children = groupChildScopes(metadata);
        const catalogs = [];
        for (const child of children.filter((entry) => !entry.detachedAt)) {
          const catalog = await this.catalog(child.id);
          assertStoreState(
            storagePair(catalog.value) === storagePair({ storeId, artifactStoreId }),
            'STORE_GROUP_MISMATCH',
            'A master and its sub-issues must use the same Issue and Artifact stores.'
          );
          catalogs.push(catalog);
        }
        return catalogs;
      },
      async assertSameStorage(issueIds) {
        const states = await Promise.all(issueIds.map((id) => this.catalog(id)));
        assertStoreState(
          new Set(states.map((record) => JSON.stringify([record.value.storeId, record.value.artifactStoreId]))).size <=
            1,
          'STORE_GROUP_MISMATCH',
          'A master and its sub-issues must use the same Issue and Artifact stores.'
        );
        return states.length
          ? { storeId: states[0].value.storeId, artifactStoreId: states[0].value.artifactStoreId }
          : undefined;
      },
      async archiveIssue({ issueId, operationId, expectedRevision }) {
        const current = await this.readIssue(issueId);
        assertStoreState(
          current.location === 'closed' || current.location === 'archive',
          'STORE_ARCHIVE_OPEN',
          'Close this issue before archiving it.'
        );
        const op = await this.coordination.operation(operationId, 'archive-issue', { issueId, expectedRevision });
        if (op.value.status === 'confirmed') return this.readIssue(issueId);
        const owner = this.coordination.owner(op, issueId);
        await this.coordination.acquire(owner, operationId + '/claim');
        await this.issueStore(current.storeId).commit({
          issueId,
          report: current.report,
          location: 'archive',
          expectedRevision,
          operationId: operationId + '/issue',
        });
        await this.coordination.finalize(op, owner);
        return this.readIssue(issueId);
      },
      async recoverAttempt({ issueId, attemptId, runnerId, ownerToken, operationId, reason, confirmed }) {
        assertStoreState(
          confirmed === true && typeof reason === 'string' && reason.trim().length > 0,
          'STORE_RECOVERY_CONFIRMATION',
          'Confirm that the original runner is stopped or reconciled and record the recovery reason.'
        );
        if (runnerId !== undefined) validIdentity(runnerId, 'runner');
        const op = await this.coordination.operation(operationId, 'recover-attempt', {
          issueId,
          attemptId,
          ownerToken,
          reason,
          ...(runnerId !== undefined && { runnerId }),
        });
        if (op.value.status === 'confirmed') return (await this.coordination.get(flowKey(issueId))).value;
        try {
          return await this.recoverOwnedAttempt(op);
        } catch (error) {
          return this.rejectAtomicRecovery(op, error);
        }
      },
      async recoverOwnedAttempt(op) {
        const { issueId, attemptId, ownerToken, runnerId, reason } = op.value.input;
        const claim = await this.coordination.get('claims/' + validIdentity(issueId));
        assertStoreState(
          claim?.value.attemptId === attemptId &&
            claim.value.token === ownerToken &&
            (runnerId === undefined || claim.value.runnerId === runnerId),
          'STORE_NOT_OWNER',
          'The original attempt claim changed. Refresh before recovery.'
        );
        const record = await this.coordination.get(flowKey(issueId));
        const flow = cloneRecord(record.value);
        const checks = mergeRecoveryChecks(flow, claim, attemptId);
        if (!merged(flow)) {
          const attempt = [...flow.blocks, ...(flow.retiredBlocks || [])]
            .flatMap((block) => block.attempts)
            .find((entry) => entry.id === attemptId);
          assertStoreState(
            Boolean(attempt),
            'STORE_ATTEMPT_MISSING',
            'The claimed attempt record is missing. Reconcile its pending publication.'
          );
          Object.assign(attempt, { status: 'uncertain', reconciledAt: now(), reconciliation: reason });
          flow.revision++;
        }
        const writes = [{ key: record.key, value: flow }];
        await recoverLegacyMergeSlot(this.coordination, flow, claim.value, checks, writes);
        await this.coordination.finalize(op, claim.value, writes, [
          { key: record.key, revision: record.revision },
          ...checks,
        ]);
        return flow;
      },
      async rejectAtomicRecovery(op, error) {
        let current;
        try {
          current = await this.coordination.get(op.key);
        } catch {
          throw Object.assign(error, { pending: true });
        }
        this.coordination.matchOperation(current, op.value.inputHash);
        if (current.value.status === 'confirmed')
          return (await this.coordination.get(flowKey(op.value.input.issueId))).value;
        if (!['STORE_NOT_OWNER', 'STORE_CONFLICT', 'STORE_ATTEMPT_MISSING'].includes(error.code))
          throw Object.assign(error, { pending: true });
        try {
          await this.coordination.updateOperation(
            current,
            { status: 'rejected', errorCode: error.code, error: error.message, rejectedAt: now() },
            'recovery-rejected'
          );
          Object.assign(error, { rejected: true, pending: false });
        } catch {
          Object.assign(error, { pending: true });
        }
        throw error;
      },
      deleteIssue(input) {
        if (this.records.indexedRetention) return deleteIssue(this, input);
        return withRecordPayloads(() => deleteIssue(this, input));
      },
      resumeDelete(input) {
        if (this.records.indexedRetention) return resumeDelete(this, input);
        return withRecordPayloads(() => resumeDelete(this, input));
      },
      pauseProposalDelete(input) {
        return pauseProposalDelete(this, input);
      },
      async claimForOperation(op, issueId, owner) {
        const claimOwner = owner || this.coordination.owner(op, issueId);
        if (owner) await this.coordination.owned(owner);
        else await this.coordination.acquire(claimOwner, op.value.id + '/claim');
        return claimOwner;
      },
      async preflightIssueClaim(operationId, issueId, owner) {
        if (await this.coordination.get('operations/' + encodeURIComponent(operationId))) return;
        const claim = await this.coordination.get('claims/' + validIdentity(issueId));
        if (owner) {
          assertStoreState(
            sameOwner(claim?.value, owner),
            'STORE_NOT_OWNER',
            'The exact issue claim is no longer owned by this attempt.'
          );
          return;
        }
        assertStoreState(!claim, 'STORE_CLAIMED', 'Another runner or attempt owns this issue.');
      },
      async admitIssuePublication(op, issueId, owner) {
        let claimOwner;
        try {
          claimOwner = await this.claimForOperation(op, issueId, owner);
        } catch (error) {
          if (['STORE_CLAIMED', 'STORE_NOT_OWNER', 'STORE_CONFLICT'].includes(error.code))
            await this.rejectIssueAdmission(op, owner, error);
          throw error;
        }
        const current = await this.coordination.get(op.key);
        this.coordination.matchOperation(current, op.value.inputHash);
        if (current.value.claimAdmission && !current.value.publicationStarted) {
          const claim = await this.coordination.owned(claimOwner);
          await this.coordination.commit(
            op.value.id + '/publication-admitted',
            [
              { key: current.key, revision: current.revision },
              { key: claim.key, revision: claim.revision },
            ],
            [{ key: current.key, value: { ...current.value, publicationStarted: true } }]
          );
        }
        return claimOwner;
      },
      async rejectIssueAdmission(op, owner, error) {
        const current = await this.coordination.get(op.key);
        if (!current.value.claimAdmission || current.value.publicationStarted || current.value.status !== 'pending')
          return;
        const key = 'claims/' + current.value.input.issueId;
        const claim = await this.coordination.get(key);
        if (claim?.value.token === op.value.token || sameOwner(claim?.value, owner)) return;
        const code = error.code === 'STORE_CONFLICT' ? 'STORE_CLAIMED' : error.code;
        try {
          await this.coordination.commit(
            op.value.id + '/admission-rejected',
            [
              { key: current.key, revision: current.revision },
              { key, revision: claim?.revision ?? null },
            ],
            [
              {
                key: current.key,
                value: {
                  ...current.value,
                  status: 'rejected',
                  rejectedAt: now(),
                  errorCode: code,
                  error: 'The report edit was rejected before publication because its exact claim was unavailable.',
                },
              },
            ]
          );
          Object.assign(error, { code, rejected: true, pending: false });
        } catch {
          // Retain the pending operation when rejection could not be confirmed.
        }
      },
      async history(issueId) {
        const issue = await this.readIssue(issueId);
        const retained = await this.coordination.list('issue-history/' + issueId + '/');
        const prior = retained.flatMap((record) =>
          record.value.entries.map((entry) => ({
            ...entry,
            storeId: record.value.sourceStoreId,
            report: Buffer.from(entry.report, 'base64'),
          }))
        );
        const current = (await this.issueStore(issue.storeId).history(issueId)).map((entry) => ({
          ...entry,
          storeId: issue.storeId,
        }));
        const unique = new Map([...prior, ...current].map((entry) => [entry.storeId + '/' + entry.revision, entry]));
        return [...unique.values()];
      },
      async bootstrap({ issues, operationId }) {
        assertStoreState(
          (await this.coordination.list('claims/')).length === 0,
          'STORE_BUSY',
          'Reconcile active claims before importing existing issues.'
        );
        assertStoreState(
          !issues.some((issue) =>
            issue.flow?.blocks?.some((block) => block.attempts?.some((attempt) => attempt.status === 'running'))
          ),
          'STORE_BUSY',
          'Reconcile existing active attempts before importing shared history.'
        );
        const imported = [];
        for (const issue of issues)
          imported.push(await this.importIssue({ ...issue, operationId: operationId + '/' + issue.id }));
        return imported;
      },
      moveIssue(input) {
        return moveIssue(this, input);
      },
      moveProjectStore(input) {
        return moveProjectStore(this, input);
      },
      async release(owner, operationId) {
        return this.coordination.release(owner, operationId);
      },
    })
  );
}

function protectedFlow(flow) {
  const { revision, updatedAt, closing, autoClose, ...saved } = flow;
  const closureKinds = new Set(['close', 'retro', 'cleanup']);
  return { ...saved, blocks: saved.blocks.filter((block) => !closureKinds.has(block.kind)) };
}

function permitsClosure(before, after, purpose) {
  return purpose === 'closure' && preservesClosureFlow(before, after);
}

function preservesClosureFlow(before, after) {
  return (
    Boolean(before) &&
    Boolean(before.closing || after.closing) &&
    inputDigest(protectedFlow(before)) === inputDigest(protectedFlow(after))
  );
}

async function groupClaimConditions(coordination, owner) {
  if (!owner) return [];
  const { key, revision } = await coordination.owned(owner);
  return [{ key, revision }];
}
