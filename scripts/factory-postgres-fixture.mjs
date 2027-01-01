import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import pg from 'pg';

export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

export async function postgresFixture(cleanup, output, { restricted = false } = {}) {
  const reservation = createServer();
  const port = await listen(reservation);
  reservation.close();
  await once(reservation, 'close');
  const data = join(output, 'pgdata');
  const password = randomBytes(24).toString('hex');
  const file = join(output, 'password');
  if (restricted) writeFileSync(file, password, { mode: 0o600 });
  const auth = restricted ? ['-A', 'scram-sha-256', '--pwfile', file] : ['-A', 'trust'];
  execFileSync('initdb', ['-D', data, ...auth, '-U', 'fixture'], { stdio: 'pipe' });
  const log = join(output, 'postgres.log');
  const options = `-h 127.0.0.1 -p ${port} -c unix_socket_directories=''`;
  execFileSync('pg_ctl', ['-D', data, '-l', log, '-o', options, '-w', 'start']);
  cleanup.unshift(() => {
    execFileSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(data, { recursive: true });
  });
  const connectionString = (database) => `postgresql://fixture@127.0.0.1:${port}/${database}`;
  const admin = new pg.Client({ host: '127.0.0.1', port, user: 'fixture', database: 'postgres', password });
  await admin.connect();
  try {
    if (restricted) {
      const secret = randomBytes(24).toString('hex');
      await admin.query(`CREATE ROLE benchmark LOGIN PASSWORD '${secret}'`);
      await admin.query('CREATE DATABASE usage_fixture OWNER benchmark');
      return { port, password: secret };
    }
    await admin.query('CREATE DATABASE usage_fixture');
  } finally {
    await admin.end();
  }
  return connectionString('usage_fixture');
}
