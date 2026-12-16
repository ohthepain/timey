import { creditBalance } from './codex-credits.mjs';
import { digest } from './common.mjs';
import { quotaAvailability, readProviderConfig } from './provider-config.mjs';

const catalogs = new WeakMap();
const allowances = new Map();

function nextCursor(page, cursors) {
  const cursor = page.nextCursor;
  if (!cursor) return null;
  if (cursors.has(cursor) || cursors.size >= 20) throw Error('Codex returned an invalid model catalog.');
  cursors.add(cursor);
  return cursor;
}
async function models(connection) {
  const ids = new Set(),
    cursors = new Set();
  let cursor = null;
  do {
    const page = await connection.call('model/list', { limit: 100, cursor });
    page.data.forEach((entry) => ids.add(entry.model || entry.id));
    cursor = nextCursor(page, cursors);
  } while (cursor);
  return ids;
}

async function advertised(connection, model) {
  let catalog = catalogs.get(connection);
  if (!catalog || Date.now() >= catalog.expires) {
    catalog = { expires: Date.now() + 300000, value: models(connection) };
    catalogs.set(connection, catalog);
  }
  try {
    return (await catalog.value).has(model);
  } catch (error) {
    catalogs.delete(connection);
    throw error;
  }
}

async function quota(connection) {
  const result = await connection.call('account/rateLimits/read', {});
  const pools = Object.values(result.rateLimitsByLimitId || {});
  if (!pools.length && result.rateLimits) pools.push(result.rateLimits);
  const known = pools.filter((pool) => !pool.limitId || pool.limitId === 'codex');
  return {
    credits: creditBalance(result),
    complete: known.length === pools.length,
    windows: known.flatMap((pool) =>
      [pool.primary, pool.secondary].filter(Boolean).map((window) => ({
        remainingPercent: Number.isFinite(window.usedPercent) ? Math.max(0, 100 - window.usedPercent) : null,
        checkedAt: Date.now(),
        resetsAt: window.resetsAt,
      }))
    ),
  };
}

function accountPool(account) {
  if (account.type !== 'chatgpt') return null;
  const key = digest(JSON.stringify([account.email.trim().toLowerCase(), account.id ?? null]));
  let pool = allowances.get(key);
  if (!pool) allowances.set(key, (pool = { watches: new Set() }));
  return pool;
}

function paused(reason) {
  return Object.assign(Error(reason), { code: 'PROVIDER_PAUSED', turnRejected: true });
}

function checkPolicy(policy, model, value, allowCredits) {
  if (!policy) return;
  if (![policy.active, policy.enabled.includes(model)].every(Boolean))
    throw paused('The project disabled this OpenAI model.');
  const result = quotaAvailability({ ...policy, allowCredits }, value, model);
  if (!['available', 'warning', 'unmonitored'].includes(result.status)) throw paused(result.reason);
}

async function refresh(pool, connection) {
  if (!pool.pending)
    pool.pending = quota(connection)
      .catch(() => ({ windows: [] }))
      .then((value) => {
        pool.value = value;
        for (const watch of pool.watches) watch.enforce();
      })
      .finally(() => {
        pool.pending = null;
      });
  await pool.pending;
}

export async function guardCodexProfileWork(root, model, stop, connection) {
  const account = await connection.authentication.verify((method, params) => connection.call(method, params));
  if (!(await advertised(connection, model))) throw paused('The selected Codex account does not advertise this model.');
  const pool = accountPool(account);
  if (pool) await refresh(pool, connection);
  enforcePolicies();
  function enforcePolicies() {
    for (const policy of [connection.codexPolicy, readProviderConfig(root)?.providers.codex])
      checkPolicy(policy, model, pool?.value, connection.profile?.allowCredits === true);
  }
  let failure;
  const watch = {
    enforce() {
      if (failure) return;
      try {
        enforcePolicies();
      } catch (error) {
        failure = error;
        void Promise.resolve()
          .then(() => stop(error))
          .catch(() => {});
      }
    },
  };
  pool?.watches.add(watch);
  const timer = setInterval(() => {
    if (pool) void refresh(pool, connection);
    else watch.enforce();
  }, 30000);
  timer.unref();
  return {
    assert() {
      if (failure) throw failure;
    },
    close() {
      clearInterval(timer);
      pool?.watches.delete(watch);
    },
  };
}
