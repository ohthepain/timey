import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanEnvironment, readJson, writeJson } from './common.mjs';
import { publishPull } from './factory-pull.mjs';
import { readRuntime } from './runtime.mjs';
import { factoryReportFlags } from './heap-crash.mjs';
import { redactValue } from './activity.mjs';

export async function publishResolution(checkout, push) {
  try {
    await publishPull(checkout, push);
    return { ...push, status: 'completed' };
  } catch (error) {
    const detail = String(error.stderr || error.message).replace(/https?:\/\/\S+/g, '[remote]');
    return {
      ...push,
      status: 'failed',
      reason: 'Check upstream permissions and branch protection, then retry. ' + redactValue(detail).slice(0, 800),
    };
  }
}

function launch(job, checkout) {
  return spawn(
    process.execPath,
    [
      ...factoryReportFlags,
      join(checkout, 'scripts/factory-ui.mjs'),
      '--project',
      job.project,
      '--port',
      String(job.port),
      '--after-pid',
      String(job.previousPid),
    ],
    {
      cwd: checkout,
      stdio: 'inherit',
      env: { ...cleanEnvironment(), FACTORY_RESTART_INSTALLATION: job.installed },
    }
  );
}

async function listening(job, child, revision) {
  let failure;
  child.on('error', (error) => {
    failure = error;
  });
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    checkChild(child, failure);
    if (await matchesListener(job, child, revision)) return;
    await delay(200);
  }
  throw Error('Factory did not start on the expected clean revision in time.');
}

async function startListener(job, checkout, revision) {
  const child = launch(job, checkout);
  try {
    await listening(job, child, revision);
    child.unref();
    return { pid: child.pid };
  } catch (error) {
    console.error(error);
    await stopFailedListener(child);
    return { pid: null, reason: error.message };
  }
}

async function startFactory(job) {
  const replacement = await startListener(job, job.target, job.replacementRevision);
  if (replacement.pid) return replacement;
  const fallback = await startListener(job, job.fallback, job.previousRevision);
  const outcome = fallback.pid ? 'Restored previous Factory.' : 'Fallback: ' + fallback.reason;
  const reason = `Replacement: ${replacement.reason} ${outcome} Check ${job.log} and retry.`;
  return { pid: fallback.pid, reason };
}

async function recordPublication(job) {
  if (!job.push) return;
  const push = job.push.status === 'running' ? await publishResolution(job.installed, job.push) : job.push;
  writeJson(job.receipt + '.push', push);
}

async function recordStartup(job) {
  const result = await startFactory(job);
  writeJson(job.receipt, result);
  if (result.pid === null) process.exitCode = 1;
}

export async function awaitRestartReceipt(path) {
  const deadline = Date.now() + 180000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw Error('Restart verification timed out. Inspect server-restart.log and retry.');
    await delay(100);
  }
  return readJson(path);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const job = readJson(process.argv[2]);
  const results = await Promise.allSettled([recordPublication(job), recordStartup(job)]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

async function matchesListener(job, child, revision) {
  try {
    const runtime = await readRuntime('http://127.0.0.1:' + job.port, undefined, false, { timeoutMs: 1500 });
    if ([runtime.pid === child.pid, runtime.revision === revision, !runtime.sourceChanged].every(Boolean)) return true;
  } catch {
    /* Listener is still starting. */
  }
}
async function stopFailedListener(child) {
  if (!alive(child)) return;
  child.kill('SIGTERM');
  const deadline = Date.now() + 5000;
  while (alive(child)) {
    if (Date.now() >= deadline) return child.kill('SIGKILL');
    await delay(100);
  }
}

function alive(child) {
  return child.pid && child.exitCode === null && !child.signalCode;
}
function checkChild(child, failure) {
  if (failure) throw failure;
  if (!alive(child)) throw Error('Factory exited during startup.');
}
