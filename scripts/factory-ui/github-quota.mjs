import { githubFailureDetails } from './github-failure.mjs';
import { randomUUID } from 'node:crypto';
import { localQuota, recordGitHubUsage } from './github-call-history.mjs';

const projects = new Map();
const reads = new Map();

export function registerGitHubCoordination(root, coordination) {
  // A Git-backed store itself calls GitHub to read and commit records.
  if (coordination.records.kind === 'git') projects.delete(root);
  else projects.set(root, coordination);
}

function quotaError(resource, retryAt, retry) {
  return Object.assign(
    Error(`GitHub ${resource} rate limit. Waiting until ${new Date(retryAt).toISOString()} to retry.`),
    { code: 'GITHUB_QUOTA', retryAt, retry }
  );
}

function seconds(value) {
  return /^\d+$/.test(value) && Number(value) < 1e12 ? Number(value) * 1000 : 0;
}

function quotaResource(value, fallback) {
  return /^[a-z_]{1,50}$/.test(value ?? '') ? value : fallback;
}

function quotaHeaders(headers, resource) {
  const get = (name) => headers?.get?.(name);
  const remaining = get('x-ratelimit-remaining');
  const reported = get('x-ratelimit-resource');
  return {
    resource: quotaResource(reported, resource),
    remaining: /^\d+$/.test(remaining) ? Number(remaining) : null,
    resetAt: seconds(get('x-ratelimit-reset')) || null,
    retryAfter: get('retry-after'),
  };
}

function nextAttempt(info, now, retry) {
  const after = info.retryAfter;
  const instructed = /^\d+$/.test(after) ? now + seconds(after) : Date.parse(after);
  const reset = info.remaining === 0 ? info.resetAt : 0;
  const deadline = Math.max(...[instructed, reset].filter(Number.isFinite));
  return deadline > now ? deadline : now + Math.min(900000, 60000 * 2 ** retry);
}

async function limited(response, info) {
  if (response.status === 429 || response.rateLimited) return true;
  if (response.status !== 403) return false;
  return forbiddenByQuota(response, info);
}

async function forbiddenByQuota(response, info) {
  if (info.remaining === 0 || info.retryAfter) return true;
  return /rate limit|abuse detection/i.test(
    await response
      .clone?.()
      .text()
      .catch(() => '')
  );
}

async function change(store, key, transition) {
  const { value: current, revision = null } = (await store.get(key)) ?? {};
  const value = transition(current);
  if (!value) return;
  if (await commitQuota(store, { key, revision }, value)) return value;
  return change(store, key, transition);
}

async function commitQuota(store, expected, value) {
  try {
    await store.commit(randomUUID(), [expected], [{ key: expected.key, value }]);
    return true;
  } catch (error) {
    if (error.code !== 'STORE_CONFLICT') throw error;
    return false;
  }
}

function account(ctx, outcome, details = {}) {
  const { installationId, resource, operation, endpoint, repository, issueId, pr, retry, store } = ctx;
  recordGitHubUsage({
    at: ctx.now(),
    installationId,
    resource,
    runner: store.runnerId,
    operation,
    endpoint,
    repository,
    issueId,
    pr,
    retry,
    outcome,
    ...details,
  });
}

async function admission(ctx) {
  const { key, store, now, resource } = ctx;
  return change(store, key, (state = {}) => {
    if (!state.retryAt) return;
    ctx.retry = state.retry;
    if (state.retryAt > now()) {
      const retryAt = state.probe ? Math.min(now() + 1000, state.retryAt) : state.retryAt;
      account(ctx, 'suppressed', { retryAt });
      throw quotaError(resource, retryAt, ctx.retry);
    }
    return { ...state, probe: randomUUID(), retryAt: now() + 150000 };
  });
}

async function throttle(ctx, info) {
  const key = 'github-quota/' + ctx.installationId + '/' + info.resource;
  const saved = await change(ctx.store, key, ({ retry = 0, probe, retryAt: prior = 0 } = {}) => {
    const retryAt = nextAttempt(info, ctx.now(), retry);
    const previous = probe ? 0 : prior;
    return { retry: retry + 1, retryAt: Math.max(previous, retryAt) };
  });
  return saved.retryAt;
}

function outcome(response, rejected) {
  if (!response.status) return 'failed';
  return response.ok && !rejected ? 'success' : 'rejected';
}

function transportDetails(status, error) {
  if (!status && error) return githubFailureDetails(error);
}

async function observe(ctx, response, error) {
  const { status, endpoint = ctx.endpoint } = response;
  const info = quotaHeaders(response.headers, ctx.resource);
  const rejected = await limited(response, info);
  const retryAt = rejected || info.remaining === 0 ? await throttle(ctx, info) : null;
  const { resource, remaining, resetAt } = info;
  account(ctx, outcome(response, rejected), {
    status,
    resource,
    remaining,
    resetAt,
    retryAt,
    endpoint,
    ...transportDetails(status, error),
  });
  if (rejected) throw quotaError(resource, retryAt, ctx.retry);
}

function trackRetry(ctx, error) {
  if (Object.isExtensible(error)) error.retry = ctx.retry;
}

function releaseProbe(ctx, lease, failed = false) {
  if (!lease) return;
  const next = failed ? { retry: lease.retry, retryAt: ctx.now() + 60000 } : { retry: 0 };
  return change(ctx.store, ctx.key, (state) => (state?.probe === lease.probe ? next : undefined));
}

async function execute(ctx, send) {
  const lease = await admission(ctx);
  let response;
  try {
    response = await send();
  } catch (error) {
    trackRetry(ctx, error);
    account(ctx, 'failed', githubFailureDetails(error));
    await releaseProbe(ctx, lease, true);
    throw error;
  }
  const { pages = [response] } = response;
  trackRetry(ctx, response.error);
  for (const page of pages) await observe(ctx, page, response.error);
  await releaseProbe(ctx, lease);
  return response;
}

export async function githubQuotaRequest(options, send) {
  const { root, installationId, resource = 'core', now = Date.now, readKey } = options;
  const key = 'github-quota/' + installationId + '/' + resource;
  const { coordination: store = projects.get(root) ?? localQuota } = options;
  const ctx = { ...options, store, key, resource, now, retry: 0 };
  if (!readKey) return execute(ctx, send);
  const identity = JSON.stringify([key, options.repository, readKey]);
  const pending = reads.get(identity);
  if (pending) {
    account(ctx, 'suppressed', { reason: 'in-flight' });
    return pending.then((value) => value.clone?.() ?? value);
  }
  const request = execute(ctx, send).finally(() => reads.delete(identity));
  reads.set(identity, request);
  return request;
}
