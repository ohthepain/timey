import assert from 'node:assert/strict';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createMonitoredPostgresPool } from '../src/server/postgres-pool.mjs';
import { seed, replay, verify } from './pool-workload.mjs';

const { BENCH_PORT, BENCH_PASSWORD } = process.env;
assert(BENCH_PORT && BENCH_PASSWORD, 'Run the registered factory-postgres-pool investigation');
const options = {
  host: '127.0.0.1',
  port: Number(BENCH_PORT),
  user: 'benchmark',
  password: BENCH_PASSWORD,
  database: 'usage_fixture',
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
  query_timeout: 5000,
};
const now = () => performance.now();
const round = (n) => Math.round(n * 1000) / 1000;
const allocation = { baseline: [10], priority: [10], split: [7, 3] };

function preferCritical(urgent, other, burst) {
  return urgent.length && (!other.length || burst < 3);
}
function priorityGate() {
  const urgent = [],
    other = [];
  let active = 0,
    burst = 0;
  function release() {
    const prefer = preferCritical(urgent, other, burst);
    const next = (prefer ? urgent : other).shift();
    burst = prefer ? burst + 1 : 0;
    if (next) next(release);
    else active--;
  }
  return async (kind) => {
    if (active < 10) {
      active++;
      return release;
    }
    const queue = kind === 'critical' ? urgent : other;
    const ticket = Promise.withResolvers();
    queue.push(ticket.resolve);
    const timer = setTimeout(() => {
      queue.splice(queue.indexOf(ticket.resolve), 1);
      ticket.reject(Error('priority timeout'));
    }, 5000);
    return ticket.promise.finally(() => clearTimeout(timer));
  };
}

function runner(policy, id) {
  const pools = allocation[policy].map((max, i) => {
    const pool = createMonitoredPostgresPool({ ...options, max, application_name: 'bench-' + id + '-' + i }, 'Factory');
    pool.on('error', (error) => {
      if (error.code !== '57P01') throw error;
    });
    return pool;
  });
  const select = (kind) => (kind === 'critical' ? pools[0] : pools.at(-1));
  const enter = policy === 'priority' ? priorityGate() : async () => () => {};
  return {
    async use(row, fn) {
      const start = now();
      let release = () => {},
        client,
        acquired;
      try {
        release = await enter(row.kind);
        const pool = select(row.kind);
        client = await pool.connect();
        acquired = now();
        await fn(client);
      } catch (error) {
        row.error = error.code ?? error.message;
        throw error;
      } finally {
        client?.release(Boolean(row.error));
        release();
        timing(row, start, acquired);
      }
    },
    connected: () => pools.some((pool) => pool.totalCount > 0),
    close: () => Promise.all(pools.map((pool) => pool.end())),
  };
}

function stats(rows, ms) {
  const values = (key) => rows.map((row) => row[key]).sort((a, b) => a - b);
  const tails = (key) => [0.95, 0.99].map((p) => values(key)[Math.ceil(rows.length * p) - 1]);
  return {
    count: rows.length,
    perSecond: round((rows.length * 1000) / ms),
    timeouts: rows.filter((row) => /timeout/i.test(row.error)).length,
    wait: tails('wait'),
    hold: tails('hold'),
    total: tails('total'),
    longestWait: values('wait').at(-1),
  };
}

async function connections(observer) {
  const { rows } = await observer.query(`SELECT application_name, state, count(*)::int AS n FROM pg_stat_activity
    WHERE datname='usage_fixture' GROUP BY application_name,state`);
  return { count: rows.reduce((n, r) => n + r.n, 0), rows };
}

async function measure(observer, count, use) {
  const samples = [],
    activity = [];
  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  const start = now();
  const execute = (id, kind, operation, fn) => {
    const row = { id, kind, operation, at: round(now() - start) };
    samples.push(row);
    return use(row, fn);
  };
  let done = false;
  async function observe() {
    do {
      activity.push({ at: round(now() - start), ...(await connections(observer)) });
      await delay(3);
    } while (!done);
  }
  const workload = replay(count, execute).finally(() => {
    done = true;
  });
  try {
    await Promise.all([workload, observe()]);
  } finally {
    loop.disable();
  }
  const ms = Math.max(...samples.map((row) => row.at + row.total));
  const peak = Math.max(...activity.map((sample) => sample.count));
  assert(peak > 0 && peak <= 20);
  const classes = Object.groupBy(samples, (row) => row.kind);
  for (const kind of ['critical', 'routine', 'evidence']) assert(classes[kind].length);
  const lastCritical = Math.max(
    ...classes.critical.filter((row) => row.operation === 'checkpoint').map((row) => row.at + row.total)
  );
  const concurrentReads = classes.routine.filter((row) => row.at + row.total < lastCritical).length;
  assert(concurrentReads > 0);
  return {
    ms: round(ms),
    peak,
    concurrentReads,
    loopP99: round(loop.percentile(99) / 1e6),
    classes: Object.fromEntries(Object.entries(classes).map(([key, rows]) => [key, stats(rows, ms)])),
    raw: { samples, activity },
  };
}

async function interruptedQuery(client, id, kind) {
  client.on('error', (error) => {
    if (error.message !== 'Connection terminated unexpectedly' && error.code !== '57P01') throw error;
  });
  const sql =
    kind === 'critical'
      ? 'INSERT INTO bench_checkpoints SELECT $1,13 FROM pg_sleep(3)'
      : 'SELECT id FROM bench_completions, pg_sleep(3) WHERE id=$1';
  await client.query(sql, [id]);
}

async function interrupt(observer, use, count, runners) {
  const attempts = [];
  const probe = (id, kind, operation, fn) => {
    const row = { id, kind, operation };
    attempts.push(row);
    return use(row, fn);
  };
  const pair = (fn) => [0, 1].flatMap((id) => ['critical', 'routine'].map((kind) => fn(id, kind)));
  const pending = Promise.allSettled(
    pair((id, kind) => probe(id, kind, 'in-flight', (c) => interruptedQuery(c, id, kind)))
  );
  await assertActive(observer);
  const start = now();
  await observer.query('ALTER DATABASE usage_fixture ALLOW_CONNECTIONS false');
  try {
    await observer.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='usage_fixture'");
    await pending;
    await waitForDisconnect(runners);
    await Promise.allSettled(pair((id, kind) => probe(id, kind, 'offline', (c) => c.query('SELECT 1'))));
  } finally {
    await observer.query('ALTER DATABASE usage_fixture ALLOW_CONNECTIONS true');
  }
  const restored = now();
  const failures = attempts.length;
  for (const row of attempts) {
    assert.equal(row.error, row.operation === 'offline' ? '55000' : '57P01');
    assert(row.total < 5000);
  }
  await Promise.all(
    pair((id, kind) =>
      probe(id, kind, 'resumed', async (c) => {
        if (kind === 'critical')
          assert.equal((await c.query('INSERT INTO bench_checkpoints VALUES ($1,13)', [id])).rowCount, 1);
        else assert.equal((await c.query('SELECT id FROM bench_completions')).rowCount, count);
      })
    )
  );
  const recovered = now();
  return {
    failures,
    outageMs: round(restored - start),
    recoveryMs: round(recovered - restored),
    elapsedMs: round(recovered - start),
    attempts,
  };
}

async function waitForDisconnect(runners) {
  const connected = () => runners.some((r) => r.connected());
  for (let i = 0; i < 100 && connected(); i++) await delay(10);
  assert(!connected(), 'Pool retained a terminated connection');
}

async function assertActive(observer) {
  for (let i = 0; i < 100; i++) {
    const result = await observer.query(
      "SELECT pid FROM pg_stat_activity WHERE datname='usage_fixture' AND wait_event='PgSleep'"
    );
    if (result.rowCount === 4) return;
    await delay(10);
  }
  assert.fail('Missing active outage probes');
}

async function scenario(observer, policy, count) {
  const runners = [runner(policy, 0), runner(policy, 1)];
  const use = (row, fn) => runners[row.id].use(row, fn);
  const setup = (fn) => use({ id: 0, kind: 'critical' }, fn);
  let result;
  try {
    await setup((c) => seed(c, count));
    const { raw, ...metrics } = await measure(observer, count, use);
    console.log('samples ' + JSON.stringify({ policy, count, ...raw }));
    const outage = await interrupt(observer, use, count, runners);
    let integrity;
    await setup(async (c) => {
      integrity = await verify(c, count);
    });
    result = { policy, count, ...metrics, outage, integrity };
  } finally {
    await Promise.all(runners.map((r) => r.close()));
  }
  for (let i = 0; i < 100 && (await connections(observer)).count; i++) await delay(10);
  result.remaining = (await connections(observer)).count;
  assert.equal(result.remaining, 0);
  console.log('result ' + JSON.stringify(result));
}

const observer = new pg.Client({ ...options, database: 'postgres' });
await observer.connect();
try {
  console.log(
    JSON.stringify({
      baseline: '056c9b8ddb7e72c7ece8b618d10cb6f65e843eaf',
      allocation,
      postgres: (await observer.query('SHOW server_version')).rows[0],
      node: process.version,
    })
  );
  for (const count of [9, 15, 25])
    for (const policy of Object.keys(allocation)) {
      console.log('running', count, policy);
      await scenario(observer, policy, count);
    }
} finally {
  await observer.end();
}

function timing(row, start, acquired) {
  const end = now();
  row.wait = round((acquired ?? end) - start);
  row.hold = round(acquired ? end - acquired : 0);
  row.total = round(end - start);
}
