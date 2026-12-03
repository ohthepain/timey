import { mergedDelivery } from '../merged-issue.mjs';
import { queueReleasedIssueAssets } from './asset-cleanup.mjs';
import { collectAssetReferences } from './asset-references.mjs';
import { artifactLocationKey, assertStoreState, inputDigest, sameOwner, validIdentity } from './coordination.mjs';
import { evidenceLocators } from './evidence.mjs';
import { references } from './providers/records.mjs';

const attemptsByOperation = new Map([
  ['begin-attempt', (input) => [input.issueId, input.attempt?.id]],
  ['finish-attempt', (input) => [input.owner?.issueId, input.owner?.attemptId]],
  ['recover-attempt', (input) => [input.issueId, input.attemptId]],
  ['request-stop', (input) => [input.issueId, input.attemptId]],
]);
const revision = (record) => ({ key: record.key, revision: record.revision });
const receiptDescriptor = ({ id, identity, inputDigest }) => ({ id, identity, inputDigest });
const receiptBatch = 48;

function blocks(flow) {
  return [...flow.blocks, ...(flow.retiredBlocks || [])];
}

function attempts(flow) {
  return blocks(flow).flatMap((block) => block.attempts);
}

function runAttempts(flow) {
  return attempts(flow).filter(({ reopenId }) => reopenId === flow.reopen?.id);
}

export function discardableWork(flow) {
  return blocks(flow).some(
    (block) => block.kind !== 'request' && block.attempts.some(({ reopenId }) => reopenId === flow.reopen?.id)
  );
}

export const discardWorkId = (issueId, flowRevision) => 'discard-work:' + issueId + ':' + flowRevision;

function clearRunAttempts(block, runId) {
  const remaining = block.attempts.filter(({ reopenId }) => reopenId !== runId);
  if (remaining.length === block.attempts.length) return;
  block.attempts = remaining;
  delete block.modelHandoff;
}

export function resetDiscardedWork(flow, id) {
  const next = structuredClone(flow);
  const runId = flow.reopen?.id;
  for (const block of blocks(next)) clearRunAttempts(block, runId);
  for (const key of [
    'workspace',
    'workspaceRunnerId',
    'bossContribution',
    'sourceCheckpoint',
    'sourceUnavailable',
    'sourceUnavailableRunnerId',
    'destination',
    'executionSettings',
    'resolvedBranch',
    'closing',
    'autoClose',
    'blockingErrors',
  ])
    delete next[key];
  next.target = { ...next.target, base: null };
  next.discardedWork = { id: inputDigest(id).slice(0, 12) };
  return next;
}

function flowContainsAttempts(flow, attemptIds) {
  return Boolean(flow && attempts(flow).some(({ id }) => attemptIds.has(id)));
}

function operationContainsAttempts(kind, input, issueId, attemptIds) {
  const [issue, attempt] = attemptsByOperation.get(kind)?.(input) || [];
  return issue === issueId && attemptIds.has(attempt);
}

function operationRecord({ kind, input }, issueId, attemptIds) {
  if (kind === 'save-flow') return input.issueId === issueId && flowContainsAttempts(input.flow, attemptIds);
  return operationContainsAttempts(kind, input, issueId, attemptIds);
}

function attemptKey({ owner, attemptId }, keySuffix) {
  return owner?.attemptId ?? attemptId ?? keySuffix;
}

function ownsRunRecord(record, issueId, attemptIds) {
  const [prefix, id, attemptId] = record.key.split('/');
  if (prefix === 'operations') return operationRecord(record.value, issueId, attemptIds);
  return (
    id === issueId &&
    ['progress', 'commands', 'claims'].includes(prefix) &&
    attemptIds.has(attemptKey(record.value, attemptId))
  );
}

function evidenceUse(locators, file) {
  return locators.some(({ path, sha256 = file.sha256 }) => path === file.path && sha256 === file.sha256);
}

function trackedEvidenceUse(file, ids) {
  return !file.unowned && file.attemptIds.every((id) => ids.has(id));
}

function selectEvidence(manifest, flow, selected) {
  const owned = evidenceLocators(selected, manifest.root);
  const retained = evidenceLocators(
    attempts(flow).filter((attempt) => !selected.includes(attempt)),
    manifest.root
  );
  const ids = new Set(selected.map(({ id }) => id));
  const legacyUse = (file) => evidenceUse(owned, file) && !evidenceUse(retained, file);
  return (file) => (file.attemptIds?.length ? trackedEvidenceUse(file, ids) : legacyUse(file));
}

function requireDiscardableFlow(flow, expectedRevision) {
  assertStoreState(
    flow?.value.revision === expectedRevision,
    'STORE_CONFLICT',
    'The saved issue changed. Refresh before discarding work.'
  );
  assertStoreState(
    discardableWork(flow.value) && !flow.value.closing && !mergedDelivery(flow.value),
    'STORE_INVALID_OPERATION',
    'Choose paused, unmerged work to discard.'
  );
}

async function openDiscard(project, issueId, expectedRevision, id) {
  const { coordination } = project;
  const key = 'operations/' + encodeURIComponent(id);
  const saved = await coordination.get(key);
  if (saved) return saved;
  const flow = await coordination.get('flows/' + issueId);
  const catalog = await project.catalog(issueId);
  requireDiscardableFlow(flow, expectedRevision);
  const input = { issueId, expectedRevision };
  const value = {
    id,
    kind: 'discard-work',
    input,
    inputHash: inputDigest({ kind: 'discard-work', input }),
    status: 'pending',
    createdAt: coordination.now(),
    token: inputDigest([id, flow.revision]),
    runnerId: project.runnerId,
  };
  const claimKey = 'claims/' + issueId;
  await coordination.commit(
    id + '/open',
    [revision(flow), revision(catalog), { key, revision: null }, { key: claimKey, revision: null }],
    [
      { key, value },
      { key: claimKey, value: coordination.owner({ value }, issueId) },
    ]
  );
  return coordination.get(key);
}

function receiptOwnsEvidence(record, evidence, removesFile) {
  return record.key === evidence?.key && record.value?.files?.some(removesFile);
}

function selection(flow, evidence, snapshot, issueId) {
  const selected = runAttempts(flow.value);
  const ids = new Set(selected.map(({ id }) => id));
  const pending = new Set(snapshot.records.filter(({ value }) => value?.status === 'pending').map(({ key }) => key));
  const own = (record) => !pending.has(record.key) && ownsRunRecord(record, issueId, ids);
  const removesFile = evidence?.value.files?.length
    ? selectEvidence(evidence.value, flow.value, selected)
    : () => false;
  const replaces = (record) =>
    record.key === flow.key
      ? flowContainsAttempts(record.value, ids)
      : receiptOwnsEvidence(record, evidence, removesFile);
  const records = snapshot.records.filter(own);
  const receipts = snapshot.receipts.filter(
    ({ records }) => records.length && records.every((record) => own(record) || replaces(record))
  );
  const overwritten = snapshot.records.filter(
    (record) => record.key === flow.key || (record.key === evidence?.key && replaces(record))
  );
  return {
    records: records.map(revision),
    receipts: receipts.map(receiptDescriptor),
    evidence: overwritten.some(({ key }) => key === evidence?.key) ? revision(evidence) : null,
    candidates: [
      ...new Map(
        [...overwritten, ...records, ...receipts]
          .flatMap(({ refs }) => refs)
          .map((ref) => {
            const address = [ref.sha256, ref.bytes, ref.storeId, ref.purpose || null];
            return [JSON.stringify(address), address];
          })
      ).values(),
    ],
  };
}

async function planDiscard(project, operation, flow, evidence) {
  if (operation.value.plan) return operation;
  const { issueId } = operation.value.input;
  const snapshot = await project.records.retainedPayloads({ excludeArtifactInventory: true });
  return project.coordination.updateOperation(
    operation,
    { plan: selection(flow, evidence, snapshot, issueId) },
    'plan'
  );
}

async function retireRunRecords(project, operation) {
  const {
    id,
    input: { issueId },
    plan,
  } = operation.value;
  for (let offset = 0; offset < plan.records.length; offset += receiptBatch) {
    await project.records.removeRecords({
      operationId: id + '/remove/' + offset,
      expected: plan.records.slice(offset, offset + receiptBatch),
    });
  }
  for (let offset = 0; offset < plan.receipts.length; offset += receiptBatch) {
    await project.records.retireReceipts({
      operationId: id + '/retire/' + offset,
      issueId,
      deletionId: id,
      receipts: plan.receipts.slice(offset, offset + receiptBatch),
    });
  }
}

async function discardPlanReceipt(project, operation) {
  let intermediate;
  await project.records.retainedPayloads({
    referencesOnly: true,
    excludeArtifactInventory: true,
    onReceipt(receipt) {
      const [record] = receipt.records;
      if (record?.key === operation.key && record.revision === operation.revision) intermediate = receipt;
    },
  });
  return intermediate;
}

function operationPayloads(receipt) {
  if (!receipt) return [];
  return [receipt.payloadRef, ...receipt.records.map(({ payloadRef }) => payloadRef)]
    .filter(Boolean)
    .map(({ sha256, bytes, storeId, purpose }) => [sha256, bytes, storeId, purpose]);
}

async function retainedHashes(project, candidates, scope, writes) {
  const records = new Set(scope.records.map(({ key }) => key));
  const receipts = new Set(scope.receipts.map(({ id }) => id));
  const owners = await collectAssetReferences(
    project,
    candidates.map(([sha256, bytes]) => ({ value: { sha256, bytes } }))
  );
  assertStoreState(owners, 'STORE_RETENTION_UNKNOWN', 'Restore access to retained evidence before discarding work.');
  const retained = new Set(references(writes).map(({ sha256 }) => sha256));
  for (const { owner, object } of owners.values())
    if (!retiredReference(records, receipts, owner)) retained.add(object.sha256);
  return retained;
}

function retiredReference(records, receipts, [kind, id]) {
  return kind === 'record' ? records.has(id) : kind.startsWith('receipt') && receipts.has(id);
}

async function removal(project, [sha256, bytes, storeId, purpose]) {
  const ref = { sha256, bytes, ...(purpose && { purpose }) };
  const alias = await project.coordination.get(artifactLocationKey(ref));
  const stores = [...new Set([storeId, alias?.value.ref.storeId])]
    .map((id) => project.artifactStores.get(id))
    .filter((store) => store?.kind === 's3');
  return { ref, stores };
}

function discardScope(operation, intermediate, writes) {
  const { plan } = operation.value;
  return {
    records: [...plan.records, operation, ...writes],
    receipts: [...plan.receipts, ...(intermediate ? [intermediate] : [])],
  };
}

async function stageReleasedArtifacts(project, operation, intermediate, writes) {
  const registry = project.assetUploadRegistry?.();
  if (!registry) return 0;
  const scope = discardScope(operation, intermediate, writes);
  const candidates = [...operation.value.plan.candidates, ...operationPayloads(intermediate)];
  const retained = await retainedHashes(project, candidates, scope, writes);
  const removals = await Promise.all(candidates.map((candidate) => removal(project, candidate)));
  return queueDiscardRemovals(registry, operation, removals, { scope, retained, writes });
}

async function queueDiscardRemovals(registry, operation, removals, { scope, retained, writes }) {
  const stillOwned = new Set(references(writes).map(({ sha256 }) => sha256));
  const { id: operationId, plan } = operation.value;
  let queued = 0;
  for (const [survivesInFlow, items] of Map.groupBy(removals, ({ ref }) => stillOwned.has(ref.sha256))) {
    const selected = survivesInFlow ? { ...scope, records: [...plan.records, operation] } : scope;
    queued += await queueReleasedIssueAssets(registry, { operationId, scopes: [selected], retained }, items);
  }
  return queued;
}

async function retireDiscardPlan(project, operation, intermediate) {
  if (!intermediate) return;
  const {
    id,
    input: { issueId },
  } = operation.value;
  await project.records.retireReceipts({
    operationId: id + '/retire-plan',
    issueId,
    deletionId: id,
    receipts: [receiptDescriptor(intermediate)],
  });
}

async function discardClaim(project, operation) {
  const { issueId } = operation.value.input;
  const owner = project.coordination.owner(operation, issueId);
  const claim = await project.coordination.get('claims/' + issueId);
  assertStoreState(
    sameOwner(claim?.value, owner) && owner.runnerId === project.runnerId,
    'STORE_NOT_OWNER',
    'Resume Discard work on the runner that owns this issue.'
  );
  return claim;
}

function replacements(flow, evidence, operation, now) {
  const {
    id,
    plan,
    input: { expectedRevision },
  } = operation.value;
  const next = { ...resetDiscardedWork(flow.value, id), revision: expectedRevision + 1, updatedAt: now };
  const writes = [{ key: flow.key, value: next }];
  const expected = [revision(flow)];
  if (plan.evidence) {
    const remove = selectEvidence(evidence.value, flow.value, runAttempts(flow.value));
    expected.push(plan.evidence);
    writes.push({
      key: evidence.key,
      value: { ...evidence.value, files: evidence.value.files.filter((file) => !remove(file)) },
    });
  }
  return { writes, expected };
}

async function confirmDiscard(project, operation, claim, flow, evidence) {
  const { plan: _plan, ...final } = operation.value;
  const { coordination } = project;
  const { writes, expected } = replacements(flow, evidence, operation, coordination.now());
  await retireRunRecords(project, operation);
  const intermediate = await discardPlanReceipt(project, operation);
  // The claim keeps the old Flow visible until reference release and queue registration succeed.
  const queued = await stageReleasedArtifacts(project, operation, intermediate, writes);
  await retireDiscardPlan(project, operation, intermediate);
  const result = { id: final.id, discarded: true, queued };
  await coordination.commit(
    final.id + '/confirm',
    [...expected, revision(claim), revision(operation)],
    [
      ...writes,
      { key: claim.key, value: null },
      { key: operation.key, value: { ...final, status: 'confirmed', confirmedAt: coordination.now(), result } },
    ]
  );
  return result;
}

export async function discardStoredWork(project, { issueId, expectedRevision }) {
  validIdentity(issueId);
  const { coordination } = project;
  const id = discardWorkId(issueId, expectedRevision);
  const operation = await openDiscard(project, issueId, expectedRevision, id);
  if (operation.value.status === 'confirmed') return operation.value.result;
  const claim = await discardClaim(project, operation);
  const flow = await coordination.get('flows/' + issueId);
  const evidence = await coordination.get('evidence/' + issueId);
  const planned = await planDiscard(project, operation, flow, evidence);
  return confirmDiscard(project, planned, claim, flow, evidence);
}
