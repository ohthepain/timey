import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openRecordStore } from './factory-ui/stores/providers.mjs';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

export function incident(root, attemptId) {
  const path = join(root, '.issues/factory-ui/flow-evidence', attemptId, 'postgres-incidents.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')).incidents.at(-1);
}

function startCluster(t, root, port, password) {
  const data = join(root, 'data');
  const pwfile = join(root, 'password');
  writeFileSync(pwfile, password, { mode: 0o600 });
  try {
    execFileSync('initdb', ['-D', data, '-U', 'fixture', '-A', 'scram-sha-256', '--pwfile', pwfile], { stdio: 'pipe' });
  } finally {
    unlinkSync(pwfile);
  }
  const options = `-c log_min_error_statement=panic -h 127.0.0.1 -k "" -p ${port}`;
  execFileSync('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', options, '-w', 'start']);
  t.after(() => {
    execFileSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(data, { recursive: true, force: true });
  });
}

async function connect(t, options) {
  const client = new pg.Client(options);
  await client.connect();
  t.after(() => client.end());
  return client;
}

export async function fixture(context) {
  const cleanup = [];
  const t = { after: (fn) => cleanup.unshift(fn) };
  context.after(async () => {
    for (const close of cleanup) await close();
  });
  const port = await freePort();
  mkdirSync('.issues/evidence', { recursive: true });
  const root = mkdtempSync(resolve('.issues/evidence/pg-incidents-'));
  const password = randomUUID();
  startCluster(t, root, port, password);
  const options = { host: '127.0.0.1', port, user: 'fixture', password };
  const setup = await connect(t, { ...options, database: 'postgres' });
  await setup.query(`CREATE ROLE runner LOGIN PASSWORD '${password}'`);
  await setup.query('CREATE DATABASE incidents OWNER runner');
  const admin = await connect(t, { ...options, database: 'incidents' });
  const config = {
    id: 'coordination',
    kind: 'postgres',
    url: `postgresql://runner:${password}@127.0.0.1:${port}/incidents`,
    userEnv: 'INCIDENT_FIXTURE_USER',
    passwordEnv: 'INCIDENT_FIXTURE_PASSWORD',
  };
  const records = await openRecordStore(config, { root, projectId: 'fixture' });
  t.after(async () => {
    await admin.query('ROLLBACK');
    await records.close();
  });
  return { root, admin, config, store: createCoordination(records) };
}
