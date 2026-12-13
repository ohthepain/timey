import { closeDecisionAttribution } from '../factory-authorization.mjs';
import { issueHistoryEvents } from './conversation-events.mjs';
import { activityForRun, redactValue } from './activity.mjs';
import { chatProgress } from './chat-progress.mjs';
import { isActiveRun } from './runs.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conversationMessages, conversationState, conversationFiles } from './conversation-store.mjs';

function roleFor(queue, run) {
  if (run.kind === 'issue-work') return 'Issue assistant';
  const roles = { integration: 'Integrate', coordinator: 'Review', reconciliation: 'Review', 'plan-review': 'Review' };
  return roles[run.kind] || stageRole(queue, run);
}
function stageRole(queue, run) {
  const stage = queue.lifecycle.find((entry) => entry.state === run.issueState);
  if (stage) return stage.name;
  const action = queue.actions.find((entry) => entry.id === run.actionId);
  const kind = action ? action.kind : run.kind;
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}
function selectedRun(queue, issue, run) {
  if (run.issueId === issue.id) return true;
  return queue.actions.some((action) => action.id === run.actionId && action.issues.includes(issue.id));
}
function runSummary(result, questions, run) {
  return [result.summary || run.summary, ...questions.map((question) => question.question), result.notes]
    .filter(Boolean)
    .join('\n\n');
}
function runMessage(queue, run) {
  const result = run.result || {},
    questions = result.questions || [],
    activity = runActivity(run);
  const summary = runSummary(result, questions, run);
  return {
    id: 'run:' + run.id,
    ...runAttribution(queue, run, result.closure),
    kind: 'role-result',
    at: run.created,
    status: run.status,
    body: redactValue(
      [summary, activity ? `Live work output:\n${activity}` : ''].filter(Boolean).join('\n\n').slice(0, 24000)
    ),
  };
}
function runActivity(run) {
  return activityForRun(run).slice(-24).map(describeRunActivity).filter(Boolean).join('\n\n');
}
function describeRunActivity(entry) {
  const labels = { command: 'Command', files: 'Files' };
  const label = labels[entry.kind] || 'Assistant';
  const text = String([entry.text, entry.command].find(Boolean) ?? '').trim();
  const status = [entry.status, 'completed'].find(Boolean);
  return text ? `${label} (${status}):\n${text}` : null;
}

function runAttribution(queue, run, closure) {
  const source = { runId: run.id, threadId: run.threadId };
  if (!closure) return { actor: 'agent', role: roleFor(queue, run), source };
  const attribution = closure.source ? closeDecisionAttribution(closure.source) : closure;
  return {
    actor: attribution.actor,
    role: 'Close',
    source: {
      ...source,
      decisionSource: closure.source,
      authorization: attribution.authorization,
      candidate: closure.candidate,
      delivered: closure.delivered,
    },
  };
}
export function conversationTimeline(service, queue, issue) {
  const stored = conversationMessages(service.root, issue.id);
  const runs = service.store.runs.filter((run) => selectedRun(queue, issue, run)).map((run) => runMessage(queue, run));
  return [...stored, ...runs, ...issueHistoryEvents(service, queue, issue), ...retainedAnswers(service, issue)].sort(
    (a, b) => String(a.at).localeCompare(String(b.at)) || a.id.localeCompare(b.id)
  );
}
const answerCache = new Map();
function retainedAnswers(service, issue) {
  const directory = service.store.directory;
  if (!existsSync(directory)) return [];
  const answers = readdirSync(directory)
    .filter((name) => /^answer-.*\.json$/.test(name))
    .map((name) => {
      const path = join(directory, name);
      if (!answerCache.has(path)) answerCache.set(path, JSON.parse(readFileSync(path, 'utf8')));
      return { name, value: answerCache.get(path) };
    });
  return answers
    .filter(({ value }) => actualAnswer(value, issue.id))
    .map(({ name, value }) => ({
      id: 'answer:' + name,
      actor: 'human',
      role: 'You',
      kind: value.type,
      at: value.at,
      body: value.answer || value.type,
      source: { receipt: join(directory, name) },
    }));
}
function actualAnswer(value, id) {
  return (
    value.issueId === id &&
    value.actor === 'human' &&
    ['clarification', 'plan-approval', 'requested-plan-change', 'integration-approval'].includes(value.type)
  );
}
function retainedRunSummary(run) {
  const result = run.result || {};
  return redactValue(runSummary(result, result.questions || [], run).slice(0, 24000));
}

function runOngoing(store, run) {
  return store.connected.has(run.id) && isActiveRun(run);
}

function displayRunMessage(message, store, run) {
  const activity = run?.chatActivity;
  if (!activity) return message;
  const body = retainedRunSummary(run);
  return { ...message, body, progress: runOngoing(store, run) ? undefined : chatProgress(activity) };
}

function displayMessages(store, messages) {
  const runs = new Map(store.runs.map((run) => ['run:' + run.id, run]));
  const replies = new Set(
    messages.filter((message) => message.kind === 'reply').map((message) => 'run:' + message.source?.runId)
  );
  return messages
    .filter((message) => !replies.has(message.id))
    .map((message) => displayRunMessage(message, store, runs.get(message.id)));
}

function liveConversation(service, queue, issue) {
  const store = service.store;
  const running = store.runs.findLast((run) => runOngoing(store, run) && selectedRun(queue, issue, run));
  return {
    connected: Boolean(running) || chatConnected(service, issue.id),
    progress: running && chatProgress(running.chatActivity),
  };
}

export function conversationPage(service, queue, issue, before = '') {
  const timeline = conversationTimeline(service, queue, issue);
  const end = pageEnd(timeline, before),
    messages = historyPage(timeline, end);
  const state = conversationState(service.root, issue.id);
  return {
    issueId: issue.id,
    messages: displayMessages(service.store, messages),
    hasMore: messages.length < end,
    hasSavedRetro: timeline.some((message) => message.kind === 'retro-result'),
    cursor: messages[0]?.id,
    status: state.status,
    executionConnection: state.executionConnection,
    sharedToolsUnavailable: state.sharedToolsUnavailable,
    responseId: service.issueChats?.active.get(issue.id)?.messageId || null,
    ...liveConversation(service, queue, issue),
    transcript: conversationFiles(service.root, issue.id).log,
  };
}

function pageEnd(timeline, before) {
  const end = before ? timeline.findIndex((entry) => entry.id === before) : timeline.length;
  if (end < 0) throw Error('This history cursor is no longer available. Refresh the conversation.');
  return end;
}
function historyPage(timeline, end) {
  let bytes = 0;
  const messages = [];
  for (const entry of timeline.slice(0, end).reverse()) {
    if (messages.length >= 60 || bytes > 96000) break;
    messages.unshift(entry);
    bytes += JSON.stringify(entry).length;
  }
  return messages;
}
function chatConnected(service, id) {
  return service.issueChats?.tasks.has(id) || false;
}
