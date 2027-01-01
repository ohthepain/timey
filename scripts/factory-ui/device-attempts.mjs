import { recordPairedUsage } from './codex-diagnostics.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, readJson, requireThat, writeJson } from './common.mjs';

const deviceLeaseMs = 30_000;
const serverInstance = randomUUID();

function directory(root) {
  const path = join(root, '.issues', 'factory-ui', 'device-attempts');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

function recordPath(root, id) {
  requireThat(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), 'Invalid device attempt.');
  return join(directory(root), id + '.json');
}

function belongsTo(connection, device) {
  return ['operatorId', 'projectId', 'runnerId'].every((key) => device[key] && connection[key] === device[key]);
}

function update(root, id, operation) {
  const path = recordPath(root, id);
  const record = readJson(path);
  const alreadyTerminal = record.terminal;
  const result = operation(record);
  writeJson(path, record);
  if (record.terminal && !alreadyTerminal) recordPairedUsage(root, record);
  return result;
}

function records(root) {
  return readdirSync(directory(root))
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(join(directory(root), name)));
}
function outstanding(root, predicate) {
  return records(root).find(predicate);
}
export function deviceThreadRecord(root, threadKey, profile, attemptId) {
  requireThat(profile?.machine === 'local', 'The original device binding is required for reconciliation.');
  requireThat(attemptId, 'Identify the exact device attempt before recovery.');
  const path = recordPath(root, assignmentId(profile, attemptId));
  if (!existsSync(path)) return;
  const row = readJson(path);
  if (
    [belongsTo(row.connection, profile), row.task.threadKey === threadKey, row.task.attemptId === attemptId].every(
      Boolean
    )
  )
    return row;
}

function assignmentId(connection, attemptId) {
  return digest(JSON.stringify([connection.projectId, attemptId]));
}
export function assignDeviceTurn(root, connection, task, binding) {
  const id = assignmentId(connection, task.attemptId);
  const path = recordPath(root, id);
  const checksum = digest(JSON.stringify({ connection, task, binding }));
  if (existsSync(path)) {
    requireThat(readJson(path).checksum === checksum, 'This attempt is attached to a different device turn.');
    return id;
  }
  requireThat(
    !outstanding(
      root,
      (row) => row.task.issueId === task.issueId && (!row.terminal || row.events.at(-1)?.status === 'uncertain')
    ),
    'Reconcile the original device attempt before starting another.'
  );
  writeJson(path, { id, connection, task, binding, checksum, events: [], answers: {}, createdAt: Date.now() });
  return id;
}

function acceptEvents(row, events) {
  requireThat(Array.isArray(events) && events.length <= 256, 'Invalid device event batch.');
  for (const event of events) {
    acceptEvent(row, event);
  }
}

function acceptEvent(row, event) {
  requireThat(
    Number.isSafeInteger(event.sequence) && Math.sign(event.sequence) === 1,
    'Invalid device event sequence.'
  );
  if (event.sequence <= row.events.length) {
    requireThat(
      JSON.stringify(row.events[event.sequence - 1]) === JSON.stringify(event),
      'A replayed device event changed.'
    );
    return;
  }
  requireThat(!row.terminal, 'This device attempt already ended.');
  requireThat(event.sequence === row.events.length + 1, 'Replay missing device events in order.');
  validateEventType(event);
  row.events.push(event);
  if (event.type === 'terminal') row.terminal = true;
}
function validateEventType(event) {
  requireThat(
    ['delta', 'approval', 'accepted', 'terminal', 'interruptAck', 'tool'].includes(event.type),
    'Unknown device event.'
  );
  if (event.type === 'tool') requireThat(/^[a-f0-9-]{36}$/.test(event.request?.id), 'Invalid device tool request.');
}
export function exchangeDeviceAttempt(root, device, body = {}, now = Date.now()) {
  if (!body.id) return pollDevice(root, device, body.pollId, now);
  return update(root, body.id, (row) => {
    requireThat(belongsTo(row.connection, device) && validLease(row, body), 'The device lease is no longer current.');
    // Reconcile the original journal after a disconnect. Rotate the lease before accepting another write.
    reconcileLease(row, body, now);
    acceptEvents(row, body.events ?? []);
    row.expiresAt = now + deviceLeaseMs;
    return {
      lease: row.lease,
      expiresAt: row.expiresAt,
      acknowledged: row.events.length,
      stop: Boolean(row.stop),
      answers: row.answers,
      terminal: Boolean(row.terminal),
    };
  });
}

function pollDevice(root, device, pollId, now) {
  const row = outstanding(root, (record) => !record.terminal && belongsTo(record.connection, device));
  if (!row) return {};
  if (row.lease) return repeatedPoll(row, pollId);
  return update(root, row.id, (record) => {
    record.lease = randomUUID();
    record.pollId = pollId;
    record.expiresAt = now + deviceLeaseMs;
    return assignment(record);
  });
}
function validLease(row, body) {
  if (typeof body.lease !== 'string') return false;
  if (row.lease === body.lease) return true;
  return repeatedRenewal(row, body);
}
function repeatedRenewal(row, body) {
  return row.previousLease === body.lease && row.renewalId === body.renewalId && emptyReconciliation(body);
}
function emptyReconciliation(body) {
  return body.reconcile === true && /^[a-f0-9-]{36}$/.test(body.renewalId) && !body.events?.length;
}
function reconcileLease(row, body, now) {
  if (row.expiresAt <= now && body.lease === row.lease) {
    requireThat(emptyReconciliation(body), 'Reconnect the original device attempt before replay.');
    row.renewalId = body.renewalId;
    row.previousLease = row.lease;
    row.lease = randomUUID();
  }
}
function assignment({ id, task, connection, expiresAt, lease }) {
  return { id, task, connection, expiresAt, lease };
}

export function interruptDeviceAttempt(root, id) {
  update(root, id, (row) => {
    row.stop = true;
  });
}

export function answerDeviceAttempt(root, id, requestId, response) {
  update(root, id, (row) => {
    if (row.terminal) return;
    requireThat(
      row.events.some(
        (event) => ['approval', 'tool'].includes(event.type) && String(event.request.id) === String(requestId)
      ),
      'Device approval is no longer pending.'
    );
    if (!Object.hasOwn(row.answers, requestId)) row.answers[requestId] = response;
  });
}

export async function observeDeviceAttempt(root, id, onEvent, waitAtCheckpoint) {
  let { observed: cursor = 0 } = readJson(recordPath(root, id));
  let reachable = true;
  for (;;) {
    const row = readJson(recordPath(root, id));
    for (const event of row.events.slice(cursor)) {
      if (event.type === 'terminal') return event;
      await onEvent(event, row);
      cursor++;
      update(root, id, (record) => {
        record.observed = cursor;
      });
    }
    reachable = await reachability(root, row, reachable, onEvent, waitAtCheckpoint);
    await delay(350);
  }
}

function leaseOnline(row) {
  return Date.now() < (row.expiresAt ?? row.createdAt + deviceLeaseMs);
}

function repeatedPoll(row, pollId) {
  if (pollId && pollId === row.pollId) return assignment(row);
  return { resume: row.id };
}

export function reserveDeviceTool(root, id, requestId) {
  return update(root, id, (row) => {
    requireThat(/^[a-f0-9-]{36}$/.test(requestId), 'Invalid device tool request.');
    if (row.terminal || Object.hasOwn(row.answers, requestId)) return false;
    row.toolOwners = toolOwners(row);
    if (Object.hasOwn(row.toolOwners, requestId)) {
      reconcileToolOwner(row, requestId);
      return false;
    }
    row.toolOwners[requestId] = serverInstance;
    return true;
  });
}
function reconcileToolOwner(row, id) {
  if (row.toolOwners[id] !== serverInstance)
    row.answers[id] = { error: 'The original hosted tool outcome is uncertain. Reconcile it before continuing.' };
}

function toolOwners(row) {
  return row.toolOwners ?? {};
}

async function waitForRunner(root, id, waitAtCheckpoint) {
  if (waitAtCheckpoint)
    await waitAtCheckpoint('Reconnect the original paired runner to continue.', async () => {
      for (;;) {
        const current = readJson(recordPath(root, id));
        if ([current.stop, current.terminal, leaseOnline(current)].some(Boolean)) return;
        await delay(350);
      }
    });
}

async function reachability(root, row, reachable, onEvent, waitAtCheckpoint) {
  const online = leaseOnline(row);
  if (reachable !== online) await onEvent({ type: 'health', online }, row);
  if (!online) await waitForRunner(root, row.id, waitAtCheckpoint);
  return online;
}

export function answeredDeviceRequest(row, event) {
  if (!['tool', 'approval'].includes(event.type)) return true;
  const answer = row.answers[event.request.id];
  return answer && !answer.error;
}
