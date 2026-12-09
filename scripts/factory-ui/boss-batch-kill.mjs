import { batchFinalBranch } from './boss-batches.mjs';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { retireRecoveredPending } from './flow-store.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { assertStoreState, cloneRecord, validIdentity } from './stores/coordination.mjs';

const stoppedSummary = 'Boss batch killed by the operator. Partial output and evidence were retained.';

export async function killBossBatch(service, input) {
  const { issueId, batchId, operationId, confirmed } = input;
  validIdentity(issueId);
  validIdentity(batchId, 'batch');
  validIdentity(operationId, 'operation');
  assertStoreState(confirmed === true, 'BOSS_BATCH_CONFIRMATION', 'Confirm the batch and that its runner has stopped.');
  const stores = service.projectStores;
  const config = bossDeliveryConfig(service.root);
  assertStoreState(stores && config, 'BOSS_BATCH_UNAVAILABLE', 'Boss coordination must be available to kill a batch.');
  service.ownServer();

  const state = await killState(service, stores, config, issueId, batchId);
  const { batch, flow, boss, attempt } = state;
  if (batch.killed) return completeKill(service, stores, issueId, batch.killed);
  await requireKilledPRsSettled(service, flow, batch);
  requireStoppedRunner(service, issueId);
  const result = await boss.killBatch({
    issueId,
    batchId,
    attemptId: attempt?.id,
    operationId: 'boss-batch-kill-' + operationId,
    expected: state.expected,
    writes: (receipt) => killWrites(state, receipt),
  });
  return completeKill(service, stores, issueId, result);
}

async function killState(service, { coordination, records }, config, issueId, batchId) {
  const flowKey = 'flows/' + issueId;
  const claimKey = 'claims/' + issueId;
  const runKey = 'boss/run';
  const [record, claim, run] = await coordination.getMany([flowKey, claimKey, runKey]);
  const { value: flow = {} } = record ?? {};
  assertStoreState(flow.bossBatch === batchId, 'BOSS_BATCH_UNAVAILABLE', 'Choose the saved Boss batch to kill.');
  const boss = new BossDelivery(coordination, config.repository, deliveryTarget(flow).branch);
  const batch = await boss.batch(issueId);
  assertStoreState(exactBatch(batch, batchId), 'BOSS_BATCH_UNAVAILABLE', 'The saved Boss batch changed.');
  if (batch.killed) return { batch };
  requireStoppedRunner(service, issueId);
  return prepareKill(
    { boss, batch, flow, flowKey, claim, claimKey, run, runKey },
    [condition(flowKey, record), condition(claimKey, claim), condition(runKey, run)],
    coordination,
    records
  );
}

const exactBatch = (batch, batchId) => batch?.id === batchId;

async function prepareKill(state, expected, coordination, records) {
  const { flow, claim } = state;
  const owner = claim?.value;
  assertStoreState(!mergedDelivery(flow), 'BOSS_BATCH_DELIVERED', 'GitHub already delivered this batch.');
  const attempt = killableAttempt(flow, owner);
  if (attempt) expected.push(await requireSettledFinish(coordination, attempt.id));
  const commands = owner ? await outstandingCommands(records, owner) : [];
  expected.push(...commands.map((command) => condition(command.key, command)));
  return { ...state, owner, attempt, commands, expected };
}

function killableAttempt(flow, owner) {
  const attempt = flow.blocks.find(({ kind }) => kind === 'merge')?.attempts.at(-1);
  assertStoreState(!owner || owner.attemptId === attempt?.id, 'BOSS_BATCH_BUSY', 'Another operation owns this issue.');
  return attempt;
}

const condition = (key, record) => ({ key, revision: record?.revision ?? null });

function requireStoppedRunner(service, issueId) {
  assertStoreState(
    !service.flows.active.has(issueId),
    'BOSS_BATCH_RUNNING',
    'Stop this Merge and wait for cancellation before killing the batch.'
  );
}

async function requireSettledFinish(coordination, attemptId) {
  const key = 'operations/' + encodeURIComponent('finish-' + attemptId);
  const receipt = await coordination.get(key);
  assertStoreState(
    !receipt || receipt.value.status === 'confirmed',
    'BOSS_BATCH_BUSY',
    'Reconcile the pending result of this Merge before killing its batch.'
  );
  return condition(key, receipt);
}

async function outstandingCommands(records, owner) {
  const commands = await records.list('commands/' + owner.issueId + '/');
  return commands.filter(({ value }) => value.ownerToken === owner.token && value.status === 'requested');
}

async function requireKilledPRsSettled(service, flow, batch) {
  const provider = service.flows.deliveryProvider(flow, flow.workspace);
  const sources = [batch.branch, batchFinalBranch(batch.id)];
  const prs = await Promise.all(
    sources.map((branch) => lookupFlowPR(provider, branch, undefined, { metadataOnly: true }))
  );
  await Promise.all(prs.filter(Boolean).map((pr) => verifyTerminalBatchPR(provider, pr)));
}

async function verifyTerminalBatchPR(provider, pr) {
  assertStoreState(
    pr.state === 'closed',
    'BOSS_BATCH_PR_OPEN',
    `Close the batch’s final PR #${pr.number} on GitHub before killing it.`
  );
  const current = await lookupFlowPR(provider, pr.head.ref, pr.number);
  assertStoreState(
    current?.merged === false,
    'BOSS_BATCH_DELIVERED',
    'Reconcile the batch’s final PR before killing it.'
  );
  assertStoreState(current.state === 'closed', 'BOSS_BATCH_PR_OPEN', 'The batch’s final PR reopened.');
}

function killWrites({ flow, flowKey, attempt, owner, claimKey, run, runKey, commands }, receipt) {
  const writes = [{ key: flowKey, value: killedFlow(flow, attempt, receipt) }];
  if (owner) writes.push({ key: claimKey, value: null });
  if (hasBatchRun(run, flow.issueId)) writes.push({ key: runKey, value: withoutBatchRun(run.value, flow.issueId) });
  for (const command of commands)
    writes.push({ key: command.key, value: { ...command.value, status: 'acknowledged', acknowledgedAt: receipt.at } });
  return writes;
}

function killedFlow(flow, attempt, receipt) {
  const next = cloneRecord(flow);
  next.bossBatchKilled = receipt;
  next.revision++;
  next.updatedAt = receipt.at;
  if (attempt) recordKilledAttempt(next, attempt.id, receipt.at);
  return next;
}

function hasBatchRun(run, issueId) {
  return run?.value?.entries.some((entry) => entry.issueId === issueId);
}

function withoutBatchRun(run, issueId) {
  return { ...run, entries: run.entries.filter((entry) => entry.issueId !== issueId) };
}

function recordKilledAttempt(flow, attemptId, at) {
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  const attempt = merge.attempts.find(({ id }) => id === attemptId);
  if (!['running', 'queued', 'stopping', 'uncertain', 'paused'].includes(attempt.status)) return;
  Object.assign(attempt, { status: 'stopped', endedAt: at, summary: stoppedSummary });
}

async function completeKill(service, stores, issueId, receipt) {
  if (service.flows.store) retireKilledFlow(service.flows.store, issueId, receipt.attemptId);
  service.fixer?.control(issueId, 'stop');
  await stores.refresh({ issueIds: [issueId] });
  service.flowChanges?.notify('flow', issueId);
  return {
    issueId,
    killedAt: receipt.at,
    successorIssueId: receipt.successorIssueId,
    carriedIssueIds: receipt.carriedIssueIds,
  };
}

function retireKilledFlow(store, issueId, attemptId) {
  const { owner = {} } = store.pendingFlow(issueId) ?? {};
  if ([attemptId, owner.attemptId === attemptId].every(Boolean))
    retireRecoveredPending(store, owner, { reason: stoppedSummary });
}
