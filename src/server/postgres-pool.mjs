import pg from 'pg';
import { finishPostgresCall, startPostgresCall } from './postgres-call-history.mjs';
import { describePostgresCall } from './postgres-call-kind.mjs';

function queryError(error) {
  if (!error) return null;
  const code = error.code;
  return typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code)
    ? `PostgreSQL error (${code})`
    : 'PostgreSQL query failed';
}

/**
 * Observe the client used by both pool.query and checked-out transaction clients.
 * @param {import('pg').PoolConfig} options
 * @param {'Factory' | 'Timey domain' | 'Timey auth'} source
 * @param {typeof pg.Pool} Pool
 * @returns {import('pg').Pool}
 */
export function createMonitoredPostgresPool(options, source, Pool = pg.Pool) {
  class MonitoredClient extends pg.Client {
    query(config, values, callback) {
      const start = performance.now();
      const id = startPostgresCall({ ...describePostgresCall(config), source, startedAt: Date.now() });
      const finish = (error) => finishPostgresCall(id, performance.now() - start, queryError(error));
      try {
        return observeQuery(super.query.bind(this), config, values, callback, finish);
      } catch (error) {
        finish(error);
        throw error;
      }
    }
  }

  return new Pool({ ...options, Client: MonitoredClient });
}

function observeQuery(query, config, values, callback, finish) {
  const wrap = (done) =>
    function (error, result) {
      finish(error);
      return done.call(this, error, result);
    };
  if (typeof values === 'function') return query(config, wrap(values));
  if (typeof callback === 'function') return query(config, values, wrap(callback));
  return observeResult(query(withCallback(config, wrap), values), finish);
}

function withCallback(config, wrap) {
  if (typeof config?.callback !== 'function') return config;
  if (typeof config.submit === 'function') {
    config.callback = wrap(config.callback);
    return config;
  }
  return { ...config, callback: wrap(config.callback) };
}

function observeResult(result, finish) {
  if (result?.once) {
    result.once('end', () => finish(null));
    result.once('error', finish);
  } else void result?.then?.(() => finish(null), finish);
  return result;
}
