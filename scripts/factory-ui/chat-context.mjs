import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { redactValue } from './activity.mjs';

const threadIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const rollouts = new Map();

function positiveLimit(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function contextUsage(tokens, limit) {
  if (!Number.isSafeInteger(tokens) || tokens < 0) return null;
  return { tokens, limit: positiveLimit(limit) };
}

function fileForThread(path, id) {
  return typeof path === 'string' && basename(path).startsWith('rollout-') && path.endsWith('-' + id + '.jsonl');
}

async function codexRollout(threadId) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const timestamp = Number.parseInt(threadId.replaceAll('-', '').slice(0, 12), 16);
  const localDay = (delta) => new Date(timestamp + delta * 86_400_000).toLocaleDateString('sv-SE').split('-');
  const dirs = [
    ...[-1, 0, 1].map((delta) => join(home, 'sessions', ...localDay(delta))),
    join(home, 'archived_sessions'),
  ];
  for (const dir of dirs) {
    const names = await readdir(dir).catch(() => []);
    const file = names.find((name) => fileForThread(name, threadId));
    if (file) return join(dir, file);
  }
  return null;
}

const estimatedTokens = (text) => Math.ceil(Buffer.byteLength(text) / 4);

function entry(category, label, content) {
  const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  if (!text) return [];
  return [{ category, label, tokens: estimatedTokens(text), content: redactValue(text) }];
}

function isInstruction(role, text) {
  return ['developer', 'system'].includes(role) || /^(?:# AGENTS\.md instructions|<environment_context>)/.test(text);
}

function textContent(role, label, text, summary) {
  if (text === summary) return entry('summaries', 'Compaction summary', text);
  if (text.startsWith('Attached file ')) return entry('files', 'Attachment', text);
  if (isInstruction(role, text)) return entry('instructions', 'Instructions', text);
  return entry('messages', label, text);
}

const attachmentEntry = {
  input_image: (part) => entry('files', 'Image', part.image_url || part.file_id),
  input_file: (part) => entry('files', 'Attachment', part),
  input_audio: (part) => entry('files', 'Attachment', part),
};

function messageContent(item, summary) {
  const label = item.role === 'assistant' || item.type === 'agent_message' ? 'Assistant' : 'User';
  return (item.content || []).flatMap(
    (part) => attachmentEntry[part.type]?.(part) ?? textContent(item.role, label, part.text ?? '', summary)
  );
}

function toolCall(item) {
  return entry('tools', item.name ?? 'Tool call', item.arguments ?? item.input);
}

function toolEntry(item) {
  if (item.type.endsWith('_call_output')) return entry('tools', 'Tool result', item.output);
  return item.type.endsWith('_call') ? toolCall(item) : [];
}

const itemEntries = {
  message: messageContent,
  agent_message: messageContent,
  compaction: (item) => entry('summaries', 'Compaction summary', item.summary ?? item.content),
};

function rolloutItem(item, summary) {
  if (typeof item.type !== 'string') return [];
  return itemEntries[item.type]?.(item, summary) ?? toolEntry(item);
}

function applyCompaction(context, payload) {
  context.entries = (payload.replacement_history ?? []).flatMap((item) => rolloutItem(item, payload.message));
  if (!context.entries.some(({ category }) => category === 'summaries'))
    context.entries.push(...entry('summaries', 'Compaction summary', payload.message));
  context.usage = null;
  context.compacted = true;
}

function applyTokenCount(context, info) {
  context.limit = info.model_context_window ?? null;
  context.usage = contextUsage(info.last_token_usage?.total_tokens, context.limit) ?? context.usage;
}

const replayRecord = {
  response_item: (context, payload) => context.entries.push(...rolloutItem(payload)),
  compacted: applyCompaction,
  event_msg(context, payload) {
    if (payload.type === 'token_count' && payload.info) applyTokenCount(context, payload.info);
  },
  token_usage_record(context, payload) {
    const latest = contextUsage(payload.usage?.total_tokens, context.limit);
    if (latest) context.usage = latest;
  },
};

function parseRecord(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function startContext(record, threadId) {
  if (record.type !== 'session_meta' || record.payload.id !== threadId) return null;
  const instructions = entry('instructions', 'Base instructions', record.payload.base_instructions?.text);
  return { entries: [], usage: null, limit: record.payload.context_window, instructions };
}

async function* records(path) {
  const stream = createReadStream(path);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const record = parseRecord(line);
      if (record?.payload) yield record;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

function updateContext(context, record) {
  replayRecord[record.type]?.(context, record.payload);
  return context;
}

function finishContext(context) {
  if (context) context.entries.unshift(...context.instructions);
  return context;
}

async function replayRollout(path, threadId) {
  let context = null;
  for await (const record of records(path)) {
    context = context ? updateContext(context, record) : startContext(record, threadId);
    if (!context) break;
  }
  return finishContext(context);
}

async function readRollout(path, id) {
  const { size, mtimeMs } = await stat(path);
  const key = JSON.stringify([path, size, mtimeMs]);
  const previous = rollouts.get(id);
  if (previous?.key === key) return previous.result;
  const result = replayRollout(path, id).catch(() => null);
  rollouts.set(id, { key, result });
  if (rollouts.size > 12) rollouts.delete(rollouts.keys().next().value);
  return result;
}

async function savedContext(threadId, contextPath) {
  if (!threadIdPattern.test(threadId)) return null;
  const path = fileForThread(contextPath, threadId) ? contextPath : await codexRollout(threadId);
  return path ? readRollout(path, threadId).catch(() => null) : null;
}

const totals = (entries) => entries.reduce((tokens, entry) => tokens + entry.tokens, 0);

function measuredContext(entries, limit, usage) {
  return usage ?? { tokens: totals(entries), limit: positiveLimit(limit) };
}

function publicContext(context, usage, details) {
  if (!context) return { tokens: null, limit: null, ...usage, entries: [], available: false };
  const { entries, limit } = context;
  return {
    ...measuredContext(entries, limit, usage),
    estimated: !usage,
    entries: details ? entries : [],
    available: true,
  };
}

function latestUsage(context, usage) {
  if (!context) return usage;
  return context.compacted ? context.usage : (context.usage ?? usage);
}

export async function chatContext(threadId, contextPath, usage, details = true) {
  if (!threadId) return { tokens: 0, limit: null, entries: [], available: true };
  const context = await savedContext(threadId, contextPath);
  return publicContext(context, latestUsage(context, usage), details);
}
