import { isDeepStrictEqual } from 'node:util';
import { checkIdentity } from './strategy-readiness.mjs';
import { inputDigest } from './stores/coordination.mjs';

async function report(shared, progress) {
  if (!shared || isDeepStrictEqual(shared.group.progress, progress)) return;
  await shared.update({ progress }).catch((error) => {
    if (error.name === 'AbortError') throw error;
  });
}

export function deliveryWait(shared, wait, until) {
  const { phase = shared?.group.pr ? 'CI' : 'Publish', marker } = shared?.group.progress ?? {};
  return report(shared, { phase, marker, wait, ...(until && { until }) });
}

export function verificationStep(shared, revision, step) {
  return report(shared, { phase: 'Verification', marker: inputDigest([revision, step]) });
}

function checkState(check) {
  return inputDigest([
    checkIdentity(check),
    check.status,
    check.state,
    check.conclusion,
    check.checkSuite?.workflowRun?.runAttempt,
  ]);
}

function readinessPhase(error) {
  return error && !error.mergeabilityPending ? 'CI' : 'Merge';
}

function readinessWait(error, checks) {
  if (!error) return;
  const { humanInput = {} } = error;
  if (humanInput.kind === 'pr-review') return 'review';
  if (!checks) return 'unavailable';
}

export function readinessStep({ shared, candidate }, checks, error) {
  if (!shared) return;
  const wait = readinessWait(error, checks);
  if (wait) return deliveryWait(shared, wait);
  const phase = readinessPhase(error);
  const marker = inputDigest([candidate.head, candidate.target, (checks ?? []).map(checkState).sort()]);
  return report(shared, { phase, marker });
}

export async function observeSuite(shared, execute, input) {
  let pending = Promise.resolve();
  let partial = '';
  const completed = new Set();
  const revision = [shared.group.pr?.head, input.args];
  const onProgress = (text, ...args) => {
    input.onProgress(text, ...args);
    const lines = (partial + text).split('\n');
    partial = lines.pop().slice(-1024);
    for (const line of lines) {
      const name = /^(?:PASS|FAIL) ([^:]+): .*\.log$/.exec(line)?.[1];
      if ([!name, completed.has(name)].some(Boolean)) continue;
      completed.add(name);
      pending = pending.then(() => verificationStep(shared, revision, name));
      pending.catch(() => {});
    }
  };
  try {
    return await execute({ ...input, onProgress });
  } finally {
    await pending;
  }
}
