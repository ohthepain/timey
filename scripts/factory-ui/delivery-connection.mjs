import { deliveryWait } from './delivery-signals.mjs';
import { transientDatabase } from './stores/availability.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { redactValue } from './activity.mjs';
import { git, requireThat } from './common.mjs';
import { blockerRepairPolicy, infrastructureFailure, permissionFailure } from './strategy-repair.mjs';

const timeoutMs = 30000;
const backoff = Array.from({ length: blockerRepairPolicy.infrastructureRetries }, (_, index) => 1000 * 2 ** index);

export function transportFailure(error) {
  if (
    [transientDatabase(error), error.deliveryRecovery, error.deliveryNotDispatched].some(Boolean) ||
    ['AbortError', 'MergeRefConflict'].includes(error.name) ||
    permissionFailure(error)
  )
    return false;
  return transientDiagnostic(error);
}

function transientDiagnostic(error) {
  const stderr = [error.stderr, error.commandOutput, error.cause?.code].filter(Boolean).join('\n');
  if (permissionFailure({ message: stderr })) return false;
  return infrastructureFailure({ ...error, message: error.message, stderr }) || disconnectedGit(stderr, error);
}

function disconnectedGit(stderr, error) {
  return (
    error.killed === true ||
    error.name === 'TimeoutError' ||
    /connection (closed|refused)|network is unreachable|broken pipe|remote end hung up unexpectedly|unexpected (disconnect|eof)|early eof|ssl_read|timeout/i.test(
      stderr
    )
  );
}

function diagnostic(error) {
  const output = error.commandOutput?.trim().split('\n').slice(-4).join('\n').slice(-1200);
  return redactValue(output ? `${error.message} ${output}` : error.message);
}

function reportUnavailable(error, operation, uncertain) {
  const message = diagnostic(error);
  error.message = `Connection recovery paused during ${operation}. ${message}`;
  error.deliveryRecovery = { operation, outcome: uncertain ? 'uncertain' : 'unavailable', message };
  return error;
}

function protectUpdate(boss, attempt, operation, request) {
  let marked = false;
  async function begin() {
    await boss.beginUpdate(attempt, { operation, ...request.update });
    marked = true;
  }
  async function end(confirmed = true) {
    if (!marked) return;
    await boss.endUpdate(attempt, confirmed);
    marked = false;
  }
  return {
    ...request,
    async observe() {
      const observed = await request.observe();
      if (marked && !observed)
        throw reportUnavailable(Error('The original write may still land. Check GitHub.'), operation, true);
      await end();
      return observed;
    },
    async write() {
      if (!request.beforeMerge) await begin();
      try {
        const result = await request.write(begin);
        await end();
        return result;
      } catch (error) {
        if (error.deliveryNotDispatched) await end(false);
        throw error;
      }
    },
  };
}

export function deliveryConnection(
  { signal = new AbortController().signal, onProgress = () => {}, waitAtCheckpoint, attempt },
  wait = delay,
  boss,
  shared
) {
  async function retry(operation, request, uncertain = () => false, index = 0) {
    signal.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      if (error.code === 'GITHUB_QUOTA') {
        await waitForQuota(error);
        return retry(operation, request, uncertain, index);
      }
      await waitForRetry(operation, error, uncertain, index);
      return retry(operation, request, uncertain, index + 1);
    }
  }

  async function waitForQuota(error) {
    signal.throwIfAborted();
    if (shared) await deliveryWait(shared, 'cooldown', new Date(error.retryAt).toISOString());
    onProgress(error.message + '\n', true);
    const pause = () => wait(Math.max(1, error.retryAt - Date.now()), undefined, { signal });
    if (waitAtCheckpoint) await waitAtCheckpoint(error.message, pause);
    else await pause();
  }

  async function waitForRetry(operation, error, uncertain, index) {
    signal.throwIfAborted();
    if (!transportFailure(error)) throw error;
    const milliseconds = backoff[index];
    if (milliseconds === undefined) throw reportUnavailable(error, operation, uncertain());
    onProgress(
      `Temporary connection failure during ${operation}; retrying in ${milliseconds / 1000}s: ${diagnostic(error)}\n`,
      true
    );
    await wait(milliseconds, undefined, { signal });
  }

  function reconcile(operation, request) {
    const {
      write,
      observe,
      validate = () => {},
      resume = false,
    } = boss && request.update ? protectUpdate(boss, attempt.id, operation, request) : request;
    let uncertain = resume;
    return retry(
      operation,
      async () => {
        const replaying = uncertain;
        const observed = replaying && (await observe());
        if (observed) return observed;
        await validate(replaying);
        uncertain = true;
        return write();
      },
      () => uncertain
    );
  }

  return { read: retry, reconcile };
}

export function resumeDeliveryWrite(ctx, operation) {
  const attempts = ctx.block.attempts ?? [];
  const lastComplete = attempts.findLastIndex(({ status }) => status === 'completed');
  return attempts
    .slice(lastComplete + 1)
    .filter((attempt) => !attempt.invalidatedAt)
    .map(({ result }) => result?.deliveryRecovery)
    .filter(Boolean)
    .some((recovery) => recovery.operation === operation && recovery.outcome === 'uncertain');
}

export async function executeDeliveryGit(execute, input) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await execute({ ...input, signal: AbortSignal.any([input.signal, timeout]) });
  } catch (error) {
    if (!input.signal.aborted && timeout.aborted) {
      throw Object.assign(Error('The Git connection timed out.'), { code: 'ETIMEDOUT', evidence: error.evidence });
    }
    throw error;
  }
}

function remoteHead(workspace, { remote, branch }, invoke) {
  const url = git(workspace.checkout, 'remote', 'get-url', '--push', remote);
  return readRemoteHead(invoke, url, branch);
}

async function readRemoteHead(invoke, url, branch) {
  const ref = 'refs/heads/' + branch;
  const result = await invoke('git', ['ls-remote', '--refs', url, ref]);
  requireThat(typeof result === 'string', 'Could not verify the remote issue branch.');
  const line = result.trim();
  if (!line) return null;
  const [head, actualRef] = line.split('\t');
  requireThat(
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) && actualRef === ref,
    'Could not verify the remote issue branch.'
  );
  return head;
}

export function recoverDeliveryPush(
  connection,
  { workspace, remote, before, head, invoke, revalidate, validateRemote, resume, target, pr }
) {
  const branch = workspace.branch;
  return connection.reconcile('Git push', {
    update: { branch, head, before, target, pr },
    resume,
    async validate(replaying) {
      if (before) git(workspace.checkout, 'merge-base', '--is-ancestor', before, head);
      await revalidate?.(replaying);
    },
    write: () => {
      const ref = 'refs/heads/' + branch;
      return invoke('git', ['push', remote, head + ':' + ref, '--force-with-lease=' + ref + ':' + (before ?? '')]);
    },
    async observe() {
      validateRemote();
      const actual = await remoteHead(workspace, { remote, branch }, invoke);
      if (actual === head) return true;
      requireThat(
        actual === (before ?? null),
        'The remote issue branch changed. Review the current branch before retrying the push.'
      );
      return false;
    },
  });
}
