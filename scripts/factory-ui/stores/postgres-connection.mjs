import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { recordMergePostgresFailure } from '../merge-store-failures.mjs';
import pg from 'pg';
import { createMonitoredPostgresPool } from '../../../src/server/postgres-pool.mjs';
import { beginActivity, diagnosticContext, recordActivity } from '../diagnostic-activity.mjs';
import { postgresIncidents } from './postgres-incidents.mjs';
import { projectEnvironment } from '../project-env.mjs';
import { storeUnavailable, databaseDiagnostic } from './availability.mjs';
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
const databaseOperation = new AsyncLocalStorage();
const slowPoolWaitMs = 250;

export function withPostgresOperation(operation, run) {
  return databaseOperation.run(operation, run);
}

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
    return storeError(code, databaseDiagnostic(code));
  }
  const postgresExplanation = explanations[reason];
  return Object.assign(storeError(code, postgresExplanation), { postgresExplanation, postgresReason: reason });
}

function environment(root) {
  return projectEnvironment(root);
}
function parsedOptions(config, env) {
  const urlName = config.urlEnv || 'FACTORY_STORAGE_POSTGRES_URL';
  const url = config.connectionString || config.url || env[urlName];
  assertStore(
    typeof url === 'string' && /^postgres(?:ql)?:\/\//.test(url),
    `Configure ${urlName} with a dedicated Factory Postgres URL.`
  );
  try {
    const parsed = new pg.Client({ connectionString: url }).connectionParameters;
    return {
      ...parsed,
      password: parsed.password,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30_000,
      ...(env[config.userEnv || 'FACTORY_STORAGE_POSTGRES_USER'] && {
        user: env[config.userEnv || 'FACTORY_STORAGE_POSTGRES_USER'],
      }),
      ...(env[config.passwordEnv || 'FACTORY_STORAGE_POSTGRES_PASSWORD'] && {
        password: env[config.passwordEnv || 'FACTORY_STORAGE_POSTGRES_PASSWORD'],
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
    const { postgresReason, databaseOperation, waitMs } = error;
    if (!postgresReason) return;
    const { totalCount, idleCount, waitingCount } = pool;
    if (foreground)
      recordMergePostgresFailure(error, {
        elapsedMs: performance.now() - started,
        totalCount,
        idleCount,
        waitingCount,
        databaseOperation,
        waitMs,
      });
    if (postgresReason !== 'pool-timeout')
      finish('Failed', { reason: postgresReason, totalCount, idleCount, waitingCount });
  };
}

function acquisitionFailure(error, operation, waitMs) {
  const failure = postgresFailure(error, true);
  if (failure.postgresReason !== 'pool-timeout') return failure;
  const explanation = `Factory timed out waiting for a free database connection while running "${operation}".`;
  return Object.assign(failure, {
    message: explanation,
    postgresExplanation: explanation,
    databaseOperation: operation,
    waitMs,
  });
}

function observeAcquisition(pool, root, operation, failures) {
  const started = performance.now();
  const startedAt = Date.now();
  const scope = diagnosticContext(root);
  const queued = pool.totalCount >= pool.options.max && pool.idleCount <= pool.waitingCount;
  const recordWait = (status, reason, waitMs) => {
    const { totalCount, idleCount, waitingCount } = pool;
    recordActivity('stores', {
      ...scope,
      operation,
      startedAt,
      durationMs: waitMs,
      waitMs,
      status,
      reason,
      totalCount,
      idleCount,
      waitingCount,
    });
  };
  const recordFailure = (error, waitMs) => {
    const failure = acquisitionFailure(error, operation, waitMs);
    failures.set(error, failure);
    if (failure.postgresReason === 'pool-timeout') recordWait('Failed', 'pool-timeout', waitMs);
  };
  return (error) => {
    const waitMs = performance.now() - started;
    if (error) return recordFailure(error, waitMs);
    if (queued && waitMs >= slowPoolWaitMs) recordWait('Completed', 'pool-wait', waitMs);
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

function safePool(options, root, defaultOperation = 'Access Factory database') {
  const acquisitionErrors = new WeakMap();
  class FactoryPool extends pg.Pool {
    connect(callback) {
      const operation = databaseOperation.getStore() ?? defaultOperation;
      const wait = incidents.begin(operation, Boolean(callback));
      const activity = observeAcquisition(this, root, operation, acquisitionErrors);
      const finish = (error, client) => {
        activity(error);
        incidents.acquired(
          wait,
          client,
          error ? (acquisitionErrors.get(error)?.postgresReason ?? 'unknown') : undefined
        );
      };
      if (!callback) {
        return super.connect().then(
          (client) => {
            finish(null, client);
            return client;
          },
          (error) => {
            finish(error);
            throw error;
          }
        );
      }
      return super.connect((error, client, release) => {
        finish(error, client);
        return callback(error, client, release);
      });
    }
  }
  const pool = createMonitoredPostgresPool(options, 'Factory', FactoryPool);
  const incidents = postgresIncidents(pool, options, root);
  const idleAttempts = new WeakMap();
  pool.on('release', (error, client) => {
    incidents.release(client, error && postgresFailure(error, false).postgresReason);
    if (!error) idleAttempts.set(client, diagnosticAttempt(pool, root));
  });
  pool.on('error', (error, client) => {
    const record = idleAttempts.get(client) ?? diagnosticAttempt(pool, root);
    record(postgresFailure(error, false));
  });
  const query = async (target, args) => {
    const record = diagnosticAttempt(pool, root, true);
    const start = performance.now();
    let reason;
    try {
      return await target.query(...args);
    } catch (error) {
      const failure = acquisitionErrors.get(error) ?? postgresFailure(error, false);
      reason = failure.postgresReason;
      record(failure);
      throw failure;
    } finally {
      if (target !== pool) incidents.query(target, start, reason);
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
        const failure = acquisitionErrors.get(error) ?? postgresFailure(error, true);
        record(failure);
        throw failure;
      }
      const idle = diagnosticAttempt(pool, root);
      return checkedOutClient(client, query, (error) => {
        idle(error);
        incidents.disconnected(client, error.postgresReason);
      });
    },
    async end() {
      incidents.stop();
      await pool.end();
    },
  };
}

export function createFactoryPool(config = {}, { root, operation }) {
  return safePool(connection(config, root).options, root, operation);
}

export async function testFactoryDatabaseServer({ root, config = {} }) {
  const { options, database } = connection(config, root);
  const operation = 'Test Postgres server connection';
  const target = safePool(options, root, operation);
  try {
    await target.query('SELECT 1');
    return { database, exists: true };
  } catch (error) {
    if (error.code !== '3D000') throw error;
  } finally {
    await target.end();
  }
  const maintenance = safePool({ ...options, database: 'postgres' }, root, operation);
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
  const operation = 'Create Factory database';
  const target = safePool(options, root, operation);
  try {
    await target.query('SELECT 1');
    return { created: false, database };
  } catch (error) {
    if (error.code !== '3D000') throw error;
  } finally {
    await target.end();
  }
  const maintenance = safePool({ ...options, database: 'postgres' }, root, operation);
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
