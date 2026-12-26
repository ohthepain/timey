import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

export async function startProject(t, root, ...args) {
  const child = spawn(
    process.execPath,
    [resolve('scripts/factory-ui.mjs'), '--project', root, '--port', '0', ...args],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const closed = once(child, 'close');
  const stop = async () => {
    if (child.exitCode === null) child.kill();
    await closed;
  };
  t.after(stop);
  let log = '';
  child.stderr.on('data', (chunk) => (log += chunk));
  const timeout = setTimeout(() => child.kill(), 20000);
  try {
    await new Promise((accept, reject) => {
      child.stdout.on('data', (chunk) => {
        log += chunk;
        if (log.includes('Factory UI:')) accept();
      });
      closed.then(() => reject(Error(log)), reject);
    });
    return { stop, pid: child.pid };
  } finally {
    clearTimeout(timeout);
  }
}
