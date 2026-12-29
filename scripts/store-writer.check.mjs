import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { hash, recordStore } from './factory-ui/stores/providers/records.mjs';

const open = (root) => openFilesRecords({ id: 'files', directory: '.' }, { root, projectId: 'example' });
const key = 'issue/example';

async function fixture(t) {
  await mkdir('.issues/evidence', { recursive: true });
  const root = await mkdtemp('.issues/evidence/writer-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const backend = await open(root);
  const store = recordStore(backend);
  const {
    records: [{ revision }],
  } = await store.commit({
    operationId: 'create',
    expected: [{ key, revision: null }],
    writes: [{ key, value: 'example' }],
  });
  const lock = join(root, (await readdir(root))[0], 'write.lock');
  const expected = [{ key, revision }];
  async function compete() {
    return Promise.all(
      ['delete-a', 'delete-b'].map(async (operationId) => {
        const { stdout } = await promisify(execFile)(process.execPath, [
          import.meta.filename,
          'delete',
          root,
          JSON.stringify({ operationId, expected }),
        ]);
        return JSON.parse(stdout);
      })
    );
  }
  return { root, lock, backend, expected, compete };
}

if (workerData) {
  const backend = await open(workerData.root);
  await backend.commit({
    operationId: 'holder',
    get expected() {
      parentPort.postMessage('locked');
      assert.notEqual(Atomics.wait(workerData.gate, 0, 0, 15000), 'timed-out');
      return [];
    },
    writes: [],
    receipt: { inputDigest: 'holder' },
  });
} else if (process.argv[2] === 'delete') {
  const store = recordStore(await open(process.argv[3]));
  console.log(JSON.stringify(await store.removeRecords(JSON.parse(process.argv[4])).catch((error) => error.code)));
} else {
  test('competing writers recover a reused PID and persist one deletion receipt', async (t) => {
    const { root, lock, backend, expected, compete } = await fixture(t);
    const earlier = Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000 - 60000;
    await mkdir(join(lock, hash(hostname()) + '-' + process.pid + '_' + earlier + '_' + randomUUID()), {
      recursive: true,
    });
    const results = await compete();
    const winner = results.find((result) => result.operationId);
    assert.ok(winner, JSON.stringify(results));
    assert.ok(results.includes('STORE_CONFLICT'));
    assert.equal(await backend.get(key), null);
    const reopened = await open(root);
    const receipt = await reopened.receipt(winner.operationId);
    assert.deepEqual(receipt.result.value, winner);
    assert.deepEqual(await recordStore(reopened).removeRecords({ operationId: winner.operationId, expected }), winner);
    assert.deepEqual(
      (await reopened.retainedPayloads()).receipts.map((item) => item.id),
      ['create', winner.operationId]
    );
    assert.deepEqual(await reopened.receipt(winner.operationId), receipt);
  });

  test('a live writer retains exclusive access throughout competing deletes', async (t) => {
    const { root, lock, backend, compete } = await fixture(t);
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const holder = new Worker(new URL(import.meta.url), { workerData: { root, gate } });
    const exited = once(holder, 'exit');
    try {
      await once(holder, 'message');
      const markers = await readdir(lock);
      assert.match(markers[0], new RegExp('^' + hash(hostname()) + '-' + process.pid + '_[0-9]+_'));
      assert.deepEqual(await compete(), ['STORE_LOCKED', 'STORE_LOCKED']);
      assert.deepEqual(await readdir(lock), markers);
      assert.ok(await backend.get(key));
      assert.equal((await backend.retainedPayloads()).receipts.length, 1);
    } finally {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      assert.deepEqual(await exited, [0]);
    }
    assert.ok(await backend.receipt('holder'));
  });

  test('a legacy marker with a live PID stays locked', async (t) => {
    const { lock, compete } = await fixture(t);
    const marker = hash(hostname()) + '-' + process.pid + '_' + randomUUID();
    await mkdir(join(lock, marker), { recursive: true });
    assert.deepEqual(await compete(), ['STORE_LOCKED', 'STORE_LOCKED']);
    assert.deepEqual(await readdir(lock), [marker]);
  });
}
