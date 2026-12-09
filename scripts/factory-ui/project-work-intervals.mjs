import { existsSync } from 'node:fs';
import { FileReadCache } from './file-read-cache.mjs';
import { FlowStore, isWorkBlock } from './flow-store.mjs';
import { readSnapshot } from './stores/snapshots.mjs';

// A pending wait is already saved by Flow. Keep answered waits on the same
// attempt so closing a prompt does not erase the time spent waiting.
export function finishInputWait(attempt, endedAt) {
  if (!attempt.inputRequestedAt) return;
  (attempt.humanInputWaits ??= []).push({ startedAt: attempt.inputRequestedAt, endedAt });
  delete attempt.inputRequestedAt;
}

function workAttempts({ blocks, retiredBlocks }) {
  return [...(blocks ?? []), ...(retiredBlocks ?? [])].filter(isWorkBlock).flatMap(({ attempts }) =>
    (attempts ?? []).map(({ id, status, startedAt, endedAt, lastActiveAt, inputRequestedAt, humanInputWaits }) => ({
      id,
      status,
      startedAt,
      endedAt,
      lastActiveAt,
      inputRequestedAt,
      humanInputWaits,
    }))
  );
}

function activeUntil(attempt, activeId, now) {
  if (attempt.endedAt) return Date.parse(attempt.endedAt);
  if (attempt.id === activeId && ['running', 'stopping'].includes(attempt.status)) return now;
  return Date.parse(attempt.lastActiveAt);
}

function excludeWaits(start, end, waits) {
  const intervals = [];
  for (const wait of waits) {
    const waiting = Date.parse(wait.startedAt);
    const answered = Date.parse(wait.endedAt);
    if (!(waiting < answered)) continue;
    intervals.push([start, Math.min(waiting, end)]);
    start = Math.max(start, answered);
  }
  intervals.push([start, end]);
  return intervals.filter(([from, until]) => from < until);
}

function runningIntervals(attempt, activeId, now) {
  const started = Date.parse(attempt.startedAt);
  const ended = activeUntil(attempt, activeId, now);
  const waiting = attempt.inputRequestedAt ? Date.parse(attempt.inputRequestedAt) : now;
  return excludeWaits(started, Math.min(ended, now, waiting), attempt.humanInputWaits ?? []);
}

function union(intervals) {
  const merged = [];
  for (const [from, until] of intervals.sort(([a], [b]) => a - b)) {
    const previous = merged.at(-1);
    if (previous && from <= previous[1]) previous[1] = Math.max(previous[1], until);
    else merged.push([from, until]);
  }
  return merged;
}

function sharedAttempts(root, enabled) {
  if (!enabled) return [];
  return readSnapshot(root)?.claims ?? [];
}

function activeAttempts(root, flows) {
  const claims = sharedAttempts(root, flows.service?.projectStores);
  const active = new Map(claims.map(({ issueId, attemptId }) => [issueId, attemptId]));
  for (const [issueId, { attemptId }] of flows.active ?? []) active.set(issueId, attemptId);
  return active;
}

function savedAttempts(store, cache, id) {
  const pending = store.staged.get(id);
  if (pending) return workAttempts(pending.flow);
  const path = store.path(id);
  return existsSync(path) ? cache.read(path) : [];
}

export function projectWorkHistory(root, flows) {
  const store = flows?.store ?? new FlowStore(root);
  const cache = new FileReadCache((content) => workAttempts(JSON.parse(content)), 8 * 1024 * 1024, {
    measure: (attempts) => Buffer.byteLength(JSON.stringify(attempts)),
    maximumEntries: 4096,
  });
  return (reports, now) => {
    const active = activeAttempts(root, flows ?? {});
    return union(
      reports.flatMap(({ id }) =>
        savedAttempts(store, cache, id).flatMap((attempt) => runningIntervals(attempt, active.get(id) ?? null, now))
      )
    );
  };
}
