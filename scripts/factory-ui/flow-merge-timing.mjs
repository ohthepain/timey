import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, git, writeJson } from './common.mjs';
import { githubCheckRuns } from './flow-ci-evidence.mjs';
import { storeUnavailable } from './stores/availability.mjs';

const now = () => new Date().toISOString();
const runnerRevision = startupRevision();

function startupRevision() {
  try {
    return git(import.meta.dirname, 'rev-parse', 'HEAD');
  } catch {
    return null;
  }
}

function elapsed(startedAt, finishedAt) {
  const duration = Date.parse(finishedAt) - Date.parse(startedAt);
  return duration >= 0 ? duration : null;
}

function timed(interval) {
  const { startedAt = null, finishedAt = null } = interval;
  const elapsedMs = elapsed(startedAt, finishedAt);
  return {
    ...interval,
    startedAt,
    finishedAt,
    elapsedMs,
    ...(elapsedMs === null && {
      unknown:
        Number.isFinite(Date.parse(startedAt)) && Number.isFinite(Date.parse(finishedAt))
          ? 'timestamps out of order'
          : 'missing start or finish timestamp',
    }),
  };
}

function unknownGaps(startedAt, finishedAt, intervals) {
  let cursor = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  const gaps = [];
  const window = intervals
    .map((interval) => [
      Math.max(cursor, Date.parse(interval.startedAt)),
      Math.min(end, Date.parse(interval.finishedAt)),
    ])
    .filter(([start, finish]) => start < finish)
    .sort(([a], [b]) => a - b);
  for (const [start, finish] of window) {
    if (cursor < start) gaps.push([cursor, start]);
    cursor = Math.max(cursor, finish);
  }
  if (cursor < end) gaps.push([cursor, end]);
  return gaps.map(([start, finish]) =>
    timed({
      phase: 'unattributed',
      startedAt: new Date(start).toISOString(),
      finishedAt: new Date(finish).toISOString(),
      unknown: 'no complete phase observation covers this time',
    })
  );
}

export function summarizeMergeTiming({ attemptId, startedAt, finishedAt, intervals, ...metadata }) {
  const phases = intervals.map((interval, index) =>
    timed({ attemptId, id: `${attemptId}:interval:${index + 1}`, ...interval })
  );
  const elapsedMs = elapsed(startedAt, finishedAt);
  const gaps = elapsedMs === null ? [] : unknownGaps(startedAt, finishedAt, phases);
  const unclassifiedMs = elapsedMs === null ? null : gaps.reduce((total, gap) => total + gap.elapsedMs, 0);
  return {
    ...metadata,
    attemptId,
    startedAt,
    finishedAt,
    elapsedMs,
    coveredMs: elapsedMs === null ? null : elapsedMs - unclassifiedMs,
    unclassifiedMs,
    intervals: [...phases, ...gaps.map((gap) => ({ attemptId, ...gap }))].sort((a, b) =>
      String(a.startedAt ?? '').localeCompare(b.startedAt ?? '')
    ),
  };
}

function observedJob(repository, check) {
  const { status: suiteStatus, workflowRun = {} } = check.checkSuite ?? {};
  const [github = {}] = githubCheckRuns(repository, [check]);
  const { runAttempt = null, createdAt } = workflowRun ?? {};
  return {
    runId: github.runId,
    runAttempt,
    jobId: github.jobId,
    jobUrl: github.url,
    name: github.name,
    queuedAt: runAttempt === 1 ? createdAt : null,
    startedAt: check.startedAt,
    finishedAt: check.completedAt,
    status: check.status,
    conclusion: check.conclusion,
    suiteStatus,
  };
}

function ciIntervals({ jobs, queuedAt, status, discoveryId, ...identity }) {
  const startedAt = jobs
    .map(({ startedAt }) => startedAt)
    .filter(Boolean)
    .sort()[0];
  const completions = jobs
    .map(({ finishedAt }) => finishedAt)
    .filter(Boolean)
    .sort();
  const finishedAt = status === 'COMPLETED' && completions.length === jobs.length ? completions.at(-1) : null;
  return [
    {
      ...identity,
      id: discoveryId + ':queue',
      discoveryId,
      phase: 'ci-queue',
      startedAt: queuedAt,
      finishedAt: startedAt,
    },
    {
      ...identity,
      id: discoveryId + ':execution',
      discoveryId,
      phase: 'ci-execution',
      status,
      jobs,
      startedAt,
      finishedAt,
    },
    ...jobs.map((job, index) => ({
      ...identity,
      ...job,
      id: discoveryId + ':job:' + index,
      sourceEventId: discoveryId,
      phase: 'ci-job',
    })),
  ];
}

function repairHandoff(failure, attemptId, attemptStartedAt, handoffAt) {
  const start = Math.max(Date.parse(failure.availableAt), Date.parse(attemptStartedAt));
  return {
    ...failure,
    phase: 'failure-evidence-available',
    handoffAttemptId: attemptId,
    handoffAt,
    startedAt: Number.isFinite(start) ? new Date(start).toISOString() : null,
    finishedAt: handoffAt,
  };
}

function observeRuns(repository, runs, mark, candidate, checks) {
  const identity = typeof candidate === 'string' ? { revision: candidate } : candidate;
  const observed = checks.map((check) => observedJob(repository, check)).filter(({ runId }) => runId != null);
  const current = Map.groupBy(observed, ({ runId, runAttempt }) =>
    JSON.stringify([identity.revision, identity.tree, identity.pr, runId, runAttempt])
  );
  for (const [key, jobs] of current) {
    const { runId, runAttempt, jobUrl, queuedAt, suiteStatus: status } = jobs[0];
    const run = runs.get(key) ?? discoverRun(mark, { ...identity, runId, runAttempt, jobUrl });
    updateRun(run, queuedAt, status, jobs);
    runs.set(key, run);
  }
}

function updateRun(run, queuedAt, status, jobs) {
  run.queuedAt = queuedAt ?? run.queuedAt;
  if (run.status !== 'COMPLETED') run.status = status ?? run.status;
  run.jobs = retainJobs(run.jobs, jobs);
}

function jobKey(job) {
  return job.jobId ?? job.name;
}

function retainJobs(previous = [], observed) {
  const retained = new Map(previous.map((job) => [jobKey(job), job]));
  for (const job of observed) {
    const key = jobKey(job);
    retained.set(key, latestJob(retained.get(key), job));
  }
  return [...retained.values()];
}

function latestJob(previous, observed) {
  if (!previous) return observed;
  if (previous.finishedAt && !observed.finishedAt) return previous;
  return { ...observed, startedAt: observedStart(previous, observed) };
}

function observedStart(previous, observed) {
  return observed.startedAt ?? previous.startedAt;
}

function discoverRun(mark, identity) {
  const { id } = mark('first-ci-discovery', identity);
  return { ...identity, discoveryId: id };
}

function protectedPush({ commandOutput, stderr, message }) {
  const output = [commandOutput, stderr, message].join('\n');
  const code = /\bGH(?:006|013)\b/i.exec(output)?.[0];
  if (code) return code.toUpperCase();
  if (/\bprotected branch\b/i.test(output)) return 'protected-branch';
}

const failureStatusByCode = new Map([
  ['STRATEGY_PENDING', 'pending'],
  ['ABORT_ERR', 'interrupted'],
]);

function failureStatus({ code, name, terminalStatus, deliveryRecovery }) {
  if (name === 'AbortError' || terminalStatus === 'interrupted') return 'interrupted';
  return failureStatusByCode.get(code) ?? deliveryStatus(deliveryRecovery);
}

function deliveryStatus({ outcome = 'failed' } = {}) {
  return outcome;
}

function failureDetails(phase, error = {}) {
  const { code, exitCode, evidence } = error;
  const rejection = phase === 'push' ? protectedPush(error) : undefined;
  return {
    status: rejection ? 'rejected' : failureStatus(error),
    rejection,
    code,
    exitCode,
    evidence,
    storeError: storeUnavailable(error) ? { phase, code } : undefined,
  };
}

function retryOrigin(folder, previous) {
  if (!previous || !/^[A-Za-z0-9_-]+$/.test(previous.id)) return;
  const path = join(dirname(folder), previous.id, 'merge-timing-live.json');
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    return {
      attemptId: previous.id,
      phase: report.lastObservedPhase,
      candidate: report.candidate,
      observedUntil: report.observedUntil,
    };
  } catch {
    return { attemptId: previous.id };
  }
}

export function mergeTiming(folder, attempt, repository, previous) {
  const startedAt = attempt.startedAt ?? now();
  const livePath = join(folder, 'merge-timing-live.json');
  const intervals = [];
  const runs = new Map();
  const outages = new Map();
  const resumedFrom = retryOrigin(folder, previous);
  let observedUntil = null;
  let exportedAt = null;
  let endedAt = null;
  let terminalStatus;
  let candidate;
  let lastObservedPhase;
  mkdirSync(folder, { recursive: true });

  function summary() {
    return summarizeMergeTiming({
      attemptId: attempt.id,
      runnerRevision,
      resumedFromAttemptId: previous?.id,
      resumedFrom,
      previousStatus: previous?.status,
      startedAt,
      observedUntil,
      exportedAt,
      endedAt,
      terminalStatus,
      candidate,
      lastObservedPhase,
      finishedAt: endedAt ?? observedUntil,
      intervals: [...intervals, ...[...runs.values()].flatMap(ciIntervals)],
    });
  }
  function checkpoint(at = now()) {
    observedUntil = at;
    writeJson(livePath, summary());
  }
  function record(phase, interval) {
    const event = { attemptId: attempt.id, id: `${attempt.id}:event:${intervals.length + 1}`, phase, ...interval };
    intervals.push(event);
    if (phase !== 'store-error' && phase !== 'attempt-end') lastObservedPhase = phase;
    checkpoint();
    return event;
  }
  function begin(phase, identity) {
    const event = record(phase, { ...candidate, ...identity, startedAt: now() });
    const finish = (details) => {
      Object.assign(event, details, { finishedAt: now() });
      checkpoint(event.finishedAt);
    };
    return Object.assign(finish, { id: event.id });
  }
  function mark(phase, identity) {
    const observedAt = now();
    return record(phase, { ...(identity ?? candidate), startedAt: observedAt, finishedAt: observedAt });
  }
  function recoverStore(phase) {
    const sourceEventId = outages.get(phase);
    if (!sourceEventId) return;
    outages.delete(phase);
    mark('store-recovered', { ...candidate, recoveredStage: phase, sourceEventId });
  }
  return {
    record,
    begin,
    mark,
    candidate(identity) {
      candidate = identity;
      mark('candidate-available', identity);
    },
    storeFailure(phase, error) {
      if (!storeUnavailable(error)) return;
      const event = mark('store-error', {
        ...candidate,
        observedPhase: lastObservedPhase,
        ...failureDetails(phase, error),
      });
      outages.set(phase, event.id);
    },
    recoverStore,
    async measure(phase, identity, operation, details) {
      const finish = begin(phase, identity);
      try {
        const result = await operation();
        finish({ status: 'completed', ...details?.(result) });
        recoverStore(phase);
        return result;
      } catch (error) {
        finish(failureDetails(phase, error));
        if (storeUnavailable(error)) outages.set(phase, finish.id);
        throw error;
      }
    },
    failureHandoff(failures = [], identity) {
      const handoffAt = now();
      return failures.map((failure) => {
        const { phase, ...handoff } = repairHandoff(failure, attempt.id, startedAt, handoffAt);
        return timed(record(phase, { ...identity, ...handoff }));
      });
    },
    checks(identity, checks = [], sourceRepository = repository) {
      if (!checks.length) return;
      observeRuns(sourceRepository, runs, mark, identity, checks);
      checkpoint();
    },
    evidence(terminal) {
      if (terminal) {
        endedAt = terminal.endedAt;
        terminalStatus = terminal.status;
        record('attempt-end', {
          ...candidate,
          status: terminalStatus,
          startedAt: endedAt,
          finishedAt: endedAt,
        });
      }
      exportedAt = now();
      const path = join(folder, 'merge-timing.json');
      writeJson(path, summary());
      writeJson(livePath, summary());
      return { key: 'mergeTiming', label: 'Merge timing', path, sha256: digest(readFileSync(path)) };
    },
  };
}
