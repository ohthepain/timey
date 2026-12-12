import { attachClassicDevice, classicWorkerProfile } from './classic-worker-connection.mjs';
import { factoryBoundary } from './issue-operation.mjs';
import { conversationState, saveConversationState } from './conversation-store.mjs';
import { selectedWorkerTurn } from './worker-turn.mjs';
import { startChat } from './chat-start.mjs';
import { nameIssueChat } from './chat-name.mjs';
import { saveLifecycle } from './lifecycle-store.mjs';
import { requireThat, git } from './common.mjs';

export async function issueWorkChat(service, run, issueId, cwd, sandbox = 'workspace-write') {
  await factoryBoundary(service, issueId);
  const { record, conversation, previous, threadId, binding } = issueWorkerBinding(service, issueId, run.id);
  service.store.update(run, { issueId, ...(record ? { issueWorkChat: true } : {}) });
  requireWorkerThread(service, run, binding);
  if (needsStartup(run, threadId)) {
    const created = await startChat(service, run, cwd, sandbox);
    retainOwner(service, issueId, record, conversation, created, run.executionConnection);
    return created;
  }
  requireThat(
    !service.store.runs.some((r) => r.id !== run.id && r.threadId === threadId && service.store.connected.has(r.id)),
    'This issue chat is still working. Wait for its current action; no replacement chat was created.'
  );
  service.issueChats.release(issueId);
  if (service.codex.device) await attachClassicDevice(service, run, cwd, sandbox, threadId);
  else await resumeNativeWorker(service, previous, threadId, cwd, sandbox);
  service.store.update(run, { threadId, reusedIssueChat: true });
  retainOwner(service, issueId, record, conversation, threadId, run.executionConnection);
  return service.codex.device ? threadId : nameIssueChat(service, run, threadId);
}

function requireWorkerThread(service, run, binding = {}) {
  if (!binding.threadId) return;
  if (!binding.executionConnection && !run.executionConnection) return;
  const saved = classicWorkerProfile(service, binding);
  requireThat(sameConnection(saved, run.executionConnection), 'This issue thread belongs to a different connection.');
}

async function resumeNativeWorker(service, previous, threadId, cwd, sandbox) {
  const unloaded = await loadSavedChat(service.codex, threadId, cwd, sandbox);
  if (missingResultTurn(previous, threadId)) await retainPriorTurn(service, previous, threadId);
  if (!unloaded) await service.codex.resume(threadId, cwd, sandbox);
}

function missingResultTurn(previous, threadId) {
  return previous?.threadId === threadId && !previous.resultTurnId;
}
async function retainPriorTurn(service, previous, threadId) {
  const event = previous.events?.findLast(isWorkerCompletion);
  const turn = event ? event.params.turn : await selectedWorkerTurn(service.codex, threadId);
  requireThat(
    turn.status === 'completed',
    'The original assignment has no completed turn to retain. Reconnect it before continuing.'
  );
  service.store.update(previous, {
    resultTurnId: turn.id,
    resultRevision: git(previous.checkout, 'rev-parse', 'HEAD'),
    issueWorkChat: true,
  });
}
function isWorkerCompletion(event) {
  return event.method === 'turn/completed' && event.params?.turn?.status === 'completed';
}

function sameConnection(left, right) {
  if (!left || !right) return false;
  return ['projectId', 'runnerId', 'operatorId', 'method', 'credentialRef'].every((key) => left[key] === right[key]);
}
export function issueWorkerBinding(service, issueId, runId) {
  const record = service.lifecycleRuns[issueId];
  const previous = record?.workThreadId ? null : previousWorker(service, issueId, runId);
  const conversation = conversationState(service.root, issueId);
  const threadId = owningThread(record, conversation) || previousThread(previous, record);
  const binding = matchingBinding(threadId, conversation, previous);
  return { record, conversation, previous, threadId, binding };
}
function previousWorker(service, issueId, runId) {
  const actions = service.api.inspect().registry?.actions ?? [];
  return service.store.runs.findLast(
    (r) =>
      eligibleRun(r, runId) &&
      actions.some((a) => a.id === r.actionId && a.issues.length === 1 && a.issues[0] === issueId)
  );
}
function eligibleRun(run, id) {
  return run.id !== id && run.kind === 'worker' && run.threadId && ['completed', 'blocked'].includes(run.status);
}
function matchingBinding(threadId, conversation, previous) {
  if (!threadId) return undefined;
  const candidates = [conversation, previous].filter(Boolean).filter((item) => item.threadId === threadId);
  return candidates.find((item) => item.executionConnection) ?? candidates[0] ?? { threadId };
}

function recordedOwnerTurn(run, threadId) {
  if (run.startup?.status !== 'ready') return false;
  return run.startup.threadId === threadId && Boolean(run.resultRevision);
}

function needsStartup(run, threadId) {
  if (!threadId) return true;
  if (!run.startup) return false;
  return !recordedOwnerTurn(run, threadId);
}

export async function loadSavedChat(cli, threadId, cwd, sandbox) {
  await cli.ready();
  let response;
  try {
    response = await cli.call('thread/read', { threadId, includeTurns: false });
  } catch (error) {
    if (!error.message.includes(threadId) || !/\bis archived\b/.test(error.message)) throw error;
    await cli.unarchive(threadId);
    response = await cli.call('thread/read', { threadId, includeTurns: false });
  }
  const unloaded = response.thread?.status?.type === 'notLoaded';
  if (unloaded) {
    await cli.resume(threadId, cwd, sandbox);
    response = await cli.call('thread/read', { threadId, includeTurns: false });
  }
  requireThat(
    response.thread?.status?.type === 'idle',
    'The issue chat is busy or its state is unknown. Reconnect it before continuing; no replacement chat was created.'
  );
  return unloaded;
}

function owningThread(record, conversation) {
  return record?.workThreadId || conversation.threadId;
}
function previousThread(previous, record) {
  return previous?.threadId || record?.assessmentThreadId;
}
function retainOwner(service, issueId, record, conversation, threadId, executionConnection) {
  if (record) saveLifecycle(service, record, { workThreadId: threadId, assessmentThreadId: threadId });
  saveConversationState(service.root, issueId, {
    ...conversation,
    threadId,
    ...(executionConnection && { executionConnection }),
  });
}
