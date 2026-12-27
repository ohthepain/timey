const suiteExtensionMs = 5 * 60 * 1000;
const earlyChecksGraceMs = 15 * 60 * 1000;
const hardWaitMs = 30 * 60 * 1000;

export function startMergeWait(head, initialMs, now = Date.now) {
  const startedAt = now();
  return {
    head,
    now,
    initialDeadline: startedAt + initialMs,
    cap: startedAt + hardWaitMs,
    completed: new Set(),
    earlyChecksGrace: 0,
    finalPoll: false,
  };
}

function recordProgress(wait, progress, now) {
  if (progress?.head !== wait.head) return;
  for (const suite of progress.completedSuites) wait.completed.add(suite);
  recordEarlyChecksGrace(wait, progress, now);
}

function recordEarlyChecksGrace(wait, progress, now) {
  if (now >= wait.initialDeadline && progress.earlyChecksRunning) wait.earlyChecksGrace = earlyChecksGraceMs;
}

export function observeMergeWait(wait, progress) {
  const now = wait.now();
  recordProgress(wait, progress, now);
  const deadline = Math.min(wait.initialDeadline + wait.completed.size * suiteExtensionMs, wait.cap);
  const remaining = deadline + wait.earlyChecksGrace - now;
  if (remaining > 0) {
    wait.finalPoll = false;
    return { kind: 'wait', remaining };
  }
  if (wait.finalPoll) return { kind: 'timeout' };
  wait.finalPoll = true;
  return { kind: 'refresh' };
}

export function readinessPoll(baseMs) {
  let prior;
  let interval;
  return ({ message, ciProgress }) => {
    const observation = JSON.stringify([message, ciProgress]);
    interval = observation === prior ? Math.min(60_000, interval * 2) : baseMs;
    prior = observation;
    return interval;
  };
}
