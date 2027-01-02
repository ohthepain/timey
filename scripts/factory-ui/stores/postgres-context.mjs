import { AsyncLocalStorage } from 'node:async_hooks';

const attempt = new AsyncLocalStorage();
const category = new AsyncLocalStorage();
const blocks = new Set([
  'advice',
  'benchmark',
  'cleanup',
  'close',
  'create-issues',
  'delete-worktree',
  'design',
  'edit',
  'fix-the-branch',
  'generate-report',
  'investigate',
  'merge',
  'playbook',
  'prototype',
  'publish',
  'repro',
  'request',
  'retro',
  'sharpen',
  'sol',
  'tdd',
  'understand',
  'update-branch',
  'verify',
  'work',
]);
const phases = new Set([
  'attempt-preparation',
  'flow-admission',
  'execution',
  'coordination-checkpoint',
  'result-evidence-saving',
  'result-confirmation',
  'boss-slot-wait',
  'boss-slot-request',
  'boss-slot-release',
  'workspace',
  'review',
  'planning',
  'investigation',
  'retrying',
  'implementation',
  'repair',
  'conflict',
  'verification',
  'browser',
  'update',
  'merge-capacity',
  'github',
  'publication',
  'ci',
  'merging',
  'confirmation',
]);

export function withPostgresAttempt(attemptId, block, phase, run) {
  if (typeof attemptId !== 'string' || !/^[\w-]{1,200}$/.test(attemptId)) return run();
  return attempt.run({ attemptId, block: blocks.has(block) ? block : 'other', phase }, run);
}

const namespaces = new Map([
  ['boss/targets/', 'target'],
  ['boss/messages/', 'message'],
  ['claims/', 'claim'],
  ['operations/', 'operation'],
  ['flows/', 'flow'],
  ['issues/', 'issue'],
  ['catalog/', 'catalog'],
  ['project/', 'project'],
  ['route-playback/', 'route-playback'],
  ['attempts/', 'attempt'],
]);

function recordCategory(key) {
  if (typeof key !== 'string') return 'other';
  for (const [prefix, name] of namespaces) if (key.startsWith(prefix)) return name;
  return 'other';
}

export function withPostgresRecords(keys, run) {
  const first = recordCategory(keys[0]);
  return category.run(keys.every((key) => recordCategory(key) === first) ? first : 'mixed', run);
}

function phaseName(value) {
  try {
    const phase = typeof value === 'function' ? value() : value;
    return phases.has(phase) ? phase : 'execution';
  } catch {
    return 'unknown';
  }
}

export function postgresContext() {
  const scope = attempt.getStore();
  const recordCategory = category.getStore() ?? 'other';
  if (!scope)
    return {
      attemptId: null,
      block: 'background',
      phase: 'background',
      recordCategory,
    };
  return {
    attemptId: scope.attemptId,
    block: scope.block,
    phase: phaseName(scope.phase),
    recordCategory,
  };
}
