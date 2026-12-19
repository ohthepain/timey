import { isPlanProfile } from './chatgpt-plan-store.mjs';
import { creditBalance } from './codex-credits.mjs';
import { defaultCodexCredentialVersion, codexCredentialVersion } from './codex-authentication.mjs';
import { acquireCodexMetadata, CodexAccountConnection } from './codex-account.mjs';

const lifetime = 2 * 60 * 1000;
const quotas = new Map();

function windowView(window) {
  if (!Number.isFinite(window?.usedPercent)) return null;
  return {
    remainingPercent: Math.max(0, Math.min(100, 100 - window.usedPercent)),
    durationMinutes: window.windowDurationMins ?? null,
    resetsAt: window.resetsAt ?? null,
  };
}

function limitView(limit) {
  return {
    id: limit.limitId,
    label: limit.limitName || (limit.limitId === 'codex' ? 'Codex' : limit.limitId) || 'Codex',
    windows: [windowView(limit.primary), windowView(limit.secondary)].filter(Boolean),
  };
}

async function fetchQuota(connect) {
  const connection = connect();
  try {
    await connection.ready();
    const { account } = await connection.call('account/read', { refreshToken: false }, null, 8000);
    if (account?.type !== 'chatgpt') {
      return { status: account?.type === 'apiKey' ? 'api-key' : 'no-chatgpt-account' };
    }
    const result = await connection.call('account/rateLimits/read', {}, null, 8000);
    const buckets = Object.values(result.rateLimitsByLimitId ?? {});
    if (!buckets.length && result.rateLimits) buckets.push(result.rateLimits);
    return {
      status: 'available',
      credits: creditBalance(result),
      plan: account.planType ?? null,
      limits: buckets.map(limitView).filter(({ windows }) => windows.length),
    };
  } finally {
    connection.close();
  }
}

function quotaFor(root) {
  const quota = quotas.get(root) ?? {};
  quotas.set(root, quota);
  return quota;
}

function quotaForConnection(root, profile) {
  const credential = profile
    ? [profile.credentialRef, codexCredentialVersion(root, profile)]
    : defaultCodexCredentialVersion(root);
  return quotaFor(JSON.stringify([root, credential]));
}

function fresh(snapshot) {
  return snapshot && Date.now() - snapshot.checkedAt < lifetime;
}

export function readCodexQuota({
  root,
  profile,
  force = false,
  connect = () => (profile ? acquireCodexMetadata(root, profile) : new CodexAccountConnection(root)),
} = {}) {
  if (isPlanProfile(root, profile)) return { status: 'unavailable', checkedAt: Date.now() };
  return cachedQuota(quotaForConnection(root, profile), force, connect);
}

function cachedQuota(quota, force, connect) {
  if (quota.pending) return quota.pending;
  if (!force && fresh(quota.snapshot)) return quota.snapshot;
  quota.pending = fetchQuota(connect)
    .catch(() => ({ status: 'unavailable' }))
    .then((value) => (quota.snapshot = { ...value, checkedAt: Date.now() }))
    .finally(() => {
      quota.pending = undefined;
    });
  return quota.pending;
}
