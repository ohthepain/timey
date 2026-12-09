import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, git, writeJson } from './common.mjs';
import { githubCheckRuns } from './flow-ci-evidence.mjs';
import { storeUnavailable } from './stores/availability.mjs';

const now = () => new Date().toISOString();
export const mergeRunnerRevision = startupRevision();
const runnerRevision = mergeRunnerRevision;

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
    unknown: elapsedMs === null ? missingTimingReason(startedAt, finishedAt) : interval.unknown,
  };
}

function missingTimingReason(startedAt, finishedAt) {
  const known = [startedAt, finishedAt].every((at) => Number.isFinite(Date.parse(at)));
  return known ? 'timestamps out of order' : 'missing start or finish timestamp';
}

export function recordedBossSlotWait(intervals) {
  const wait = intervals.find(({ phase }) => phase === 'boss-slot-wait');
  const grant = intervals.find(({ phase }) => phase === 'boss-slot-granted');
  return { startedAt: wait?.startedAt, finishedAt: grant?.startedAt };
}

export function bossDeliveryTiming(issueId, batchIssueId, contribution, delivery) {
  const { pr, revision, head, tree, attemptId, receiptSha256, slotWait = {}, mergedAt } = contribution;
  const { mergedAt: deliveredAt } = delivery ?? {};
  return {
    issueId,
    batchIssueId,
    contribution: { pr, revision, head, tree, attemptId, receiptSha256 },
    delivery: delivery ? { pr: delivery.pr, revision: delivery.revision, branch: delivery.branch } : null,
    slotWait: timed(slotWait),
    batchToTarget: timed({ startedAt: mergedAt, finishedAt: deliveredAt }),
    slotToTarget: timed({ startedAt: slotWait.startedAt, finishedAt: deliveredAt }),
  };
}

function deliveryInterval({ issueId, batchIssueId, contribution, delivery, batchToTarget }) {
  const { attemptId, head, tree, pr, receiptSha256, revision } = contribution;
  return {
    ...batchToTarget,
    id: 'batch-to-target:' + batchIssueId + ':' + (attemptId ?? issueId),
    phase: 'batch-to-target',
    scope: 'delivery',
    attemptId,
    issueId,
    batchIssueId,
    revision: head,
    tree,
    pr,
    receiptSha256,
    integrationRevision: revision,
    deliveryRevision: delivery?.revision,
    deliveryPR: delivery?.pr,
  };
}

function unknownGaps(startedAt, finishedAt, intervals) {
  let cursor = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  const gaps = [];
  const window = intervals
    .filter(({ scope }) => scope !== 'delivery')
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

function mergeObservations(attemptId, intervals, deliveries = []) {
  const retained = new Map(deliveries.map(deliveryInterval).map((interval) => [interval.id, interval]));
  for (const [index, interval] of intervals.filter(({ phase }) => phase !== 'unattributed').entries()) {
    const id = interval.id ?? `${attemptId}:interval:${index + 1}`;
    retained.set(id, { attemptId, ...interval, id });
  }
  return [...retained.values()].map(timed);
}

function timingCoverage(attemptId, startedAt, finishedAt, phases) {
  const elapsedMs = elapsed(startedAt, finishedAt);
  if (elapsedMs === null) return { elapsedMs, coveredMs: null, unclassifiedMs: null, gaps: [] };
  const gaps = unknownGaps(startedAt, finishedAt, phases).map((gap) => ({ attemptId, ...gap }));
  const unclassifiedMs = gaps.reduce((total, gap) => total + gap.elapsedMs, 0);
  return { elapsedMs, coveredMs: elapsedMs - unclassifiedMs, unclassifiedMs, gaps };
}

function startOrder(a, b) {
  return String(a.startedAt ?? '').localeCompare(b.startedAt ?? '');
}

export function summarizeMergeTiming({ attemptId, startedAt, finishedAt, intervals, ...metadata }) {
  const phases = mergeObservations(attemptId, intervals, metadata.bossDelivery);
  const { gaps, ...coverage } = timingCoverage(attemptId, startedAt, finishedAt, phases);
  return {
    ...metadata,
    attemptId,
    startedAt,
    finishedAt,
    ...coverage,
    intervals: [...phases, ...gaps].sort(startOrder),
  };
}

export function withMergeOutcome(report, tail = [], confirmedOutcome) {
  const { confirmedAt, observation } = confirmedOutcome ?? {};
  const intervals = tail.map((event) => closeConfirmation(event, observation));
  const observations = intervals.flatMap(({ startedAt, finishedAt }) => [startedAt, finishedAt]);
  const observedUntil = [report.observedUntil, confirmedAt, ...observations].filter(Boolean).sort().at(-1);
  const finishedAt = [report.finishedAt, report.endedAt, observedUntil].filter(Boolean).sort().at(-1);
  return summarizeMergeTiming({
    ...report,
    observedUntil,
    finishedAt,
    confirmedOutcome,
    terminalStatus: confirmedOutcome?.status ?? report.terminalStatus,
    lastObservedPhase: tailPhase(intervals, report.lastObservedPhase),
    intervals: [...report.intervals, ...intervals],
  });
}

export async function confirmedMergeOutcome(stores, issueId, { id, mergeTimingTail }) {
  if (![stores, mergeTimingTail].every(Boolean)) return;
  const key = 'operations/' + encodeURIComponent('finish-' + id);
  const receipt = (await stores.coordination.get(key).catch(() => undefined))?.value;
  if (confirmsMergeOutcome(receipt, issueId, id)) return retainedOutcome(receipt);
}

function confirmsMergeOutcome({ status, kind, input: { owner = {} } = {} } = {}, issueId, attemptId) {
  return [
    status === 'confirmed',
    kind === 'finish-attempt',
    owner.issueId === issueId,
    owner.attemptId === attemptId,
  ].every(Boolean);
}

function retainedOutcome({ input, confirmedAt, mergeConfirmationObservation: observation }) {
  return { status: input.result.status ?? 'completed', confirmedAt, observation };
}

function tailPhase(intervals, previous) {
  return intervals.findLast(({ phase, scope }) => phase !== 'store-error' && scope !== 'delivery')?.phase ?? previous;
}

function closeConfirmation(event, observation) {
  if (event.id !== observation?.eventId) return event;
  const { unknown, ...details } = event;
  return { ...details, finishedAt: observation.observedAt, status: 'completed' };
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

function completedJobsAt(jobs) {
  const completions = jobs
    .map(({ finishedAt }) => finishedAt)
    .filter(Boolean)
    .sort();
  return completions.length === jobs.length ? completions.at(-1) : null;
}

function ciIntervals({ jobs, queuedAt, status, discoveryId, completion, ...identity }) {
  const startedAt = jobs
    .map(({ startedAt }) => startedAt)
    .filter(Boolean)
    .sort()[0];
  const finishedAt = status === 'COMPLETED' ? completedJobsAt(jobs) : null;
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
    recordRunObservation(run, mark, queuedAt, status, jobs);
    runs.set(key, run);
  }
}

function recordRunObservation(run, mark, queuedAt, status, jobs) {
  run.queuedAt = queuedAt ?? run.queuedAt;
  run.status = observedRunStatus(run.status, status);
  run.jobs = retainJobs(run.jobs, jobs);
  if (run.status === 'COMPLETED') retainRunCompletion(run, mark);
}

function observedRunStatus(previous, status) {
  return previous === 'COMPLETED' ? previous : (status ?? previous);
}

function retainRunCompletion(run, mark) {
  const { jobs, queuedAt, status, discoveryId, completion, ...identity } = run;
  const providerCompletedAt = completedJobsAt(jobs);
  run.completion =
    completion ??
    mark('first-ci-completion-observed', {
      ...identity,
      sourceEventId: discoveryId,
      providerCompletedAt,
    });
  run.completion.providerCompletedAt ??= providerCompletedAt;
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
  const { id, runnerRevision } = mark('first-ci-discovery', identity);
  return { ...identity, runnerRevision, discoveryId: id };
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

function storeFailureDetails(phase, error) {
  if (!storeUnavailable(error)) return;
  const { code, postgresExplanation } = error;
  return { phase, code, ...(postgresExplanation && { postgresExplanation }) };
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
    storeError: storeFailureDetails(phase, error),
  };
}

export function readPreviousMergeTiming(folder, attemptId) {
  if (!validTimingAttempt(attemptId)) return;
  const path = join(dirname(folder), attemptId, 'merge-timing-live.json');
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    if (report.attemptId === attemptId) return report;
  } catch {
    // The earlier attempt may have run on another runner.
  }
}

function validTimingAttempt(attemptId) {
  return typeof attemptId === 'string' && /^[A-Za-z0-9_-]+$/.test(attemptId);
}

function retryOrigin(attemptId, report) {
  if (!attemptId) return;
  if (!report) return { attemptId };
  return {
    attemptId,
    phase: report.lastObservedPhase,
    candidate: report.candidate,
    observedUntil: report.observedUntil,
  };
}

function waitKey(phase, { revision, pr }) {
  return JSON.stringify([phase, revision, pr]);
}

function priorWait(folder, attemptId, key, initialReport) {
  const visited = new Set();
  const firstWait = matchingWait(initialReport, key);
  if (firstWait) return firstWait;
  return earlierWait(folder, initialReport?.resumedFromAttemptId ?? attemptId, key, visited);
}

function earlierWait(folder, attemptId, key, visited) {
  while (visitAttempt(visited, attemptId)) {
    const report = readPreviousMergeTiming(folder, attemptId) ?? {};
    const previous = matchingWait(report, key);
    if (previous) return previous;
    attemptId = report.resumedFromAttemptId;
  }
}

function visitAttempt(visited, attemptId) {
  if (!attemptId || visited.has(attemptId)) return false;
  visited.add(attemptId);
  return true;
}

function matchingWait({ intervals = [] } = {}, key) {
  return intervals.findLast((interval) => waitKey(interval.phase, interval) === key);
}

function startWaitIdentity(prior) {
  if (!prior) return { startedAt: now() };
  return {
    startedAt: prior.startedAt,
    runnerRevision: prior.runnerRevision,
    resumedFrom: prior.resumedFrom ?? { attemptId: prior.attemptId, handoffEventId: prior.id },
  };
}

function canStartWait(prior, observed) {
  return prior ? !prior.finishedAt : observed;
}

export function mergeTiming(folder, attempt, repository, previous) {
  const startedAt = attempt.startedAt ?? now();
  const livePath = join(folder, 'merge-timing-live.json');
  const intervals = [];
  const runs = new Map();
  const outages = new Map();
  const waits = new Map();
  const previousId = previous?.id;
  let previousReport = readPreviousMergeTiming(folder, previousId);
  let exportedIntervals = 0;
  let observedUntil = null;
  let exportedAt = null;
  let endedAt = null;
  let terminalStatus;
  let candidate;
  let bossDelivery;
  let lastObservedPhase;
  mkdirSync(folder, { recursive: true });

  function summary(finishedAt = observedUntil) {
    return summarizeMergeTiming({
      attemptId: attempt.id,
      runnerRevision,
      resumedFromAttemptId: previousId,
      resumedFrom: retryOrigin(previousId, previousReport),
      previousStatus: previous?.status,
      startedAt,
      observedUntil,
      exportedAt,
      endedAt,
      terminalStatus,
      candidate,
      bossDelivery,
      lastObservedPhase,
      finishedAt,
      intervals: [...intervals, ...[...runs.values()].flatMap(ciIntervals)],
    });
  }
  function checkpoint(at = now()) {
    observedUntil = at;
    writeJson(livePath, summary());
  }
  function record(phase, interval) {
    const event = {
      attemptId: attempt.id,
      id: `${attempt.id}:event:${intervals.length + 1}`,
      phase,
      runnerRevision,
      ...interval,
    };
    intervals.push(event);
    if (phase !== 'store-error' && phase !== 'attempt-end') lastObservedPhase = phase;
    checkpoint();
    return event;
  }
  function candidateContext(identity = {}) {
    if (identity.revision && identity.revision !== candidate?.revision) return identity;
    return { ...candidate, ...identity };
  }
  function close(event) {
    const finish = (details) => {
      if (event.finishedAt) return;
      Object.assign(event, details, { finishedAt: now(), finishedByRunnerRevision: runnerRevision });
      checkpoint(event.finishedAt);
    };
    return Object.assign(finish, { id: event.id });
  }
  function begin(phase, identity) {
    return close(record(phase, { startedAt: now(), ...candidateContext(identity) }));
  }
  function wait(phase, identity, { observed = true } = {}) {
    const key = waitKey(phase, identity);
    const event = waits.get(key) ?? startWait(phase, identity, key, observed);
    if (event) return close(event);
  }
  function startWait(phase, identity, key, observed) {
    const prior = priorWait(folder, previousId, key, previousReport);
    if (!canStartWait(prior, observed)) return;
    const event = record(phase, {
      ...candidateContext(identity),
      ...startWaitIdentity(prior),
    });
    waits.set(key, event);
    return event;
  }
  function mark(phase, identity) {
    const observedAt = now();
    return record(phase, { ...candidateContext(identity), startedAt: observedAt, finishedAt: observedAt });
  }
  function recoverStore(phase) {
    const sourceEventId = outages.get(phase);
    if (!sourceEventId) return;
    outages.delete(phase);
    mark('store-recovered', { ...candidate, recoveredStage: phase, sourceEventId });
  }
  function recordSlotStatus(startedAt, granted) {
    const status = granted ? 'granted' : 'queued';
    record('boss-slot-request', { ...candidate, startedAt, finishedAt: now(), status });
  }
  function recordSlot(startedAt, granted, first) {
    if (first || granted) recordSlotStatus(startedAt, granted);
    recoverStore('boss-slot-request');
    return granted;
  }
  function recordSlotFailure(startedAt, error) {
    const phase = 'boss-slot-request';
    const event = record(phase, { ...candidate, startedAt, finishedAt: now(), ...failureDetails(phase, error) });
    if (storeUnavailable(error)) outages.set(phase, event.id);
  }
  return {
    record,
    restorePrevious(report) {
      if (!previousReport && report?.attemptId === previousId) previousReport = report;
    },
    async bossSlotRequest(operation, first) {
      const startedAt = now();
      try {
        return recordSlot(startedAt, await operation(), first);
      } catch (error) {
        recordSlotFailure(startedAt, error);
        throw error;
      }
    },
    bossSlotWait() {
      return recordedBossSlotWait(intervals);
    },
    bossDelivery(entries) {
      bossDelivery = entries;
      checkpoint();
    },
    runDispatch({ id: runRequestId, waitStartedAt, dispatchedAt }) {
      if (elapsed(waitStartedAt, dispatchedAt) > 0)
        record('run-dispatch-wait', { runRequestId, startedAt: waitStartedAt, finishedAt: dispatchedAt });
      if (Number.isFinite(Date.parse(dispatchedAt)))
        record('run-slot-dispatch', { runRequestId, startedAt: dispatchedAt, finishedAt: dispatchedAt });
    },
    begin,
    wait,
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
    outcomeIntervals() {
      return intervals.slice(exportedIntervals);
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
      exportedIntervals = intervals.length;
      const path = join(folder, 'merge-timing.json');
      const report = summary(endedAt ?? observedUntil);
      writeJson(path, report);
      writeJson(livePath, report);
      return { key: 'mergeTiming', label: 'Merge timing', path, sha256: digest(readFileSync(path)) };
    },
  };
}
