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
import { reconcileBossQueue } from './boss-reconcile.mjs';
import { StrategyProvider } from './strategy-provider.mjs';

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

async function tick(service, { signal, runner, dispatch }) {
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
    dispatchTarget(service, config, boss, target, { dispatch, signal, runner });
  }
}

function checkpointTarget(value, repository) {
  if (value.repository !== repository.toLowerCase()) return;
  return value.handoff || value.queue.length ? value : undefined;
}

function dispatchTarget(service, config, boss, target, { dispatch, signal, runner }) {
  if (target.handoff) dispatch('handoff/' + target.branch, () => tickTarget(service, config, boss, signal, runner));
  if (target.queue.length) dispatch('queue/' + target.branch, () => reconcileTarget(service, config, boss, target));
}

function reconcileTarget(service, config, boss, target) {
  const provider = new StrategyProvider(service.root, config);
  return reconcileBossQueue(boss, target, service.projectStores, provider, reportBossError);
}

async function tickTarget(service, config, boss, signal, runner) {
  await runMorningHandoff(boss, {
    runner,
    observe: (scope) => remoteTip(service, config.remote, scope, signal),
    verify: (scope, commit, id) => verifyMorningCommit(service, config.remote, scope, commit, id, signal),
  });
}

export function startBossRuntime(service) {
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
  const run = () => dispatch('checkpoints', () => tick(service, { signal, runner, dispatch }));
  const timer = setInterval(run, 15_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}

function reportBossError(error) {
  console.warn('Boss coordination could not process a checkpoint: ' + redactValue(error.message));
}
