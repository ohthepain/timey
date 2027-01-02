import { withPostgresAttempt } from './stores/postgres-context.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson, writeJson } from './common.mjs';

const capture = new AsyncLocalStorage();
const categories = new Set(['connection-timeout', 'pool-timeout', 'connection-lost', 'unknown']);
const safeId = (value) => typeof value === 'string' && /^[\w:/%-]{1,250}$/.test(value);
const sample = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

function failurePath(root, attemptId) {
  return join(root, '.issues/factory-ui/flow-evidence', attemptId, 'merge-store-failures.json');
}

function readFailures(path) {
  try {
    return readJson(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, dropped: 0, failures: [] };
    throw error;
  }
}

function persistFailure({ root, attemptId }, record) {
  const path = failurePath(root, attemptId);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const data = readFailures(path);
    data.failures.push({ attemptId, ...record });
    if (data.failures.length > 64) {
      data.failures.splice(32, 1);
      data.dropped++;
    }
    writeJson(path, data);
  } catch {
    console.warn('Could not retain the Merge PostgreSQL failure record.');
  }
}

function failureObservation(context, category, counters) {
  const { phase, role, operationId, receiptId, startedAt } = context;
  const { elapsedMs, totalCount, idleCount, waitingCount, databaseOperation, waitMs } = counters;
  return {
    startedAt,
    observedAt: new Date().toISOString(),
    role,
    operation: phase,
    ...(databaseOperation && { databaseOperation, waitMs: sample(waitMs) }),
    operationId: safeId(operationId) ? operationId : null,
    receiptId: safeId(receiptId) ? receiptId : null,
    category,
    elapsedMs: sample(elapsedMs),
    totalCount: sample(totalCount),
    idleCount: sample(idleCount),
    waitingCount: sample(waitingCount),
  };
}

function postgresCategory(error) {
  const category = error?.postgresReason;
  if (categories.has(category)) return category;
}

export function recordMergePostgresFailure(error, counters = {}) {
  const context = capture.getStore();
  const category = postgresCategory(error);
  if (!context || !category || context.observed.has(error)) return;
  context.observed.add(error);
  persistFailure(context, failureObservation(context, category, counters));
}

export function observeMergeStore(root, attemptId, phase, run, identity = {}) {
  if (typeof attemptId !== 'string' || !/^[\w-]{1,200}$/.test(attemptId)) return run();
  return capture.run(
    {
      root,
      attemptId,
      phase,
      role: 'coordination',
      operationId: randomUUID(),
      startedAt: new Date().toISOString(),
      observed: new WeakSet(),
      ...identity,
    },
    async () => {
      try {
        return await withPostgresAttempt(attemptId, 'merge', phase, run);
      } catch (error) {
        recordMergePostgresFailure(error);
        throw error;
      }
    }
  );
}

export function mergeStoreContext(fields, run) {
  const context = capture.getStore();
  if (!context) return run();
  const observe = fields.phase ? () => withPostgresAttempt(context.attemptId, 'merge', fields.phase, run) : run;
  return capture.run({ ...context, ...fields }, observe);
}

async function matchCommit(coordination, operationId) {
  if (!operationId) return;
  if (await coordination.records.retainedReceipt(operationId)) return { status: 'matched', operationId };
}

async function matchSlotRequest(coordination, { receiptId, attemptId }) {
  if (!receiptId) return;
  const receipt = await coordination.get(receiptId);
  if (receipt?.value.request?.attempt === attemptId) return { status: 'matched', receiptId };
}

async function matchReceipt(coordination, record) {
  try {
    return (
      (await matchCommit(coordination, record.operationId)) ??
      (await matchSlotRequest(coordination, record)) ?? { status: 'unmatched' }
    );
  } catch {
    return { status: 'unavailable' };
  }
}

export async function mergeStoreFailures(root, coordination, attemptId, operationId) {
  if (typeof attemptId !== 'string' || !/^[\w-]{1,200}$/.test(attemptId)) throw Error('Choose a Merge attempt ID.');
  const saved = readFailures(failurePath(root, attemptId));
  const matching = saved.failures.filter((record) => record?.attemptId === attemptId);
  const excluded = saved.failures.length - matching.length;
  const records = matching.filter(
    (record) => !operationId || [record.operationId, record.receiptId].includes(operationId)
  );
  return {
    ...saved,
    ...(excluded && { excluded }),
    failures: await Promise.all(
      records.map(async (record) => ({
        ...record,
        coordination: await matchReceipt(coordination, record),
      }))
    ),
  };
}
