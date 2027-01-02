import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import pg from 'pg';

function distribution(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return {
    count: sorted.length,
    total: sorted.reduce((sum, value) => sum + value, 0),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.at(-1),
  };
}

function track(pool) {
  const checkedOut = new Map();
  const metrics = { waits: [], holds: [], failures: 0, queries: 0, peakQueue: 0, peakHeld: 0 };
  pool.on('connect', (client) => {
    const query = client.query.bind(client);
    client.query = (...args) => {
      if (metrics.active) metrics.queries++;
      return query(...args);
    };
  });
  pool.on('acquire', (client) => {
    checkedOut.set(client, performance.now());
    if (metrics.active) metrics.peakHeld = Math.max(metrics.peakHeld, checkedOut.size);
  });
  pool.on('release', (_, client) => {
    if (metrics.active) metrics.holds.push(performance.now() - checkedOut.get(client));
    checkedOut.delete(client);
  });
  return metrics;
}

function report(pool, metrics) {
  metrics.active = false;
  const { max, connectionTimeoutMillis } = pool.options;
  const { totalCount, idleCount, waitingCount } = pool;
  assert.equal(max, 10);
  assert.equal(connectionTimeoutMillis, 5000);
  assert.equal(totalCount, idleCount);
  assert.equal(waitingCount, 0);
  const { failures, queries, peakQueue, peakHeld, waits, holds } = metrics;
  assert.equal(waits.length, holds.length + failures);
  return {
    max,
    connectionTimeoutMillis,
    totalCount,
    idleCount,
    waitingCount,
    failures,
    queries,
    peakQueue,
    peakHeld,
    acquisitionMs: distribution(waits),
    holdMs: distribution(holds),
  };
}

function timedCallback(callback, record) {
  if (!callback) return;
  return (error, client, release) => {
    record(error);
    return callback(error, client, release);
  };
}
export function monitorPools(t) {
  const pools = new Map();
  const loop = monitorEventLoopDelay({ resolution: 10 });
  const connect = pg.Pool.prototype.connect;
  t.mock.method(pg.Pool.prototype, 'connect', function (callback) {
    if (!pools.has(this)) pools.set(this, track(this));
    const metrics = pools.get(this);
    if (!metrics.active) return connect.call(this, callback);
    const start = performance.now();
    const record = (error) => {
      metrics.waits.push(performance.now() - start);
      if (error) metrics.failures++;
    };
    const result = connect.call(this, timedCallback(callback, record));
    metrics.peakQueue = Math.max(metrics.peakQueue, this.waitingCount);
    if (!callback) result.then(() => record(), record);
    return result;
  });
  let cpu;
  return {
    start() {
      assert.equal(pools.size, 2);
      for (const metrics of pools.values()) metrics.active = true;
      loop.enable();
      cpu = process.cpuUsage();
    },
    finish() {
      const { user, system } = process.cpuUsage(cpu);
      loop.disable();
      assert.equal(pools.size, 2);
      const [artifacts, records] = Array.from(pools, ([pool, metrics]) => report(pool, metrics));
      return {
        artifacts,
        records,
        cpuMs: { user: user / 1000, system: system / 1000 },
        loopDelayMs: { p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 },
      };
    },
  };
}
