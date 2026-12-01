import { assertStoreState, inputDigest } from './stores/coordination.mjs';

const prefix = 'boss/messages/';
const sender = { name: 'The Boss', icon: 'chat_king.png' };

const scopeKeys = { project: 'conversation', issue: 'issueId', night: 'runId' };

function visible(record, scope) {
  if (!scope) return true;
  const key = scopeKeys[scope.kind];
  return key && scope[key] === record.scope[key];
}

function operationLink(id) {
  return '/?projectTab=boss&operation=' + encodeURIComponent(id) + '#' + encodeURIComponent(id);
}

function statusReply(record) {
  const { id, outcome, completedAt } = record;
  if (!outcome || record.type === 'delivery-outcome') return [];
  const summary =
    record.type === 'merge-slot-request' ? outcome.summary.replace(/[\\`*_~[\]<>&]/g, '\\$&') : outcome.summary;
  return [
    {
      id: id + '-confirmation',
      role: 'assistant',
      identity: sender,
      text: summary + '\n\n[Coordination outcome](' + operationLink(id) + ')',
      createdAt: completedAt,
      status: 'completed',
    },
  ];
}

export function slotRequestId(scope, attempt) {
  return inputDigest(['merge-slot-request', scope, attempt]);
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
      scope: { conversation: 'project-discussion', issueId, runId: nightRunId },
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

export async function bossMessages(store, scope) {
  if (!store) return [];
  const records = await store.list(prefix, ({ value }) => (visible(value, scope) ? value : undefined));
  return records.sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt) || a.id.localeCompare(b.id));
}

export async function mirroredBossMessages(store, session) {
  const scope = session.ownership || { kind: 'project', conversation: session.id };
  const records = await bossMessages(store, scope);
  return records.flatMap((record) => [record.message, ...statusReply(record)]);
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

function deliveryMessage({ attempt, scope, summary, operation, kind, createdAt }) {
  const id = inputDigest([kind, attempt]);
  const key = prefix + id;
  const value = {
    id,
    type: 'delivery-outcome',
    issuer: sender.name,
    recipient: 'Project Discussion',
    scope,
    reason: summary,
    message: {
      id,
      role: 'assistant',
      identity: sender,
      createdAt,
      status: 'completed',
      text: summary + '\n\n[Merge operation](' + operation + ')',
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

export function recordQueueMessage(store, input) {
  return recordBossMessage(store, deliveryMessage({ ...input, kind: 'queued' }));
}

async function recordBossMessage(store, { key, value }) {
  if (await store.get(key)) return;
  try {
    await store.commit(key + '/deliver', [{ key, revision: null }], [{ key, value }]);
  } catch (error) {
    if (!(await store.get(key))) throw error;
  }
}

export async function resumeBossRequests(store) {
  const pending = await store.list(prefix, (record) => (record.value.outcome ? undefined : record));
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
  try {
    await store.commit(key + '/complete', [{ key, revision: record.revision }], [{ key, value }]);
  } catch (error) {
    if (!(await store.get(key))?.value.outcome) throw error;
  }
}
