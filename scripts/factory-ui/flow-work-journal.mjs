import { readFileSync } from 'node:fs';
import { digest, requireThat } from './common.mjs';
import { conversationState } from './conversation-store.mjs';
import { createIssueChatConnection } from './issue-chat-runtime.mjs';
import { requireSavedOperatorConnection } from './openai-operator.mjs';
import { sameOwner } from './stores/coordination.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';

const terminalCommand = (item) => ['completed', 'failed', 'declined'].includes(item.status);

function recordCommand(pending, method, item) {
  requireThat(item.type, 'Missing journal item type.');
  if (item.type !== 'commandExecution') return;
  requireThat([typeof item.id === 'string', item.id].every(Boolean), 'Missing command identity.');
  if (method === 'item/started') {
    requireThat(!pending.has(item.id), 'Duplicate command start.');
    pending.add(item.id);
  } else {
    requireThat(terminalCommand(item), 'Unresolved command result.');
    pending.delete(item.id);
  }
}

function recordEvent(state, { method, params = {} }, turn) {
  requireThat(method, 'Missing journal event.');
  const { threadId = turn.threadId } = params;
  const ids = [params.turnId, params.turn?.id].filter((id) => id != null);
  requireThat(threadId === turn.threadId, 'Different provider thread.');
  requireThat(
    ids.every((id) => id === turn.turnId),
    'Different provider turn.'
  );
  const matches = [params.threadId === turn.threadId, ids.length].every(Boolean);
  if (matches) state.matched = true;
  if (['item/started', 'item/completed'].includes(method)) {
    requireThat(matches, 'Unidentified item.');
    recordCommand(state.pending, method, params.item);
  }
}

function recordProgress(state, line, turn) {
  const record = JSON.parse(line);
  requireThat(record.sequence === ++state.sequence, 'Incomplete journal.');
  if (record.kind === 'output') return;
  requireThat(record.kind === 'provider', 'Unknown progress record.');
  const { method, params } = record.event;
  if (method === 'turn/completed') requireThat(params.turn.status === 'interrupted', 'Conflicting provider result.');
  if (method === 'item/commandExecution/outputDelta')
    requireThat(state.pending.has(params.itemId), 'Untracked command.');
  recordEvent(state, record.event, turn);
}

function settledWorkJournal(path, turn) {
  const journal = readFileSync(path, 'utf8');
  if (!journal.endsWith('\n')) return;
  const state = { pending: new Set(), matched: false, sequence: 0 };
  for (const line of journal.slice(0, -1).split('\n')) recordProgress(state, line, turn);
  if ([state.matched, !state.pending.size].every(Boolean)) return digest(journal);
}

function interrupted(thread, { threadId, turnId }) {
  const turn = thread.turns.at(-1);
  return [
    thread.id === threadId,
    ['idle', 'notLoaded'].includes(thread.status?.type),
    turn.id === turnId,
    turn.status === 'interrupted',
    !thread.turns.some((entry) => entry.status === 'inProgress'),
    turn.items.filter((item) => item.type === 'commandExecution').every(terminalCommand),
  ].every(Boolean);
}

async function confirmTurn(service, receipt, profile) {
  const { threadId } = receipt;
  const connection = profile
    ? createIssueChatConnection({
        root: service.root,
        threadId,
        profile: requireSavedOperatorConnection(service, profile),
        onEvent() {},
      })
    : service.codex;
  try {
    await connection.ready();
    const { thread } = await connection.call('thread/read', { threadId, includeTurns: true });
    return interrupted(thread, receipt);
  } finally {
    if (connection !== service.codex) connection.close();
  }
}

function currentWork(flow, blockId, attemptId) {
  const block = flow.blocks.find((entry) => entry.id === blockId && entry.kind === 'work');
  const attempt = block && latestCurrentAttempt(block);
  if (!attempt) return;
  if (
    [
      attempt.id === attemptId,
      attempt.status === 'running',
      !attempt.stopRequested,
      !attempt.inputRequestedAt,
      !attempt.endedAt,
      !attempt.reconciledAt,
    ].every(Boolean)
  )
    return block;
}

function matchingTurn(binding, attemptId) {
  const receipt = binding?.flowReceipt;
  if (!receipt) return;
  if (
    [
      receipt.attemptId === attemptId,
      binding.messageId === attemptId,
      receipt.threadId,
      receipt.threadId === binding.threadId,
      receipt.turnId,
    ].every(Boolean)
  )
    return receipt;
}

function ownedWork(flows, { claim, issue, flow }, blocker) {
  const { issueId, attemptId } = claim;
  const pending = flows.store.pendingFlow(issueId);
  if (!sameOwner(pending?.owner, claim)) return;
  const block = currentWork(pending.flow, blocker.blockId, attemptId);
  if (
    ![
      block,
      issueId === issue.id,
      pending.owner.issueId === issueId,
      !claim.stopRequested,
      blocker.attemptId === attemptId,
      currentWork(flow, blocker.blockId, attemptId),
    ].every(Boolean)
  )
    return;
  return { block, localFlow: pending.flow };
}

async function interruptionEvidence(service, { claim, stores }, block) {
  const { flowBlocks = {} } = conversationState(service.root, claim.issueId);
  const binding = flowBlocks[block.id];
  const receipt = matchingTurn(binding, claim.attemptId);
  if (!receipt) return;
  const journal = stores.openJournal(claim);
  requireThat(sameOwner(journal.owner, claim), 'Different journal owner.');
  const evidence = settledWorkJournal(journal.path, receipt);
  if (!evidence) return;
  requireThat(await confirmTurn(service, receipt, binding.executionConnection), 'Unconfirmed interruption.');
  requireThat(!(await stores.commands(claim)).length, 'Stop requested.');
  requireThat(digest(readFileSync(journal.path)) === evidence, 'Journal changed during provider inspection.');
  return digest(JSON.stringify([claim.token, receipt.threadId, receipt.turnId, evidence]));
}

export async function interruptedWork(flows, observed, blocker) {
  const work = ownedWork(flows, observed, blocker);
  if (!work) return;
  try {
    const evidence = await interruptionEvidence(flows.service, observed, work.block);
    if (!evidence) return;
    return {
      ...work,
      evidence,
      result: {
        status: 'failed',
        operationalBlocker: 'FLOW_STALLED',
        summary: 'The provider interrupted Work. Retry from the saved checkout.',
      },
    };
  } catch {
    return;
  }
}
