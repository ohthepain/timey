import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { git } from './factory-ui/common.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createFactoryPool } from './factory-ui/stores/postgres-connection.mjs';
import { resetPostgresCalls } from '../src/server/postgres-call-history.mjs';

const require = createRequire(import.meta.url);
const playwrightRequire = createRequire(require.resolve('@playwright/cli/package.json'));
const { chromium } = playwrightRequire('playwright');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function postgresFixture(cleanup, output) {
  const reservation = createServer();
  const port = await listen(reservation);
  reservation.close();
  await once(reservation, 'close');
  const data = join(output, 'pgdata');
  execFileSync('initdb', ['-D', data, '-A', 'trust', '-U', 'fixture'], { stdio: 'pipe' });
  const log = join(output, 'postgres.log');
  const options = `-h 127.0.0.1 -p ${port} -c unix_socket_directories=''`;
  execFileSync('pg_ctl', ['-D', data, '-l', log, '-o', options, '-w', 'start']);
  cleanup.unshift(() => {
    execFileSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(data, { recursive: true });
  });
  const connectionString = (database) => `postgresql://fixture@127.0.0.1:${port}/${database}`;
  const admin = new pg.Client({ connectionString: connectionString('postgres') });
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE usage_fixture');
  } finally {
    await admin.end();
  }
  return connectionString('usage_fixture');
}

test('a locked PostgreSQL monitor does not stall Factory connection checkout', async (context) => {
  const output = mkdtempSync(join(tmpdir(), 'timey-postgres-monitor-lock-'));
  const cleanup = [() => rmSync(output, { recursive: true, force: true })];
  context.after(() => cleanup.forEach((close) => close()));
  const connectionString = await postgresFixture(cleanup, output);

  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import { join } from 'node:path';
        import { DatabaseSync } from 'node:sqlite';
        import { createFactoryPool } from ${JSON.stringify(new URL('./factory-ui/stores/postgres-connection.mjs', import.meta.url).href)};
        import { readPostgresCalls, resetPostgresCalls } from ${JSON.stringify(new URL('../src/server/postgres-call-history.mjs', import.meta.url).href)};

        resetPostgresCalls();
        const [connectionString, root] = process.argv.slice(1);
        const pool = createFactoryPool({ connectionString, userEnv: 'FACTORY_USAGE_TEST_DB_USER' }, { root });
        const lock = new DatabaseSync(join(process.env.XDG_STATE_HOME, 'timey', 'postgres-calls.sqlite'));
        try {
          const clients = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
          lock.exec('BEGIN EXCLUSIVE');
          const queued = pool.query('SELECT 42 AS value');
          const inFlight = clients.map(async (client, index) => {
            try {
              await Promise.all(Array.from({ length: index < 2 ? 2 : 1 }, () => client.query('SELECT 1')));
            } finally {
              client.release();
            }
          });
          const [result, ...completed] = await Promise.allSettled([queued, ...inFlight]);
          assert.ok(completed.every(({ status }) => status === 'fulfilled'), 'Checked-out queries must complete');
          if (result.status === 'rejected') throw result.reason;
          assert.equal(result.value.rows[0].value, 42);
          lock.exec('ROLLBACK');
          await pool.query('SELECT 1');
          assert.equal(readPostgresCalls().calls[0].error, null, 'Monitoring resumes after the lock clears');
        } finally {
          lock.close();
          await pool.end();
        }
      `,
      connectionString,
      output,
    ],
    {
      env: { ...process.env, XDG_STATE_HOME: join(output, 'state'), FACTORY_USAGE_TEST_DB_USER: 'fixture' },
      timeout: 15_000,
      stdio: 'pipe',
    }
  );
});

async function makeTables(db) {
  await db.query(`CREATE SCHEMA factory;
    CREATE TABLE factory.store_records (id int PRIMARY KEY, value text);
    CREATE TABLE factory.store_operations (id int PRIMARY KEY);
    CREATE TABLE public.store_records AS SELECT * FROM generate_series(1, 200000);
    CREATE TABLE factory.unrelated AS SELECT * FROM generate_series(1, 10000);
    INSERT INTO factory.store_records SELECT value, md5(value::text) FROM generate_series(1, 4000) AS value;`);
}

async function postgresSizes(db) {
  const total = (await db.query('SELECT pg_size_pretty(pg_database_size(current_database())) AS size')).rows[0].size;
  const { rows } = await db.query(`SELECT name, bytes, indexes, pg_size_pretty(bytes + indexes) AS size
    FROM (SELECT name, pg_table_size(('factory.' || name)::regclass) AS bytes,
          pg_indexes_size(('factory.' || name)::regclass) AS indexes
          FROM (VALUES ('store_records'), ('store_operations')) AS tables(name)) AS usage
    ORDER BY bytes + indexes DESC`);
  assert.notEqual(rows.find(({ name }) => name === 'store_records').indexes, '0');
  return { total, tables: rows };
}

async function compareDisplay(section, expected) {
  const total = 'Database total · ' + expected.total;
  await section.getByText(total, { exact: true }).waitFor();
  const tables = await section.getByRole('listitem').allTextContents();
  assert.deepEqual(
    tables,
    expected.tables.map(({ name, size }) => `${name} · ${size}`)
  );
  return { postgres: expected, displayed: { total, tables } };
}

function projectFixture(output, connectionString) {
  const project = join(output, 'project');
  mkdirSync(join(project, '.issues'), { recursive: true });
  git(project, 'init', '-q', '-b', 'dev');
  writeFileSync(
    join(project, '.env'),
    `FACTORY_USAGE_TEST_DB_URL=${connectionString}\nFACTORY_USAGE_TEST_DB_USER=fixture\n`
  );
  writeFileSync(
    join(project, '.issues/stores.json'),
    JSON.stringify({
      version: 1,
      projectId: 'disk-usage-fixture',
      issueDefault: 'fixture',
      coordination: 'fixture',
      artifacts: 'fixture',
      stores: [
        {
          id: 'fixture',
          kind: 'postgres',
          label: 'Usage fixture',
          urlEnv: 'FACTORY_USAGE_TEST_DB_URL',
          userEnv: 'FACTORY_USAGE_TEST_DB_USER',
          passwordEnv: 'FACTORY_USAGE_TEST_DB_PASSWORD',
        },
      ],
    })
  );
  return project;
}

async function countsOnPage(page, reads, writes) {
  await page.getByRole('button', { name: `PostgreSQL calls: ${reads} reads, ${writes} writes`, exact: true }).waitFor();
  return {
    reads: Number(await page.locator('#postgres-call-reads').innerText()),
    writes: Number(await page.locator('#postgres-call-writes').innerText()),
  };
}

async function observeHeader(page) {
  const layout = await page.locator('.factory-header').evaluate((header) => {
    const bounds = (selector) => header.querySelector(selector).getBoundingClientRect().toJSON();
    return {
      tabs: bounds('[role="tablist"]'),
      github: bounds('#github-calls-button'),
      postgres: bounds('#postgres-calls-button'),
      codex: bounds('#diagnostics-trigger'),
      followsGitHub: header.querySelector('#github-calls-button').nextElementSibling.id === 'postgres-calls-button',
    };
  });
  assert.equal(layout.followsGitHub, true);
  assert.ok(layout.postgres.top >= layout.tabs.bottom);
  assert.ok(layout.postgres.left >= layout.github.right && layout.postgres.left < layout.codex.left);
  const midY = (box) => box.y + box.height / 2;
  assert.ok(Math.abs(midY(layout.github) - midY(layout.postgres)) < 1);
  return layout;
}

async function exerciseCalls(page, pool) {
  const initial = await countsOnPage(page, 0, 0);
  assert.equal((await pool.query({ text: 'SELECT $1::integer AS value', values: [17] })).rows[0].value, 17);
  const afterRead = await countsOnPage(page, 1, 0);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'WITH inserted AS (INSERT INTO factory.store_operations VALUES ($1) RETURNING id) SELECT id FROM inserted',
      [0]
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  return { initial, afterRead, afterWrite: await countsOnPage(page, 1, 1) };
}

async function backgroundDiskRefresh(page, open, usage, expected) {
  const response = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/issue-store-disk-usage' && response.ok()
  );
  await open();
  const displayed = await compareDisplay(usage, expected);
  return { displayed, request: new URL((await response).url()).pathname, counts: await countsOnPage(page, 2, 1) };
}

async function observeCallHistory(page, output) {
  const trigger = page.locator('#postgres-calls-button');
  const panel = page.locator('#postgres-calls:popover-open');
  await trigger.click();
  const rows = panel.getByRole('listitem');
  const headings = ['Read · SELECT', 'Control · COMMIT', 'Write · INSERT', 'Control · BEGIN', 'Read · SELECT'];
  assert.deepEqual(await rows.locator('strong').allTextContents(), headings);
  const rendered = await rows.allInnerTexts();
  for (const row of rendered) assert.match(row, /Factory · .+ · (?:\d+ ms|\d+\.\d+ s)\s+Succeeded/);
  const response = await page.request.get('/api/postgres-calls');
  assert.equal(response.status(), 200);
  const snapshot = await response.json();
  assert.deepEqual(
    snapshot.calls.map(({ operation }) => operation),
    ['SELECT', 'COMMIT', 'INSERT', 'BEGIN', 'SELECT']
  );
  const screenshot = 'postgres-call-monitor.png';
  await page.screenshot({ path: join(output, screenshot) });
  await trigger.click();
  return { screenshot, rendered, snapshot };
}

test('PostgreSQL header tracks real reads, writes, and the automatic Issue Storage refresh', async (context) => {
  const cleanup = [];
  context.after(async () => {
    for (const close of cleanup) await close();
  });
  const evidence = join(import.meta.dirname, '../.tmp/postgres-monitor');
  mkdirSync(evidence, { recursive: true });
  const output = mkdtempSync(join(evidence, 'browser-'));
  process.env.XDG_STATE_HOME = join(output, 'state');
  const connectionString = await postgresFixture(cleanup, output);
  const db = new pg.Client({ connectionString });
  await db.connect();
  cleanup.unshift(() => db.end());
  await makeTables(db);
  const project = projectFixture(output, connectionString);
  const monitored = createFactoryPool(
    { connectionString, userEnv: 'FACTORY_USAGE_TEST_DB_USER', passwordEnv: 'FACTORY_USAGE_TEST_DB_PASSWORD' },
    { root: project }
  );
  cleanup.unshift(() => monitored.end());
  const server = createFactoryServer(new FactoryUI(project, { preview: true }), { projectAccountOrigin: '' });
  const port = await listen(server);
  cleanup.unshift(() => {
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  cleanup.unshift(() => browser.close());
  const baseURL = `http://127.0.0.1:${port}`;
  const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
  await page.goto('/');
  const settings = page.locator('#project-settings-view');
  const open = async () => {
    await page.locator('#project-settings').click();
    await settings.getByRole('link', { name: 'Issue Storage', exact: true }).click();
  };
  const usage = settings.getByRole('group', { name: 'Usage fixture · postgres' }).locator('[data-store-usage]');
  const layout = await observeHeader(page);
  const counts = await exerciseCalls(page, monitored);
  const original = await postgresSizes(db);
  const automaticRefresh = await backgroundDiskRefresh(page, open, usage, original);
  assert.equal(automaticRefresh.displayed.postgres.tables[0].name, 'store_records');

  await db.query('INSERT INTO factory.store_operations SELECT generate_series(1, 30000)');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  const history = await observeCallHistory(page, output);
  const grown = await postgresSizes(db);
  assert.notEqual(grown.total, original.total);
  assert.equal(grown.tables[0].name, 'store_operations');
  await open();
  await compareDisplay(usage, grown);
  await usage.getByRole('button', { name: 'Refresh' }).click();
  const refreshed = await compareDisplay(usage, grown);

  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await db.query('INSERT INTO factory.store_operations SELECT generate_series(30001, 60000)');
  const latest = await postgresSizes(db);
  assert.notEqual(latest.total, grown.total);
  await open();
  const reopened = await compareDisplay(usage, latest);
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await countsOnPage(page, 5, 1);
  await page.locator('#postgres-calls-button').click();
  resetPostgresCalls();
  const afterReset = await countsOnPage(page, 0, 0);
  await page.getByText('No PostgreSQL calls yet.', { exact: true }).waitFor();
  const proof = join(output, 'postgres-call-monitor.json');
  writeFileSync(
    proof,
    JSON.stringify(
      {
        commit: git(import.meta.dirname, 'rev-parse', 'HEAD'),
        layout,
        counts,
        automaticRefresh,
        history,
        refreshed,
        reopened,
        afterReset,
      },
      null,
      2
    ) + '\n'
  );
  console.log(`PostgreSQL monitor evidence: ${proof}`);
});
