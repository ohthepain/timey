import { setTimeout as delay } from 'node:timers/promises';

const backoff = [250, 500];
const transport = new Set([
  'EPIPE',
  'ETIMEDOUT',
  'RequestTimeout',
  'TimeoutError',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'SlowDown',
  'ServiceUnavailable',
]);
const denied = new Set(['AccessDenied', 'Forbidden', 'EACCES', 'EPERM']);
const integrity = new Set(['BadDigest', 'InvalidDigest', 'ARTIFACT_CORRUPT']);

function transportFailure(code, status) {
  if (transport.has(code)) return code;
  if ([408, 429, 500, 502, 503, 504].includes(status)) return 'HTTP_' + status;
}

function permissionFailure(code, status) {
  if (denied.has(code)) return code;
  if ([401, 403].includes(status)) return 'AccessDenied';
}

function classify({ code, name, $metadata = {} }) {
  return classifyUploadFailure(code || name, $metadata.httpStatusCode);
}

export function classifyUploadFailure(code, status) {
  const permission = permissionFailure(code, status);
  if (permission) return { code: permission, advice: 'Check artifact store permissions.' };
  if (integrity.has(code)) return { code, advice: 'Reconcile the corrupt artifact before resuming.', corrupt: true };
  const transient = transportFailure(code, status);
  if (transient)
    return {
      code: transient,
      advice: 'Check connectivity to the artifact store and retry.',
      transient: true,
    };
  return { code: 'StorageError', advice: 'Check the artifact store configuration.' };
}

function diagnostic({ purpose, operation }, bytes, attempt, failure, wait) {
  const bundle = purpose === 'incremental' ? purpose : 'full';
  const action = wait ? 'Retry in ' + wait + ' ms.' : failure.advice;
  return `Artifact upload failed (${operation}, ${bundle} source checkpoint, ${bytes} bytes, ${failure.code}, ${new Date().toISOString()}, attempt ${attempt}/${backoff.length + 1}). ${action}`;
}

async function reportFailure({ checkpoint, ref }, error, attempt) {
  checkpoint.signal?.throwIfAborted();
  if (!checkpoint.operation) throw error;
  const failure = classify(error);
  const wait = failure.transient && backoff[attempt - 1];
  const message = diagnostic(checkpoint, ref.bytes, attempt, failure, wait);
  await checkpoint.onUploadFailure?.(message, wait);
  return uploadError(message, failure);
}

function uploadError(message, failure) {
  const result = Object.assign(Error(message), {
    code: failure.corrupt ? 'ARTIFACT_CORRUPT' : 'ARTIFACT_UPLOAD_FAILED',
    providerCode: failure.code,
  });
  if (!failure.transient) throw result;
  return result;
}

async function tryUpload({ checkpoint, inspect, put }) {
  checkpoint.signal?.throwIfAborted();
  if (await inspect()) return;
  checkpoint.operation = null;
  await checkpoint.beforeUpload?.();
  checkpoint.signal?.throwIfAborted();
  await put();
}

async function reconcile(context, attempt, failure) {
  if (context.checkpoint.operation !== 'PutObject') throw failure;
  context.checkpoint.signal?.throwIfAborted();
  try {
    if (await context.inspect()) return;
  } catch (error) {
    throw await reportFailure(context, error, attempt);
  }
  throw failure;
}

export async function recoverCheckpointUpload(context) {
  const { checkpoint } = context;
  for (let attempt = 1; ; attempt++) {
    try {
      return await tryUpload(context);
    } catch (error) {
      const failure = await reportFailure(context, error, attempt);
      const wait = backoff[attempt - 1];
      if (!wait) return reconcile(context, attempt, failure);
      await delay(wait, undefined, { signal: checkpoint.signal });
    }
  }
}
