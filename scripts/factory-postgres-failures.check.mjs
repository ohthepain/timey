import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { git } from './factory-ui/common.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { beginActivity, flushDiagnosticActivity, readDiagnosticActivity } from './factory-ui/diagnostic-activity.mjs';
import { mergeStoreContext, mergeStoreFailures, observeMergeStore } from './factory-ui/merge-store-failures.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';
import { createFactoryPool } from './factory-ui/stores/postgres-connection.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const secrets = ['fixture-password', 'postgresql://example.invalid/private', 'SELECT fixture_secret'];

function packet(type, payload) {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeUInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}
const ready = packet('Z', Buffer.from('I'));
const startup = Buffer.concat([packet('R', Buffer.alloc(4)), ready]);
const success = Buffer.concat([packet('C', Buffer.from('SELECT 1\0')), ready]);
const failure = packet('E', Buffer.from(['SERROR', 'CSTORE_FAKE', 'M' + secrets.join(' '), '', ''].join('\0')));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function databaseFixture(context) {
  const sockets = new Set();
  const reservations = new Map();
  let mode;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      if (mode === 'connection-timeout') return;
      socket.write(startup);
      socket.on('data', (request) => {
        if (request[0] !== 'Q'.charCodeAt(0)) return;
        if (mode === 'connection-lost') socket.destroy();
        else socket.write(mode === 'unknown' ? failure : success);
      });
    });
  });
  context.after(() => {
    for (const clients of reservations.values()) {
      while (clients.length) clients.pop().release(true);
    }
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const query = pg.Pool.prototype.query;
  const end = pg.Pool.prototype.end;
  context.mock.method(pg.Pool.prototype, 'query', async function (...args) {
    if (!['pool-timeout', 'pool-wait'].includes(mode) || this.options.database !== 'failure_fixture')
      return query.apply(this, args);
    if (!reservations.has(this)) {
      const clients = await Promise.all(Array.from({ length: this.options.max }, () => this.connect()));
      reservations.set(this, clients);
      if (mode === 'pool-wait') {
        void delay(400).then(() => clients.pop()?.release());
      }
    }
    return query.apply(this, args);
  });
  context.mock.method(pg.Pool.prototype, 'end', function (...args) {
    for (const client of reservations.get(this) ?? []) client.release();
    reservations.delete(this);
    return end.apply(this, args);
  });
  return { server, setMode: (value) => (mode = value) };
}

function useSharedPostgres(root) {
  const path = join(root, '.issues/stores.json');
  const { projectId, stores } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(
    path,
    JSON.stringify({
      version: 2,
      projectId,
      mode: 'remote',
      profileDefault: 'fixture',
      coordination: 'fixture',
      artifacts: 'fixture',
      profiles: [{ id: 'fixture', label: 'Failure fixture', issueStore: 'fixture', artifactStore: 'fixture' }],
      stores,
    })
  );
}

function projectFixture(directory, port) {
  const root = join(directory, 'project');
  mkdirSync(join(root, '.issues'), { recursive: true });
  git(root, 'init', '-q', '-b', 'dev');
  writeFileSync(
    join(root, '.env'),
    `FACTORY_FAILURE_TEST_URL=postgresql://fixture@127.0.0.1:${port}/failure_fixture?sslmode=disable\n`
  );
  writeFileSync(
    join(root, '.issues/stores.json'),
    JSON.stringify({
      version: 1,
      projectId: 'pg-failure-fixture',
      stores: [
        { id: 'files', kind: 'files', label: 'Local files' },
        { id: 'fixture', kind: 'postgres', label: 'Failure fixture', urlEnv: 'FACTORY_FAILURE_TEST_URL' },
      ],
    })
  );
  return root;
}

const serverTest = 'Test Postgres server connection';
const poolTimeoutMessage = (operation) =>
  `Factory timed out waiting for a free database connection while running "${operation}".`;
const scenarios = [
  ['pool-timeout', poolTimeoutMessage(serverTest)],
  ['connection-timeout', 'Factory timed out opening a database connection.'],
  ['connection-lost', 'Factory lost its connection to the database.'],
  ['unknown', 'Factory could not reach the database.'],
];

test(
  'Postgres settings explain pool failures and record safe Shared stores diagnostics',
  { timeout: 60000 },
  async (context) => {
    const evidence = join(import.meta.dirname, '../.tmp/postgres-failures');
    mkdirSync(evidence, { recursive: true });
    const output = mkdtempSync(join(evidence, 'browser-'));
    process.env.XDG_STATE_HOME = join(output, 'state');
    const db = databaseFixture(context);
    const dbPort = await listen(db.server);
    const root = projectFixture(output, dbPort);
    const service = new FactoryUI(root);
    const server = createFactoryServer(service, { projectAccountOrigin: '' });
    context.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const port = await listen(server);
    const browser = await chromium.launch({ channel: 'chrome' });
    context.after(() => browser.close());
    const page = await browser.newPage({ baseURL: 'http://127.0.0.1:' + port, viewport: { width: 1440, height: 900 } });
    await page.goto('/');
    await page.locator('#project-settings').click();
    const settings = page.locator('#project-settings-view');
    await settings.getByRole('link', { name: 'Data Connections', exact: true }).click();
    const fixture = settings.locator('[data-connection-row]').filter({ hasText: 'Failure fixture' });
    await fixture.locator('summary').click();
    const status = fixture.getByRole('status');
    const check = fixture.getByRole('button', { name: 'Test connection', exact: true });
    const observations = [];
    for (const [reason, explanation] of scenarios) {
      db.setMode(reason);
      const response = page.waitForResponse(
        (response) => response.url().endsWith('/api/issue-store-action') && response.request().method() === 'POST'
      );
      await check.click();
      const result = await response;
      const body = await result.text();
      assert.equal(result.status(), 400);
      await status.getByText(explanation, { exact: true }).waitFor();
      assert.equal(JSON.parse(body).error, explanation);
      const activity = await (await page.request.get('/api/diagnostic-activity')).text();
      const entry = JSON.parse(activity).rows.find((row) => row.reason === reason);
      assert.equal(entry.reason, reason);
      assert.equal(entry.status, 'Failed');
      assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs > 0);
      for (const count of [entry.totalCount, entry.idleCount, entry.waitingCount])
        assert.ok(Number.isInteger(count) && count >= 0);
      if (reason === 'pool-timeout') {
        assert.equal(entry.operation, serverTest);
        assert.ok(entry.totalCount > 0 && entry.idleCount === 0);
        assert.ok(Number.isFinite(entry.waitMs) && entry.waitMs >= 4900);
      }
      for (const secret of secrets) {
        assert.ok(!body.includes(secret));
        assert.ok(!activity.includes(secret));
        assert.ok(!(await page.locator('body').innerText()).includes(secret));
      }
      observations.push({ explanation: await status.innerText(), diagnostic: entry });
    }

    db.setMode('pool-wait');
    await check.click();
    const recovered = 'Server connection verified; database failure_fixture already exists.';
    await status.getByText(recovered, { exact: true }).waitFor();
    const activity = await (await page.request.get('/api/diagnostic-activity')).json();
    const slow = activity.rows.find(({ reason }) => reason === 'pool-wait');
    assert.equal(slow?.operation, serverTest);
    assert.equal(slow.status, 'Completed');
    assert.ok(Number.isFinite(slow.waitMs) && slow.waitMs >= 350 && slow.waitMs < 5000);
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('switch', { name: 'Dev mode' }).check();
    await page.locator('#diagnostics-trigger').click();
    await page.locator('#diagnostics-view').selectOption('stores');
    const displayed = [];
    for (const { diagnostic: entry } of observations) {
      const pool = `${entry.reason} · Pool ${entry.totalCount} total, ${entry.idleCount} idle, ${entry.waitingCount} waiting`;
      const detail = page.getByText(pool, { exact: true });
      await detail.waitFor();
      displayed.push(await detail.locator('..').innerText());
    }
    const slowRow = page.locator('.diagnostics-row').filter({ hasText: 'pool-wait' });
    await slowRow.getByText(serverTest, { exact: true }).waitFor();
    const slowDisplayed = await slowRow.innerText();
    const shownWait = slow.waitMs >= 1000 ? `${(slow.waitMs / 1000).toFixed(2)} s` : `${Math.round(slow.waitMs)} ms`;
    assert.ok(slowDisplayed.includes(`Pool wait ${shownWait}`));
    await page.screenshot({ path: join(output, 'pool-wait-diagnostics.png') });
    const monitor = await (await page.request.get('/api/postgres-calls')).text();
    for (const secret of secrets) assert.ok(!monitor.includes(secret));

    db.setMode('ready');
    const pool = createFactoryPool({ urlEnv: 'FACTORY_FAILURE_TEST_URL' }, { root });
    try {
      const client = await pool.connect();
      db.setMode('connection-lost');
      try {
        const expected = { code: 'STORE_UNAVAILABLE', message: scenarios[2][1] };
        await assert.rejects(client.query('SELECT 1'), expected);
        await assert.rejects(client.query('SELECT 1'), expected);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
    useSharedPostgres(root);
    db.setMode('pool-timeout');
    const refresh = await page.request.get('/api/flow?refresh=true');
    const operation = 'Initialize Postgres record store';
    const result = await refresh.json();
    assert.equal(result.storeStatus?.postgresExplanation ?? result.error, poolTimeoutMessage(operation));
    await page.goto('/?projectTab=issues');
    const banner = page.locator('#error-banner');
    await banner.getByText(poolTimeoutMessage(operation), { exact: false }).waitFor();
    const bannerText = await banner.innerText();
    await page.screenshot({ path: join(output, 'pool-timeout-banner.png') });
    const afterRefresh = await (await page.request.get('/api/diagnostic-activity')).json();
    const timeout = afterRefresh.rows.find((entry) => entry.reason === 'pool-timeout' && entry.operation === operation);
    assert.equal(timeout?.status, 'Failed');
    assert.ok(Number.isFinite(timeout.waitMs) && timeout.waitMs >= 4900);

    const proof = join(output, 'postgres-failures.json');
    writeFileSync(
      proof,
      JSON.stringify(
        {
          banner: bannerText,
          timeout,
          recovered,
          slow,
          slowDisplayed,
          observations,
          displayed,
          checkedOutError: 'STORE_UNAVAILABLE',
        },
        null,
        2
      ) + '\n'
    );
    context.diagnostic(proof);
  }
);

void test('Factory reuses database connections across polling intervals', { timeout: 15000 }, async (context) => {
  const output = mkdtempSync(join(tmpdir(), 'factory-postgres-reuse-'));
  const previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(output, 'state');
  context.after(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    rmSync(output, { recursive: true, force: true });
  });
  const db = databaseFixture(context);
  const root = projectFixture(output, await listen(db.server));
  const pool = createFactoryPool({ urlEnv: 'FACTORY_FAILURE_TEST_URL' }, { root });
  try {
    const warmConnections = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    for (const connection of warmConnections) connection.release();

    db.setMode('connection-timeout');
    await delay(2000);
    const queries = await Promise.allSettled(Array.from({ length: 11 }, () => pool.query('SELECT 1')));
    assert.deepEqual(
      queries.map((result) => (result.status === 'fulfilled' ? result.value.command : result.reason.message)),
      Array(11).fill('SELECT')
    );
  } finally {
    await pool.end();
  }
});

void test('Merge PostgreSQL failures survive churn and a replacement runner', { timeout: 30000 }, async (context) => {
  const parent = join(import.meta.dirname, '../.tmp/postgres-failures');
  mkdirSync(parent, { recursive: true });
  const output = mkdtempSync(join(parent, 'merge-'));
  process.env.XDG_STATE_HOME = join(output, 'state');
  const db = databaseFixture(context);
  const root = projectFixture(output, await listen(db.server));
  const open = async (runnerId) =>
    createCoordination(
      await openRecordStore({ id: 'coordination', kind: 'files' }, { root, projectId: 'pg-failure-fixture' }),
      { runnerId }
    );
  const first = await open('initial-runner');
  const attempt = 'merge-attempt';
  const checkpoint = 'progress-checkpoint-fixture';
  const evidence = 'evidence-merge-fixture';
  const key = 'progress/fixture/' + attempt;
  const checkpointValue = { attemptId: attempt, sequence: 1 };
  const publishCheckpoint = () =>
    first.commit(checkpoint, [{ key, revision: null }], [{ key, value: checkpointValue }]);
  const stores = { urlEnv: 'FACTORY_FAILURE_TEST_URL' };
  const runFailure = async (operation, operationId, reason, role, action) => {
    db.setMode(reason);
    const pool = createFactoryPool(stores, { root, operation: 'Save result evidence' });
    try {
      await assert.rejects(
        observeMergeStore(root, attempt, operation, () => mergeStoreContext({ role }, () => action(pool)), {
          operationId,
        }),
        { postgresReason: reason }
      );
    } finally {
      await pool.end();
    }
  };

  await runFailure('coordination-checkpoint', checkpoint, 'connection-timeout', 'coordination', async (pool) => {
    await publishCheckpoint();
    await pool.query(secrets[2]);
  });
  await runFailure('result-evidence-saving', evidence, 'pool-timeout', 'artifact', (pool) => pool.query(secrets[2]));
  await assert.rejects(
    observeMergeStore(
      root,
      attempt,
      'boss-slot-release',
      async () => {
        throw Object.assign(Error(secrets.join(' ')), { postgresReason: 'unknown' });
      },
      { operationId: 'unmatched-release' }
    )
  );
  for (let index = 0; index < 130; index++) beginActivity('stores', 'Fixture churn')('Completed');
  flushDiagnosticActivity();
  assert.ok(!readDiagnosticActivity().rows.some(({ reason }) => reason === 'connection-timeout'));

  const replacement = await open('replacement-runner');
  assert.notEqual(first.runnerId, replacement.runnerId);
  assert.deepEqual((await replacement.get(key)).value, checkpointValue);
  const saved = await mergeStoreFailures(root, replacement, attempt);
  const [opening, exhausted, missing] = saved.failures;
  assert.equal(opening.category, 'connection-timeout');
  assert.deepEqual(opening.coordination, { status: 'matched', operationId: checkpoint });
  assert.equal(exhausted.category, 'pool-timeout');
  assert.equal(exhausted.role, 'artifact');
  assert.equal(exhausted.databaseOperation, 'Save result evidence');
  assert.ok(Number.isFinite(exhausted.waitMs) && exhausted.waitMs >= 4900);
  assert.ok(exhausted.totalCount > 0 && exhausted.idleCount === 0);
  assert.equal(exhausted.coordination.status, 'unmatched');
  assert.deepEqual(
    [missing.elapsedMs, missing.totalCount, missing.idleCount, missing.waitingCount],
    Array(4).fill(null)
  );
  assert.deepEqual((await mergeStoreFailures(root, replacement, attempt, evidence)).failures, [exhausted]);
  for (const secret of secrets) assert.ok(!JSON.stringify(saved).includes(secret));
  for (const record of [opening, exhausted]) {
    assert.ok(record.elapsedMs > 0);
    assert.ok(Number.isInteger(record.waitingCount));
    assert.equal(new Date(record.observedAt).toISOString(), record.observedAt);
  }
  writeFileSync(join(output, 'merge-failures.json'), JSON.stringify(saved, null, 2) + '\n');
  context.diagnostic(join(output, 'merge-failures.json'));
});
