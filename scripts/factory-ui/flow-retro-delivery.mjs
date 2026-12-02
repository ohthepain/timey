import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { digest, requireThat } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';

export function readRetroEvidence(root, { path, sha256 }, parentPath) {
  const bytes = readFileSync(retainedEvidencePath(root, path, sha256, parentPath));
  requireThat(digest(bytes) === sha256, 'The retained evidence digest changed.');
  return bytes;
}

function savedRepairIndex(root, attemptId) {
  if (!/^[\w-]{1,200}$/.test(attemptId)) return;
  const path = join(realpathSync(root), '.issues/factory-ui/flow-evidence', attemptId, 'repair-index.json');
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path)
    return { path, sha256: digest(readFileSync(path)) };
}

export function retroRepairIndex(root, attempt) {
  const { id: attemptId, evidence = [], contribution } = attempt;
  let file;
  try {
    file = evidence.find(({ label }) => label === 'Merge repair index') ?? savedRepairIndex(root, attemptId);
    if (!file) return missingRepairIndex(attempt);
    const index = JSON.parse(readRetroEvidence(root, file));
    validateRepairIndex(index, attemptId);
    return { ...index, file, contribution };
  } catch (error) {
    return { attemptId, contribution, unavailable: error.message, file };
  }
}

function missingRepairIndex({ id: attemptId, contribution, status }) {
  if (contribution?.repaired || status === 'uncertain')
    return { attemptId, contribution, unavailable: 'No repair index was retained for this Merge attempt.' };
}

function validateRepairIndex(index, attemptId) {
  requireThat(
    index.attemptId === attemptId && Array.isArray(index.attempts),
    'The repair index does not match the saved Merge attempt.'
  );
}

function matchesContribution({ pr, head, revision, batch }, batchId, expected) {
  return [batch?.issue === batchId, pr === expected.pr, head === expected.head, revision === expected.revision].every(
    Boolean
  );
}

async function childMerge(service, batch, issueId, expected) {
  const { flow } = await service.projectStores.readIssue(issueId);
  return [...flow.blocks, ...(flow.retiredBlocks ?? [])]
    .filter(({ kind }) => kind === 'merge')
    .flatMap(({ attempts }) => attempts)
    .findLast(
      ({ status, result }) => status === 'completed' && result && matchesContribution(result, batch.issue, expected)
    );
}

async function contributionEvidenceGap(service, issueId) {
  try {
    await hydrateProjectEvidence(service, issueId);
  } catch (error) {
    return error.message;
  }
}

async function contributionAttempt(service, batch, issueId, expected) {
  const contribution = { issueId, ...expected, repaired: batch.repairs?.includes(issueId) };
  try {
    const attempt = await childMerge(service, batch, issueId, expected);
    if (!attempt)
      return { contribution, unavailable: 'No completed child Merge matches the batch contribution receipt.' };
    const evidenceUnavailable = await contributionEvidenceGap(service, issueId);
    return { ...attempt, kind: 'merge', contribution, evidenceUnavailable };
  } catch (error) {
    return { contribution, unavailable: error.message };
  }
}

export async function retroBatchContributions(service, issueId, flow) {
  if (!flow.bossBatch) return [];
  try {
    const batch = await savedBossBatch(service, issueId, flow);
    return await Promise.all(
      Object.entries(batch.included).map(([id, expected]) => contributionAttempt(service, batch, id, expected))
    );
  } catch (error) {
    return [{ unavailable: error.message }];
  }
}

async function savedBossBatch(service, issueId, flow) {
  const config = bossDeliveryConfig(service.root);
  requireThat(config, 'The Boss delivery configuration is unavailable.');
  const boss = new BossDelivery(service.projectStores.coordination, config.repository, deliveryTarget(flow).branch);
  const batch = await boss.batch(issueId);
  requireThat(batch?.id === flow.bossBatch, 'The saved Boss batch receipt is unavailable.');
  return batch;
}

export function closeDeliveryReference(report, attempts) {
  const accepted = report.accepted_result?.evidence?.find(
    ({ source }) => source && basename(source) === 'merged-delivery.json'
  );
  return (
    accepted ??
    attempts
      .filter(({ kind }) => kind === 'close')
      .flatMap(({ evidence = [] }) => evidence)
      .findLast(({ path }) => path && basename(path) === 'merged-delivery.json')
  );
}
