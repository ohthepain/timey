import { assertStoreState, inputDigest } from './stores/coordination.mjs';
import { batchIssueTitle } from './boss-batches.mjs';

const prefix = 'boss/messages/';
const lastRecipientKey = 'boss/chat-recipient';
const sender = { name: 'The Boss', icon: 'chat_king.png' };
export const fixerIdentity = { name: 'Fixer', icon: 'chat_gangster.png' };
const announcements = new Set(['delivery-outcome', 'batch-merge', 'fixer-restart', 'auto-restart']);

const scopeKeys = { project: 'conversation', issue: 'issueId', night: 'runId' };

function visible(record, scope) {
  if (!scope) return true;
  const key = scopeKeys[scope.kind];
  return key && scope[key] === record.scope[key];
}

function bossHref(id) {
  const anchor = encodeURIComponent(id);
  return `/?projectTab=boss&operation=${anchor}#${anchor}`;
}

function confirmationId(id) {
  return id + '-confirmation';
}

function shouldGreet({ greet, type, outcome }) {
  return greet || (type === 'run-slot-request' && outcome?.status === 'granted');
}

function greeting({ scope }, project) {
  const names = {
    issue: Number.isSafeInteger(scope.issueNumber) ? 'issue #' + scope.issueNumber : 'issue ' + scope.issueId,
    night: 'Night Run',
    project: 'Project ' + project,
  };
  return 'Hello ' + names[scope.kind] + '.\n\n';
}

function bossReplyText({ type, outcome: { summary, batchBranch } }, salutation) {
  if (type === 'fixer-completion') return summary;
  const body = type === 'merge-slot-request' ? summary.replace(/[\\`*_~[\]<>&]/g, '\\$&') : summary;
  const batch = batchBranch ? '\n\nAssigned Boss batch `' + batchBranch + '`.' : '';
  return salutation + body + batch;
}

function issueRequest(record) {
  const { text } = record.message;
  if (record.type === 'run-slot-request') {
    const footer = /\n\n\[Issue flow\]\(\/\?([^)]*)\)$/.exec(text);
    if (footer) return { text: text.slice(0, footer.index), block: new URLSearchParams(footer[1]).get('block') };
  }
  if (record.type === 'merge-slot-request') {
    return { text, block: new URLSearchParams(record.outcome.operation.split('?')[1]).get('block') };
  }
  return { text, block: record.scope.blockId };
}

function withIssueSender(record) {
  const { message, scope } = record;
  if (scope.kind !== 'issue' || message.role !== 'user') return message;
  const { text, block } = issueRequest(record);
  const params = new URLSearchParams({ issue: scope.issueId });
  if (block) params.set('block', block);
  return { ...message, text, issueId: scope.issueId, speakerHref: '/?' + params };
}

export function bossExchange(record, projectName = 'Project') {
  const { message, outcome } = record;
  const salutation = shouldGreet(record) ? greeting(record, projectName) : '';
  if (announcements.has(record.type))
    return [{ ...message, speakerHref: bossHref(message.id), text: salutation + message.text }];
  const request = withIssueSender(record);
  if (!outcome) return [request];
  const id = confirmationId(record.id);
  return [
    request,
    {
      id,
      role: 'assistant',
      identity: sender,
      speakerHref: bossHref(id),
      text: bossReplyText(record, salutation),
      createdAt: record.completedAt,
      status: 'completed',
    },
  ];
}

export function fixerIssueName({ issueId, issueNumber, issueTitle }) {
  const identifier = Number.isSafeInteger(issueNumber) ? '#' + issueNumber : issueId;
  return 'Issue ' + identifier + ' ' + issueTitle;
}

async function recordStandaloneMessage(store, type, assignmentId, message, summary) {
  const id = inputDigest([type, assignmentId]);
  const key = prefix + id;
  if (await store.get(key)) return;
  const value = {
    id,
    type,
    scope: { kind: 'fixer' },
    message: { ...message, id },
    completedAt: message.createdAt,
    outcome: { status: 'reported', summary },
  };
  try {
    await store.commit(key + '/deliver', [{ key, revision: null }], [{ key, value }]);
  } catch (error) {
    if (!(await store.get(key))) throw error;
  }
}

export function recordFixerCompletion(store, assignment) {
  return recordStandaloneMessage(
    store,
    'fixer-completion',
    assignment.id,
    {
      role: 'user',
      identity: fixerIdentity,
      text: '“' + fixerIssueName(assignment) + '” is finished.',
      createdAt: assignment.completedAt ?? store.now(),
      status: 'sent',
    },
    'Thanks.'
  );
}

export function recordFixerRestart(store, { id, assignmentIds, completedAt }) {
  const count = assignmentIds.length;
  const text =
    'Coordinated one Factory restart for ' + count + (count === 1 ? ' Fixer assignment.' : ' Fixer assignments.');
  return recordStandaloneMessage(
    store,
    'fixer-restart',
    id,
    { role: 'assistant', identity: sender, text, createdAt: completedAt ?? store.now(), status: 'completed' },
    text
  );
}

export function recordAutoRestartAnnouncement(store, restartId, phase, text) {
  return recordStandaloneMessage(
    store,
    'auto-restart',
    restartId + '/' + phase,
    { role: 'assistant', identity: sender, text, createdAt: store.now(), status: 'completed' },
    text
  );
}

export function slotRequestId(scope, attempt) {
  return inputDigest(['merge-slot-request', scope, attempt]);
}

export function runRequestKey(ticket) {
  return prefix + inputDigest(['run-slot-request', ticket.id]);
}

export function runRequestMessage(ticket, createdAt) {
  const { issueId, issueNumber, blockId, kind, runId } = ticket;
  const key = runRequestKey(ticket);
  const id = key.slice(prefix.length);
  return {
    key,
    value: {
      id,
      type: 'run-slot-request',
      scope: { kind: 'issue', issueId, issueNumber, ...(blockId && { blockId }), ...(kind === 'night' && { runId }) },
      message: {
        id,
        role: 'user',
        identity: runIssueIdentity(ticket),
        text: 'May I start?',
        createdAt,
        status: 'sent',
      },
    },
  };
}

function runIssueIdentity({ issueId, issueNumber, title }) {
  const name = Number.isSafeInteger(issueNumber) ? 'Issue #' + issueNumber : title || 'Issue ' + issueId;
  return { name, icon: 'chat_issue.png' };
}

function slotReply(branch, name, issueTitle, admitted) {
  const subject = issueTitle ? name + ' (' + issueTitle + ') on ' + branch : branch;
  return (admitted ? 'You have the merge slot for ' : 'You’re queued for ') + subject + '.';
}

export function slotRequestMessage(id, target, request, createdAt, admitted) {
  const { issueId, issueNumber, issueTitle, attempt, blockId, publishedAt, nightRunId = null } = request;
  const { repository, branch } = target;
  const name = Number.isSafeInteger(issueNumber) ? 'Issue #' + issueNumber : 'Issue ' + issueId;
  const operation = '/?' + new URLSearchParams({ issue: issueId, block: blockId });
  const text = 'Please queue my merge into `' + branch + '`.\n\n[Merge operation](' + operation + ')';
  return {
    key: prefix + id,
    value: {
      id,
      type: 'merge-slot-request',
      issuer: name,
      recipient: sender.name,
      scope: { kind: 'issue', conversation: 'project-discussion', issueId, issueNumber, runId: nightRunId },
      request: { issueId, attempt, repository, branch, publishedAt },
      message: { id, role: 'user', identity: { name, icon: 'chat_issue.png' }, text, createdAt, status: 'sent' },
      completedAt: createdAt,
      outcome: {
        status: admitted ? 'admitted' : 'queued',
        summary: slotReply(branch, name, issueTitle, admitted),
        operation,
      },
    },
  };
}

function describeQueue({ value: target }) {
  const state = target.cutoff
    ? 'cutoff in effect'
    : target.active.length
      ? 'delivery in progress'
      : 'delivery slot open';
  const waiting = target.queue.filter(({ state }) => state === 'waiting').length;
  return target.repository + ' / ' + target.branch + ' · ' + state + ' · ' + waiting + ' waiting';
}

function bossMessageQuery(scope) {
  if (!scope) return {};
  const key = scopeKeys[scope.kind];
  const id = scope[key];
  if (typeof id === 'string') return { recipient: { key, id } };
}

export async function bossMessages(store, scope) {
  if (!store) return [];
  const query = bossMessageQuery(scope);
  const select = ({ value }) => (visible(value, scope) ? value : undefined);
  const records =
    query && store.listBossMessages
      ? (await store.listBossMessages(query)).map(select).filter((value) => value !== undefined)
      : await store.list(prefix, select);
  return records.sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt) || a.id.localeCompare(b.id));
}

export async function mirroredBossMessages(store, session, projectName) {
  if (session.fixerAssignmentId) return [];
  const scope = session.ownership || { kind: 'project', conversation: session.id };
  const records = await bossMessages(store, scope);
  return records.flatMap((record) => bossExchange(record, projectName));
}

export async function bossReplyWrites(store, { key, value }, revision = null) {
  const { scope } = value;
  if (scope.kind === 'boss') return { checks: [{ key, revision }], effects: [{ key, value }] };
  const recipient = inputDigest([scope.kind, scope[scopeKeys[scope.kind]]]);
  const previous = await store.get(lastRecipientKey);
  const greet = previous?.value.recipient !== recipient;
  return {
    checks: [
      { key, revision },
      { key: lastRecipientKey, revision: previous?.revision ?? null },
    ],
    effects: [
      { key, value: { ...value, greet } },
      { key: lastRecipientKey, value: { recipient } },
    ],
  };
}

export async function answerBoss(store, scope, message) {
  assertStoreState(Boolean(store), 'BOSS_STORE_REQUIRED', 'Open the project Coordination store to address the Boss.');
  const id = inputDigest([scope.conversation, message.id]);
  const key = prefix + id;
  const inputHash = inputDigest({ conversation: scope.conversation, text: message.text });
  const record = await receiveRequest(store, key, id, inputHash, scope, message);
  assertStoreState(
    record.value.inputHash === inputHash,
    'BOSS_MESSAGE_MISMATCH',
    'This message ID already names a different request.'
  );
  if (record.value.outcome) return;
  await reportStatus(store, key, record);
}

function deliveryMessage({
  attempt,
  scope,
  summary,
  operation,
  kind,
  createdAt,
  linkLabel = 'Merge operation',
  id = inputDigest([kind, attempt]),
}) {
  const key = prefix + id;
  const bossOnly = scope?.kind === 'boss';
  const value = {
    id,
    type: bossOnly ? 'batch-merge' : 'delivery-outcome',
    issuer: sender.name,
    recipient: bossOnly ? 'Boss Chat' : 'Project Discussion',
    scope: { kind: 'project', ...scope },
    reason: summary,
    message: {
      id,
      role: 'assistant',
      identity: sender,
      createdAt,
      status: 'completed',
      text: summary + '\n\n[' + linkLabel + '](' + operation + ')',
    },
    outcome: { status: 'reported', summary, operation },
  };
  return { key, value };
}

export function deliveryOutcomeWrite(store, input) {
  return deliveryMessage({ ...input, kind: 'delivery', createdAt: store.now() });
}

export function recordDeliveryMessage(store, input) {
  return recordBossMessage(store, deliveryOutcomeWrite(store, input));
}

export async function batchIssueNumber(store, issue) {
  return (await store.get('catalog/' + issue))?.value.number;
}

export function batchMergeWrite(boss, batch, pr, phase, issueNumber) {
  const issues = Object.keys(batch.included).map((id) => '[' + id + '](/?issue=' + encodeURIComponent(id) + ')');
  const title = batchIssueTitle(batch.id) + (Number.isSafeInteger(issueNumber) ? ' Issue #' + issueNumber : '');
  const batchLink = '[' + title + '](/?issue=' + encodeURIComponent(batch.issue) + ')';
  return deliveryMessage({
    id: inputDigest(['batch-merge', batch.id]) + (phase === 'started' ? '-1' : '-2'),
    scope: { kind: 'boss' },
    summary: batchLink + ' merge ' + phase + '.\n\nIncluded issues: ' + issues.join(', '),
    operation: 'https://github.com/' + boss.scope.repository + '/pull/' + pr,
    linkLabel: 'PR #' + pr,
    createdAt: boss.store.now(),
  });
}

export async function recordBatchMergeStart(boss, batch, pr) {
  if (batch.delivery) return;
  const issueNumber = await batchIssueNumber(boss.store, batch.issue);
  return recordBossMessage(boss.store, batchMergeWrite(boss, batch, pr, 'started', issueNumber));
}

export function recordRecoveryMessage(store, input) {
  return recordBossMessage(store, deliveryMessage({ ...input, kind: 'factory-recovery', createdAt: store.now() }));
}

export function recordQueueMessage(store, input) {
  return recordBossMessage(store, deliveryMessage({ ...input, kind: 'queued' }));
}

async function saveBossReply(store, write, stage, revision) {
  const { checks, effects } = await bossReplyWrites(store, write, revision);
  await store.commit(write.key + stage, checks, effects).catch(async (error) => {
    if ((await store.get(write.key))?.value.outcome) return;
    if (error.code !== 'STORE_CONFLICT') throw error;
    return saveBossReply(store, write, stage, revision);
  });
}

async function recordBossMessage(store, write) {
  if (await store.get(write.key)) return;
  await saveBossReply(store, write, '/deliver');
}

export async function resumeBossRequests(store) {
  const statusRequestPending = ({ value }) => value.type === 'status-request' && !value.outcome;
  const pending = store.listBossMessages
    ? (await store.listBossMessages({ pendingStatus: true })).filter(statusRequestPending)
    : await store.list(prefix, (record) => (statusRequestPending(record) ? record : undefined));
  for (const record of pending) await reportStatus(store, record.key, record);
}

async function receiveRequest(store, key, id, inputHash, scope, message) {
  const existing = await store.get(key);
  if (existing) return existing;
  const value = {
    id,
    type: 'status-request',
    issuer: message.identity.name,
    recipient: sender.name,
    scope,
    reason: message.text,
    inputHash,
    message: {
      id: message.id,
      role: 'user',
      text: message.text,
      identity: message.identity,
      createdAt: message.createdAt,
      status: 'sent',
    },
  };
  try {
    const result = await store.commit(key + '/receive', [{ key, revision: null }], [{ key, value }]);
    return result.records.find((row) => row.key === key);
  } catch (error) {
    const record = await store.get(key);
    if (!record) throw error;
    return record;
  }
}

async function reportStatus(store, key, record) {
  const targets = await store.list('boss/targets/', (row) => (row.value.managed ? row : undefined));
  const summary = targets.length
    ? targets.map(describeQueue).join('\n\n')
    : 'Coordination is disabled for all targets.';
  const value = {
    ...record.value,
    completedAt: store.now(),
    outcome: { status: 'reported', summary },
  };
  await saveBossReply(store, { key, value }, '/complete', record.revision);
}
