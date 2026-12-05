import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { portReleased, waitFor } from './factory-deploy-transport.mjs';
import { copyFactoryInstallation } from './factory-installation-fixture.mjs';
import { git } from './factory-ui/common.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';

const branch = 'number_2';
const repository = 'fixture/disposable';
const launcher = `
import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createFactoryServer } from './factory-ui/http.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { handoffRestart, waitForPrevious } from './factory-ui/restart-process.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const option = (flag) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : '';
await waitForPrevious(Number(option('--after-pid')));
const service = new FactoryUI(option('--project'));
const address = () => 'http://127.0.0.1:' + server.address().port;
const server = createFactoryServer(service, {
  restart: () => handoffRestart(service, server),
  fixer: { manual: true },
  async bossSpeech(message) {
    const health = await fetch(address() + '/api/health');
    const runtime = await readRuntime(address());
    const audio = process.env.FACTORY_RESTART_PROOF_AUDIO;
    if (audio) {
      const file = process.send ? '01-shutdown.caf' : '02-healthy.caf';
      await promisify(execFile)('/usr/bin/say', ['-o', join(audio, file), message], { timeout: 20000 });
    }
    appendFileSync(process.env.FACTORY_RESTART_PROOF_SPEECH, JSON.stringify({
      message, health: health.status, instance: health.headers.get('x-factory-instance'), pid: runtime.pid,
      revision: runtime.revision,
    }) + '\\n');
  },
});
let busy = false;
server.on('error', (error) => {
  process.send?.({ error: error.message });
  process.exitCode = 1;
});
server.listen(Number(option('--port')), '127.0.0.1', () => {
  if (process.send) service.bossBusy = () => busy;
  process.send?.({ url: address(), instance: server.instanceId });
});
process.on('message', async (input) => {
  if (input.merge) service.autoRestart.enqueue(input.merge);
  else if (input.state) await setQueueState(input.state);
  else busy = input.busy;
  process.send({ acknowledged: true });
});
async function setQueueState({ target, issue, run }) {
  const stores = await ensureProjectStores(service, { display: true });
  const queue = bossRunQueue(stores.coordination);
  if (target) {
    const boss = new BossDelivery(stores.coordination, target.repository, target.branch);
    await boss.update((value) => Object.assign(value, target));
  }
  if (issue) {
    const { id, branch, revision } = issue;
    const report = '---\\nid: ' + id + '\\ntitle: ' + id + '\\nstate: backlog\\ncreated: 2026-11-22T12:00:00Z\\n---\\n\\n## Original request\\n\\nRestart queue fixture.\\n';
    const flow = { issueId: id, target: { remote: 'origin', branch }, destination: { branch }, blocks: [] };
    if (revision) flow.merged = { branch, revision, pr: 1 };
    const key = 'flows/' + id;
    const previous = await stores.coordination.get(key);
    if (previous) {
      await stores.coordination.commit('test-deliver-' + id, [{ key, revision: previous.revision }], [{ key, value: flow }]);
    } else await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
  }
  if (run?.issueId) await queue.request({ issueId: run.issueId });
  if (run?.cancel) await queue.cancel(run.cancel);
}
process.once('SIGTERM', () => {
  service.close();
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
`;

function updateFile(repository, name, content, message) {
  writeFileSync(join(repository, name), content);
  git(repository, 'add', '--force', name);
  git(repository, 'commit', '-m', message);
  return git(repository, 'rev-parse', 'HEAD');
}

function initializeGit(directory) {
  git(directory, 'init', '-b', branch);
  git(directory, 'config', 'user.name', 'Auto-restart fixture');
  git(directory, 'config', 'user.email', 'auto-restart@example.invalid');
}

function prepareCheckouts(root) {
  const upstream = join(root, 'upstream');
  const checkout = join(root, 'installed');
  const project = join(root, 'project');
  mkdirSync(upstream);
  mkdirSync(project);
  initializeGit(upstream);
  initializeGit(project);
  git(project, 'commit', '--allow-empty', '-m', 'Disposable Factory project');
  copyFactoryInstallation(upstream);
  writeFileSync(join(upstream, '.gitignore'), '.issues/\nnode_modules\ncollision.txt\n');
  writeFileSync(join(upstream, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(upstream, 'scripts/factory-ui.mjs'), launcher);
  writeFileSync(join(upstream, 'tracked.txt'), 'original\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-m', 'Initial Factory');
  const initial = git(upstream, 'rev-parse', 'HEAD');
  git(root, 'clone', '--no-local', upstream, checkout);
  git(checkout, 'config', 'user.name', 'Auto-restart fixture');
  git(checkout, 'config', 'user.email', 'auto-restart@example.invalid');
  git(checkout, 'remote', 'set-url', 'origin', 'https://github.com/' + repository);
  symlinkSync(resolve('node_modules'), join(checkout, 'node_modules'), 'dir');

  git(upstream, 'switch', '-c', 'batch');
  updateFile(upstream, 'tracked.txt', 'delivered\n', 'Update Factory checkout');
  updateFile(upstream, 'collision.txt', 'delivered collision\n', 'Add collision fixture');
  git(upstream, 'switch', branch);
  git(upstream, 'merge', '--no-ff', 'batch', '-m', 'Merge Boss batch');
  const revision = git(upstream, 'rev-parse', 'HEAD');
  return { upstream, checkout, project, initial, revision };
}

function fixtureTransport(root, upstream) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
export PATH="$FACTORY_RESTART_PROOF_PATH"
if [ "$1" = fetch ]; then
  [ "$#" = 6 ] && [ "$5" = origin ] || exit 2
  exec git fetch --no-tags --no-recurse-submodules -- "$FACTORY_RESTART_PROOF_REMOTE" "$6"
fi
exec git "$@"
`,
    { mode: 0o700 }
  );
  return {
    PATH: bin + ':' + process.env.PATH,
    FACTORY_RESTART_PROOF_REMOTE: upstream,
    FACTORY_RESTART_PROOF_PATH: process.env.PATH,
  };
}

async function startFixture(t) {
  const evidence = resolve('.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const root = mkdtempSync(join(evidence, 'boss-auto-restart-'));
  const checkouts = prepareCheckouts(root);
  const { checkout, project, upstream } = checkouts;
  const speechFile = join(root, 'speech.jsonl');
  const audio = process.env.FACTORY_RESTART_PROOF_AUDIO;
  const child = fork(join(checkout, 'scripts/factory-ui.mjs'), ['--project', project, '--port', '0'], {
    cwd: checkout,
    execArgv: [],
    env: {
      ...process.env,
      ...fixtureTransport(root, upstream),
      FACTORY_RESTART_PROOF_SPEECH: speechFile,
      ...(audio && { FACTORY_RESTART_PROOF_AUDIO: resolve(audio) }),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let startupErrors = '';
  child.stderr.on('data', (chunk) => (startupErrors += chunk));
  let url;
  t.after(async () => {
    try {
      if (url) {
        try {
          const owner = await readRuntime(url);
          if (owner.project === project) process.kill(owner.pid, 'SIGTERM');
        } catch {}
        await waitFor(() => portReleased(Number(new URL(url).port)), 'fixture listener shutdown');
      }
    } finally {
      if (child.exitCode === null) child.kill('SIGTERM');
      rmSync(root, { recursive: true, force: true });
    }
  });
  const [started] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(() => assert.fail(startupErrors || 'Factory fixture exited during startup.')),
  ]);
  assert.ok(started.url, started.error || startupErrors);
  url = started.url;

  const send = async (input) => {
    const reply = once(child, 'message');
    child.send(input);
    const [message] = await reply;
    assert.deepEqual(message, { acknowledged: true });
  };
  return {
    ...checkouts,
    child,
    url,
    send,
    instance: started.instance,
    speech: () =>
      existsSync(speechFile)
        ? readFileSync(speechFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
  };
}

async function post(fixture, path, body) {
  const { url } = fixture;
  const { sessionCookie } = await readRuntime(url);
  const response = await fetch(url + path, {
    method: 'POST',
    headers: {
      cookie: sessionCookie,
      origin: url,
      'content-type': 'application/json',
      'x-factory-action': 'manual',
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.ok(response.ok, result.error);
  return result;
}

async function liveStatus(fixture, phase, reason) {
  await waitFor(async () => {
    const { pid, revision, server } = await readRuntime(fixture.url);
    if ((server.autoRestart?.phase ?? null) !== phase) return false;
    if (reason && !reason.test(server.autoRestart.reason)) return false;
    assert.equal(pid, fixture.child.pid);
    assert.equal(revision, fixture.initial);
    assert.deepEqual(fixture.speech(), []);
    return true;
  }, phase || 'no pending restart');
  return (await readRuntime(fixture.url)).server.autoRestart;
}

test('Restart server clears the full Auto-restart queue at the same revision and preserves local edits', async (t) => {
  const f = await startFixture(t);
  const request = { id: 'blocked-batch', repository, remote: 'origin', branch, revision: f.revision };
  const tracked = join(f.checkout, 'tracked.txt');
  writeFileSync(tracked, 'preserve tracked changes\n');
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  await f.send({ merge: request });
  await liveStatus(f, 'blocked', /local changes/);
  await f.send({ merge: { ...request, id: 'queued-batch' } });

  await post(f, '/api/server-restart', {});
  let replacement;
  await waitFor(async () => {
    try {
      replacement = await readRuntime(f.url, () => {}, false, { timeoutMs: 500 });
      return replacement.pid !== f.child.pid;
    } catch {
      return false;
    }
  }, 'a healthy replacement Factory process');
  assert.equal(replacement.revision, f.initial);
  assert.equal(replacement.server.autoRestart, null);
  assert.equal(readFileSync(tracked, 'utf8'), 'preserve tracked changes\n');
  const directory = join(f.project, '.issues/factory-ui');
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'boss-auto-restart.json'), 'utf8')), []);
  assert.equal(JSON.parse(readFileSync(join(directory, 'auto-restart-settings.json'), 'utf8')).autoRestart, true);
  assert.deepEqual(f.speech(), []);
});

test('Boss restarts once at the last delivered batch after every queue clears for that target', async (t) => {
  const f = await startFixture(t);
  const revision = updateFile(f.upstream, 'tracked.txt', 'last batch\n', 'Deliver the second batch');
  const request = { id: 'first-batch', repository, remote: 'origin', branch, revision: f.revision };
  const first = { included: { first: {} }, delivery: { revision: f.revision } };
  const second = { included: { second: {} } };
  const target = { repository, branch, managed: true, batches: [first, second] };
  const issue = { id: 'outstanding', branch };
  const unrelated = { id: 'another-target', branch: 'another-target' };
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  await f.send({ busy: true });
  await f.send({ state: { target } });
  await f.send({ state: { issue: unrelated, run: { issueId: unrelated.id } } });
  await f.send({ merge: { ...request, id: 'unrelated-batch', branch: unrelated.branch } });
  await f.send({ merge: request });
  await f.send({ busy: false });
  await liveStatus(f, 'pending', /remaining Boss batches/);

  second.delivery = { revision };
  target.queue = [{ issue: issue.id, state: 'paused', attempt: 'outstanding-merge' }];
  await f.send({ state: { target } });
  await liveStatus(f, 'pending', /merge queue/);

  target.queue = [];
  await f.send({ state: { target, issue, run: { issueId: issue.id } } });
  await liveStatus(f, 'pending', /outstanding issues and Run requests/);
  await f.send({ state: { run: { cancel: issue.id } } });
  await delay(2400);
  await liveStatus(f, 'pending', /outstanding issues and Run requests/);

  await f.send({ state: { issue: { ...issue, revision }, run: { issueId: issue.id } } });
  await delay(2400);
  await liveStatus(f, 'pending', /outstanding issues and Run requests/);
  await f.send({ state: { run: { cancel: issue.id } } });

  await waitFor(async () => {
    try {
      const { pid, server } = await readRuntime(f.url, () => {}, false, { timeoutMs: 500 });
      return pid !== f.child.pid && server.autoRestart?.branch === unrelated.branch && f.speech().length === 2;
    } catch {
      return false;
    }
  }, 'a healthy replacement at the final batch revision');
  assert.equal((await readRuntime(f.url)).revision, revision);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), revision);
});

test('Boss waits for idle, preserves blocked checkouts, and speaks across a healthy Factory replacement', async (t) => {
  const f = await startFixture(t);
  const request = { id: 'merged-batch', repository, remote: 'origin', branch, revision: f.revision };
  const tracked = join(f.checkout, 'tracked.txt');
  await f.send({ merge: request });
  await delay(400);
  await liveStatus(f, null);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.initial);

  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  await f.send({ busy: true });
  await f.send({ merge: request });
  await f.send({ merge: { ...request, id: 'queued-batch' } });
  await liveStatus(f, 'pending');
  await delay(400);
  const pending = await liveStatus(f, 'pending');
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.initial);

  writeFileSync(tracked, 'preserve tracked changes\n');
  await f.send({ busy: false });
  const dirty = await liveStatus(f, 'blocked', /local changes/);
  assert.equal(readFileSync(tracked, 'utf8'), 'preserve tracked changes\n');
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.initial);

  const local = updateFile(f.checkout, 'tracked.txt', 'preserve local commit\n', 'Local divergent commit');
  git(f.checkout, 'branch', 'kept-local-change', local);
  await post(f, '/api/server-auto-restart-retry', {});
  const divergent = await liveStatus(f, 'blocked', /diverged/);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), local);
  assert.equal(readFileSync(tracked, 'utf8'), 'preserve local commit\n');

  git(f.checkout, 'switch', '--detach', f.initial);
  git(f.checkout, 'branch', '--force', branch, f.initial);
  git(f.checkout, 'switch', branch);
  const collision = join(f.checkout, 'collision.txt');
  writeFileSync(collision, 'preserve ignored local file\n');
  await post(f, '/api/server-auto-restart-retry', {});
  const conflict = await liveStatus(f, 'blocked', /would be overwritten.*collision\.txt/);
  assert.equal(readFileSync(collision, 'utf8'), 'preserve ignored local file\n');
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.initial);
  renameSync(collision, join(f.project, 'preserved-collision.txt'));

  await post(f, '/api/server-auto-restart-retry', {});
  await waitFor(async () => {
    try {
      const current = await readRuntime(f.url, () => {}, false, { timeoutMs: 500 });
      return current.pid !== f.child.pid && current.server.autoRestart === null && f.speech().length === 2;
    } catch {
      return false;
    }
  }, 'a healthy replacement after manual retry');
  const replacement = await readRuntime(f.url);
  assert.equal(replacement.revision, f.revision);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.revision);
  assert.equal(readFileSync(tracked, 'utf8'), 'delivered\n');
  assert.equal(git(f.checkout, 'rev-parse', 'kept-local-change'), local);
  const [before, after] = f.speech();
  assert.equal(f.speech().length, 2);
  assert.match(before.message, /Factory is restarting now/);
  assert.deepEqual(
    [before.pid, before.health, before.instance, before.revision],
    [f.child.pid, 204, f.instance, f.initial]
  );
  assert.match(after.message, /Factory is back online and healthy/);
  assert.deepEqual([after.pid, after.health, after.revision], [replacement.pid, 204, f.revision]);
  assert.notEqual(after.instance, before.instance);
  t.diagnostic(
    JSON.stringify({
      disabled: { pid: f.child.pid, revision: f.initial },
      pending,
      dirty,
      divergent,
      conflict,
      speech: [before, after],
    })
  );
});
