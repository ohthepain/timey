import { z } from 'zod';
import { assertStoreState, storeFailure } from './coordination.mjs';

const referenceSchema = z
  .object({
    storeId: z.string(),
    key: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
  })
  .passthrough();
const owns = (key, ids) =>
  ids.some(
    (id) =>
      ['flows/', 'evidence/', 'classic/'].some((prefix) => key === prefix + id) ||
      ['progress/', 'commands/', 'issue-history/'].some((prefix) => key.startsWith(prefix + id + '/'))
  );

function destination(project, id) {
  const active = project.artifacts.physical ?? project.artifacts;
  const target = project.artifactStores.get(id) || (active.id === id && active);
  assertStoreState(target, 'STORE_UNCONFIGURED', 'Configure the destination Artifact store before moving issues.');
  return target;
}
const jsonWhitespace = Buffer.from(' \t\r\n');
const jsonContainers = Buffer.from('{[');

function nestedSnapshot(body) {
  const first = body.find((byte) => !jsonWhitespace.includes(byte));
  if (first === undefined || !jsonContainers.includes(first)) return null;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

async function copyAndVerify(source, mapped, target, ref) {
  const body = await source.get(mapped);
  const saved = await target
    .put({ body, mediaType: ref.mediaType, purpose: ref.purpose, verify: true })
    .catch((error) => {
      if (error.code !== 'ARTIFACT_MISSING') throw error;
      throw storeFailure('STORE_MIGRATION_VERIFY', 'The copied issue artifact could not be found during verification.');
    });
  assertStoreState(
    saved.sha256 === ref.sha256 && saved.bytes === ref.bytes,
    'STORE_MIGRATION_VERIFY',
    'The copied issue artifact could not be verified.'
  );
  return { saved, snapshot: nestedSnapshot(body) };
}

function ownedReference(target, ref, saved) {
  const { purpose: _savedPurpose, ...owned } = saved;
  if (target.kind === 's3' && ref.purpose === 'coordination') owned.purpose = ref.purpose;
  return owned;
}

async function finishVisits(visits) {
  const results = await Promise.allSettled(visits);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function artifactCollector(project, target, ids) {
  const readers = new Map(await Promise.all(ids.map(async (id) => [id, await project.issueArtifacts(id)])));
  const copies = new Map();
  const ownedCopies = new Map(ids.map((id) => [id, new Map()]));
  const visited = new Set();
  async function verifiedCopy(source, mapped, ref) {
    const targetRef = { ...mapped, storeId: target.id, purpose: ref.purpose };
    const identity = JSON.stringify([
      await source.objectIdentity(mapped),
      await target.objectIdentity(targetRef),
      mapped.bytes,
    ]);
    if (!copies.has(identity)) copies.set(identity, copyAndVerify(source, mapped, target, ref));
    return copies.get(identity);
  }
  async function copy(ref, issueId) {
    const ownerKey = JSON.stringify([issueId, ref.storeId, ref.key, ref.sha256, ref.bytes, ref.purpose, ref.mediaType]);
    if (visited.has(ownerKey)) return;
    visited.add(ownerKey);
    const { saved, snapshot } = await readers
      .get(issueId)
      .get(ref, (source, mapped) => verifiedCopy(source, mapped, ref));
    const owned = ownedReference(target, ref, saved);
    ownedCopies.get(issueId).set(JSON.stringify([owned.sha256, owned.purpose]), owned);
    if (ref.mediaType === 'application/json') await visit(snapshot, issueId);
  }
  async function visit(value, issueId) {
    if (value === null || typeof value !== 'object') return;
    if (referenceSchema.safeParse(value).success) return copy(value, issueId);
    await finishVisits(Object.values(value).map((entry) => visit(entry, issueId)));
  }
  return {
    async retain(record) {
      const id = ids.find((candidate) => owns(record.key, [candidate]));
      await visit(record.value, id);
    },
    sources: (sources) =>
      sources.map((source) => ({ ...source, artifactCopies: [...ownedCopies.get(source.id).values()] })),
  };
}
async function ownedRecords(project, ids) {
  const current = await project.records.list('');
  const retained = await project.records.retainedPayloads({ excludeArtifactInventory: true });
  return [...current, ...retained.receipts.flatMap((receipt) => receipt.records)].filter((record) =>
    owns(record.key, ids)
  );
}
async function verifyRetainedCopies(target, sources) {
  const verified = new Set();
  for (const ref of sources.flatMap(({ artifactCopies = [] }) => artifactCopies)) {
    const identity = JSON.stringify([await target.objectIdentity(ref), ref.bytes]);
    if (verified.has(identity)) continue;
    await target.get(ref);
    verified.add(identity);
  }
}

export async function prepareIssueArtifactMove(project, operation) {
  const { artifactStoreId, ids } = operation.value.input;
  const target = destination(project, artifactStoreId);
  if (operation.value.sources.every((source) => source.artifactStoreId === artifactStoreId)) return operation;
  if (operation.value.artifactsVerified) {
    await verifyRetainedCopies(target, operation.value.sources);
    return operation;
  }
  const collector = await artifactCollector(project, target, ids);
  for (const record of await ownedRecords(project, ids)) await collector.retain(record);
  return project.coordination.updateOperation(
    operation,
    {
      artifactsVerified: true,
      sources: collector.sources(operation.value.sources),
    },
    'artifact-copies'
  );
}
