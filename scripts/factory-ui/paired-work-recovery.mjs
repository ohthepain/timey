import { runDeviceEffect } from './device-authority.mjs';
import { isDeepStrictEqual } from 'node:util';
import { digest, requireThat } from './common.mjs';
import { conversationState } from './conversation-store.mjs';
import { deviceThreadRecord, answeredDeviceRequest } from './device-attempts.mjs';
import { recoverDeviceTurn } from './device-turn.mjs';
import { requireSavedOperatorConnection } from './openai-operator.mjs';
import { recoverDeviceWork } from './flow-executor.mjs';

function pairedReceipt(root, issueId, block, attempt) {
  const binding = conversationState(root, issueId).flowBlocks?.[block.id];
  const { flowReceipt: receipt } = binding ?? {};
  if (receipt) return matchingReceipt(receipt, binding, attempt);
}
function matchingReceipt(receipt, binding, attempt) {
  if (
    [
      String(receipt.threadId).startsWith('device-'),
      binding.messageId === attempt.id,
      binding.threadId === receipt.threadId,
      receipt.attemptId === attempt.id,
      receipt.turnId,
      receipt.clientId === attempt.id + '-' + receipt.round,
      isDeepStrictEqual(binding.executionConnection, attempt.executionConnection),
    ].every(Boolean)
  )
    return receipt;
}

function settled(row, issueId, receipt) {
  if (!row?.terminal) return false;
  const accepted = row.events.filter((e) => e.type === 'accepted');
  const terminal = row.events.at(-1);
  return [
    !row.stop,
    row.task.issueId === issueId,
    accepted.length === 1,
    accepted[0]?.turnId === receipt.turnId,
    terminal.type === 'terminal',
    ['completed', 'interrupted'].includes(terminal.status),
    row.events.every((event) => answeredDeviceRequest(row, event)),
  ].every(Boolean);
}

export function inspectPairedWork(service, { block, attempt }, localFlow) {
  const { issueId } = localFlow;
  const receipt = pairedReceipt(service.root, issueId, block, attempt);
  if (!receipt) return;
  const { operatorId, runnerId } = attempt.executionConnection;
  if (!online(service, operatorId, runnerId))
    return { waiting: 'Reconnect the original paired computer to reconcile the pending Work turn.' };
  const profile = requireSavedOperatorConnection(service, attempt.executionConnection);
  const row = deviceThreadRecord(service.root, receipt.threadId, profile, receipt.clientId);
  if (!settled(row, issueId, receipt))
    return {
      waiting: 'Reconcile the original paired turn and outstanding tool or approval responses before retrying Work.',
    };
  return { block, localFlow, result: attempt, paired: { receipt, checksum: digest(JSON.stringify(row.events)) } };
}

export async function confirmPairedWork(
  service,
  { issue, stores, claim, localFlow: flow, block, result: attempt, paired }
) {
  const { threadId, turnId, clientId } = paired.receipt;
  const current = inspectPairedWork(service, { block, attempt }, flow);
  requireThat(
    isDeepStrictEqual(current?.paired, paired),
    'The original paired Work receipt changed. Reconcile that turn.'
  );
  const turn = await recoverDeviceTurn(
    service,
    threadId,
    attempt.executionConnection,
    flow.workspace.checkout,
    clientId
  );
  requireThat(
    turn.turnId === turnId && !(await stores.commands(claim)).length,
    'The original paired Work turn is no longer current.'
  );
  if (turn.status === 'interrupted')
    return {
      ...attempt,
      status: 'blocked',
      endedAt: new Date().toISOString(),
      operationalBlocker: 'FLOW_STALLED',
      summary: 'The original paired Work turn was interrupted.',
      result: { threadId, turnId },
    };
  requireThat(turn.status === 'completed', 'Reconnect the original device to confirm Work.');
  const outcome = await recoverDeviceWork(service, {
    issue,
    flow,
    block,
    attempt,
    output: turn.output,
    threadId,
    turnId,
  });
  const row = deviceThreadRecord(service.root, threadId, attempt.executionConnection, clientId);
  return runDeviceEffect(service, row, flow.workspace.checkout, () => outcome);
}

function online(service, operatorId, runnerId) {
  return service.codexDevices?.byRunner(operatorId, runnerId)?.online;
}
