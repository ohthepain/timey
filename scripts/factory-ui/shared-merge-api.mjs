import { setTimeout as wait } from 'node:timers/promises';
import { requireThat } from './common.mjs';

const version = ['-H', 'X-GitHub-Api-Version: 2026-03-10'];
const endpoint = (provider, pr) => `repos/${provider.config.repository}/pulls/${pr}/merge-async`;

function pendingIdentity(details, head) {
  requireThat(
    [
      /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(details.uuid),
      details.expected_head_sha === head,
      details.merge_method === 'merge',
      details.merge_action === 'direct_merge',
      details.bypass_rules === false,
    ].every(Boolean),
    'Conflicting asynchronous merge. Inspect the original request.'
  );
  return details.uuid;
}

export async function readMergeResult(provider, { pr, head, uuid }, signal) {
  const result = JSON.parse(
    await provider.gh(['api', endpoint(provider, pr) + '/' + encodeURIComponent(uuid), ...version], undefined, signal)
  );
  if (result.status === 'pending')
    requireThat(pendingIdentity(result.details, head) === uuid, 'GitHub returned another merge request.');
  return result;
}

export async function requestDirectMerge(provider, pr, head, save, signal) {
  const asyncMerge = save && provider.config.asyncMerge !== false;
  const result = await submit(provider, pr, head, asyncMerge);
  if (!asyncMerge) return result;
  return confirmRequest(provider, pr, head, save, result, signal);
}

async function submit(provider, pr, head, asyncMerge) {
  const route = asyncMerge ? endpoint(provider, pr) : `repos/${provider.config.repository}/pulls/${pr}/merge`;
  const options = asyncMerge ? [...version, '-f', 'merge_action=direct_merge', '-F', 'bypass_rules=false'] : [];
  try {
    return JSON.parse(
      await provider.gh(['api', route, '--method', 'PUT', '-f', 'sha=' + head, '-f', 'merge_method=merge', ...options])
    );
  } catch (error) {
    error.mergeFailed = [400, 405, 422].includes(error.githubStatus);
    throw error;
  }
}

async function pollRequest(provider, intent, signal) {
  let delay = 500;
  for (;;) {
    signal.throwIfAborted();
    const result = await readMergeResult(provider, intent, signal);
    if (result.status !== 'pending') return result;
    await wait(delay, undefined, { signal });
    delay = Math.min(delay * 2, 3000);
  }
}

async function awaitConfirmation(provider, intent, signal) {
  const deadline = AbortSignal.timeout(30000);
  const polling = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    return await pollRequest(provider, intent, polling);
  } catch (error) {
    signal?.throwIfAborted();
    if (!deadline.aborted) throw error;
    return { status: 'pending' };
  }
}

async function confirmRequest(provider, pr, head, save, result, signal) {
  if (result.status === 'pending') {
    const uuid = pendingIdentity(result.details, head);
    await save({ uuid, status: 'pending' });
    result = await awaitConfirmation(provider, { pr, head, uuid }, signal);
  }
  if (result.status === 'merged') return { merged: true, sha: result.details.sha };
  if (result.status === 'enqueued') await save({ status: 'enqueued' });
  throw Object.assign(Error('GitHub merge ' + result.status + '. Check the original PR in Boss.'), {
    mergeFailed: result.status === 'failed',
  });
}
