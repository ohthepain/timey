import { performance } from 'node:perf_hooks';
import { recordMergePostgresFailure } from '../merge-store-failures.mjs';
import pg from 'pg';
import { createMonitoredPostgresPool } from '../../../src/server/postgres-pool.mjs';
import { beginActivity, diagnosticContext } from '../diagnostic-activity.mjs';
import { readProjectEnv } from '../project-env.mjs';
import { storeUnavailable } from './availability.mjs';
import { assertStore, storeError } from './providers/records.mjs';

const explanations = {
  'pool-timeout': 'Factory timed out waiting for a free database connection.',
  'connection-timeout': 'Factory timed out opening a database connection.',
  'connection-lost': 'Factory lost its connection to the database.',
  unknown: 'Factory could not reach the database.',
};
const timeoutReasons = new Map([
  ['timeout exceeded when trying to connect', 'pool-timeout'],
  ['Connection terminated due to connection timeout', 'connection-timeout'],
  ['timeout expired', 'connection-timeout'],
]);
const disconnectCodes = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  '08003',
  '08006',
  '57P01',
  '57P02',
]);
const disconnectMessages = new Set(['Connection terminated', 'Connection terminated unexpectedly']);
const networkCodes = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET']);

function acquireFailureReason(code, message) {
  if (code === 'ETIMEDOUT') return 'connection-timeout';
  return timeoutReasons.get(message) ?? 'unknown';
}

function queryFailureReason(code, message) {
  return disconnectCodes.has(code) || disconnectMessages.has(message) ? 'connection-lost' : 'unknown';
}

function safeCode(code) {
  return networkCodes.has(code) || (typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code))
    ? code
    : 'STORE_UNAVAILABLE';
}

function postgresFailure(error, acquiring) {
  const { code: driverCode, message } = error ?? {};
  const classify = acquiring ? acquireFailureReason : queryFailureReason;
  const reason = classify(driverCode, error instanceof pg.DatabaseError ? undefined : message);
  return explainFailure(safeCode(driverCode), reason);
}

function explainFailure(code, reason) {
  if (reason === 'unknown' && !storeUnavailable({ code })) {
    return storeError(code, `The dedicated Factory database operation failed (${code}).`);
  }
  const postgresExplanation = explanations[reason];
  return Object.assign(storeError(code, postgresExplanation), { postgresExplanation, postgresReason: reason });
}

function environment(root) {
  return { ...readProjectEnv(root), ...process.env };
}
function parsedOptions(config, env) {
  const url = config.connectionString || config.url || env[config.urlEnv || 'FACTORY_ISSUES_DB_URL'];
  assertStore(
    typeof url === 'string' && /^postgres(?:ql)?:\/\//.test(url),
    'Configure a dedicated Factory Postgres connection reference.'
  );
  try {
    const parsed = new pg.Client({ connectionString: url }).connectionParameters;
    return {
      ...parsed,
      password: parsed.password,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30_000,
      ...(env[config.userEnv || 'FACTORY_DB_USER'] && { user: env[config.userEnv || 'FACTORY_DB_USER'] }),
      ...(env[config.passwordEnv || 'FACTORY_DB_PASSWORD'] && {
        password: env[config.passwordEnv || 'FACTORY_DB_PASSWORD'],
      }),
    };
  } catch {
    throw storeError('STORE_INVALID', 'The Factory database connection is invalid.');
  }
}

function assertDedicatedDatabase(database, env) {
  assertStore(
    database && !['postgres', 'template0', 'template1'].includes(database),
    'Factory storage requires its own dedicated database.'
  );
  for (const key of ['DATABASE_URL', 'AUTH_DATABASE_URL']) {
    if (!env[key]) continue;
    let installed;
    try {
      installed = new pg.Client({ connectionString: env[key] }).connectionParameters;
    } catch {
      throw storeError('STORE_INVALID', 'The installed application database identity is invalid.');
    }
    assertStore(
      database !== installed.database,
      'Factory must not use the installed application database, including a different schema or credentials.'
    );
  }
}

function connection(config, root) {
  const env = environment(root);
  const options = parsedOptions(config, env);
  const database = new pg.Client(options).connectionParameters.database;
  assertDedicatedDatabase(database, env);
  assertStore(!config.schema || config.schema === 'factory', 'Factory storage uses the dedicated factory schema.');
  return { options, database };
}

function diagnosticAttempt(pool, root, foreground = false) {
  const started = performance.now();
  const finish = beginActivity('stores', 'Factory database', diagnosticContext(root));
  return (error) => {
    const { postgresReason } = error;
    if (!postgresReason) return;
    const { totalCount, idleCount, waitingCount } = pool;
    if (foreground)
      recordMergePostgresFailure(error, {
        elapsedMs: performance.now() - started,
        totalCount,
        idleCount,
        waitingCount,
      });
    finish('Failed', { reason: postgresReason, totalCount, idleCount, waitingCount });
  };
}

function checkedOutClient(client, query, recordFailure) {
  let connectionError;
  let pending = 0;
  const onError = (error) => {
    if (connectionError) return;
    connectionError = postgresFailure(error, false);
    if (!pending) recordFailure(connectionError);
  };
  client.on('error', onError);
  return {
    async query(...args) {
      if (connectionError) throw connectionError;
      pending++;
      try {
        return await query(client, args);
      } catch (error) {
        if (error.postgresReason === 'connection-lost') connectionError = error;
        throw error;
      } finally {
        pending--;
      }
    },
    release(discard) {
      client.removeListener('error', onError);
      client.release(discard);
    },
  };
}

function safePool(options, root) {
  const acquisitionErrors = new WeakSet();
  class FactoryPool extends pg.Pool {
    connect(callback) {
      if (!callback) return super.connect();
      return super.connect((error, client, release) => {
        if (error) acquisitionErrors.add(error);
        return callback(error, client, release);
      });
    }
  }
  const pool = createMonitoredPostgresPool(options, 'Factory', FactoryPool);
  const idleAttempts = new WeakMap();
  pool.on('release', (error, client) => {
    if (!error) idleAttempts.set(client, diagnosticAttempt(pool, root));
  });
  pool.on('error', (error, client) => {
    const record = idleAttempts.get(client) ?? diagnosticAttempt(pool, root);
    record(postgresFailure(error, false));
  });
  const query = async (target, args) => {
    const record = diagnosticAttempt(pool, root, true);
    try {
      return await target.query(...args);
    } catch (error) {
      const failure = postgresFailure(error, acquisitionErrors.has(error));
      record(failure);
      throw failure;
    }
  };
  return {
    query(...args) {
      return query(pool, args);
    },
    async connect() {
      const record = diagnosticAttempt(pool, root, true);
      let client;
      try {
        client = await pool.connect();
      } catch (error) {
        const failure = postgresFailure(error, true);
        record(failure);
        throw failure;
      }
      return checkedOutClient(client, query, diagnosticAttempt(pool, root));
    },
    async end() {
      await pool.end();
    },
  };
}

export function createFactoryPool(config = {}, { root }) {
  return safePool(connection(config, root).options, root);
}

export async function testFactoryDatabaseServer({ root, config = {} }) {
  const { options, database } = connection(config, root);
  const target = safePool(options, root);
  try {
    await target.query('SELECT 1');
    return { database, exists: true };
  } catch (error) {
    if (error.code !== '3D000') throw error;
  } finally {
    await target.end();
  }
  const maintenance = safePool({ ...options, database: 'postgres' }, root);
  try {
    await maintenance.query('SELECT 1');
    return { database, exists: false };
  } finally {
    await maintenance.end();
  }
}

function databaseCreateFailure(error) {
  if (error.code === '42501')
    throw storeError(
      'STORE_PERMISSION_DENIED',
      'Postgres connected, but this role cannot create databases. Grant CREATEDB or ask an administrator to create the dedicated Factory database.'
    );
  if (error.code !== '42P04') throw error;
}

export async function ensureFactoryDatabase({ root, config = {} }) {
  const { options, database } = connection(config, root);
  const target = safePool(options, root);
  try {
    await target.query('SELECT 1');
    return { created: false, database };
  } catch (error) {
    if (error.code !== '3D000') throw error;
  } finally {
    await target.end();
  }
  const maintenance = safePool({ ...options, database: 'postgres' }, root);
  try {
    const existing = await maintenance.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (existing.rowCount) return { created: false, database };
    const quoted = '"' + database.replaceAll('"', '""') + '"';
    try {
      await maintenance.query(`CREATE DATABASE ${quoted}`);
    } catch (error) {
      databaseCreateFailure(error);
    }
    return { created: true, database };
  } finally {
    await maintenance.end();
  }
}
