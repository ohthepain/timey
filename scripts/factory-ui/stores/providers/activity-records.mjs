import { flowPullRequestNumber } from '../../flow-block-data.mjs';
import { flowHumanInput } from '../../flow-human-input.mjs';
import { mergedDelivery } from '../../merged-issue.mjs';
import { inputDigest } from '../coordination.mjs';

function pick(source, names) {
  return Object.fromEntries(names.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

function operation(attempt) {
  const current = pick(attempt, [
    'id',
    'startedAt',
    'endedAt',
    'reopenId',
    'status',
    'terminalStatus',
    'phase',
    'inputRequestedAt',
    'pauseRequestedAt',
    'retryingBlocker',
    'stackedChildOf',
  ]);
  if (attempt.sequentialChild) current.sequentialChild = { id: attempt.sequentialChild.id };
  if (attempt.factoryBlocker) current.factoryBlocker = pick(attempt.factoryBlocker, ['reason']);
  if (attempt.result)
    current.result = pick(attempt.result, ['humanInput', 'pr', 'revision', 'branch', 'mergedAt', 'batch']);
  return current;
}

function currentBlock(block) {
  const { attempts = [] } = block;
  const latest = attempts.findLast((item) => !item.cancelledByEdit);
  return {
    ...pick(block, ['id', 'kind', 'definition']),
    attempts: latest && !latest.invalidatedAt ? [operation(latest)] : [],
  };
}

export function publicationFacts(flow) {
  return {
    hasPullRequest: Boolean(flowPullRequestNumber(flow, flow.workspace)),
    waitingReview: flowHumanInput(flow)?.kind === 'pr-review',
  };
}

function flowActivity(flow) {
  const compact = pick(flow, [
    'revision',
    'issueId',
    'target',
    'destination',
    'startingPoint',
    'resolvedBranch',
    'sourceUnavailable',
    'discarded',
    'bossBatch',
    'bossContribution',
    'reopen',
  ]);
  compact.publication = publicationFacts(flow);
  const merged = mergedDelivery(flow);
  if (merged) compact.merged = pick(merged, ['pr', 'revision', 'branch', 'mergedAt', 'batch']);
  compact.blocks = flow.blocks.map(currentBlock);
  return compact;
}

export function withActivity(payload, key, flow) {
  if (![payload.encoding === 'artifact', key.startsWith('flows/')].every(Boolean)) return payload;
  try {
    const activity = flowActivity(flow);
    activity.digest = inputDigest([key, payload.ref.sha256, activity]);
    if (Buffer.byteLength(JSON.stringify(activity)) <= 8192) return { ...payload, activity };
  } catch {
    // Invalid legacy shapes must not prevent checkpoint publication.
  }
  return payload;
}

function projectedActivity(record, context) {
  const { key, revision, value } = record;
  if (!value.ref.sha256) return null;
  const { digest, ...activity } = value.activity ?? {};
  return digest === inputDigest([key, value.ref.sha256, activity])
    ? { key, revision, value: activity }
    : legacyProjection(record, context);
}

async function legacyProjection(record, { unpack, legacyActivity }) {
  const { key, revision, value } = record;
  const sha256 = value.ref.sha256;
  const cached = legacyActivity.get(key);
  if (cached?.sha256 === sha256) return { key, revision, value: JSON.parse(cached.json) };
  const result = await loadActivity(record, unpack);
  rememberActivity(legacyActivity, key, sha256, result.value);
  return result;
}

function rememberActivity(legacyActivity, key, sha256, activity) {
  const json = JSON.stringify(activity);
  if (Buffer.byteLength(json) <= 8192) {
    legacyActivity.set(key, { sha256, json });
    if (legacyActivity.size > 256) legacyActivity.delete(legacyActivity.keys().next().value);
  }
}

async function loadActivity(record, unpack) {
  const { key, revision, value } = record;
  const raw = value.encoding === 'json' ? value.value : await unpack(value);
  return { key, revision, value: key.startsWith('claims/') ? raw : flowActivity(raw) };
}

function activityRecord(record, context) {
  if (!record) return null;
  return record.value.encoding === 'artifact'
    ? projectedActivity(record, context)
    : loadActivity(record, context.unpack);
}

export async function activityRecords(source, keys, context) {
  const read = source.activityBatch ?? source.getMany;
  if (!read) return source.readSnapshot((pinned) => activityRecords(pinned, keys, context));
  const records = await read.call(source, keys);
  const results = [];
  const batchSize = 4;
  for (let i = 0; i < records.length; i += batchSize) {
    const batch = records.slice(i, i + batchSize);
    results.push(...(await Promise.all(batch.map((record) => activityRecord(record, context)))));
  }
  return results;
}
