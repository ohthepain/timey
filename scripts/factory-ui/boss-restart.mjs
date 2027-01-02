import { recordRecoveryMessage } from './boss-chat.mjs';
import { existingRunMessage } from './boss-run-queue.mjs';
import { redactValue } from './activity.mjs';
import { requireThat } from './common.mjs';
import { factoryRecoveryBlockLabels, factoryRecoveryKind } from './flow-factory-blocker.mjs';

function issueLink(issue, block) {
  const params = new URLSearchParams({ issue });
  if (block) params.set('block', block);
  return '/?' + params;
}

function recoveryReporter(store, request) {
  const { id, issueId, blockId, repairIssueId } = request;
  const original = issueLink(issueId, blockId);
  const repair = issueLink(repairIssueId);
  return (stage, summary, url) =>
    recordRecoveryMessage(store, {
      attempt: id + '/' + stage,
      scope: { kind: 'issue', conversation: 'project-discussion', issueId, runId: null },
      summary:
        redactValue(summary).replace(/[\\`*_~[\]<>&]/g, '\\$&') +
        '\n\n[Repair issue](' +
        repair +
        ')' +
        (url ? ' · [Repair PR](' + url + ')' : ''),
      operation: original,
      linkLabel: 'Blocked issue',
    });
}

async function openRequests(store, controller, issues) {
  for (const request of await controller.pendingBossRestarts(issues)) {
    const record = await store.get('operations/' + encodeURIComponent(request.id));
    if (!record) await store.operation(request.id, factoryRecoveryKind, request);
    await recoveryReporter(store, request)('request', 'Restart required for issue ' + request.issueId);
  }
}

async function requestRepair(operations, input, report) {
  try {
    return await operations.advanceRepair(input, report);
  } catch (error) {
    if (error.code === 'BOSS_RUN_REQUESTED' && error.message === existingRunMessage) return { waitingRun: true };
    throw error;
  }
}

function waitingForRepair(result) {
  return result?.waitingReview || result?.waitingRun;
}

async function advanceDelivery(store, record, operations, report) {
  const delivery = await requestRepair(operations, record.value.input, report);
  if (waitingForRepair(delivery)) return delivery;
  if (!delivery) return;
  requireThat(/^[a-f0-9]{40}$/.test(delivery.revision), 'The repair merge did not provide a confirmed commit.');
  await report('merged', 'GitHub confirmed the protected merge of Boss fix PR #' + delivery.pr + '.', delivery.url);
  return store.updateOperation(record, { delivery }, 'merged');
}

async function finishRestart(store, record, controller, receipt, report) {
  const { job, input, delivery } = record.value;
  const { observed = {} } = receipt.readiness;
  requireThat(
    [observed.revision === job.revision, Number.isInteger(observed.pid), observed.pid !== job.previousPid].every(
      Boolean
    ),
    'The replacement did not confirm a new process running the prepared revision containing the merged repair.'
  );
  await report('restarted', 'Factory is healthy on repair revision ' + job.revision + '.', delivery.url);
  const resumed = await controller.resumeBossRestart(input);
  await report(
    'resumed',
    'Factory resumed the saved ' + factoryRecoveryBlockLabels[input.kind] + ' block.',
    delivery.url
  );
  await store.updateOperation(record, { status: 'confirmed', receipt, resumed }, 'resumed');
}

async function observeAndResume(store, record, controller, operations, report) {
  const { job } = record.value;
  const receipt = await operations.observeRestart(job);
  if (receipt) return handleRestartReceipt(store, record, controller, operations, receipt, report);
  if (operations.canAdvance()) await operations.scheduleRestart(job);
}

function handleRestartReceipt(store, record, controller, operations, receipt, report) {
  const { readiness = {}, error = 'The Factory restart failed.' } = receipt;
  requireThat(receipt.status !== 'failed', error);
  if ([receipt.status === 'ready', readiness.outcome === 'ready', operations.canAdvance()].every(Boolean))
    return finishRestart(store, record, controller, receipt, report);
}

async function advanceRecovery(store, record, controller, operations, report) {
  const { input, job, delivery } = record.value;
  if (job) return observeAndResume(store, record, controller, operations, report);
  if (!operations.canAdvance()) return;
  if (!delivery) return advanceDelivery(store, record, operations, report);
  const prepared = await operations.prepareRestart(input, delivery);
  await report('draining', 'Factory will drain active work before starting the merged repair.', delivery.url);
  await store.updateOperation(record, { job: prepared }, 'restart-prepared');
}

async function advanceRequest(store, record, controller, operations) {
  const report = recoveryReporter(store, record.value.input);
  try {
    return await advanceRecovery(store, record, controller, operations, report);
  } catch (error) {
    if ([error.code === 'STORE_CONFLICT', error.name === 'AbortError'].some(Boolean)) throw error;
    await failRecovery(store, record, report, error);
  }
}

async function failRecovery(store, record, report, { message, evidence = [] }) {
  const error = redactValue(message);
  const stage = record.value.restoredRun
    ? 'failed-after-run'
    : record.value.restoredReview
      ? 'failed-after-review'
      : 'failed';
  await report(stage, 'Factory recovery stopped. ' + error, record.value.delivery?.url);
  await store.updateOperation(record, { status: 'failed', error, evidence }, stage);
}

export async function processBossRestarts(store, controller, operations) {
  await openRequests(store, controller, operations.readIssues?.());
  const pending = await store.listPendingOperations((record) => {
    const operation = record.value;
    if (
      operation.kind === factoryRecoveryKind &&
      operation.status === 'pending' &&
      operation.input.runnerId === operations.runnerId
    )
      return record;
  });
  const restarting = pending.find(({ value }) => value.job);
  if (restarting) return advanceRequest(store, restarting, controller, operations);
  return advanceUntilBusy(pending, store, controller, operations);
}

async function advanceUntilBusy(pending, store, controller, operations) {
  for (const record of pending) {
    const result = await advanceRequest(store, record, controller, operations);
    if (!waitingForRepair(result)) return;
  }
}
