import { request as httpRequest } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FactoryUI } from './factory-test-service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { factoryVersionStatus, runtimeInfo } from './factory-ui/runtime.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { admitFactoryRequest, sessionCookie } from './factory-ui/hosted-access.mjs';
import { gitFixture } from './git-fixture.mjs';
import { supervise } from './container-supervisor.mjs';
import { drainFactory } from './factory-drain.mjs';
import { drainRunningTask, replaceTask, scaleService } from './factory-rollout.mjs';
import {
  applyHostedRunLimit,
  bootstrapWorkspace,
  clearPreviousDrain,
  factoryEnvironment,
  lockCommand,
  noteShutdown,
  reconcileReplacement,
  webEnvironment,
} from './factory-workspace.mjs';

const hosted = {
  origin: 'https://factory.staging.factoryfresh.org',
  host: 'factory.staging.factoryfresh.org',
  subjects: ['operator-1'],
};
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

test('public Factory routes require an operator and keep deployment on loopback', () => {
  const health = admitFactoryRequest({
    method: 'GET',
    url: '/api/health',
    host: '10.0.0.4:4317',
    port: 4317,
    hosted,
  });
  assert.equal(health.health, true);
  const anonymous = admitFactoryRequest({
    method: 'GET',
    url: '/api/flow-changes',
    host: hosted.host,
    port: 4317,
    hosted,
  });
  assert.equal(anonymous.status, 401);
  const restart = admitFactoryRequest({
    method: 'POST',
    url: '/api/server-restart',
    host: hosted.host,
    identity: 'operator-1',
    port: 4317,
    hosted,
  });
  assert.equal(restart.ok, true);
  const local = admitFactoryRequest({
    method: 'GET',
    url: '/',
    host: '127.0.0.1:4317',
    port: 4317,
    hosted: null,
  });
  assert.equal(local.ok, true);
  assert.match(sessionCookie(4317, 'abc', hosted), /Secure/);
  assert.doesNotMatch(sessionCookie(4317, 'abc', null), /Secure/);
});

test('the hosted page rejects anonymous users, a foreign host, and a bad origin', async (t) => {
  const { root, git } = gitFixture(t, 'factory-hosted-http-');
  mkdirSync(join(root, '.issues/factory-ui'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  writeFileSync(
    join(root, '.issues/triage-labels.md'),
    '| Role | State | Next |\n| ready-for-repro | investigate | closed |\n| closed | closed | — |\n'
  );
  const service = new FactoryUI(root);
  t.after(() => service.close());
  service.hosted = true;
  const server = createFactoryServer(service, { restart: () => Promise.resolve(), hosted });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const port = server.address().port;
  function ask(path, { host = hosted.host, identity, method = 'GET', origin, cookie } = {}) {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method,
          headers: {
            host,
            ...(identity ? { 'x-amzn-oidc-identity': identity } : {}),
            ...(origin ? { origin } : {}),
            ...(cookie ? { cookie } : {}),
            ...(method === 'POST' ? { 'content-type': 'application/json', 'x-factory-action': 'manual' } : {}),
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              async json() {
                return JSON.parse(Buffer.concat(chunks).toString() || '{}');
              },
            })
          );
        }
      );
      req.on('error', reject);
      req.end(method === 'POST' ? '{}' : undefined);
    });
  }

  assert.equal((await ask('/api/health', { host: '10.0.0.4:4317' })).status, 204);
  assert.equal((await ask('/')).status, 401);
  assert.equal((await ask('/api/flow-changes')).status, 401);
  assert.equal((await ask('/api/queue', { host: '10.0.0.4:4317', identity: 'operator-1' })).status, 400);
  const page = await ask('/', { identity: 'operator-1' });
  assert.equal(page.status, 200);
  assert.match(page.headers['set-cookie'][0], /Secure/);
  const loopback = await ask('/', { host: `127.0.0.1:${port}` });
  const cookie = loopback.headers['set-cookie'][0].split(';')[0];
  const rejected = await ask('/api/deployment-drain', {
    method: 'POST',
    host: `127.0.0.1:${port}`,
    origin: 'https://evil.example',
    cookie,
  });
  assert.equal(rejected.status, 400);
  const body = await rejected.json();
  assert.match(body.error, /factory page/);
  const action = {
    method: 'POST',
    identity: 'operator-1',
    origin: hosted.origin,
    cookie: page.headers['set-cookie'][0].split(';')[0],
  };
  assert.equal((await ask('/api/deployment-drain', action)).status, 403);
  assert.equal((await ask('/api/server-restart', { ...action, identity: null })).status, 401);
  const restart = await ask('/api/server-restart', action);
  assert.equal((await restart.json()).restartPhase, 'draining');
  service.serverControl.cancel();
});

test('Run Capacity and Git settings work before the legacy issue queue is configured', async (t) => {
  const { root, git } = gitFixture(t, 'factory-hosted-settings-');
  git('remote', 'add', 'origin', 'https://github.com/fixture/timey.git');
  mkdirSync(join(root, '.issues'));
  writeFileSync(
    join(root, 'factory.config.json'),
    JSON.stringify({ sharedIssueQueue: true, sharedIssueQueueBranch: 'issue-queue' })
  );
  writeFileSync(
    join(root, '.issues/stores.json'),
    JSON.stringify({ version: 1, projectId: 'fixture', stores: [{ id: 'files', kind: 'files', label: 'Files' }] })
  );
  const service = new FactoryUI(root);
  t.after(() => service.close());
  const server = createFactoryServer(service, { hosted });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await fetch(origin);
  const cookie = page.headers.getSetCookie()[0].split(';')[0];
  await page.body.cancel();
  const settings = () => fetch(origin + '/api/project-run-capacity', { headers: { cookie } });
  const save = (value) =>
    fetch(origin + '/api/project-settings', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', 'x-factory-action': 'manual' },
      body: JSON.stringify(value),
    });

  const before = await settings();
  const beforeBody = await before.text();
  assert.equal(before.status, 200, beforeBody);
  assert.deepEqual(JSON.parse(beforeBody), { runCapacity: { limit: null } });
  const capacity = await save({ action: 'save-run-capacity', limit: 3 });
  assert.equal(capacity.status, 200, await capacity.text());
  assert.deepEqual(await (await settings()).json(), { runCapacity: { limit: 3 } });

  const current = await (await fetch(origin + '/api/project-settings', { headers: { cookie } })).json();
  const saved = await save({
    action: 'save-git',
    revision: current.git.revision,
    provider: 'github',
    repository: 'fixture/timey',
  });
  const savedBody = await saved.text();
  assert.equal(saved.status, 200, savedBody);
  const { git: connection } = JSON.parse(savedBody);
  assert.equal(connection.provider, 'github');
  assert.equal(connection.repository, 'fixture/timey');
  assert.equal(connection.remote, 'origin');
  assert.equal(connection.target, null);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.issues/git-settings.json'), 'utf8')), {
    provider: 'github',
    repository: 'fixture/timey',
    remote: 'origin',
  });
});

test('hosted restart drains before replacing Factory', (t) => {
  const { root, git } = gitFixture(t, 'factory-hosted-restart-');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const service = new FactoryUI(root);
  service.hosted = true;
  t.after(() => service.close());
  let replaced = false;
  const control = serverControl(service, () => {
    replaced = true;
  });
  t.after(() => control.close());
  const status = control.request();
  assert.equal(replaced, false);
  assert.equal(status.deployment, undefined);
  assert.equal(status.restartPhase, 'draining');
  assert.throws(() => control.allowNewBlock(), /paused/);
  assert.throws(() => control.pauseForDeployment(), /restart/);
});

test('image revision keeps ancestor and tag comparisons', (t) => {
  const { root, git } = gitFixture(t, 'factory-image-revision-');
  git('commit', '--allow-empty', '-qm', 'first');
  git('tag', 'v1.0.0');
  git('commit', '--allow-empty', '-qm', 'second');
  const revision = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'future');
  git('tag', 'v9.9.9');
  git('reset', '--hard', revision);
  const record = join(tmpdir(), `factory-revision-${process.pid}.json`);
  t.after(() => rmSync(record, { force: true }));
  writeFileSync(record, JSON.stringify({ revision, checkout: root, branch: '' }));
  const identity = runtimeInfo({ root, reviewMode: 'live' }, { FACTORY_IMAGE_REVISION_FILE: record });
  assert.equal(identity.revision, revision);
  assert.equal(identity.sourceChanged, false);
  assert.equal(factoryVersionStatus(identity, 'v1.0.0').status, 'available');
  assert.equal(factoryVersionStatus(identity, 'v9.9.9').status, 'restart-or-deploy');
});

test('replacement preserves the runner and claims', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-replacement-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = join(root, '.issues/store-runtime/runner.json');
  const claim = join(root, '.issues/store-runtime/claim.json');
  mkdirSync(join(root, '.issues/store-runtime'), { recursive: true });
  mkdirSync(join(root, '.issues/factory-ui'), { recursive: true });
  writeFileSync(runner, '{"id":"runner-1"}\n');
  writeFileSync(claim, '{"kept":true}\n');
  writeFileSync(join(root, '.issues/factory-ui/drained.json'), '{"taskArn":"old"}\n');
  clearPreviousDrain(root, 'new-task');
  noteShutdown(root, { ECS_TASK_ARN: 'old-task' });
  const result = reconcileReplacement(root);
  assert.equal(result.admit, true);
  assert.equal(result.claimsReleased, undefined);
  assert.equal(readFileSync(runner, 'utf8'), '{"id":"runner-1"}\n');
  assert.equal(readFileSync(claim, 'utf8'), '{"kept":true}\n');
  const record = JSON.parse(readFileSync(join(root, '.issues/factory-ui/replacement-reconciliation.json'), 'utf8'));
  assert.equal(record.claimsReleased, false);
  noteShutdown(root, { ECS_TASK_ARN: 'same' });
  writeFileSync(join(root, '.issues/factory-ui/drained.json'), '{"taskArn":"same"}\n');
  assert.equal(noteShutdown(root, { ECS_TASK_ARN: 'same' }).unclean, false);
});

test('bootstrap leaves a dirty workspace untouched and hides the token', async (t) => {
  const { root } = gitFixture(t, 'factory-bootstrap-');
  const calls = [];
  const result = await bootstrapWorkspace({
    workspace: root,
    url: 'https://github.com/example/timey.git',
    revision: 'b'.repeat(40),
    credentials: async () => ({ token: 'super-secret-token' }),
    run(_command, args) {
      calls.push(args);
      if (args.includes('rev-parse')) return 'a'.repeat(40);
      if (args.includes('status')) return ' M kept.txt';
      return '';
    },
  });
  assert.equal(result.dirty, true);
  assert.equal(result.preserved, true);
  assert.equal(JSON.stringify(result).includes('super-secret-token'), false);
  assert.equal(
    calls.some((args) => args.includes('checkout')),
    false
  );
});

test('child environments keep app secrets and provider secrets apart', () => {
  const env = {
    DATABASE_URL: 'postgres://app',
    AUTH_DATABASE_URL: 'postgres://auth',
    BETTER_AUTH_SECRET: 'secret',
    FACTORY_OPENAI_API_KEY: 'sk-test',
    FACTORY_GITHUB_APP_PRIVATE_KEY: 'key',
    GH_TOKEN: 'gh',
    PATH: '/usr/bin',
  };
  const web = webEnvironment(env);
  const factory = factoryEnvironment(env);
  assert.equal(web.DATABASE_URL, 'postgres://app');
  assert.equal(web.FACTORY_OPENAI_API_KEY, undefined);
  assert.equal(web.GH_TOKEN, undefined);
  assert.equal(factory.DATABASE_URL, undefined);
  assert.equal(factory.BETTER_AUTH_SECRET, undefined);
  assert.equal(factory.FACTORY_OPENAI_API_KEY, 'sk-test');
  assert.equal(factory.FACTORY_HOSTED, '1');
});

test('a new hosted project gets one run slot and keeps an existing limit', async () => {
  const limits = [];
  const queue = {
    snapshot: async () => ({ value: { limit: limits.at(-1) ?? null } }),
    configure: async (limit) => {
      limits.push(limit);
      return { limit };
    },
  };
  assert.equal(await applyHostedRunLimit(queue, '1'), 1);
  assert.deepEqual(limits, [1]);
  assert.equal(await applyHostedRunLimit({ ...queue, snapshot: async () => ({ value: { limit: 3 } }) }, '1'), 3);
});

async function assertExclusiveLock(t, platform) {
  const root = mkdtempSync(join(tmpdir(), 'factory-lock-'));
  const lock = join(root, 'workspace.lock');
  const locked = lockCommand(platform);
  const first = spawn(locked.command, locked.prefix(lock, 'sleep', ['30']), { stdio: 'ignore' });
  t.after(() => {
    if (first.exitCode === null) first.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  await delay(300);
  const second = spawn(locked.command, locked.prefix(lock, 'true', []), { stdio: 'ignore' });
  const denied = await new Promise((done) => second.on('exit', done));
  assert.notEqual(denied, 0);
  first.kill('SIGKILL');
  await new Promise((done) => first.on('exit', done));
  await delay(100);
  const third = spawn(locked.command, locked.prefix(lock, 'true', []), { stdio: 'ignore' });
  assert.equal(await new Promise((done) => third.on('exit', done)), 0);
}

test('the workspace lock rejects a second holder and releases when the owner stops', async (t) => {
  await assertExclusiveLock(t, process.platform);
  if (process.platform !== 'linux' && spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0) {
    await assertExclusiveLock(t, 'linux');
  }
});

test('an unexpected clean Factory exit still fails the container', async () => {
  const child = { command: process.execPath, env: process.env };
  const running = supervise({
    web: { ...child, name: 'web', args: ['-e', 'setInterval(()=>{},1000)'] },
    factory: { ...child, name: 'factory', args: ['-e', 'process.exit(0)'] },
  });
  assert.equal(await running.done, 1);
  assert.equal(running.children[0].signalCode, 'SIGTERM');
});

test('either process exiting fails the container, while a provider error does not', { timeout: 10_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-supervisor-'));
  const marker = join(root, 'web-stopped');
  const ready = join(root, 'web-ready');
  const web = {
    name: 'web',
    command: process.execPath,
    args: [
      '-e',
      `
        const { writeFileSync } = require('node:fs');
        process.on('SIGTERM', () => {
          writeFileSync(process.env.MARKER, 'stopped');
          process.exit(0);
        });
        writeFileSync(process.env.READY, '');
        setInterval(() => {}, 1000);
      `,
    ],
    env: { ...process.env, MARKER: marker, READY: ready },
  };
  const crashed = supervise({
    web,
    factory: {
      name: 'factory',
      command: process.execPath,
      args: [
        '-e',
        `
          const { existsSync } = require('node:fs');
          setInterval(() => {
            if (!existsSync(process.env.READY)) return;
            console.error('codex failed');
            process.exit(1);
          }, 10);
          setTimeout(() => {
            console.error('web fixture did not become ready');
            process.exit(2);
          }, 5000).unref();
        `,
      ],
      env: { ...process.env, READY: ready },
    },
    graceMs: 1000,
  });
  t.after(async () => {
    await crashed.stop();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(await crashed.done, 1);
  assert.equal(readFileSync(marker, 'utf8'), 'stopped');

  const logs = [];
  const providerError = Promise.withResolvers();
  const noisy = supervise({
    web: {
      name: 'web',
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{},1000)'],
      env: process.env,
    },
    factory: {
      name: 'factory',
      command: process.execPath,
      args: ['-e', 'console.error("provider failed");setInterval(()=>{},1000)'],
      env: process.env,
    },
    stderr: {
      write(line) {
        logs.push(line);
        if (line.includes('[factory] provider failed')) providerError.resolve();
      },
    },
    graceMs: 200,
  });
  t.after(() => noisy.stop());
  await Promise.race([providerError.promise, noisy.done]);
  assert.equal(
    logs.some((line) => line.includes('[factory] provider failed')),
    true
  );
  assert.equal(
    noisy.children.every((child) => child.exitCode === null),
    true
  );
  await noisy.stop();
});

test('migrations must succeed before either process starts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-entrypoint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const pnpm = join(bin, 'pnpm');
  writeFileSync(pnpm, '#!/bin/sh\nexit 1\n');
  chmodSync(pnpm, 0o755);
  const failed = spawn('/bin/sh', ['scripts/docker-entrypoint.sh'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TIMEY_APP_DIR: root },
  });
  assert.notEqual(await new Promise((done) => failed.on('exit', done)), 0);

  writeFileSync(pnpm, '#!/bin/sh\nexit 0\n');
  const missing = spawn('/bin/sh', ['scripts/docker-entrypoint.sh'], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TIMEY_APP_DIR: root,
      FACTORY_ENABLED: '1',
      FACTORY_LOCK_PATH: join(root, 'missing', 'lock'),
    },
  });
  const missingOutput = [];
  missing.stderr.on('data', (chunk) => missingOutput.push(chunk.toString()));
  assert.notEqual(await new Promise((done) => missing.on('exit', done)), 0);
  assert.match(missingOutput.join(''), /not mounted/);
});

test('a startup admission hold can be drained without starting another restart', (t) => {
  const { root, git } = gitFixture(t, 'factory-hosted-startup-pause-');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const service = new FactoryUI(root);
  service.deploymentDraining = true;
  const control = serverControl(service);
  t.after(() => {
    control.close();
    service.close();
  });
  const status = control.pauseForDeployment();
  assert.equal(status.phase, 'paused');
  assert.equal(status.restartPhase, 'deployment');
});

test('a local restart still refuses a deployment drain', (t) => {
  const { root, git } = gitFixture(t, 'factory-hosted-restart-drain-');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const service = new FactoryUI(root);
  const control = serverControl(service, async () => {});
  t.after(() => {
    control.close();
    service.close();
  });
  control.request();
  assert.throws(() => control.pauseForDeployment(), /Another server restart is already in progress/);
});

test('a refused admission pause is cleared and drained once', async () => {
  const commands = [];
  const result = await drainRunningTask(async (command) => {
    commands.push(command);
    if (commands.length === 1) return 'blocked Factory did not stop admission.\nCannot perform start session: EOF';
    if (command.includes('--cancel')) return 'resumed\nCannot perform start session: EOF';
    return 'drained task-1\nCannot perform start session: EOF';
  }, 'task-1');
  assert.equal(result.ok, true);
  assert.equal(commands.filter((command) => command.includes('--cancel')).length, 1);
});

test('a failed drain does not promote the image or leave admission paused', async () => {
  const calls = [];
  const result = await replaceTask({
    acquireLock: async () => ({ release: async () => calls.push('release') }),
    taskIdentity: async () => ({ taskArn: 'task-1', lastStatus: 'RUNNING', factoryEnabled: true }),
    environmentDigest: async () => 'sha256:old',
    pushRevision: async () => calls.push('push'),
    drain: async () => ({ ok: false, message: 'Factory still has work in progress.' }),
    cancelDrain: async () => calls.push('resume'),
    promote: async () => calls.push('promote'),
    deploy: async () => calls.push('deploy'),
    verify: async () => {},
    restore: async () => calls.push('restore'),
    verifyRestored: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.promoted, false);
  assert.deepEqual(calls, ['push', 'resume', 'release']);
});

test('a running web-only task can be replaced without draining Factory', async () => {
  const calls = [];
  const result = await replaceTask({
    acquireLock: async () => ({ release: async () => calls.push('release') }),
    taskIdentity: async () => ({ taskArn: 'task-1', lastStatus: 'RUNNING', factoryEnabled: false }),
    environmentDigest: async () => 'sha256:old',
    pushRevision: async () => calls.push('push'),
    drain: async () => assert.fail('A web-only task has no Factory to drain.'),
    promote: async () => calls.push('promote'),
    deploy: async () => calls.push('deploy'),
    verify: async () => calls.push('verify'),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['push', 'promote', 'deploy', 'verify', 'release']);
});

test('deploys an active service when no task is available to drain', async () => {
  const calls = [];
  const result = await replaceTask({
    acquireLock: async () => ({ release: async () => calls.push('release') }),
    desiredCount: async () => 1,
    taskIdentity: async () => ({ taskArn: null, factoryEnabled: false }),
    environmentDigest: async () => 'sha256:old',
    pushRevision: async () => {},
    drain: async () => assert.fail('There is no task to drain.'),
    promote: async () => calls.push('promote'),
    deploy: async () => calls.push('deploy'),
    verify: async () => calls.push('verify'),
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.previousDigest, 'sha256:old');
  assert.deepEqual(calls, ['promote', 'deploy', 'verify', 'release']);
});

test('refuses to deploy a parked service without a running task', async () => {
  let released = false;
  const result = await replaceTask({
    acquireLock: async () => ({
      release: async () => {
        released = true;
      },
    }),
    desiredCount: async () => 0,
    taskIdentity: async () => ({ taskArn: null, factoryEnabled: false }),
    promote: async () => assert.fail('A parked service must keep its image tag.'),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /desired count of 1/);
  assert.equal(released, true);
});

test('refuses to promote an image when a task appears during no-task recovery', async () => {
  const identities = [
    { taskArn: null, factoryEnabled: false },
    { taskArn: 'task-1', lastStatus: 'RUNNING', factoryEnabled: true },
  ];
  const result = await replaceTask({
    acquireLock: async () => ({ release: async () => {} }),
    desiredCount: async () => 1,
    taskIdentity: async () => identities.shift(),
    environmentDigest: async () => 'sha256:old',
    pushRevision: async () => {},
    promote: async () => assert.fail('The newly running task has not drained.'),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /task changed before image promotion/);
});

test('waits for a starting task before attempting a deployment drain', async () => {
  const result = await replaceTask({
    acquireLock: async () => ({ release: async () => {} }),
    taskIdentity: async () => ({ taskArn: 'task-1', lastStatus: 'PENDING', factoryEnabled: true }),
    environmentDigest: async () => 'sha256:old',
    pushRevision: async () => {},
    drain: async () => assert.fail('A pending task cannot be drained through ECS Exec.'),
    promote: async () => assert.fail('A task that is starting must be protected.'),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /task is PENDING/);
});

test('scale-down refuses while work is still running', async () => {
  const calls = [];
  const result = await scaleService({
    desired: 0,
    acquireLock: async () => ({ release: async () => calls.push('release') }),
    taskIdentity: async () => ({ taskArn: 'task-1', factoryEnabled: true }),
    drain: async () => ({ ok: false, message: 'Factory still has work in progress.' }),
    cancelDrain: async () => calls.push('resume'),
    setDesired: async () => calls.push('scale'),
  });
  assert.equal(result.scaled, false);
  assert.deepEqual(calls, ['resume', 'release']);
});

test('drain cancels admission when work outlasts the wait', async () => {
  const calls = [];
  let polls = 0;
  const clock = [0, 0, 20];
  const result = await drainFactory({
    origin: 'http://127.0.0.1:4317',
    timeoutMs: 10,
    sleep: async () => {},
    now: () => clock[Math.min(polls, clock.length - 1)],
    fetchImpl: async (url, options = {}) => {
      calls.push(url + ' ' + (options.method || 'GET'));
      if (url.endsWith('/')) return { ok: true, headers: { getSetCookie: () => ['timey_factory_4317=abc; HttpOnly'] } };
      if (url.endsWith('/api/server-status')) {
        polls += 1;
        return {
          ok: true,
          json: async () => ({
            restartPhase: 'deployment',
            actions: 1,
            operations: 0,
            chats: 0,
            approvals: 0,
            locks: [],
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(
    calls.some((call) => call.includes('/api/deployment-cancel')),
    true
  );
  assert.equal(
    calls.some((call) => call.includes('drained')),
    false
  );
});

function fargateRestart(t, scenario, ...args) {
  const root = mkdtempSync(join(tmpdir(), 'factory-restart-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'session-manager-plugin'), '#!/bin/sh\necho 1.2\n', { mode: 0o755 });
  writeFileSync(
    join(root, 'aws'),
    `#!/bin/sh
echo "$*" >> "$LOG"
task=old
deployment=original
desired=1
if [ -f "$LOG.updated" ]; then
  task=new
  [ "$SCENARIO" = rollback ] || deployment=replacement
fi
[ "$SCENARIO" != parked ] || desired=0
case "$1 $2" in
  "ecs describe-services")
    echo '{"services":[{"status":"ACTIVE","desiredCount":'$desired',"runningCount":1,"pendingCount":0,"taskDefinition":"td","deployments":[{"id":"'$deployment'","status":"PRIMARY","rolloutState":"COMPLETED"}]}]}' ;;
  "ecs list-tasks") echo "$task" ;;
  "ecs describe-tasks") echo '{"tasks":[{"taskArn":"'$task'","lastStatus":"RUNNING","taskDefinitionArn":"td"}]}' ;;
  "ecs describe-task-definition") echo '{"taskDefinition":{"containerDefinitions":[{"environment":[{"name":"FACTORY_ENABLED","value":"1"}]}]}}' ;;
  "ecs execute-command")
    if [ "$SCENARIO" = busy ]; then echo "work still running"; else echo "drained $task"; fi ;;
  "ecs update-service")
    : > "$LOG.updated"
    echo '{"service":{"deployments":[{"id":"replacement","status":"PRIMARY"}]}}' ;;
  "ecs wait"|"dynamodb put-item"|"dynamodb delete-item") echo '{}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 }
  );
  const log = join(root, 'calls');
  const result = spawnSync(process.execPath, ['scripts/factory-rollout.mjs', 'restart', ...args], {
    env: { PATH: root, LOG: log, SCENARIO: scenario },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(log, 'utf8') };
}

test('Fargate dry run inspects staging without locking, draining or replacing it', (t) => {
  const result = fargateRestart(t, 'ready', '--dry-run');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /timey-staging-service/);
  assert.doesNotMatch(result.calls, /dynamodb|execute-command|update-service/);
});

test('Fargate restart replaces the drained task without scaling or changing the image', (t) => {
  const result = fargateRestart(t, 'ready');
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.calls,
    /dynamodb put-item.*factory-drain\.mjs.*ecs update-service.*--force-new-deployment.*ecs wait services-stable.*dynamodb delete-item/s
  );
  assert.doesNotMatch(result.calls, /--desired-count|--task-definition-arn|ecr |--cancel/);
});

test('Fargate restart leaves parked services stopped and cancels an unsuccessful drain', (t) => {
  const parked = fargateRestart(t, 'parked');
  assert.notEqual(parked.status, 0);
  assert.doesNotMatch(parked.calls, /execute-command|update-service/);
  const busy = fargateRestart(t, 'busy');
  assert.notEqual(busy.status, 0);
  assert.match(busy.calls, /--cancel.*dynamodb delete-item/s);
  assert.doesNotMatch(busy.calls, /update-service/);
});

test('Fargate restart reports a stable but rolled-back deployment as a failure', (t) => {
  const result = fargateRestart(t, 'rollback');
  assert.notEqual(result.status, 0);
  assert.match(result.calls, /ecs update-service.*dynamodb delete-item/s);
});

test('hosted project key profiles retain rollouts across task replacements without sharing identities', async (t) => {
  const { codexProfileHome } = await import('./factory-ui/codex-profile-home.mjs');
  const root = mkdtempSync(join(tmpdir(), 'factory-hosted-profiles-'));
  const previous = new Map(['HOME', 'CODEX_HOME', 'FACTORY_HOSTED'].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const mount = join(root, 'volume', 'codex-home');
  const profile = {
    method: 'apiKey',
    machine: 'remote',
    operatorId: 'operator',
    projectId: 'project',
    runnerId: 'runner',
    credentialRef: 'a'.repeat(64),
  };
  const boot = (task) => {
    const env = factoryEnvironment({ CODEX_HOME: mount, FACTORY_HOME: join(root, task) });
    for (const key of previous.keys()) process.env[key] = env[key];
    return codexProfileHome(root, profile);
  };
  const first = boot('first');
  writeFileSync(join(first, 'rollout.jsonl'), 'saved turn');
  const replacement = boot('replacement');
  assert.equal(readFileSync(join(replacement, 'rollout.jsonl'), 'utf8'), 'saved turn');
  assert.ok(replacement.startsWith(mount + '/'));
  for (const key of ['operatorId', 'projectId', 'runnerId', 'credentialRef'])
    assert.notEqual(codexProfileHome(root, { ...profile, [key]: 'b'.repeat(64) }), replacement);
  for (const change of [{ machine: 'local' }, { method: 'chatgpt' }])
    assert.ok(codexProfileHome(root, { ...profile, ...change }).startsWith(process.env.HOME + '/'));
});
