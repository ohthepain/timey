import { observeDeliveryProgress } from './delivery-progress.mjs';
import { temporaryCleanup } from './temporary-checkout.mjs';
import { savedRoutes } from './route-handoff.mjs';
import { discoverManualMerge } from './manual-merge.mjs';
import { runImported } from './import-operations.mjs';
import { pumpRunCapacity, pendingPublications } from './flow-run-capacity.mjs';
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

const exec = promisify(execFile);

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
  if (process.env.FACTORY_IMPORT_ROOT)
    return verifyManagedProject({ root: service.root, remote, ref, checkout, directory, commit, signal, invoke });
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

async function verifyManagedProject({ root, remote, ref, checkout, directory, commit, signal, invoke }) {
  await invoke('git', ['fetch', '--no-tags', '--no-write-fetch-head', '--', remote, ref], root);
  const latest = await remoteTip({ root }, remote, { branch: ref.slice('refs/heads/'.length) }, signal);
  requireThat(latest === commit, 'The managed target moved before project verification.');
  git(root, 'worktree', 'add', '--detach', checkout, commit);
  const cleanup = temporaryCleanup(root, checkout, commit);
  try {
    const imported = await runImported(checkout, directory, signal, 'verify', commit);
    return { passed: true, log: imported.report.path };
  } catch (error) {
    return { passed: false, log: error.verificationFailure?.summaries?.[0], error: error.message };
  } finally {
    cleanup();
  }
}

function hasPlayingRoute(service) {
  return [...(service.flows?.autoplay?.values() ?? [])].some((state) => state.mode === 'playing');
}

function shouldRecoverFlows(service, periodic) {
  if ([periodic, service.flows?.pendingRoutes?.size, hasPlayingRoute(service)].some(Boolean)) return true;
  return ['flows', 'store-runtime/runner.json'].every((path) => existsSync(join(service.root, '.issues', path)));
}

async function tick(service, { signal, runner, dispatch, openFlows, periodic, readIssues }) {
  if (service.serverControl.status().phase !== 'idle') return;
  dispatch('closures', () => {
    if (!shouldRecoverFlows(service, periodic)) return;
    if (existsSync(join(service.root, '.issues/store-runtime/runner.json')))
      return openFlows().recoverClosures(signal, readIssues);
  });
  const config = bossDeliveryConfig(service.root);
  if (!config) return;
  const { coordination } = await ensureProjectStores(service, { display: true });
  dispatch('shared-members', () => openFlows().recoverSharedMembers(dispatch, signal, readIssues()));
  dispatch('manual-merge', () => discoverManualMerge(openFlows(), config.repository, signal));
  dispatch('status-requests', () => resumeBossRequests(coordination));
  dispatch('asset-cleanup', () =>
    runBossAssetCleanups(coordination, service.projectStores.assetUploadRegistry(), (only, authorize) =>
      cleanProjectAssetUploads(service, { only, authorize })
    )
  );
  const targets = await coordinatedTargets(coordination, config);
  for (const target of targets) {
    const boss = new BossDelivery(coordination, target.repository, target.branch);
    dispatchTarget(service, config, boss, target, { dispatch, signal, runner, openFlows });
  }
}

async function tickRestarts(service, openFlows, url, signal, readIssues) {
  if (!bossDeliveryConfig(service.root)) return;
  const { coordination } = await ensureProjectStores(service, { display: true });
  const controller = openFlows();
  return processBossRestarts(coordination, controller, {
    readIssues,
    runnerId: service.projectStores.runnerId,
    canAdvance: () => service.serverControl.status().phase === 'idle',
    advanceRepair: (request, report) => advanceBossRepair(controller, request, report),
    prepareRestart: (request, delivery) => prepareBossRestart(service, url, request, delivery, signal),
    observeRestart: observeBossRestart,
    scheduleRestart: scheduleBossRestart,
  });
}

async function coordinatedTargets(store, { repository, target }) {
  const targets = await store.list('boss/targets/', ({ value }) =>
    value.repository === repository.toLowerCase() ? value : undefined
  );
  if (target && !targets.some((entry) => entry.branch === target)) targets.push({ branch: target, repository });
  for (const entry of targets.filter((item) => !item.managed))
    await new BossDelivery(store, repository, entry.branch).enable();
  return targets.filter((entry) => entry.managed && (needsHandoff(entry) || hasQueue(entry)));
}

const hasQueue = (target) => target.queue.length || target.deliveries?.length;
const needsHandoff = (target) => target.handoff || usesBossBatches(target);

const hasDeliveryGroups = ({ deliveryGroups = {} }) => Object.keys(deliveryGroups).length > 0;

function dispatchTarget(service, config, boss, target, { dispatch, signal, runner, openFlows }) {
  if (hasDeliveryGroups(target)) dispatch('progress/' + target.branch, () => observeDeliveryProgress(boss));
  if (needsHandoff(target))
    dispatch('handoff/' + target.branch, () => tickTarget(service, config, boss, target, signal, runner, openFlows));
  if (hasQueue(target)) dispatch('queue/' + target.branch, () => reconcileTarget(service, config, boss, target));
}

function reconcileTarget(service, config, boss, target) {
  const provider = new StrategyProvider(service.root, { ...config, target: target.branch });
  return reconcileBossQueue(
    boss,
    target,
    service.projectStores,
    provider,
    reportBossError,
    (entry) => {
      service.ownServer();
      return service.flows?.active.get(entry.issue)?.attemptId === entry.attempt;
    },
    service.recoveringSharedMerges
  );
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
  const [{ value: latest }, entries] = await Promise.all([boss.store.get(boss.key), boss.batchRuns()]);
  const batches = latest.batches ?? [];
  await continueBatches(openFlows(), { ...config, target: boss.scope.branch }, boss, latest, entries);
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

async function continueBatches(controller, config, boss, target, runs) {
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
  await startNextBatch(controller, config, boss, target, runs);
}

async function startNextBatch(controller, config, boss, target, runs) {
  if (!canScheduleFinalBatch(target)) return;
  for (const batch of automaticBossBatches(target, runs)) {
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

async function dispatchRunQueue(service, openFlows, periodic) {
  if (!shouldRecoverFlows(service, periodic)) return;
  if (service.serverControl.status().phase !== 'idle') return;
  const { coordination } = service.projectStores ?? (await ensureProjectStores(service, { display: true }));
  await pumpSavedRunQueue(service, openFlows, bossRunQueue(coordination));
}

async function pumpSavedRunQueue(service, openFlows, queue) {
  const current = await queue.snapshot();
  const [routes, decisions] = await Promise.all([savedRoutes(queue.store), pendingPublications(queue)]);
  if (
    ![
      current.value.entries.length,
      service.flows?.pendingRoutes?.size,
      hasPlayingRoute(service),
      routes.length,
      decisions.length,
    ].some(Boolean)
  )
    return;
  service.ownServer();
  await pumpRunCapacity(openFlows().runCapacity, current, routes, decisions);
}

export function startBossRuntime(service, openFlows, manualFixer = false, url) {
  const controller = new AbortController();
  if (service.reviewMode === 'preview') return () => {};
  const pending = new Map();
  service.recoveringSharedMerges = new Set();
  service.sharedRecoveryActive = (id) => service.recoveringSharedMerges.has(id);
  service.sharedRecoveryScheduled = () =>
    !controller.signal.aborted &&
    service.serverControl.status().phase === 'idle' &&
    Boolean(bossDeliveryConfig(service.root));
  service.bossBusy = () => pending.size > 0;
  const dispatch = (key, work) => {
    if (pending.has(key)) return;
    const task = Promise.resolve()
      .then(work)
      .catch(reportBossError)
      .finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };
  const { signal } = controller;
  const runQueue = (periodic = false) => {
    if (signal.aborted) return;
    dispatch('restore-playbacks', () => service.autoRestart?.resume?.());
    void dispatch('run-queue', () => dispatchRunQueue(service, openFlows, periodic))
      ?.then(() => service.serverControl.checkForUpdate?.(signal))
      .catch(reportBossError);
  };
  service.wakeBossRunQueue = () => {
    const active = pending.get('run-queue');
    if (active) void active.then(() => runQueue());
    else runQueue();
  };
  const runner = randomUUID();
  const run = (periodic = false) => {
    let issues;
    const readIssues = () => (issues ??= openFlows().statusIssues());
    if (url) dispatch('factory-recovery', () => tickRestarts(service, openFlows, url, signal, readIssues));
    if (existsSync(join(service.root, '.issues', 'github-issues')))
      dispatch('github-workflows', () => openFlows().syncGitHubWorkflows(readIssues(), periodic));
    dispatch('checkpoints', () => tick(service, { signal, runner, dispatch, openFlows, periodic, readIssues }));
    if (canTickFixer(service, manualFixer)) dispatch('fixer', () => service.fixer?.tick());
  };
  const timer = setInterval(run, 15_000, true);
  timer.unref();
  const runTimer = setInterval(runQueue, 5000, true);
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
