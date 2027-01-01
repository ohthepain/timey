import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { workerData, parentPort } from 'node:worker_threads';

function git(...args) {
  execFileSync('git', args, {
    cwd: workerData.dir,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file',
    },
    stdio: 'ignore',
    timeout: 60000,
  });
}

function database() {
  const db = new DatabaseSync(workerData.dir + '/fixture.sqlite');
  try {
    db.exec('CREATE TABLE fixtures(id INTEGER PRIMARY KEY, payload BLOB); BEGIN');
    const insert = db.prepare('INSERT INTO fixtures(payload) VALUES (zeroblob(4096))');
    for (let i = 0; i < 256; i++) insert.run();
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

async function exercise() {
  const { bundle, revision } = workerData;
  const operations = {
    checkout: () => {
      git('clone', '--quiet', '--no-checkout', bundle, 'repo');
      git('-C', 'repo', 'checkout', '--detach', revision);
    },
    worktree: () => git('-C', 'repo', 'worktree', 'add', '--detach', '../tree', revision),
    bundle: () => git('-C', 'repo', 'bundle', 'create', '../copy.bundle', 'HEAD'),
    database,
    status: () => git('-C', 'tree', 'status', '--porcelain'),
  };
  const operationsMs = {};
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  for (const [name, run] of Object.entries(operations)) {
    await wait(10);
    const start = performance.now();
    run();
    operationsMs[name] = performance.now() - start;
  }
  await wait(10);
  delay.disable();
  const eventLoopDelayMs = {
    p50: delay.percentile(50) / 1e6,
    p95: delay.percentile(95) / 1e6,
    p99: delay.percentile(99) / 1e6,
    max: delay.max / 1e6,
  };
  parentPort.postMessage({ operationsMs, eventLoopDelayMs });
}

const server = createServer((_, res) => res.end('ok'));
server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage(server.address().port);
  if (workerData) parentPort.once('message', exercise);
});
