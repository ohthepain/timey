import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { postgresContext } from './postgres-context.mjs';
import { postgresObserver } from './postgres-observer.mjs';

const operations = new Set([
  'Access Factory database',
  'Access Factory telemetry',
  'Read Postgres disk usage',
  'Test Postgres server connection',
  'Create Factory database',
  'Initialize Postgres artifact store',
  'Write retained artifact',
  'Read retained artifact',
  'Delete retained artifact',
  'List retained artifacts',
  'Initialize Postgres record store',
  'Prepare Postgres record index',
  'Prepare pending operation index',
  'Read Factory store receipt',
  'Scan retained store payloads',
  'Scan retained issue payloads',
  'Count retained artifact references',
  'List released artifact uploads',
  'Rebuild artifact retention index',
  'Retire Factory store receipts',
  'Read Factory store snapshot',
  'Read Factory store record',
  'Read Factory store records',
  'List Factory store records',
  'Check Boss inbox revision',
  'List Boss messages',
  'List pending Factory operations',
  'Remember finished Factory operations',
  'Commit Factory store records',
]);

function read(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, dropped: 0, incidents: [] };
  }
}

function retain(data, incident, insert) {
  const index = data.incidents.findIndex((item) => item.waitId === incident.waitId);
  if (index >= 0) data.incidents[index] = incident;
  else if (insert) data.incidents.push(incident);
  else return false;
  if (data.incidents.length > 8) {
    data.incidents.shift();
    data.dropped++;
  }
  return true;
}

function save(root, incident, insert = false) {
  try {
    const path = join(
      root,
      '.issues/factory-ui/flow-evidence',
      incident.attemptId ?? '_background',
      'postgres-incidents.json'
    );
    const data = read(path);
    if (!retain(data, incident, insert)) return;
    writeSnapshot(path, data);
  } catch {
    // Evidence must never replace a driver result, including on a full disk.
  }
}

function writeSnapshot(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
}

function counts({ totalCount, idleCount, waitingCount }) {
  return { totalCount, idleCount, waitingCount };
}

function timeline(pool) {
  const samples = [];
  const events = [];
  let previous = performance.now();
  function sample() {
    const now = performance.now();
    samples.push({ type: 'sample', at: Date.now(), loopDelayMs: Math.max(0, now - previous - 200), ...counts(pool) });
    previous = now;
    if (samples.length > 152) samples.shift();
  }
  const timer = setInterval(sample, 200).unref();
  return {
    stop: () => clearInterval(timer),
    add(type, details) {
      events.push({ type, at: Date.now(), ...details });
      if (events.length > 512) events.shift();
    },
    snapshot(at) {
      if (performance.now() - previous >= 200) sample();
      return [...samples, ...events].filter((event) => event.at >= at - 30000).sort((a, b) => a.at - b.at);
    },
  };
}

function occupied(holders, at) {
  return Array.from(holders.values(), ({ identity, checkoutId, pid, checkedOutAt }) => ({
    ...identity,
    checkoutId,
    pid,
    checkedOutAt,
    ageMs: at - checkedOutAt,
    releasedAt: null,
  }));
}

export function postgresIncidents(pool, options, root) {
  const poolId = randomUUID();
  const history = timeline(pool);
  const observe = postgresObserver(options);
  const holders = new Map();
  const recent = [];
  let sequence = 0;

  function snapshot(wait, outcome) {
    const at = Date.now();
    const incident = {
      ...wait.identity,
      poolId,
      limit: pool.options.max,
      startedAt: wait.startedAt,
      at,
      ...counts(pool),
      holders: occupied(holders, at),
      history: history.snapshot(at),
      observations: [],
      outcome,
      waitMs: performance.now() - wait.start,
    };
    wait.incident = incident;
    recent.push(incident);
    if (recent.length > 64) recent.shift();
    if (outcome === 'pending') save(root, incident, true);
    observe(incident.holders, (result) => {
      incident.observations.push(result);
      save(root, incident);
    });
    return incident;
  }

  function begin(operation, automatic) {
    const identity = {
      ...postgresContext(),
      operation: operations.has(operation) ? operation : 'Access Factory database',
      waitId: poolId + '-' + ++sequence,
    };
    const wait = { identity, start: performance.now(), startedAt: Date.now(), automatic };
    history.add('wait', identity);
    wait.timer = setTimeout(() => snapshot(wait, 'pending'), 250).unref();
    return wait;
  }

  function finish(wait, outcome, waitMs) {
    const insert = !wait.incident;
    const incident = wait.incident ?? snapshot(wait, outcome);
    Object.assign(incident, { outcome, waitMs, finishedAt: Date.now() });
    save(root, incident, insert);
  }

  function acquired(wait, client, failure) {
    clearTimeout(wait.timer);
    const waitMs = performance.now() - wait.start;
    const outcome = failure ?? 'acquired';
    history.add('acquire', { waitId: wait.identity.waitId, waitMs, outcome, ...counts(pool) });
    if ([wait.incident, failure, waitMs >= 250].some(Boolean)) finish(wait, outcome, waitMs);
    if (!client) return;
    const checkoutId = ++sequence;
    const pid = client.processID;
    const checkedOutAt = Date.now();
    holders.set(client, { ...wait, checkoutId, pid, checkedOutAt, queryStart: performance.now(), waitMs });
    history.add('checkout', { ...wait.identity, checkoutId, pid });
  }

  function disconnected(client, failure) {
    const holder = holders.get(client);
    if (holder) recordLoss(holder, failure);
  }

  function query(client, start, failure) {
    const holder = holders.get(client);
    if (!holder) return;
    history.add('query', { checkoutId: holder.checkoutId, durationMs: performance.now() - start, failure });
    if (failure) recordLoss(holder, failure);
  }

  function recordLoss(holder, failure) {
    if (holder.failed) return;
    holder.failed = true;
    const insert = !holder.incident;
    const incident = holder.incident ?? snapshot(holder, failure);
    Object.assign(incident, { failure, waitMs: holder.waitMs, finishedAt: Date.now() });
    save(root, incident, insert);
  }

  function release(client, failure) {
    const holder = holders.get(client);
    if (!holder) return;
    if (holder.automatic) query(client, holder.queryStart, failure);
    holders.delete(client);
    const releasedAt = Date.now();
    history.add('release', {
      ...holder.identity,
      pid: holder.pid,
      checkoutId: holder.checkoutId,
      ageMs: releasedAt - holder.checkedOutAt,
    });
    retainRelease(holder.checkoutId, releasedAt);
  }

  function retainRelease(checkoutId, releasedAt) {
    for (const incident of recent) {
      const match = incident.holders.find((item) => item.checkoutId === checkoutId);
      if (match) {
        match.releasedAt = releasedAt;
        save(root, incident);
      }
    }
  }
  return { begin, acquired, query, disconnected, release, stop: history.stop };
}
