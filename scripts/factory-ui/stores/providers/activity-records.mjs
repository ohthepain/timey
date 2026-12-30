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

function projectedActivity(record, unpack) {
  const { key, revision, value } = record;
  if (!value.ref.sha256) return null;
  const { digest, ...activity } = value.activity ?? {};
  return digest === inputDigest([key, value.ref.sha256, activity])
    ? { key, revision, value: activity }
    : loadActivity(record, unpack);
}

async function loadActivity(record, unpack) {
  const { key, revision, value } = record;
  const raw = value.encoding === 'json' ? value.value : await unpack(value);
  return { key, revision, value: key.startsWith('claims/') ? raw : flowActivity(raw) };
}

function activityRecord(record, unpack) {
  if (!record) return null;
  return record.value.encoding === 'artifact' ? projectedActivity(record, unpack) : loadActivity(record, unpack);
}

export async function activityRecords(source, keys, unpack) {
  const read = source.activityBatch ?? source.getMany;
  if (!read) return source.readSnapshot((pinned) => activityRecords(pinned, keys, unpack));
  const records = await read.call(source, keys);
  return Promise.all(records.map((record) => activityRecord(record, unpack)));
}
