function pick(source, names) {
  return Object.fromEntries(names.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

function operation(attempt) {
  const current = pick(attempt, [
    'id',
    'startedAt',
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

function currentBlock({ id, kind, attempts = [] }) {
  const latest = attempts.findLast((item) => !item.cancelledByEdit);
  return { id, kind, attempts: latest && !latest.invalidatedAt ? [operation(latest)] : [] };
}

function flowActivity(flow) {
  const compact = pick(flow, [
    'revision',
    'issueId',
    'target',
    'destination',
    'startingPoint',
    'bossBatch',
    'bossContribution',
    'reopen',
  ]);
  if (flow.merged) compact.merged = pick(flow.merged, ['pr', 'revision', 'branch', 'mergedAt', 'batch']);
  compact.blocks = flow.blocks.map(currentBlock);
  return compact;
}

export function withActivity(payload, key, flow) {
  if (![payload.encoding === 'artifact', key.startsWith('flows/')].every(Boolean)) return payload;
  try {
    const activity = flowActivity(flow);
    if (Buffer.byteLength(JSON.stringify(activity)) <= 8192) return { ...payload, activity };
  } catch {
    // Invalid legacy shapes must not prevent checkpoint publication.
  }
  return payload;
}

function projectedActivity({ key, revision, value }) {
  return value.activity ? { key, revision, value: value.activity } : null;
}

function activityRecord(record) {
  if (!record) return null;
  const { key, revision, value } = record;
  if (value.encoding === 'artifact') return projectedActivity(record);
  if (key.startsWith('claims/')) return { ...record, value: value.value };
  return { key, revision, value: flowActivity(value.value) };
}

export async function activityRecords(source, keys) {
  const read = source.activityBatch ?? source.getMany;
  if (read) return (await read.call(source, keys)).map(activityRecord);
  return source.readSnapshot((pinned) => activityRecords(pinned, keys));
}
