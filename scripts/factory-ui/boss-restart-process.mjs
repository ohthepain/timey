import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeRuntime } from '../factory-deploy-readiness.mjs';
import { restartFactory } from '../factory-restart.mjs';
import { redactValue } from './activity.mjs';
import { cleanEnvironment, digest, git, requireThat, writeJson } from './common.mjs';
import { assertFlowRemote } from './flow-delivery.mjs';
import { executeCommand } from './flow-executor.mjs';
import { runtimeInfo } from './runtime.mjs';

const entry = fileURLToPath(import.meta.url);

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function requireAncestor(checkout, commit, message) {
  try {
    git(checkout, 'merge-base', '--is-ancestor', commit, 'HEAD');
  } catch {
    throw Error(message);
  }
}

export async function prepareBossRestart(service, url, request, delivery, signal) {
  service.ownServer();
  const previous = runtimeInfo(service);
  requireThat(!previous.sourceChanged, 'The running Factory source has local changes.');
  git(service.root, 'check-ref-format', 'refs/heads/' + delivery.branch);
  assertFlowRemote({ checkout: service.root }, delivery.remote, delivery.repository, 'fetch');
  const remote = git(service.root, 'remote', 'get-url', delivery.remote);
  const directory = join(service.root, '.issues/evidence/boss-recovery', digest(request.id));
  const checkout = join(directory, 'checkout');
  const log = join(directory, 'prepare.log');
  mkdirSync(checkout, { recursive: true });
  const run = (command, args) => executeCommand({ command, args, cwd: checkout, signal, log, onProgress() {} });
  git(checkout, 'init');
  await run('git', ['fetch', '--no-tags', '--', remote, 'refs/heads/' + delivery.branch]);
  git(checkout, 'checkout', '--detach', 'FETCH_HEAD');
  const revision = git(checkout, 'rev-parse', 'HEAD');
  requireAncestor(checkout, delivery.revision, 'The repair target does not contain the confirmed merge.');
  requireAncestor(checkout, previous.revision, 'The repair target does not contain the running Factory revision.');
  requireThat(existsSync(join(checkout, 'scripts/factory-ui.mjs')), 'The merged checkout does not contain Factory.');
  await run('pnpm', ['install', '--frozen-lockfile']);
  requireThat(
    [
      git(checkout, 'rev-parse', 'HEAD') === revision,
      !git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    ].every(Boolean),
    'The repair checkout changed during dependency installation.'
  );
  return {
    checkout,
    revision,
    previousPid: previous.pid,
    previousRevision: previous.revision,
    project: service.root,
    url,
    directory,
    receipt: join(directory, 'restart.json'),
  };
}

function supervisorPath(job) {
  return join(job.directory, 'supervisor.json');
}

function supervisorAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

export async function scheduleBossRestart(job) {
  if (existsSync(supervisorPath(job))) return;
  const path = join(job.directory, 'job.json');
  writeJson(path, job);
  const fd = openSync(join(job.directory, 'supervisor.log'), 'a', 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [entry, path], {
        cwd: job.project,
        env: cleanEnvironment(),
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } finally {
    closeSync(fd);
  }
}

function failed(job, message) {
  return { status: 'failed', error: message + ' Restart receipt: ' + job.receipt };
}

export async function observeBossRestart(job) {
  const supervisor = readJson(supervisorPath(job));
  if (!supervisor) return;
  return reconcileSupervisor(job, supervisor, readJson(job.receipt) ?? {});
}

function reconcileSupervisor(job, supervisor, receipt) {
  if (receipt.status === 'failed') return receipt;
  if ([receipt.status !== 'ready', supervisorAlive(supervisor.pid)].every(Boolean)) return;
  return observeReplacement(job, receipt, supervisor);
}

async function observeReplacement(job, receipt, supervisor) {
  if ([receipt.pid !== process.pid, process.pid === job.previousPid].some(Boolean))
    return failed(job, 'The restart could not be verified on the replacement process.');
  const readiness = await observeRuntime(
    job.url,
    {
      checkout: job.checkout,
      project: job.project,
      revision: job.revision,
      pid: receipt.pid,
      mode: 'live',
      sourceChanged: false,
    },
    { issueListPath: '/api/flow' }
  );
  if (readiness.outcome === 'ready') return { ...receipt, status: 'ready', readiness };
  const canRetry = [receipt.status === 'ready', readiness.outcome === 'read-failed'].every(Boolean);
  if ([canRetry, supervisorAlive(supervisor.pid)].some(Boolean)) return;
  return failed(job, 'The replacement did not pass Factory health and revision verification.');
}

async function runSupervisor(job) {
  try {
    writeFileSync(supervisorPath(job), JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }
  try {
    await restartFactory({
      checkout: job.checkout,
      project: job.project,
      url: job.url,
      receipt: job.receipt,
      expectedPrevious: { pid: job.previousPid, revision: job.previousRevision },
      expectedRevision: job.revision,
      timeout: 5 * 60_000,
    });
  } catch (error) {
    const receipt = readJson(job.receipt);
    writeJson(job.receipt, { ...receipt, status: 'failed', error: redactValue(error.message) });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  try {
    await runSupervisor(readJson(process.argv[2]));
  } catch (error) {
    console.error(redactValue(error.message));
    process.exitCode = 1;
  }
}
