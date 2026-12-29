import { isDeepStrictEqual } from 'node:util';
import { requireThat } from './common.mjs';
import { conversationMessages, conversationState } from './conversation-store.mjs';
import { workJournal } from './flow-work-journal.mjs';
import { createIssueChatConnection } from './issue-chat-runtime.mjs';
import { requireSavedOperatorConnection } from './openai-operator.mjs';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

function attemptReceipt(root, issueId, blockId, attempt) {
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

function matchesClient(items, clientId) {
  return !clientId || items.some((item) => item.type === 'userMessage' && item.clientId === clientId);
}

function interrupted(thread, { threadId, turnId }, clientId) {
  const turns = thread.turns ?? [];
  const last = turns.at(-1);
  if (!Array.isArray(last?.items)) return false;
  return [
    thread.id === threadId,
    !turns.some((turn) => turn.status === 'inProgress'),
    last.id === turnId,
    last.status === 'interrupted',
    last.items.every(terminalItem),
    matchesClient(last.items, clientId),
  ].every(Boolean);
}

async function readInterruption(connection, receipt, checkout, clientId) {
  const { threadId, turnId } = receipt;
  const read = async () => (await connection.call('thread/read', { threadId, includeTurns: true })).thread;
  let thread = await read();
  if (thread.status.type === 'notLoaded') {
    if (![checkout, interrupted(thread, receipt, clientId)].every(Boolean)) return;
    await connection.resume(threadId, checkout, 'read-only');
    thread = await read();
  }
  if ([thread.status.type === 'idle', interrupted(thread, receipt, clientId)].every(Boolean))
    return { threadId, turnId, items: thread.turns.at(-1).items };
}

function requireMatchingCommands(journal, items) {
  if (!journal?.commands.size) return;
  const commands = items.filter((item) => item.type === 'commandExecution');
  if (!commands.length) return;
  const results = new Map(commands.map(({ id, status }) => [id, status]));
  requireThat(
    [results.size === commands.length, isDeepStrictEqual(journal.commands, results)].every(Boolean),
    'Conflicting command evidence.'
  );
}

function providerConnection(service, attempt, threadId, journal, create) {
  const profile = requireSavedOperatorConnection(service, attempt.executionConnection);
  if ([journal, !profile, !create].every(Boolean)) return service.codex;
  const connect = create ?? createIssueChatConnection;
  return connect({ root: service.root, profile, threadId, onEvent() {} });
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

function interruptionEvidence(root, flow, block, attempt, observed) {
  const receipt = attemptReceipt(root, flow.issueId, block.id, attempt);
  if (!receipt) return;
  const repair = block.kind === 'merge';
  const clientId = repair ? repairRequest(root, flow.issueId, block, attempt) : undefined;
  if (repair) requireThat(clientId, 'No matching repair request.');
  return { receipt, clientId, journal: workJournal(observed, receipt) };
}

function confirmedTurn(block, { threadId, turnId, items }, { journal, clientId }) {
  if (block.kind === 'work') requireMatchingCommands(journal, items);
  return { threadId, turnId, journal: journal?.hash ?? null, clientId };
}

export async function interruptedTurn(service, attempt, flow, block, observed, create) {
  try {
    const read = () => interruptionEvidence(service.root, flow, block, attempt, observed);
    const evidence = read();
    if (!evidence) return;
    const { receipt, journal, clientId } = evidence;
    const connection = providerConnection(service, attempt, receipt.threadId, journal, create);
    const turn = await confirmInterruption(connection, service, receipt, flow, clientId);
    requireThat(turn, 'Unconfirmed interruption.');
    requireThat(isDeepStrictEqual(evidence, read()), 'Interruption evidence changed during provider inspection.');
    return confirmedTurn(block, turn, evidence);
  } catch {
    return undefined;
  }
}

async function confirmInterruption(connection, service, receipt, flow, clientId) {
  try {
    await connection.ready();
    return await readInterruption(connection, receipt, flow.workspace?.checkout, clientId);
  } finally {
    if (connection !== service.codex) connection.close();
  }
}
