import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnvironment, writeJson } from './common.mjs';
import { factoryEntry } from './ui-source.mjs';
import { installation } from './restart-checkout.mjs';
import { factoryReportFlags } from './heap-crash.mjs';

export function handoffRestart(service, server) {
  const port = server.address().port;
  const log = join(service.store.directory, 'server-restart.log');
  const request = service.autoRestart?.active();
  const args = request?.receipt
    ? supervised(request, service.root, port, log)
    : [installedEntry(service), '--project', service.root, '--port', String(port), '--after-pid', String(process.pid)];
  const fd = openSync(log, 'a', 0o600);

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...factoryReportFlags, ...args], {
      cwd: process.cwd(),
      env: cleanEnvironment(),
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    closeSync(fd);
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      service.close();
      server.closeAllConnections();
      server.close(() => process.exit(0));
      resolve();
    });
  });
}
export async function waitForPrevious(pid) {
  if (!pid) return;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (!processExists(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error('Previous server did not stop. No replacement was started.');
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function supervised(request, project, port, log) {
  const path = request.receipt + '.job';
  writeJson(path, { ...request, project, port, log });
  return [join(request.fallback, 'scripts/factory-ui/restart-supervisor.mjs'), path];
}

function installedEntry(service) {
  const source = installation(service.runtimeIdentity);
  return source === service.runtimeIdentity ? factoryEntry(service) : join(source.checkout, 'scripts/factory-ui.mjs');
}
