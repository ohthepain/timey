import pg from 'pg';

function backend(row) {
  return {
    pid: row.pid,
    transactionAgeMs: row.age,
    waitEventType: row.wait_event_type,
    waitEvent: row.wait_event,
    blockingPids: row.blockers,
  };
}

function visibility(rows, pids) {
  if (rows.some((row) => !row.state)) return 'restricted';
  return rows.length === pids.length ? 'ok' : 'missing';
}

async function inspect(options, pids) {
  const client = new pg.Client({
    ...options,
    connectionTimeoutMillis: 1000,
    statement_timeout: 750,
    query_timeout: 1000,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const { rows } = await client.query(
      `SELECT pid, state, wait_event_type, wait_event,
        (EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))*1000)::float8 AS age,
        (pg_blocking_pids(pid))[1:32] AS blockers
       FROM pg_catalog.pg_stat_activity WHERE pid = ANY($1::int[])`,
      [pids]
    );
    const status = visibility(rows, pids);
    return { status, backends: rows.map(backend) };
  } catch (error) {
    return { status: error.code === '42501' ? 'restricted' : 'unavailable', backends: [] };
  } finally {
    await client.end().catch(() => {});
  }
}

export function postgresObserver(options) {
  let pending;
  return (holders, complete) => {
    const key = holders.map((holder) => holder.checkoutId).join(',');
    if (pending) {
      if (pending.key !== key || pending.listeners.length >= 64) {
        complete({ at: Date.now(), status: 'busy', backends: [] });
      } else pending.listeners.push(complete);
      return;
    }
    pending = { key, listeners: [complete] };
    const pids = holders.map((holder) => holder.pid).filter(Number.isInteger);
    void inspect(options, pids)
      .catch(() => ({ status: 'unavailable', backends: [] }))
      .then((result) => {
        const { listeners } = pending;
        pending = undefined;
        const observation = { at: Date.now(), ...result };
        for (const listener of listeners) listener(observation);
      });
  };
}
