import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  statSync,
  realpathSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  existsSync,
  readdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { readProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { copyFactoryInstallation } from './factory-installation-fixture.mjs';
import { restartFactory } from './factory-restart.mjs';
import { startFactory, waitFor, portReleased } from './factory-deploy-transport.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';
import { factoryReportFlags } from './factory-ui/heap-crash.mjs';
import { scheduleBossRestart } from './factory-ui/boss-restart-process.mjs';

test('Factory health reports a real Node heap crash while the server is offline', (t) => {
  const project = mkdtempSync(join(tmpdir(), 'factory-heap-crash-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const recorder = new URL('./factory-ui/heap-crash.mjs', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--max-old-space-size=16',
      ...factoryReportFlags,
      '--input-type=module',
      '-e',
      `import { recordFactoryFatalErrors } from ${JSON.stringify(recorder)};
       recordFactoryFatalErrors(process.cwd());
       const retained = [];
       while (true) retained.push(Array(8000).fill(42));`,
    ],
    { cwd: project, env: { ...process.env, FACTORY_HEAP_TEST_SECRET: 'excluded-heap-test-secret' }, timeout: 10000 }
  );
  assert.match(child.stderr.toString(), /FATAL ERROR: .*JavaScript heap out of memory/);
  const health = spawnSync(
    process.execPath,
    [resolve('scripts/factory-health.mjs'), '--project', project, '--url', 'http://127.0.0.1:1'],
    { encoding: 'utf8', timeout: 10000 }
  );
  assert.equal(health.status, 1, health.stderr);
  assert.match(health.stderr, /Factory is unavailable/);
  assert.match(health.stdout, /Latest recorded Factory Node heap crash/);
  const path = health.stdout.trim().split('\n').at(-1);
  const report = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(report.header.processId, child.pid);
  assert.equal(Object.hasOwn(report, 'environmentVariables'), false);
  assert.equal(Object.hasOwn(report.header, 'networkInterfaces'), false);
});

test('Factory health recognizes the fatal markers from earlier launcher logs', (t) => {
  const project = mkdtempSync(join(tmpdir(), 'factory-heap-log-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const evidence = join(project, '.issues', 'evidence');
  mkdirSync(evidence, { recursive: true });
  const log = join(evidence, 'restart-previous.json.log');
  for (const reason of ['Reached heap limit', 'Ineffective mark-compacts near heap limit']) {
    writeFileSync(log, `FATAL ERROR: ${reason} Allocation failed - JavaScript heap out of memory\n`);
    const health = spawnSync(
      process.execPath,
      [resolve('scripts/factory-health.mjs'), '--project', project, '--url', 'http://127.0.0.1:1'],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert.match(health.stdout, /Latest recorded Factory Node heap crash/);
    assert.ok(health.stdout.includes(log));
  }
});

async function fixture(t) {
  let serverUrl, serverPort, initialChild;
  // Stop replacement processes before the repository fixture removes their source.
  t.after(async () => {
    if (serverUrl) {
      try {
        process.kill((await readRuntime(serverUrl)).pid, 'SIGTERM');
      } catch {}
    }
    initialChild?.kill('SIGTERM');
    if (serverPort) await waitFor(() => portReleased(serverPort), 'test server shutdown');
  });
  const f = deliveryFixture(t);
  writeFileSync(
    join(f.queue.root, '.issues/20261025-one.md'),
    '---\nid: 20261025-one\ntitle: Actual issue\nstate: verify\n---\nActual issue\n'
  );
  copyFactoryInstallation(f.source.root);
  writeFileSync(join(f.source.root, '.gitignore'), '.issues/\nnode_modules\n');
  writeFileSync(join(f.source.root, 'package.json'), '{"type":"module"}\n');
  symlinkSync(resolve('node_modules'), join(f.source.root, 'node_modules'), 'dir');
  f.source.git('add', '.');
  f.source.git('commit', '-qm', 'Restart fixture');
  const verification = join(f.source.root, '.issues/verification.json');
  const original = JSON.parse(readFileSync(verification, 'utf8'));
  const verify = () => {
    const summary = {
      ...original,
      base: f.source.git('rev-parse', 'HEAD'),
      snapshot_tree: f.source.git('rev-parse', 'HEAD^{tree}'),
    };
    writeFileSync(verification, JSON.stringify(summary));
    return summary;
  };
  verify();
  const portServer = createServer();
  await new Promise((resolve) => portServer.listen(0, '127.0.0.1', resolve));
  const port = portServer.address().port;
  await new Promise((resolve) => portServer.close(resolve));
  const url = 'http://127.0.0.1:' + port;
  const child = startFactory(
    realpathSync(f.source.root),
    realpathSync(f.queue.root),
    port,
    join(f.queue.root, '.issues/initial-server.log')
  );
  serverUrl = url;
  serverPort = port;
  initialChild = child;
  await waitFor(async () => {
    try {
      return (await readRuntime(url)).pid === child.pid;
    } catch {
      return false;
    }
  }, 'test server');
  const messages = [];
  return {
    ...f,
    child,
    url,
    port,
    verify,
    verification,
    messages,
    options: {
      checkout: f.source.root,
      project: f.queue.root,
      url,
      verification,
      progress: (text) => messages.push(text),
    },
  };
}

test('manual restart migrates delivery settings and leaves them unchanged on the next restart', async (t) => {
  const f = await fixture(t);
  const root = f.queue.root;
  f.queue.git('remote', 'add', 'origin', 'https://github.com/fixture/project.git');
  writeFileSync(join(root, 'folder.md'), '---\nbranch: number_2\n---\n');
  const connection = { provider: 'github', repository: 'fixture/project', remote: 'origin' };
  const legacy = join(root, '.issues/issue-delivery-config.json');
  const current = join(root, '.issues/git-settings.json');
  const original = JSON.stringify({ ...connection, target: 'dev' });
  assert.equal(existsSync(current), false);
  writeFileSync(legacy, original);
  const first = await restartFactory(f.options);
  assert.deepEqual(readProjectGitSettings(root), { ...connection, target: 'number_2' });
  const snapshot = () =>
    [current, legacy + '.retired'].map((path) => [readFileSync(path, 'utf8'), statSync(path).mtimeMs]);
  const migrated = snapshot();
  assert.equal(migrated[1][0], original);
  const second = await restartFactory(f.options);
  assert.notEqual(first.pid, second.pid);
  assert.deepEqual(snapshot(), migrated);
});

test('restart replaces a changed installed source using saved evidence and verifies the new PID and hash', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.source.root, 'restart-marker.js'), 'export const marker = true;\n');
  f.source.git('add', 'restart-marker.js');
  f.source.git('commit', '-qm', 'Changed source');
  f.verify();
  assert.equal((await readRuntime(f.url)).sourceChanged, true);
  const result = await restartFactory(f.options);
  assert.equal(result.status, 'ready');
  assert.deepEqual(
    result.readiness.http.filter((entry) => entry.phase === 'queue'),
    [
      { phase: 'queue', path: '/api/flow', event: 'request' },
      { phase: 'queue', path: '/api/flow', event: 'response', status: 200, ok: true },
    ]
  );
  assert.notEqual(result.pid, f.child.pid);
  const runtime = await readRuntime(f.url);
  assert.equal(runtime.pid, result.pid);
  assert.equal(runtime.revision, f.source.git('rev-parse', 'HEAD'));
  assert.equal(runtime.sourceChanged, false);
  assert.equal(f.messages.at(-1).startsWith('Ready:'), true);
  assert.equal(JSON.parse(readFileSync(result.receipt)).status, 'ready');
});

test('Boss restart drains work and verifies the replacement PID and pinned revision', async (t) => {
  const f = await fixture(t);
  const previous = await readRuntime(f.url);
  writeFileSync(join(f.source.root, 'restart-marker.js'), 'export const marker = true;\n');
  f.source.git('add', 'restart-marker.js');
  f.source.git('commit', '-qm', 'Changed source');
  f.verify();
  assert.equal((await readRuntime(f.url)).sourceChanged, true);
  const expectedRevision = f.source.git('rev-parse', 'HEAD');
  const lock = join(f.queue.root, '.issues/factory-integration.lock');
  const directory = join(f.queue.root, '.issues/evidence/disposable-restart');
  const receipt = join(directory, 'restart.json');
  const supervisor = join(directory, 'supervisor.json');
  const log = join(directory, 'supervisor.log');
  const job = {
    checkout: f.options.checkout,
    project: f.options.project,
    url: f.url,
    directory,
    receipt,
    revision: expectedRevision,
    previousPid: previous.pid,
    previousRevision: previous.revision,
  };
  mkdirSync(lock);
  mkdirSync(directory, { recursive: true });
  const readReceipt = () => {
    if (!existsSync(receipt)) return;
    const saved = JSON.parse(readFileSync(receipt, 'utf8'));
    assert.notEqual(saved.status, 'failed', saved.error);
    return saved;
  };
  try {
    await scheduleBossRestart(job);
    await waitFor(async () => {
      readReceipt();
      return (await readRuntime(f.url)).server.phase === 'paused';
    }, 'Factory to pause for the lock');
    const owner = readFileSync(supervisor, 'utf8');
    await scheduleBossRestart(job);
    assert.equal(readFileSync(supervisor, 'utf8'), owner);
    const draining = await readRuntime(f.url);
    assert.equal(draining.pid, previous.pid);
    assert.deepEqual(draining.server.locks, ['factory-integration.lock']);
    t.diagnostic('Factory kept PID ' + draining.pid + ' paused while the integration lock was held.');
  } finally {
    rmSync(lock, { recursive: true });
  }
  await waitFor(() => readReceipt()?.status === 'ready', 'the supervisor to verify the replacement');
  const result = readReceipt();
  assert.deepEqual(
    result.readiness.http.filter((entry) => entry.phase === 'queue'),
    [
      { phase: 'queue', path: '/api/flow', event: 'request' },
      { phase: 'queue', path: '/api/flow', event: 'response', status: 200, ok: true },
    ]
  );
  assert.notEqual(result.pid, f.child.pid);
  const runtime = await readRuntime(f.url);
  assert.equal(runtime.pid, result.pid);
  assert.equal(runtime.revision, expectedRevision);
  assert.equal(runtime.sourceChanged, false);
  assert.match(readFileSync(log, 'utf8'), /Ready: .*PID /);
  assert.equal(result.readiness.observed.revision, expectedRevision);
  assert.equal(Object.hasOwn(result.previous, 'sessionCookie'), false);
  t.diagnostic('Factory served the issue queue from ' + runtime.revision + ' on replacement PID ' + runtime.pid + '.');
});

test('restart runs the current working tree without requiring clean or saved verification', async (t) => {
  const f = await fixture(t);
  const path = join(f.source.root, 'uncommitted.js');
  writeFileSync(path, 'keep me');
  const result = await restartFactory({ ...f.options, verification: undefined });
  assert.equal(result.status, 'ready');
  assert.equal(readFileSync(path, 'utf8'), 'keep me');
  const runtime = await readRuntime(f.url);
  assert.equal(runtime.pid, result.pid);
  assert.equal(runtime.sourceChanged, true);
  assert.equal(runtime.server.phase, 'idle');
});

test('restart waits for a held integration lock and times out without stopping work or deleting it', async (t) => {
  const f = await fixture(t);
  const lock = join(f.queue.root, '.issues/factory-integration.lock');
  mkdirSync(lock);
  await assert.rejects(restartFactory({ ...f.options, timeout: 300 }), /no process was stopped/);
  const runtime = await readRuntime(f.url);
  assert.equal(runtime.pid, f.child.pid);
  assert.equal(runtime.server.phase, 'idle');
  assert.equal(runtime.server.mode, 'running');
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(join(f.queue.root, '.issues/factory-deploy.lock')), false);
});

test('restart discovers matching saved evidence and never reports ready if the replacement exits', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.source.root, 'scripts/factory-ui.mjs'), 'process.exit(3);\n');
  f.source.git('add', 'scripts/factory-ui.mjs');
  f.source.git('commit', '-qm', 'Failing startup fixture');
  const summary = f.verify();
  const evidence = join(f.source.root, '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, 'matching-summary.json'), JSON.stringify(summary));
  await assert.rejects(
    restartFactory({ ...f.options, verification: undefined, timeout: 10000 }),
    /replacement server exited/
  );
  assert.equal(
    f.messages.some((line) => line.startsWith('Ready:')),
    false
  );
  const path = join(f.queue.root, '.issues/evidence');
  const receipt = JSON.parse(
    readFileSync(
      join(
        path,
        readdirSync(path).find((name) => /^restart-.*\.json$/.test(name))
      )
    )
  );
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.previousStopped, true);
});

test('restart help is available without a server or verification', () => {
  const result = spawnSync(process.execPath, ['scripts/factory-restart.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /never runs tests/);
});

test('an unknown deployment lock is preserved without pausing or stopping the server', async (t) => {
  const f = await fixture(t);
  const lock = join(f.queue.root, '.issues/factory-deploy.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), '{"owner":"another operation"}');
  await assert.rejects(restartFactory(f.options), /EEXIST/);
  assert.equal(readFileSync(join(lock, 'owner.json'), 'utf8'), '{"owner":"another operation"}');
  const runtime = await readRuntime(f.url);
  assert.equal(runtime.pid, f.child.pid);
  assert.equal(runtime.server.phase, 'idle');
});
