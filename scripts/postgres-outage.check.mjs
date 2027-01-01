import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { observeMergeStore } from './factory-ui/merge-store-failures.mjs';
import { createFactoryPool } from './factory-ui/stores/postgres-connection.mjs';
import { withPostgresAttempt } from './factory-ui/stores/postgres-context.mjs';
import { fixture, incident } from './postgres-incidents-fixture.mjs';

const file = (root, id, name = 'postgres-incidents') =>
  join(root, '.issues/factory-ui/flow-evidence', id, name + '.json');

async function opening(pool, root, t) {
  const native = globalThis.setTimeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) =>
    native(fn, ms === 250 ? 15000 : ms, ...args)
  );
  await assert.rejects(
    observeMergeStore(root, 'opening', 'coordination-checkpoint', () => pool.query('SELECT private_data')),
    { postgresReason: 'connection-timeout' }
  );
  timer.mock.restore();
  const result = incident(root, 'opening');
  assert.equal(result.outcome, 'connection-timeout');
  assert.ok(result.at - result.startedAt >= 4900);
  assert.ok(result.waitMs >= 4900);
  const legacy = JSON.parse(readFileSync(file(root, 'opening', 'merge-store-failures')));
  assert.equal(legacy.failures[0].category, 'connection-timeout');
  assert.doesNotMatch(JSON.stringify([result, legacy]), /SELECT|private|postgresql:/i);
  console.log({ withoutThreshold: result.outcome, waitMs: result.waitMs, merge: legacy.failures[0].category });
}

async function refused(pool, root) {
  const run = (id) => withPostgresAttempt(id, 'work', 'implementation', () => pool.query('SELECT private_data'));
  await Promise.all(Array.from({ length: 24 }, () => assert.rejects(run('burst'), { code: 'ECONNREFUSED' })));
  await delay(150);
  const saved = readFileSync(file(root, 'burst'), 'utf8');
  const { incidents, dropped } = JSON.parse(saved);
  assert.equal(incidents.length, 8);
  assert.equal(dropped, 16);
  assert.doesNotMatch(saved, /private|postgresql:|SELECT/i);
  assert.ok(incidents.every((i) => i.observations[0]?.status === 'unavailable' && i.block === 'work'));
  writeFileSync(join(root, '.issues/factory-ui/flow-evidence', 'blocked'), '');
  await assert.rejects(run('blocked'), { code: 'ECONNREFUSED' });
  console.log({
    retained: incidents.length,
    dropped,
    bytes: saved.length,
    observer: incidents[0].observations[0].status,
  });
}

test('opening timeout without threshold, observer outage and unwritable evidence', async (t) => {
  const { root, config } = await fixture(t);
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
  });
  const url = new URL(config.url);
  url.port = String(server.address().port);
  const pool = createFactoryPool({ ...config, url: url.href }, { root, operation: 'SELECT private-data' });
  t.after(() => pool.end());
  await opening(pool, root, t);
  server.close();
  await refused(pool, root);
});

test('established backend loss retains checkout and query evidence after recovery', async (t) => {
  const { root, admin, config } = await fixture(t);
  const pool = createFactoryPool(config, { root });
  t.after(() => pool.end());
  await withPostgresAttempt('loss', 'publish', 'publication', async () => {
    const client = await pool.connect();
    try {
      const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
      const pid = rows[0].pid;
      const failed = assert.rejects(client.query('SELECT pg_sleep(10)'), { postgresReason: 'connection-lost' });
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
      await failed;
      assert.equal(incident(root, 'loss').holders[0].pid, pid);
    } finally {
      client.release(true);
    }
  });
  await pool.query('SELECT 1');
  const result = incident(root, 'loss');
  assert.equal(result.outcome, 'connection-lost');
  assert.ok(result.holders[0].releasedAt);
  assert.equal(result.phase, 'publication');
  assert.ok(result.history.some((e) => e.type === 'query' && e.durationMs >= 0));
  assert.doesNotMatch(JSON.stringify(result), /SELECT|pg_sleep|postgresql:/);
  console.log({ loss: result.outcome, pid: result.holders[0].pid, released: result.holders[0].releasedAt });
});
