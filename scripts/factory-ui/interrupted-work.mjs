import { isDeepStrictEqual } from 'node:util';
import { requireThat } from './common.mjs';
import { conversationState } from './conversation-store.mjs';
import { workJournal } from './flow-work-journal.mjs';
import { createIssueChatConnection } from './issue-chat-runtime.mjs';
import { requireSavedOperatorConnection } from './openai-operator.mjs';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function workReceipt(root, issueId, blockId, attempt) {
  const { flowBlocks = {} } = conversationState(root, issueId);
  const { [blockId]: binding = {} } = flowBlocks;
  const { flowReceipt: receipt = {} } = binding;
  if (![receipt.threadId, receipt.turnId].every(validId)) return;
  if (
    [
      !receipt.threadId.startsWith('device-'),
      binding.threadId === receipt.threadId,
      binding.messageId === attempt.id,
      receipt.attemptId === attempt.id,
      isDeepStrictEqual(binding.executionConnection, attempt.executionConnection),
    ].every(Boolean)
  )
    return receipt;
}

function terminalItem(item) {
  return item.type !== 'commandExecution' || ['completed', 'failed', 'declined'].includes(item.status);
}

function interrupted(thread, { threadId, turnId }) {
  const turns = thread.turns ?? [];
  const last = turns.at(-1);
  if (!Array.isArray(last?.items)) return false;
  return [
    thread.id === threadId,
    !turns.some((turn) => turn.status === 'inProgress'),
    last.id === turnId,
    last.status === 'interrupted',
    last.items.every(terminalItem),
  ].every(Boolean);
}

async function readInterruption(connection, receipt, checkout) {
  const { threadId, turnId } = receipt;
  const read = async () => (await connection.call('thread/read', { threadId, includeTurns: true })).thread;
  let thread = await read();
  if (thread.status.type === 'notLoaded') {
    if (![checkout, interrupted(thread, receipt)].every(Boolean)) return;
    await connection.resume(threadId, checkout, 'read-only');
    thread = await read();
  }
  if ([thread.status.type === 'idle', interrupted(thread, receipt)].every(Boolean)) return { threadId, turnId };
}

function providerConnection(service, attempt, threadId, journal, create) {
  const profile = requireSavedOperatorConnection(service, attempt.executionConnection);
  if ([journal, !profile, !create].every(Boolean)) return service.codex;
  const connect = create ?? createIssueChatConnection;
  return connect({ root: service.root, profile, threadId, onEvent() {} });
}

export async function interruptedWorkTurn(service, attempt, flow, blockId, observed, create) {
  try {
    const receipt = workReceipt(service.root, flow.issueId, blockId, attempt);
    if (!receipt) return;
    const journal = workJournal(observed, receipt);
    const connection = providerConnection(service, attempt, receipt.threadId, journal, create);
    const turn = await confirmInterruption(connection, service, receipt, flow);
    requireThat(turn, 'Unconfirmed interruption.');
    requireThat(workJournal(observed, receipt) === journal, 'Journal changed during provider inspection.');
    return { ...turn, journal };
  } catch {
    return undefined;
  }
}

async function confirmInterruption(connection, service, receipt, flow) {
  try {
    await connection.ready();
    const checkout = connection === service.codex ? undefined : flow.workspace.checkout;
    return await readInterruption(connection, receipt, checkout);
  } finally {
    if (connection !== service.codex) connection.close();
  }
}
