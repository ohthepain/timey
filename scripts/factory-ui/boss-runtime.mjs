import { usesBossBatches } from './boss-batches.mjs';
import { reportBatchDelivery } from './boss-batch-flow.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactValue } from './activity.mjs';
import { resumeBossRequests } from './boss-chat.mjs';
import { randomUUID } from 'node:crypto';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BossDelivery } from './boss-delivery.mjs';
import { runMorningHandoff } from './boss-handoff.mjs';
import { cleanEnvironment, git, requireThat } from './common.mjs';
import { executeCommand } from './flow-executor.mjs';
import { cleanProjectAssetUploads, ensureProjectStores } from './stores/runtime.mjs';
import { runBossAssetCleanups } from './boss-policy.mjs';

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
  await invoke('git', ['init', checkout]);
  await invoke('git', ['fetch', '--no-tags', '--', url, ref], checkout);
  const fetched = git(checkout, 'rev-parse', 'FETCH_HEAD');
  requireThat(fetched === commit, 'The managed target moved before the suite checkout could be prepared.');
  await invoke('git', ['checkout', '--detach', commit], checkout);
  await invoke('pnpm', ['install', '--frozen-lockfile'], checkout);
  try {
    await invoke(process.execPath, ['scripts/verify.mjs', '--stack-browser-parts', '--base', commit], checkout);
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
  const targets = await coordination.list('boss/targets/', ({ value }) =>
    value.handoff || usesBossBatches(value) ? value : undefined
  );
  dispatch('asset-cleanup', () =>
    runBossAssetCleanups(coordination, service.projectStores.assetUploadRegistry(), (only, authorize) =>
      cleanProjectAssetUploads(service, { only, authorize })
    )
  );
  for (const target of targets) {
    dispatch(target.repository + '/' + target.branch, () =>
      tickTarget(service, config, coordination, target, signal, runner, openFlows)
    );
  }
}

async function tickTarget(service, config, coordination, target, signal, runner, openFlows) {
  if (target.repository !== config.repository.toLowerCase()) return;
  const boss = new BossDelivery(coordination, target.repository, target.branch);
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
  await continueBatches(openFlows(), { ...config, target: boss.scope.branch }, boss, batches);
  return batches.some(awaitingCutoffDelivery);
}

function awaitingCutoffDelivery(batch) {
  return [batch.reason === 'cutoff', !batch.delivery, Object.keys(batch.included).length].every(Boolean);
}

function hasPendingWork(batch) {
  return [batch.sealedAt, !batch.closed, Object.keys(batch.included).length].every(Boolean);
}

async function continueBatches(controller, config, boss, batches) {
  const sealed = batches.filter(hasPendingWork);
  await closeDeliveredBatches(
    controller,
    config,
    boss,
    sealed.filter(({ delivery }) => delivery)
  );
  const pending = sealed.filter(({ delivery }) => !delivery);
  await prepareBatchIssues(
    controller,
    config,
    boss,
    pending.filter(({ issueReady }) => !issueReady)
  );
  if (pending.length) await controller.advanceBossBatch(config, pending[0]);
}

async function closeDeliveredBatches(controller, config, boss, delivered) {
  for (const batch of delivered) {
    await reportBatchDelivery(boss, batch);
    if ((await controller.advanceBossBatch(config, batch)) === 'closed') await boss.noteBatchIssue(batch.issue, true);
  }
}

async function prepareBatchIssues(controller, config, boss, pending) {
  for (const batch of pending) {
    await controller.prepareBossBatch(config, batch);
    await boss.noteBatchIssue(batch.issue);
  }
}

export function startBossRuntime(service, openFlows) {
  const controller = new AbortController();
  if (service.reviewMode === 'preview') return () => {};
  const pending = new Set();
  const dispatch = (key, work) => {
    if (pending.has(key)) return;
    pending.add(key);
    void Promise.resolve()
      .then(work)
      .catch(reportBossError)
      .finally(() => pending.delete(key));
  };
  const { signal } = controller;
  const runner = randomUUID();
  const run = () => dispatch('checkpoints', () => tick(service, { signal, runner, dispatch, openFlows }));
  const timer = setInterval(run, 15_000);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}

function reportBossError(error) {
  console.warn('Boss coordination could not process a checkpoint: ' + redactValue(error.message));
}
