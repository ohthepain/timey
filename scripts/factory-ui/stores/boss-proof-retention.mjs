import { mergedDelivery } from '../merged-issue.mjs';
import { assertStoreState } from './coordination.mjs';
import { evidenceLocators } from './evidence.mjs';

function sealedContribution(flow, id) {
  const delivered = mergedDelivery(flow)?.bossContributions;
  const rows = delivered?.length ? delivered : flow.bossContributions;
  const row = rows?.find((entry) => entry.id === id);
  assertStoreState(
    row,
    'STORE_BOSS_PROOF_REQUIRED',
    'Restore the sealed Boss contribution ' + id + ' before deleting its evidence.'
  );
  return row;
}

function sharedFiles(root, row, source, destination) {
  const needed = new Set(evidenceLocators(row, root).map(key));
  for (const file of destination.files) needed.delete(key(file));
  return source.files
    .filter((file) => needed.has(key(file)))
    .map(({ path, sha256, bytes, ref, chunks }) => ({ path, sha256, bytes, ...(chunks ? { chunks } : { ref }) }));
}

function key({ path, sha256 }) {
  return JSON.stringify([path, sha256]);
}

export async function retainBatchProof(project, id, batchId, expected, writes) {
  const [catalog, flow, source, batch] = await project.coordination.getMany([
    'catalog/' + batchId,
    'flows/' + batchId,
    'evidence/' + id,
    'evidence/' + batchId,
  ]);
  if (catalog?.value.state === 'deleted') return;
  requireBatch(catalog, flow, id, batchId);
  const row = sealedContribution(flow.value, id);
  for (const { key, revision } of [catalog, flow]) expected.push({ key, revision });
  if (source) attachEvidence({ root: project.root, row, source, batch, batchId }, expected, writes);
}

function requireBatch(catalog, flow, id, batchId) {
  assertStoreState(
    catalog?.value.state === 'active' && flow?.value.bossBatch,
    'STORE_BOSS_PROOF_REQUIRED',
    'Restore the Boss batch ' + batchId + ' before deleting contribution ' + id + '.'
  );
}

function attachEvidence({ root, row, source, batch, batchId }, expected, writes) {
  const value = batch ? batch.value : { version: 1, originId: batchId, root, files: [], gaps: [] };
  const files = sharedFiles(root, row, source.value, value);
  if (!files.length) return;
  const key = 'evidence/' + batchId;
  expected.push({ key, revision: batch ? batch.revision : null }, { key: source.key, revision: source.revision });
  writes.push({ key, value: { ...value, files: [...value.files, ...files] } });
}
