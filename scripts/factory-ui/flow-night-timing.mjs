import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, readJson } from './common.mjs';
import { blockDefinitionId, deliveryTarget, requestData } from './flow-block-data.mjs';
import { groupChildScopes } from './issue-group.mjs';
import { issueDependencies } from './data.mjs';
import { sequentialMaster } from './sequential-master.mjs';
import { stackedMaster } from './stacked-master.mjs';

const now = () => new Date().toISOString();
const blocks = (flow) => [...flow.blocks, ...(flow.retiredBlocks ?? [])];
const elapsed = (start, end) => {
  const ms = Date.parse(end) - Date.parse(start);
  return ms >= 0 ? ms : null;
};
const requestType = (flow) => requestData(flow).fields?.type ?? flow.routeType ?? null;
const finishByPolicy = new Map([
  ['automatic', 'merged'],
  ['human-first', 'merge-ready'],
]);
const priorWork = (flow) =>
  Boolean(flow.workspace || blocks(flow).some(({ kind, attempts }) => kind !== 'request' && attempts.length));

function dependencyDepth(children) {
  const ids = children.map(({ id }) => id);
  const dependencies = new Map(children.map(({ id, content }) => [id, issueDependencies(content, ids)]));
  const depths = new Map();
  while (depths.size < dependencies.size) {
    const before = depths.size;
    dependencies.forEach((prerequisites, id) => {
      if (prerequisites.every((key) => depths.has(key)))
        depths.set(id, Math.max(0, ...prerequisites.map((key) => depths.get(key) + 1)));
    });
    if (depths.size === before) return null;
  }
  return Math.max(0, ...depths.values());
}

function groupingMode(issue) {
  if (stackedMaster(issue)) return 'stacked';
  if (sequentialMaster(issue)) return 'sequential';
  return issue.issue_group ? 'master' : 'standalone';
}

function childFlows(flows, scopes, catalog) {
  return scopes.flatMap(({ id }) => {
    const [child] = flows.issues(id);
    return child ? [{ issue: child, flow: flows.read(child, catalog) }] : [];
  });
}

function finishCondition(flow, catalog) {
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  if (!merge) return null;
  const { mergeWorkflow = {} } = catalog.find(({ id }) => id === blockDefinitionId(merge)) ?? {};
  return finishByPolicy.get(mergeWorkflow.policy) ?? null;
}

const sharedVerification = { standalone: null, master: null, sequential: 'sequential-shared', stacked: 'stack-suite' };

export function nightTimingScope(flows, issue, flow, catalog) {
  const mode = groupingMode(issue);
  const scopes = groupChildScopes(issue);
  const children = childFlows(flows, scopes, catalog);
  const { branch, remote } = deliveryTarget(flow);
  return {
    mode,
    originalChildCount: scopes.filter(({ appended }) => !appended).length,
    childIds: scopes.map(({ id }) => id),
    dependencyDepth: children.length === scopes.length ? dependencyDepth(children.map((entry) => entry.issue)) : null,
    sharedVerification: sharedVerification[mode],
    finishCondition: finishCondition(flow, catalog),
    target: { branch, remote },
    folder: flow.folder,
    workTypes: mode === 'standalone' ? [requestType(flow)] : children.map((entry) => requestType(entry.flow)),
    resumed: priorWork(flow) || children.some((entry) => priorWork(entry.flow)),
    changedScope: scopes.some(({ appended, detachedAt }) => appended || detachedAt),
    phases: [],
  };
}

function evidenceFile(attempt, key) {
  const evidence = attempt.evidence?.find((entry) => entry.key === key);
  if (!evidence) return null;
  try {
    const bytes = readFileSync(evidence.path);
    return digest(bytes) === evidence.sha256 ? JSON.parse(bytes) : null;
  } catch {
    return null;
  }
}

export function nightMergeFinishedAt(attempt, receipt) {
  const { intervals = [] } = evidenceFile(attempt, 'mergeTiming') ?? {};
  const { mergedAt, finishedAt } =
    intervals.findLast(
      ({ phase, mergedRevision }) => phase === 'merge-confirmation' && mergedRevision === receipt.revision
    ) ?? {};
  return [receipt.mergedAt, mergedAt, finishedAt, attempt.endedAt].find(Boolean) ?? null;
}

function phase(id, issueId, name, event, worker = false) {
  const { startedAt = null, finishedAt = null, status = null } = event;
  return { id, issueId, phase: name, startedAt, finishedAt, status, elapsedMs: elapsed(startedAt, finishedAt), worker };
}

function activeStackReport(flows, attempt) {
  if (!['running', 'stopping'].includes(attempt.status)) return null;
  const path = join(flows.service.root, '.issues/factory-ui/flow-evidence', attempt.id, 'stacked-run.json');
  return readOptional(path);
}

function stackChildPhases(attempt, child) {
  const { id, dependencies, dispatchedAt, detachment = {}, status } = child;
  const result = [];
  if (dependencies.length)
    result.push(
      phase(attempt.id + ':wait:' + id, id, 'dependency-wait', {
        startedAt: attempt.startedAt,
        finishedAt: dispatchedAt ?? detachment.startedAt,
        status,
      })
    );
  if (status === 'detached') result.push(phase(attempt.id + ':detached:' + id, id, 'detachment', detachment));
  return result;
}

function stackPhases(flows, attempt, issueId) {
  const report = evidenceFile(attempt, 'stackedRun') ?? activeStackReport(flows, attempt);
  if (!report) return [phase(attempt.id + ':stack-evidence', issueId, 'stack-evidence-unavailable', {}, true)];
  const suites = report.suites.map((suite, index) =>
    phase(attempt.id + ':suite:' + index, issueId, suite.phase ?? 'stack-verification', suite)
  );
  if (report.repair) suites.push(phase(attempt.id + ':repair', issueId, 'stack-repair', report.repair, true));
  return [...suites, ...report.children.flatMap((child) => stackChildPhases(attempt, child))];
}

function mergePhases(attempt, issueId) {
  const report = evidenceFile(attempt, 'mergeTiming');
  if (report)
    return report.intervals.map((interval, index) =>
      phase(attempt.id + ':merge:' + index, issueId, interval.phase, interval, interval.phase === 'repair')
    );
  return [phase(attempt.id + ':merge-evidence', issueId, 'merge-evidence-unavailable', {}, true)];
}

function attemptPhaseName(attempt, kind, stack) {
  if (stack) return 'stack-orchestration';
  const name = attempt.sequentialVerification ? 'shared-verification' : kind;
  return attempt.nightRetry ? name + '-retry' : name;
}

function stackOrchestration(row, issueId, kind) {
  return row.timing.mode === 'stacked' && issueId === row.id && kind === 'work';
}

function workerAttempt({ modelSettings }, stack) {
  return Boolean(modelSettings) && !modelSettings.conditional && !stack;
}

function attemptPhases(flows, row, issueId, { kind }, attempt) {
  const stack = stackOrchestration(row, issueId, kind);
  const { sequentialChild: { id = issueId } = {} } = attempt;
  const current = phase(
    attempt.id,
    id,
    attemptPhaseName(attempt, kind, stack),
    { ...attempt, finishedAt: attempt.endedAt },
    workerAttempt(attempt, stack)
  );
  if (stack) return [current, ...stackPhases(flows, attempt, issueId)];
  if (kind === 'merge') return [current, ...mergePhases(attempt, issueId)];
  return [current];
}

function readOptional(path) {
  try {
    return readJson(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function attemptEvidence(flows, run, row) {
  return [row.id, ...row.timing.childIds].flatMap((id) => {
    const flow = readOptional(flows.store.path(id));
    return flow
      ? blocks(flow).flatMap((block) =>
          block.attempts
            .filter((attempt) => attempt.nightRunId === run.id)
            .flatMap((attempt) => attemptPhases(flows, row, id, block, attempt))
        )
      : [];
  });
}

function queuedPhase(run, row, observedUntil) {
  return phase(run.id + ':queue:' + row.id, row.id, 'roster-wait', {
    startedAt: run.startedAt,
    finishedAt: row.timing.startedAt ?? observedUntil,
    status: row.timing.startedAt ? 'dispatched' : row.status,
  });
}

export function refreshNightTiming(flows, run, row, observedUntil = now()) {
  const timing = row.timing;
  if (!timing) return;
  const observations = attemptEvidence(flows, run, row);
  const refreshedAttempts = new Set(observations.map(({ id }) => id.split(':')[0]));
  const phases = [
    ...timing.phases.filter(({ id }) => !refreshedAttempts.has(id.split(':')[0])),
    ...observations,
    queuedPhase(run, row, observedUntil),
  ];
  timing.phases = [...new Map(phases.map((item) => [item.id, item])).values()];
  timing.observedUntil = observedUntil;
  timing.elapsedMs = elapsed(timing.startedAt, timing.finishedAt);
  timing.runElapsedMs = elapsed(run.startedAt, timing.finishedAt);
  timing.observedElapsedMs = elapsed(timing.startedAt, observedUntil);
  Object.assign(timing, workerTotals(timing.phases));
  timing.changedScope ||= timing.phases.some(({ phase }) => phase === 'detachment');
  timing.resumed ||= timing.phases.some(({ phase }) => phase === 'work-retry');
  timing.phases.sort((a, b) => String(a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

function workerTotals(phases) {
  const workers = phases.filter(({ worker }) => worker);
  const durations = workers.flatMap(({ elapsedMs }) => (elapsedMs === null ? [] : [elapsedMs]));
  const observedWorkerMs = durations.length ? durations.reduce((sum, ms) => sum + ms, 0) : null;
  return { observedWorkerMs, workerMs: durations.length === workers.length ? observedWorkerMs : null };
}

function cohort(timing, type) {
  return JSON.stringify([timing.folder, timing.target, timing.finishCondition, type]);
}

function comparable(timing) {
  const { elapsedMs, workerMs, target, finishCondition, resumed, changedScope, workTypes } = timing;
  if ([resumed, changedScope].some(Boolean)) return false;
  return [elapsedMs, workerMs, target.branch, target.remote, finishCondition, ...workTypes].every(
    (value) => value != null
  );
}

function mean(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function average(rows, key) {
  return mean(rows.flatMap((row) => (row[key] == null ? [] : [row[key]])));
}

function groupComparable(timing) {
  return (
    ['sequential', 'stacked'].includes(timing.mode) &&
    timing.workTypes.length === timing.originalChildCount &&
    comparable(timing)
  );
}

function baselineFor(timing, cohorts) {
  if (!groupComparable(timing)) return null;
  const samples = timing.workTypes.map((type) => cohorts.get(cohort(timing, type)) ?? []);
  if (samples.some((set) => !set.length)) return null;
  return {
    samples: new Set(samples.flat()).size,
    elapsedSavingsMs: samples.reduce((sum, set) => sum + average(set, 'elapsedMs'), 0) - timing.elapsedMs,
    workerSavingsMs: samples.reduce((sum, set) => sum + average(set, 'workerMs'), 0) - timing.workerMs,
  };
}

export function nightTimingReport(runs) {
  const rows = runs.flatMap(({ issues }) => issues);
  const cohorts = Map.groupBy(
    rows.flatMap(({ timing }) => (timing?.mode === 'standalone' && comparable(timing) ? [timing] : [])),
    (timing) => cohort(timing, timing.workTypes[0])
  );
  const estimates = new Map(rows.flatMap(({ timing }) => (timing ? [[timing, baselineFor(timing, cohorts)]] : [])));
  const sizes = Map.groupBy(rows, ({ timing: { mode = 'unknown', originalChildCount = null } = {} }) =>
    JSON.stringify([mode, originalChildCount])
  );
  const groups = [...sizes].map(([size, rows]) => {
    const [mode, originalChildCount] = JSON.parse(size);
    const delivered = rows.flatMap(({ timing }) => (timing?.elapsedMs != null ? [timing] : []));
    const comparisons = delivered.flatMap((timing) => estimates.get(timing) ?? []);
    const used = delivered.filter((timing) => estimates.get(timing));
    const baselineSamples = new Set(
      used.flatMap((timing) => timing.workTypes.flatMap((type) => cohorts.get(cohort(timing, type))))
    ).size;
    return {
      mode,
      originalChildCount,
      observations: rows.length,
      delivered: delivered.length,
      elapsedMs: average(delivered, 'elapsedMs'),
      workerMs: average(delivered, 'workerMs'),
      comparisons: comparisons.length,
      baselineSamples,
      elapsedSavingsMs: average(comparisons, 'elapsedSavingsMs'),
      workerSavingsMs: average(comparisons, 'workerSavingsMs'),
    };
  });
  return {
    groups,
    runs: runs.map((run) => ({
      ...run,
      issues: run.issues.map((row) =>
        row.timing ? { ...row, timing: { ...row.timing, baseline: estimates.get(row.timing) } } : row
      ),
    })),
  };
}
