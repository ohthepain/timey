import { createHash } from 'node:crypto';
import { beginActivity, diagnosticContext, recordActivity } from './diagnostic-activity.mjs';

import { turnPricing } from './codex-issue-usage.mjs';

const tokenFields = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'];
const outputEvents = new Set([
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
]);

function tokenCounts(data) {
  return Object.fromEntries(tokenFields.map((field) => [field, validCount(data?.[field])]));
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function difference(total, baseline) {
  return Object.fromEntries(tokenFields.map((field) => [field, tokenDifference(total[field], baseline[field])]));
}

function tokenDifference(total, baseline) {
  if (total === null || baseline === null) return null;
  return Math.max(0, total - baseline);
}

function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function inputPart(kind, value) {
  const serialized = JSON.stringify(value);
  return { kind, hash: hash(serialized), bytes: Buffer.byteLength(serialized) };
}

const promptSections = new Map([
  ['details', 'Issue details'],
  ['notes', 'Block notes'],
  ['sourceIssue', 'Source issue evidence'],
  ['subIssues', 'Sub-issue context'],
  ['evidence', 'Verification evidence references'],
  ['failedChecks', 'Failed check details'],
  ['originalWork', 'Original Work prompt'],
]);

function promptParts(prompt) {
  if (!prompt.startsWith('{') || prompt.length > 200000) return [];
  let fields;
  try {
    fields = JSON.parse(prompt);
  } catch {
    return [];
  }
  return [...promptSections].flatMap(([key, label]) => {
    const value = fields[key];
    return value?.length === 0 || value == null ? [] : [inputPart(label, value)];
  });
}

function isOutput(message) {
  return (
    outputEvents.has(message.method) ||
    (message.method === 'item/completed' && message.params?.item?.type === 'agentMessage')
  );
}

function turnRecorder({ cwd, prompt, extraInput, threadId, thread, model }) {
  const { forwardUsage } = diagnosticContext();
  if (forwardUsage) {
    const startedAt = Date.now();
    return (_status, { usage }) => forwardUsage({ usage, startedAt, durationMs: Date.now() - startedAt });
  }
  const submitted = [inputPart('Submitted prompt', prompt), ...extraInput.map((part) => inputPart(part.type, part))];
  const parts = [...submitted, ...promptParts(prompt)];
  return beginActivity('codex', 'Codex turn', {
    ...diagnosticContext(cwd),
    ...thread,
    ...diagnosticContext(),
    threadId,
    model,
    inputFingerprint: hash(submitted.map((part) => part.hash).join('')),
    inputParts: parts,
  });
}
export function meterCodexTurn({ cwd, prompt, extraInput, threadId, thread, settings, billing }) {
  const model = settings?.model ?? thread?.model ?? null;
  const record = turnRecorder({ cwd, prompt, extraInput, threadId, thread, model });
  const start = performance.now();
  let firstOutputMs;
  let baseline;
  let usage;
  let finished = false;
  let dispatchRetries = 0;
  return {
    event(message) {
      if (isOutput(message)) firstOutputMs ??= performance.now() - start;
      if (message.method !== 'thread/tokenUsage/updated') return;
      const snapshot = message.params?.tokenUsage;
      if (!snapshot) return;
      const latest = tokenCounts(snapshot.total);
      const last = tokenCounts(snapshot.last);
      baseline ??= difference(latest, last);
      usage = snapshot.total ? difference(latest, baseline) : last;
    },
    observeBilling(method) {
      if (billing === 'unknown' && method) billing = method;
    },
    retry() {
      dispatchRetries++;
    },
    finish(status) {
      if (finished) return;
      finished = true;
      record(status, { billing, firstOutputMs, usage, dispatchRetries, ...turnPricing(billing, model, usage) });
    },
  };
}

// Only accept counters from the paired machine. The assignment owns the billing
// method, attribution and model. Never trust prices supplied in a terminal event.
export function recordPairedUsage(root, { connection, task, events }) {
  const { turnUsage, status } = events.at(-1);
  if (!Number.isFinite(turnUsage?.startedAt)) return;
  const usage = tokenCounts(turnUsage.usage);
  const billing = connection.method;
  const model = task.settings?.model;
  recordActivity('codex', {
    ...diagnosticContext(root),
    operation: 'Codex turn',
    issueId: task.issueId,
    attemptId: task.attemptId,
    nightRunId: task.nightRunId,
    runnerId: connection.runnerId,
    startedAt: turnUsage.startedAt,
    durationMs: Number(validCount(turnUsage.durationMs)),
    status,
    usage,
    model,
    billing,
    ...turnPricing(billing, model, usage),
  });
}
