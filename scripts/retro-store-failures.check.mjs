import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digest } from './factory-ui/common.mjs';
import { observeMergeStore, recordMergePostgresFailure } from './factory-ui/merge-store-failures.mjs';
import { deliveryRetro, retroFile } from './flow-retro-fixture.mjs';

function exported({ path, sha256 }) {
  const bytes = readFileSync(path, 'utf8');
  assert.equal(digest(bytes), sha256);
  return JSON.parse(bytes);
}

async function timeout(root, { attemptId, operation, operationId, receiptId, category, ...counters }) {
  const error = Object.assign(Error('database timeout'), { postgresReason: category });
  await assert.rejects(
    observeMergeStore(
      root,
      attemptId,
      operation,
      async () => {
        recordMergePostgresFailure(error, counters);
        throw error;
      },
      { operationId, receiptId }
    ),
    error
  );
}

test('Retro pairs a recovered checkpoint and a blocking timeout with their Merge timing and receipts', async (t) => {
  const attemptId = 'blocked-merge';
  const checkpoint = {
    attemptId,
    operation: 'coordination-checkpoint',
    operationId: 'progress-1',
    category: 'connection-timeout',
    databaseOperation: 'Save checkpoint',
    elapsedMs: 5012,
    waitMs: 5000,
    totalCount: 3,
    idleCount: 1,
    waitingCount: 0,
  };
  const blocking = {
    attemptId,
    operation: 'boss-slot-wait',
    operationId: 'request-2',
    receiptId: 'slot/2',
    category: 'pool-timeout',
    databaseOperation: 'Request Merge slot',
    elapsedMs: 5025,
    waitMs: 5010,
    totalCount: 10,
    idleCount: 0,
    waitingCount: 4,
  };
  const intervals = [
    { id: 'first', phase: 'store-error', storeError: { phase: checkpoint.operation, code: 'STORE_UNAVAILABLE' } },
    { phase: 'store-recovered', recoveredStage: checkpoint.operation, sourceEventId: 'first' },
    {
      phase: 'boss-slot-request',
      status: 'failed',
      storeError: { phase: 'boss-slot-request', code: 'STORE_UNAVAILABLE' },
    },
  ];
  const sections = await deliveryRetro(t, [], async ({ root, flow }) => {
    await timeout(root, checkpoint);
    await timeout(root, { ...checkpoint, attemptId: 'unrelated', operationId: 'other' });
    await timeout(root, blocking);
    const timing = retroFile(join(root, '.issues/evidence/timing.json'), { attemptId, intervals });
    flow.blocks.push({
      kind: 'merge',
      attempts: [{ id: attemptId, status: 'blocked', evidence: [{ ...timing, key: 'mergeTiming' }] }],
    });
    return {
      projectStores: {
        coordination: {
          records: { retainedReceipt: async (id) => (id === 'progress-1' ? { id } : null) },
          get: async (key) => (key === 'slot/2' ? { value: { request: { attempt: attemptId } } } : null),
        },
      },
    };
  });
  const rows = sections('mergeTimings');
  assert.deepEqual(
    rows.map((row) => row.attemptId),
    [attemptId]
  );
  const timing = exported(rows[0].timing);
  assert.deepEqual(timing, { attemptId, intervals });
  const diagnostics = exported(rows[0].storeFailures);
  assert.deepEqual(
    diagnostics.failures.map(({ startedAt, observedAt, ...record }) => record),
    [
      {
        ...checkpoint,
        role: 'coordination',
        receiptId: null,
        coordination: { status: 'matched', operationId: 'progress-1' },
      },
      { ...blocking, role: 'coordination', coordination: { status: 'matched', receiptId: 'slot/2' } },
    ]
  );
  t.diagnostic(JSON.stringify({ timing, diagnostics }));
});

test('Retro discloses absent, unreadable and wrong-attempt PostgreSQL diagnostics', async (t) => {
  const attempts = ['absent', 'broken', 'wrong'].map((id) => ({ id, status: 'blocked' }));
  const sections = await deliveryRetro(t, [{ kind: 'merge', attempts }], ({ root }) => {
    const path = (id) => join(root, '.issues/factory-ui/flow-evidence', id, 'merge-store-failures.json');
    retroFile(path('broken'), '{');
    retroFile(path('wrong'), { version: 1, dropped: 0, failures: [{ attemptId: 'unrelated', operationId: 'other' }] });
  });
  const rows = sections('mergeTimings');
  assert.deepEqual(
    rows.map((row) => row.attemptId),
    ['absent', 'broken', 'wrong']
  );
  for (const { storeFailures } of rows) {
    assert.match(storeFailures.unavailable, /\S/);
    assert.equal(storeFailures.path, undefined);
  }
  t.diagnostic(JSON.stringify(rows));
});
