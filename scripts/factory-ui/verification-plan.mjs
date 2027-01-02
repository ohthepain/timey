import { currentReplay } from './focused-node-reuse.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { availableParallelism } from 'node:os';
import { readFileSync } from 'node:fs';
import { repairIdentity } from '../verify-test-results.mjs';
import { digest } from './common.mjs';

const browser = 'scripts/flow-browser.mjs';

export function localProofRequired(repair, independent = false, verified = false) {
  if (independent) return true;
  return [repair, !repair?.replayedBeforePush, !verified].every(Boolean);
}

export function focusedGroups(records, key, completed = []) {
  const seen = new Set(completed.map((replay) => replay.replayKey));
  const groups = Map.groupBy(records, key);
  return [...groups].filter(([identity]) => !seen.has(identity)).map(([, group]) => group);
}

function batchKind({ command, expectedCases }) {
  if (command[0] !== 'node') return;
  if (![browser, '--test'].includes(command[1])) return;
  return expectedCases ? 'named' : 'independent';
}

function dispatchKind(record, pendingPool) {
  const first = batchKind(record);
  return pendingPool && first ? 'independent' : first;
}
function dispatchPool(limit, pendingPool) {
  return pendingPool ?? { width: limit };
}

function launchWorkers({ width, focused }, count, worker) {
  const immediate = focused ? width - 1 : width;
  const pool = Array.from({ length: Math.min(immediate, count) }, worker);
  if (focused && count > immediate) pool.push(focused.then(worker));
  return drainVerification(pool);
}

function batchEnd(items, start, kind) {
  if (!kind) return start + 1;
  let end = start + 1;
  while (end < items.length && compatibleGroup(kind, batchKind(items[end]))) end++;
  return end;
}

function compatibleGroup(kind, next) {
  return kind === 'independent' ? Boolean(next) : kind === next;
}

export async function prepareIndependentChecks(signal, focused, compatibility, workers = availableParallelism()) {
  const width = Math.max(1, Math.min(workers, 4));
  if (width === 1) {
    await focused(signal);
    signal.throwIfAborted();
    return compatibility(signal, { width });
  }
  const stop = new AbortController();
  const schedule = AbortSignal.any([signal, stop.signal]);
  async function start(task, focusedTask) {
    try {
      await task(schedule, { width, focused: focusedTask });
    } catch (error) {
      stop.abort(error);
      throw error;
    }
  }
  const active = start(focused);
  await drainVerification([active, start(compatibility, active)]);
}

function priority(record, history) {
  const previous = history?.get(repairIdentity(record));
  if (previous) return previous.passed ? previous.runtimeMs : Infinity;
  return estimatedRuntime(record);
}

function estimatedRuntime(record) {
  if (record.command.includes('scripts/shared-publish-recovery.check.mjs')) return 210000;
  if (record.command.includes('--inbox-discuss')) return 120000;
  return (record.estimatedSeconds ?? 0) * 1000;
}

export function scheduledChecks(records, history, plan) {
  const sorted = records.toSorted((a, b) => priority(b, history) - priority(a, history));
  return plan ? plan.groupsFirst(sorted) : sorted;
}

export async function drainVerification(pool) {
  const outcomes = await Promise.allSettled(pool);
  const failure = outcomes.find((item) => item.status === 'rejected');
  if (failure) throw failure.reason;
}

async function runGroup(group, offset, pool, signal, run, stop) {
  const results = [];
  let next = 0;
  let stopped = false;
  async function worker() {
    while (next < group.length) {
      signal.throwIfAborted();
      const index = next++;
      try {
        results[index] = await run(group[index], offset + index);
        if (stop(results[index], group[index + 1])) {
          stopped = true;
          next = group.length;
        }
      } catch (error) {
        next = group.length;
        throw error;
      }
    }
  }
  signal ??= new AbortController().signal;
  await launchWorkers(pool, group.length, worker);
  return { results, stopped };
}

export function validFile(file) {
  try {
    return digest(readFileSync(file.path)) === file.sha256;
  } catch {
    return false;
  }
}

function browserSuccess(result) {
  if (result.exit !== 0) return false;
  return [
    result.results,
    result.scenarios?.length,
    result.scenarios?.every((s) => s.passed === true),
    [result.results, result.log, ...result.files].every(validFile),
  ].every(Boolean);
}

function browserKeys(record, policy) {
  const { command } = record;
  const flags = command.slice(2);
  if (!flags.every((flag) => policy.isSelector(flag) || policy.isCiPart(flag))) return [];
  return flags.filter(policy.isSelector).map((flag) => ({
    name: policy.scenarioName(flag),
    key: repairIdentity({ ...record, command: [...command.slice(0, 2), ...flags.filter(policy.isCiPart), flag] }),
  }));
}

function exactBrowserHit(passes, key) {
  const hit = passes.get(key);
  if (hit && browserSuccess(hit)) return hit;
}

function browserHit(passes, keys) {
  if (!keys.length) return;
  const result = passes.get(keys[0].key);
  if (!keys.every(({ key }) => passes.get(key) === result)) return;
  if (!result) return;
  return verifiedBrowser(result, keys);
}

function verifiedBrowser(result, keys) {
  if (!browserSuccess(result)) return;
  if (keys.length === 1) return result;
  if (keys.every(({ name }, index) => result.scenarios[index]?.name === name)) return result;
}

function rememberScenarios(passes, exact, key, keys, result) {
  if (!keys.length || !browserSuccess(result)) return;
  const observed = new Set(result.scenarios.map((s) => s.name));
  if (!keys.every(({ name }) => observed.has(name))) return;
  exact.set(key, result);
  keys.forEach((item) => passes.set(item.key, result));
}

function groupsFirst(records, policy) {
  const keys = records.map((record) => eligibleSelectors(record, policy));
  const covered = new Set(
    keys
      .filter((group) => group.length > 1)
      .flat()
      .map((item) => item.key)
  );
  const standalone = new Set(records.filter((_, i) => keys[i].length === 1 && covered.has(keys[i][0].key)));
  return records.toSorted((a, b) => Number(standalone.has(a)) - Number(standalone.has(b)));
}

function eligibleSelectors(record, policy) {
  if (record.ordered || record.command[1] !== browser) return [];
  return browserKeys(record, policy);
}

function trackGroup(grouped, selectors, task) {
  if (selectors.length > 1) selectors.forEach(({ key }) => grouped.set(key, task));
}

function coveringGroup(grouped, selectors) {
  if (selectors.length === 1) return grouped.get(selectors[0].key);
}

export function verificationPlan(candidate, policy, width = Math.min(4, availableParallelism())) {
  const passes = new Map();
  const exact = new Map();
  const focused = new Map();
  const running = new Map();
  const grouped = new Map();
  const { head, tree, target } = candidate;
  const limit = Math.max(1, Math.min(4, width));
  return {
    groupsFirst(records) {
      return groupsFirst(records, policy);
    },
    matches(other) {
      return head === other.head && tree === other.tree && target === other.target;
    },
    remember(replays) {
      for (const replay of replays) {
        if (!this.matches({ ...replay.candidate, target: replay.comparisonTarget })) continue;
        if ([replay.exit === 0, replay.environment.kind === 'local'].every(Boolean))
          focused.set(replay.replayKey, replay);
      }
    },
    local(record, key, identity, context) {
      if (!this.matches(identity)) return;
      const replay = focused.get(key);
      if (![replay, record.command[1] === '--test'].every(Boolean)) return;
      if ([currentReplay(replay, context, identity), coversCases(replay, record)].every(Boolean)) return replay;
    },
    async browser(record, execute) {
      const key = repairIdentity(record);
      const selectors = browserKeys(record, policy);
      const group = coveringGroup(grouped, selectors);
      if (group) await group;
      while (running.has(key)) {
        const concurrent = await running.get(key);
        if (concurrent.exit !== 0) return concurrent;
      }
      const task = this.runBrowser(record, execute);
      trackGroup(grouped, selectors, task);
      running.set(key, task);
      try {
        return await task;
      } finally {
        running.delete(key);
      }
    },
    async runBrowser(record, execute) {
      const keys = browserKeys(record, policy);
      const key = repairIdentity(record);
      const hit = exactBrowserHit(exact, key) ?? browserHit(passes, keys);
      if (hit) return { ...hit, command: record.command, reusedFrom: hit.results };
      const result = await execute();
      rememberScenarios(passes, exact, key, keys, result);
      return result;
    },
    async run(items, signal, run, stop = () => false, pendingPool) {
      const ordered = [];
      while (ordered.length < items.length) {
        const start = ordered.length;
        const end = batchEnd(items, start, dispatchKind(items[start], pendingPool));
        const { results, stopped } = await runGroup(
          items.slice(start, end),
          start,
          dispatchPool(limit, pendingPool),
          signal,
          run,
          stop
        );
        ordered.push(...results);
        if (stopped || results.some((result) => stop(result, items[end]))) break;
      }
      return ordered;
    },
  };
}

function coversCases(replay, { expectedCases = [] }) {
  return expectedCases.every((name) => replay.selectedCases.includes(name));
}

function uniquePasses(report, passes) {
  const byCase = Map.groupBy(report.tests, (test) => JSON.stringify([test.suite, test.name]));
  return [...byCase.values()]
    .filter((group) => group.length === 1)
    .map(([test]) => test)
    .filter(
      (test) => test.status === 'passed' && passes.has(repairIdentity({ command: ['node', '--test', test.suite] }))
    );
}

export function indexCases(reports, shards, passes) {
  if (reports.length !== shards.length) return [];
  if (!reports.every((report, i) => report.configuration === shards[i].name)) return [];
  const report = { tests: reports.flatMap((item) => item.tests) };
  const accepted = new Set(uniquePasses(report, passes));
  return reports.flatMap((item, i) =>
    item.tests
      .filter((test) => accepted.has(test))
      .map(({ suite, name, id }) => ({ suite, name, id, job: shards[i].id }))
  );
}

function requestedCases(record) {
  const [tool, mode, pattern, file, ...other] = record.command;
  if (
    ![tool === 'node', mode === '--test', !other.length, file, pattern?.startsWith('--test-name-pattern=')].every(
      Boolean
    )
  )
    return [];
  return selectedNames(record, pattern);
}

function selectedNames(record, pattern) {
  const { expectedCases = record.expectedTests ?? [] } = record;
  if (expectedCases.length) return expectedCases;
  const literal = /^--test-name-pattern=\^([^\\^$.*+?()[\]{}|]+)\$$/.exec(pattern);
  return literal ? [literal[1]] : [];
}

function defaultRunner(record) {
  const [, , env, timeout] = JSON.parse(repairIdentity(record));
  return timeout === 120000 && Object.keys(env).every((key) => key === 'CI' && env[key] === 'true');
}

export function casePass(coverage, record) {
  if (![coverage.cases?.length, defaultRunner(record)].every(Boolean)) return;
  const names = requestedCases(record);
  if (!names.length) return;
  return namedProof(coverage, record, names);
}

function namedProof(coverage, record, names) {
  const file = record.command.at(-1);
  const cases = coverage.cases.filter((test) => test.suite === file && names.includes(test.name));
  if (!names.every((name) => cases.some((test) => test.name === name))) return;
  return { ...coverage.source, job: coverage.suites.factory, cases };
}

export async function monitorVerification(signal, observe, verify, interval = 10000) {
  const done = new AbortController();
  const stop = new AbortController();
  const schedule = AbortSignal.any([signal, stop.signal]);
  const finished = AbortSignal.any([signal, done.signal]);
  async function monitor() {
    while (!finished.aborted) {
      await wait(interval, undefined, { signal: finished }).catch(() => {});
      if (finished.aborted) return;
      const failure = await observe();
      if (failure) {
        stop.abort(failure);
        return;
      }
    }
  }
  const watching = monitor().catch((error) => stop.abort(error));
  try {
    await verify(schedule);
  } finally {
    done.abort();
    await watching;
  }
  schedule.throwIfAborted();
}
