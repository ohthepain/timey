import { pumpRunCapacity, runQueueStarted } from './flow-run-capacity.mjs';
import { bossRunQueue } from './boss-run-queue.mjs';
import { usesBossBatches } from './boss-batches.mjs';
import { reportBatchDelivery } from './boss-batch-flow.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactValue } from './activity.mjs';
import { resumeBossRequests } from './boss-chat.mjs';
import { randomUUID } from 'node:crypto';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { automaticBossBatches, BossDelivery, canScheduleFinalBatch } from './boss-delivery.mjs';
import { runMorningHandoff } from './boss-handoff.mjs';
import { cleanEnvironment, git, requireThat } from './common.mjs';
import { executeCommand } from './flow-executor.mjs';
import { cleanProjectAssetUploads, ensureProjectStores } from './stores/runtime.mjs';
import { runBossAssetCleanups } from './boss-policy.mjs';
import { reconcileBossQueue } from './boss-reconcile.mjs';
import { StrategyProvider } from './strategy-provider.mjs';
import { processBossRestarts } from './boss-restart.mjs';
import { observeBossRestart, prepareBossRestart, scheduleBossRestart } from './boss-restart-process.mjs';
import { advanceBossRepair } from './boss-repair-issue.mjs';
import { readSnapshot } from './stores/snapshots.mjs';

const exec = promisify(execFile);
const factoryRunAdmissionsPerTick = 8;

async function remoteTip(service, remote, { branch }, signal) {
  const ref = 'refs/heads/' + branch;
  const { stdout } = await exec('git', ['ls-remote', '--exit-code', remote, ref], {
    cwd: service.root,
    env: cleanEnvironment(),
    timeout: 30_000,
    signal,
  });
  const [commit, actual] = stdout.trim().split(/\s+/);
  requireThat(/^[a-f0-9]{40}$/.test(commit) && actual === ref, 'The exact managed target tip could not be read.');
  return commit;
}

async function verifyMorningCommit(service, remote, scope, commit, id, signal) {
  const directory = join(service.root, '.issues/evidence/boss-handoff', id);
  mkdirSync(directory, { recursive: true });
  const checkout = join(directory, 'checkout');
  const log = join(directory, 'suite.log');
  const invoke = (command, args, cwd = directory) =>
    executeCommand({ command, args, cwd, signal, log, onProgress() {} });
  const url = git(service.root, 'remote', 'get-url', remote);
  const ref = 'refs/heads/' + scope.branch;
  await invoke('git', ['init', checkout]);
  await invoke('git', ['fetch', '--no-tags', '--', url, ref], checkout);
  const fetched = git(checkout, 'rev-parse', 'FETCH_HEAD');
  requireThat(fetched === commit, 'The managed target moved before the suite checkout could be prepared.');
  await invoke('git', ['checkout', '--detach', commit], checkout);
  await invoke('pnpm', ['install', '--frozen-lockfile'], checkout);
  try {
    await invoke(process.execPath, ['scripts/verify.mjs', '--base', commit], checkout);
    requireThat(git(checkout, 'rev-parse', 'HEAD') === commit, 'The suite checkout changed revisions.');
    return { passed: true, log };
  } catch (error) {
    return { passed: false, log, error: error.message };
  }
}

async function tick(service, { signal, runner, dispatch, openFlows }) {
  if (service.serverControl.status().phase !== 'idle') return;
  const config = bossDeliveryConfig(service.root);
  if (!config) return;
  const { coordination } = await ensureProjectStores(service, { display: true });
  dispatch('status-requests', () => resumeBossRequests(coordination));
  dispatch('asset-cleanup', () =>
    runBossAssetCleanups(coordination, service.projectStores.assetUploadRegistry(), (only, authorize) =>
      cleanProjectAssetUploads(service, { only, authorize })
    )
  );
  const targets = await coordination.list('boss/targets/', ({ value }) => checkpointTarget(value, config.repository));
  for (const target of targets) {
    const boss = new BossDelivery(coordination, target.repository, target.branch);
    dispatchTarget(service, config, boss, target, { dispatch, signal, runner, openFlows });
  }
}

async function tickRestarts(service, openFlows, url, signal) {
  if (!bossDeliveryConfig(service.root)) return;
  const { coordination } = await ensureProjectStores(service, { display: true });
  const controller = openFlows();
  return processBossRestarts(coordination, controller, {
    runnerId: service.projectStores.runnerId,
    canAdvance: () => service.serverControl.status().phase === 'idle',
    advanceRepair: (request, report) => advanceBossRepair(controller, request, report),
    prepareRestart: (request, delivery) => prepareBossRestart(service, url, request, delivery, signal),
    observeRestart: observeBossRestart,
    scheduleRestart: scheduleBossRestart,
  });
}

function checkpointTarget(value, repository) {
  if (value.repository !== repository.toLowerCase()) return;
  if (trackedTarget(value)) return value;
}

function trackedTarget(value) {
  return Boolean(value.handoff || value.queue.length || usesBossBatches(value));
}

function dispatchTarget(service, config, boss, target, { dispatch, signal, runner, openFlows }) {
  if (target.handoff || usesBossBatches(target))
    dispatch('handoff/' + target.branch, () => tickTarget(service, config, boss, target, signal, runner, openFlows));
  if (target.queue.length) dispatch('queue/' + target.branch, () => reconcileTarget(service, config, boss, target));
}

function reconcileTarget(service, config, boss, target) {
  const provider = new StrategyProvider(service.root, config);
  return reconcileBossQueue(boss, target, service.projectStores, provider, reportBossError);
}

async function tickTarget(service, config, boss, target, signal, runner, openFlows) {
  if (await pendingCutoffBatch(target, boss, config, openFlows)) return;
  await runMorningHandoff(boss, {
    runner,
    observe: (scope) => remoteTip(service, config.remote, scope, signal),
    verify: (scope, commit, id) => verifyMorningCommit(service, config.remote, scope, commit, id, signal),
  });
}

async function pendingCutoffBatch(target, boss, config, openFlows) {
  if (!usesBossBatches(target)) return false;
  await boss.checkpoint();
  const { value: latest } = await boss.store.get(boss.key);
  const batches = latest.batches ?? [];
  await continueBatches(openFlows(), { ...config, target: boss.scope.branch }, boss, latest);
  return batches.some(awaitingCutoffDelivery);
}

function awaitingCutoffDelivery(batch) {
  return [
    batch.closing === 'cutoff' || batch.reason === 'cutoff',
    !batch.closed,
    !batch.killed,
    !batch.delivery,
    Object.keys(batch.included).length,
  ].every(Boolean);
}

function hasPendingWork(batch) {
  return [batch.sealedAt, !batch.closed, !batch.killed, Object.keys(batch.included).length].every(Boolean);
}

async function continueBatches(controller, config, boss, target) {
  const batches = target.batches ?? [];
  const sealed = batches.filter(hasPendingWork);
  await closeResolvedBatches(
    controller,
    config,
    boss,
    sealed.filter(({ delivery, stoppedAttempt }) => delivery || stoppedAttempt)
  );
  if (target.hold || Object.keys(target.writes).length) return;
  await prepareBatchIssues(
    controller,
    config,
    boss,
    batches.filter(
      ({ issueReady, delivery, killed, included }) =>
        !issueReady && !delivery && !killed && Object.keys(included).length
    )
  );
  await startNextBatch(controller, config, boss, target);
}

async function startNextBatch(controller, config, boss, target) {
  if (!canScheduleFinalBatch(target)) return;
  for (const batch of automaticBossBatches(target)) {
    if (await advanceBatch(controller, config, boss, batch)) return;
  }
}

async function advanceBatch(controller, config, boss, batch) {
  const outcome = (await controller.advanceBossBatch(config, batch).catch(reportBossError)) ?? {};
  if (outcome.stoppedAttempt) await boss.noteStoppedBatch(batch.issue, outcome.stoppedAttempt);
  if (outcome === 'closed') await boss.noteBatchIssue(batch.issue, true);
  return outcome.accepted;
}

async function closeResolvedBatches(controller, config, boss, batches) {
  for (const batch of batches) await closeResolvedBatch(controller, config, boss, batch);
}

async function closeResolvedBatch(controller, config, boss, batch) {
  if (batch.delivery) await reportBatchDelivery(boss, batch);
  else if (!controller.selected(batch.issue).closed) return;
  if ((await controller.advanceBossBatch(config, batch)) === 'closed') await boss.noteBatchIssue(batch.issue, true);
}

async function prepareBatchIssues(controller, config, boss, pending) {
  for (const batch of pending) {
    await controller.prepareBossBatch(config, batch);
    await boss.noteBatchIssue(batch.issue);
  }
}

function canTickFixer(service, manualFixer) {
  return !manualFixer && !['updating', 'restarting'].includes(service.autoRestart?.status()?.phase);
}

function availableRunSlots({ limit, entries }) {
  return limit === null ? Infinity : limit - entries.filter(({ state }) => state === 'granted').length;
}

async function submitFactoryRun(flows, ticket) {
  try {
    await flows.runCapacity.submit(ticket, () => resumeFactoryRun(flows, ticket), { detached: true });
  } catch (error) {
    if (error.code !== 'BOSS_RUN_REQUESTED') throw error;
  }
}

async function resumeFactoryRun(flows, ticket) {
  await flows.service.projectStores.refresh({ issueIds: [ticket.issueId] });
  return flows.resumeRunRequest(ticket);
}

async function canFillRunSlot(service, queue, signal, admissions) {
  const state = await queue.read();
  return [
    !signal.aborted,
    service.serverControl.phase() === 'idle',
    admissions < factoryRunAdmissionsPerTick,
    availableRunSlots(state) > 0,
  ].every(Boolean);
}

async function fillFactoryRunQueue(service, flows, queue, signal) {
  const state = await queue.read();
  if (availableRunSlots(state) < 1) return;
  let admissions = 0;
  for (const ticket of flows.factoryRunCandidates(state.entries)) {
    if (!(await canFillRunSlot(service, queue, signal, admissions))) return;
    service.ownServer();
    await submitFactoryRun(flows, ticket);
    admissions++;
  }
}

function publishedRunCandidate(service, openFlows) {
  const snapshot = readSnapshot(service.root);
  if (!snapshot?.issues.length) return false;
  const [candidate] = openFlows().factoryRunCandidates([], snapshot);
  return Boolean(candidate);
}

function shouldReadRunQueue(service, openFlows, { phase, queueEnabled }) {
  if (phase !== 'idle') return false;
  if (runQueueStarted(service.root)) return true;
  return queueEnabled && publishedRunCandidate(service, openFlows);
}

async function dispatchRunQueue(service, openFlows, signal) {
  const state = service.serverControl.status();
  if (!shouldReadRunQueue(service, openFlows, state)) return;
  const { coordination } = service.projectStores ?? (await ensureProjectStores(service, { display: true }));
  const queue = bossRunQueue(coordination);
  await pumpSavedRunQueue(service, openFlows, queue);
  if (state.queueEnabled) await fillFactoryRunQueue(service, openFlows(), queue, signal);
}

async function pumpSavedRunQueue(service, openFlows, queue) {
  const current = await queue.snapshot();
  if (!current.value.entries.length) return;
  service.ownServer();
  await pumpRunCapacity(openFlows().runCapacity, current);
}

export function startBossRuntime(service, openFlows, manualFixer = false, url) {
  const controller = new AbortController();
  if (service.reviewMode === 'preview') return () => {};
  const pending = new Map();
  service.bossBusy = () => pending.size > 0;
  const dispatch = (key, work) => {
    if (pending.has(key)) return;
    pending.set(
      key,
      Promise.resolve()
        .then(work)
        .catch(reportBossError)
        .finally(() => pending.delete(key))
    );
  };
  const { signal } = controller;
  const runQueue = () => {
    if (!signal.aborted) dispatch('run-queue', () => dispatchRunQueue(service, openFlows, signal));
  };
  service.wakeBossRunQueue = () => {
    const active = pending.get('run-queue');
    if (active) void active.then(runQueue);
    else runQueue();
  };
  const runner = randomUUID();
  const run = () => {
    if (url) dispatch('factory-recovery', () => tickRestarts(service, openFlows, url, signal));
    if (existsSync(join(service.root, '.issues', 'github-issues')))
      dispatch('github-workflows', () => openFlows().syncGitHubWorkflows());
    dispatch('checkpoints', () => tick(service, { signal, runner, dispatch, openFlows }));
    if (canTickFixer(service, manualFixer)) dispatch('fixer', () => service.fixer?.tick());
  };
  const timer = setInterval(run, 15_000);
  timer.unref();
  const runTimer = setInterval(runQueue, 5000);
  runTimer.unref();
  runQueue();
  run();
  return () => {
    clearInterval(runTimer);
    clearInterval(timer);
    controller.abort();
  };
}

function reportBossError(error) {
  console.warn('Boss coordination could not process a checkpoint: ' + redactValue(error.message));
}
