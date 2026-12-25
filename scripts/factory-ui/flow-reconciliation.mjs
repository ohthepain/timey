import { recoverDeviceTurn } from './device-turn.mjs';
import { requireConnectionOwner } from './openai-operator.mjs';
import { conversationMessages, conversationState } from './conversation-store.mjs';
import { attachIssueChat, createIssueChatConnection } from './issue-chat-runtime.mjs';
import { requireThat } from './common.mjs';
import { maximumTextInputLength, oversizedTextInputMessage } from './codex-input.mjs';

function hasAttemptOutput(attempt, block) {
  const output = attempt.output?.trim();
  return Boolean(output && output !== `Running ${block.kind} block.`);
}

function isAttemptRequest(message, attempt, block) {
  return (
    message.id === 'flow-request-' + attempt.id && message.kind === 'flow-block-request' && message.blockId === block.id
  );
}

function mayBeRejectedOversizedAttempt(block, attempt, binding) {
  return [
    ['uncertain', 'blocked'].includes(attempt.status),
    attempt.summary === oversizedTextInputMessage,
    !hasAttemptOutput(attempt, block),
    !binding?.flowReceipt,
  ].every(Boolean);
}

function exceedsInputLimit(request) {
  return request?.body?.length > maximumTextInputLength;
}

export function rejectedOversizedAttempt(service, flow, block, attempt, binding) {
  if (!mayBeRejectedOversizedAttempt(block, attempt, binding)) return false;
  const request = conversationMessages(service.root, flow.issueId).find((message) =>
    isAttemptRequest(message, attempt, block)
  );
  return exceedsInputLimit(request);
}

export async function observeDisconnectedFlow(service, flow, create = createIssueChatConnection) {
  const blocks = flow.blocks.filter((block) =>
    block.attempts.some(
      (attempt) => !attempt.reconciledAt && ['running', 'stopping', 'uncertain'].includes(attempt.status)
    )
  );
  const state = conversationState(service.root, flow.issueId);
  const threads = blocks.flatMap((block) => {
    const binding = state.flowBlocks?.[block.id];
    const attempts = block.attempts.filter(
      (attempt) => !attempt.reconciledAt && ['running', 'stopping', 'uncertain'].includes(attempt.status)
    );
    if (attempts.every((attempt) => rejectedOversizedAttempt(service, flow, block, attempt, binding))) return [];
    const threadId = binding?.threadId;
    requireThat(threadId, 'Recover the disconnected block’s original conversation before updating the branch.');
    return [{ threadId, profile: binding.executionConnection }];
  });
  if (!threads.length) return blocks;
  const connections = new Set();
  try {
    for (const { threadId, profile } of threads) {
      await inspectThread(service, flow, threadId, profile, create, connections);
    }
  } finally {
    for (const connection of connections) connection.close();
  }
  return blocks;
}

async function inspectThread(service, flow, threadId, profile, create, connections) {
  requireConnectionOwner(profile);
  if (threadId.startsWith('device-')) {
    recoverDeviceTurn(service.root, threadId, profile, flow.workspace.checkout);
    return;
  }
  const connection = create({ root: service.root, threadId, profile, onEvent() {} });
  connections.add(connection);
  await connection.ready();
  await attachIssueChat(connection, flow.workspace.checkout, { threadId }, () => {}, 'read-only');
}

function repairRequest(root, issueId, block, attempt) {
  const latest = conversationMessages(root, issueId).findLast(
    (message) => message.blockId === block.id && message.attemptId === attempt.id
  );
  if (latest?.kind !== 'flow-block-request') return;
  const prefix = 'flow-request-' + attempt.id + '-repair-';
  if ([latest.id.startsWith(prefix), /^[1-9]\d*$/.test(latest.id.slice(prefix.length))].every(Boolean))
    return latest.id.slice('flow-request-'.length);
}

function confirmedInterruption(thread, receipt, clientId) {
  const turn = thread.turns.at(-1);
  return [
    thread.id === receipt.threadId,
    thread.status?.type === 'idle',
    turn.id === receipt.turnId,
    turn.status === 'interrupted',
    !thread.turns.some(({ status }) => status === 'inProgress'),
    turn.items.some((item) => item.type === 'userMessage' && item.clientId === clientId),
    turn.items.every(
      (item) => item.type !== 'commandExecution' || ['completed', 'failed', 'declined'].includes(item.status)
    ),
  ].every(Boolean);
}

async function readRepairThread(connection, flow, threadId) {
  await connection.ready();
  const read = async () => (await connection.call('thread/read', { threadId, includeTurns: true })).thread;
  const thread = await read();
  if (thread.status?.type !== 'notLoaded' || thread.turns.some(({ status }) => status === 'inProgress')) return thread;
  await attachIssueChat(connection, flow.workspace.checkout, { threadId }, () => {}, 'read-only');
  return read();
}

function matchesRepairReceipt(threadId, receipt = {}, attempt) {
  return [
    threadId,
    !threadId?.startsWith('device-'),
    receipt.attemptId === attempt.id,
    receipt.threadId === threadId,
    receipt.turnId,
  ].every(Boolean);
}

export async function interruptedMergeRepair({ root }, flow, block, attempt, create = createIssueChatConnection) {
  const { flowBlocks = {} } = conversationState(root, flow.issueId);
  const { [block.id]: binding = {} } = flowBlocks;
  const { threadId, executionConnection: profile, flowReceipt: receipt } = binding;
  if (!matchesRepairReceipt(threadId, receipt, attempt)) return;
  const clientId = repairRequest(root, flow.issueId, block, attempt);
  if (!clientId) return;
  requireConnectionOwner(profile);
  const connection = create({ root, threadId, profile, onEvent() {} });
  try {
    const thread = await readRepairThread(connection, flow, threadId);
    if (confirmedInterruption(thread, receipt, clientId)) return receipt;
  } finally {
    connection.close();
  }
}
