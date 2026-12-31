import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { portReleased, waitFor } from './factory-deploy-transport.mjs';
import { copyFactoryInstallation } from './factory-installation-fixture.mjs';
import { git } from './factory-ui/common.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';

const branch = 'number_2';
const repository = 'fixture/disposable';
const launcher = String.raw`
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createFactoryServer } from './factory-ui/http.mjs';
import { readProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { handoffRestart, waitForPrevious } from './factory-ui/restart-process.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { makeBlock, newFlow } from './factory-ui/flow-store.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const option = (flag) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : '';
await waitForPrevious(Number(option('--after-pid')));
const service = new FactoryUI(option('--project'));
const logs = process.env.FACTORY_RESTART_PROOF_SPEECH;
const note = (event) => appendFileSync(logs + '.blocks', JSON.stringify({ ...event, pid: process.pid }) + '\n');
const waitForFile = async (label) => {
  while (!existsSync(logs + '.' + label)) await delay(50);
};
const flows = createIssueFlows(service, {
  observer: { observe: async () => ({}) },
  executor: {
    async run({ issue, block, signal, continuing, onRestartableTurn }) {
      if (issue.id === 'fast-route') {
        note({ issue: issue.id, continuing });
        if (!continuing) {
          onRestartableTurn(true);
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          throw Object.assign(Error('Stopped'), { terminalStatus: 'interrupted' });
        }
        return { summary: 'Continued Work.' };
      }
      note({ issue: issue.id, block: block.id });
      if (issue.id === 'active-route' && block.id === 'first') await waitForFile('finish-active');
      return { summary: 'Fixture block completed.' };
    },
    close() {},
  },
});
const admitAttempt = flows.admitAttempt.bind(flows);
flows.admitAttempt = async (...input) => {
  if (process.send && input[0].id === 'reserved-run') {
    note({ waitingReservation: true });
    await waitForFile('release-reservation');
  }
  try {
    return await admitAttempt(...input);
  } catch (error) {
    if (error.code === 'FACTORY_ADMISSION_PAUSED') note({ denied: input[0].id });
    throw error;
  }
};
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
    }) + '\n');
  },
});
server.on('error', (error) => {
  process.send?.({ error: error.message });
  process.exitCode = 1;
});
if (!process.send) appendFileSync(logs + '.connections', JSON.stringify(readProjectGitSettings(service.root)) + '\n');
const replay = logs + '.replay';
if (!process.send && existsSync(replay)) service.autoRestart.enqueue(JSON.parse(readFileSync(replay, 'utf8')));
server.listen(Number(option('--port')), '127.0.0.1', () => {
  process.send?.({ url: address(), instance: server.instanceId });
});
process.on('message', async (input) => {
  if (input.required) input.required.forEach(service.autoRestart.requireDelivery);
  else if (input.merge) service.autoRestart.enqueue(input.merge);
  else if (input.route) await seedRoute(input.route);
  else if (input.limit) await (await runQueue()).configure(input.limit);
  process.send({ acknowledged: true });
});
async function runQueue() {
  const stores = await ensureProjectStores(service, { display: true });
  return bossRunQueue(stores.coordination);
}
async function seedRoute(id) {
  const stores = await ensureProjectStores(service, { display: true });
  const report = '---\nid: ' + id + '\ntitle: ' + id + '\nstate: backlog\ncreated: 2026-11-22T12:00:00Z\n---\n\n## Original request\n\nRestart queue fixture.\n';
  const issue = { id, title: id, content: report, request_type: 'feature' };
  const flow = newFlow(issue, { remote: 'origin', branch: 'number_2' });
  const request = requestBlock(flow);
  request.data.fields = { type: 'feature', goal: 'Exercise restart admission' };
  const first = { ...makeBlock(id === 'fast-route' ? 'work' : id === 'approval-route' ? 'delete-worktree' : 'understand', [request.id]), id: 'first' };
  const blocks = id === 'active-route'
    ? [first, { ...makeBlock('understand', [first.id]), id: 'second' }]
    : [first];
  flow.blocks = [request, ...blocks];
  await stores.importIssue({ id, report, flow, storeId: 'files', operationId: 'import-' + id });
  await stores.refresh();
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
  const integration = git(upstream, 'rev-parse', 'batch');
  return { upstream, checkout, project, initial, revision, integration };
}

async function startFixture(t) {
  const evidence = resolve('.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const root = mkdtempSync(join(evidence, 'boss-auto-restart-'));
  const checkouts = prepareCheckouts(root);
  const { checkout, project } = checkouts;
  const speechFile = join(root, 'speech.jsonl');
  const audio = process.env.FACTORY_RESTART_PROOF_AUDIO;
  const child = fork(join(checkout, 'scripts/factory-ui.mjs'), ['--project', project, '--port', '0'], {
    cwd: checkout,
    execArgv: [],
    env: {
      ...process.env,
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
    speech: () => records(speechFile),
    connections: () => records(speechFile + '.connections'),
    blocks: () => records(speechFile + '.blocks'),
    release: (name) => writeFileSync(speechFile + '.' + name, ''),
    replayOnBoot: (request) => writeFileSync(speechFile + '.replay', JSON.stringify(request)),
    requests() {
      const path = join(project, '.issues/factory-ui/boss-auto-restart.json');
      return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
    },
  };
}

function records(path) {
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
}

async function post(fixture, path, body) {
  const { url } = fixture;
  const { sessionCookie } = await readRuntime(url);
  if (path === '/api/flow-action') {
    const response = await fetch(url + '/api/flow?issue=' + body.issueId, { headers: { cookie: sessionCookie } });
    body.revision = (await response.json()).flow.revision;
  }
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

async function playback(f, issueId) {
  const { sessionCookie } = await readRuntime(f.url);
  const response = await fetch(f.url + '/api/flow?issue=' + issueId, { headers: { cookie: sessionCookie } });
  assert.equal(response.status, 200);
  return (await response.json()).autoplay;
}

async function replacement(f, expected, phase = 'idle') {
  let runtime;
  await waitFor(async () => {
    try {
      runtime = await readRuntime(f.url, () => {}, false, { timeoutMs: 500 });
      return runtime.pid !== f.child.pid && runtime.server.phase === phase;
    } catch {
      return false;
    }
  }, 'a healthy replacement Factory process');
  assert.equal(runtime.revision, expected);
  const health = await fetch(f.url + '/api/health');
  assert.equal(health.status, 204);
  assert.notEqual(health.headers.get('x-factory-instance'), f.instance);
  return runtime;
}

function request(f, source) {
  return { id: source + '-merge', source, trigger: source + '-fixture', repository, branch, revision: f.revision };
}

function pull(f, source = branch) {
  git(f.checkout, 'fetch', f.upstream, source);
  git(f.checkout, 'merge', '--ff-only', 'FETCH_HEAD');
}

function useLocalUpstream(f) {
  git(f.checkout, 'remote', 'set-url', 'origin', f.upstream);
}

async function startRoutes(f) {
  await f.send({ limit: 2 });
  for (const id of ['active-route', 'reserved-run', 'queued-run']) {
    await f.send({ route: id });
    await post(f, '/api/flow-action', { issueId: id, action: 'play' });
  }
  await waitFor(() => f.blocks().some(({ waitingReservation }) => waitingReservation), 'Run reservation');
  assert.ok(f.blocks().some(({ issue, block }) => issue === 'active-route' && block === 'first'));
}

async function drainRoutes(f) {
  f.release('release-reservation');
  await waitFor(() => f.blocks().some(({ denied }) => denied === 'reserved-run'), 'reservation admission denied');
  assert.equal((await readRuntime(f.url)).pid, f.child.pid);
  assert.deepEqual(
    f
      .blocks()
      .filter(({ issue }) => issue)
      .map(({ issue, block }) => [issue, block]),
    [['active-route', 'first']]
  );
  f.release('finish-active');
}

async function assertResumed(f, runtime) {
  await waitFor(() => f.blocks().filter(({ issue }) => issue).length >= 4, 'saved routes to resume', 18_000);
  const started = f.blocks().filter(({ issue }) => issue);
  assert.deepEqual(
    started
      .slice(1)
      .map(({ issue, block }) => [issue, block])
      .sort(),
    [
      ['active-route', 'second'],
      ['queued-run', 'first'],
      ['reserved-run', 'first'],
    ]
  );
  assert.ok(started.slice(1).every(({ pid }) => pid === runtime.pid));
  return started;
}

test('Fast restart continues an interrupted Work block once on the replacement listener', async (t) => {
  const f = await startFixture(t);
  await f.send({ route: 'fast-route' });
  await post(f, '/api/flow-action', { issueId: 'fast-route', action: 'play' });
  await waitFor(() => f.blocks().length, 'first Work turn');
  await post(f, '/api/server-restart', { pull: false, fast: true });
  const runtime = await replacement(f, f.initial);
  await waitFor(() => f.blocks().length >= 2, 'continued Work turn');
  assert.deepEqual(f.blocks(), [
    { issue: 'fast-route', continuing: false, pid: f.child.pid },
    { issue: 'fast-route', continuing: true, pid: runtime.pid },
  ]);
});

test('user restart pauses immediately, drains active work and resumes queued work at the same revision', async (t) => {
  const f = await startFixture(t);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  const merge = request(f, 'batch');
  const delivery = { pr: 42, issues: [{ id: 'batch-issue', title: 'Boss batch' }] };
  await f.send({ merge: { ...merge, delivery } });
  assert.deepEqual((await readRuntime(f.url)).server.autoRestart.deliveries, [
    { ...delivery, repository, branch, trigger: merge.trigger },
  ]);
  await startRoutes(f);
  assert.equal((await post(f, '/api/server-restart', { pull: false })).phase, 'draining');
  await drainRoutes(f);
  const runtime = await replacement(f, f.initial);
  const started = await assertResumed(f, runtime);
  assert.deepEqual(
    f.requests().map(({ source, phase }) => [source, phase]),
    [
      ['batch', 'pending'],
      ['user', 'completed'],
    ]
  );
  t.diagnostic(JSON.stringify({ revision: runtime.revision, started }));
});

test('batch restart waits for its own merge and pull, then drains and resumes saved work once', async (t) => {
  const f = await startFixture(t);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  pull(f, 'batch');
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.integration);
  const merge = request(f, 'batch');
  const directory = join(f.project, '.issues/factory-ui/flow-evidence', merge.id);
  const issue = { id: 'contribution', title: 'Contributed issue' };
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'result.json'),
    JSON.stringify({ revision: merge.revision, pr: 43, bossContributions: [issue] })
  );
  await f.send({ merge });
  const { server } = await readRuntime(f.url);
  assert.equal(server.phase, 'idle');
  assert.deepEqual(server.autoRestart.deliveries, [
    { repository, branch, trigger: merge.trigger, pr: 43, issues: [issue] },
  ]);
  await startRoutes(f);
  assert.equal((await readRuntime(f.url)).server.autoRestart.phase, 'pending');
  await f.send({ merge: request(f, 'batch') });
  assert.equal(f.requests().length, 1);
  pull(f);
  await waitFor(async () => (await readRuntime(f.url)).server.phase === 'draining', 'merge-triggered admission pause');
  await drainRoutes(f);
  const runtime = await replacement(f, f.revision);
  const started = await assertResumed(f, runtime);
  const [saved] = f.requests();
  assert.equal(saved.phase, 'completed');
  assert.equal(saved.trigger, 'batch-fixture');
  assert.equal(saved.replacementRevision, f.revision);
  await waitFor(() => f.speech().length === 2, 'restart announcements');
  assert.deepEqual(
    f.speech().map(({ pid, health, revision }) => [pid, health, revision]),
    [
      [f.child.pid, 204, f.initial],
      [runtime.pid, 204, f.revision],
    ]
  );
  t.diagnostic(JSON.stringify({ started, request: saved, speech: f.speech() }));
});

test('an issue request persists across a replacement and restarts only after the configured branch contains it', async (t) => {
  const f = await startFixture(t);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  const trigger = request(f, 'issue');
  await f.send({ merge: trigger });
  f.replayOnBoot(trigger);
  assert.equal((await readRuntime(f.url)).server.phase, 'idle');
  git(f.checkout, 'switch', '-c', 'different-target');
  pull(f);
  assert.equal((await readRuntime(f.url)).server.phase, 'idle');
  await post(f, '/api/server-restart', {});
  const intermediate = await replacement(f, f.revision);
  assert.equal(intermediate.branch, 'different-target');
  assert.equal(intermediate.server.autoRestart.phase, 'pending');
  git(f.checkout, 'switch', branch);
  pull(f);
  await waitFor(async () => {
    try {
      const current = await readRuntime(f.url, () => {}, false, { timeoutMs: 500 });
      return current.pid !== intermediate.pid && current.server.autoRestart === null;
    } catch {
      return false;
    }
  }, 'the issue-triggered replacement');
  assert.equal((await readRuntime(f.url)).revision, f.revision);
  assert.deepEqual(
    f.requests().map(({ source, phase }) => [source, phase]),
    [
      ['issue', 'completed'],
      ['user', 'completed'],
    ]
  );
  t.diagnostic(JSON.stringify(f.requests()));
});

test('automatic restart drains and restores an explicitly paused Factory', async (t) => {
  const f = await startFixture(t);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true });
  await post(f, '/api/server-play', {});
  const paused = await post(f, '/api/server-pause', {});
  assert.equal(paused.mode, 'paused');
  await f.send({ merge: request(f, 'batch') });
  pull(f);

  const runtime = await replacement(f, f.revision, 'paused');
  assert.equal(runtime.server.mode, 'paused');
  assert.equal(f.requests()[0].phase, 'completed');
});

test('Restart server updates the installed branch when Update is enabled and retains Factory Pause', async (t) => {
  const f = await startFixture(t);
  useLocalUpstream(f);
  for (const id of ['approval-route', 'paused-route', 'active-route']) await f.send({ route: id });
  await post(f, '/api/flow-action', { issueId: 'approval-route', action: 'play' });
  await waitFor(async () => (await playback(f, 'approval-route')).mode === 'waiting', 'saved confirmation');
  await post(f, '/api/flow-action', { issueId: 'paused-route', action: 'pause' });
  await post(f, '/api/flow-action', { issueId: 'active-route', action: 'play' });
  await waitFor(() => f.blocks().some(({ issue }) => issue === 'active-route'), 'active Flow');
  await post(f, '/api/server-pause', {});
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: false, update: true });
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: false });
  assert.equal((await post(f, '/api/server-restart', {})).phase, 'draining');
  f.release('finish-active');

  const runtime = await replacement(f, f.revision, 'paused');
  assert.equal(runtime.server.mode, 'paused');
  const settings = await fetch(f.url + '/api/project-settings', { headers: { cookie: runtime.sessionCookie } });
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).update, true);
  await waitFor(async () => (await playback(f, 'approval-route')).mode === 'waiting', 'restored confirmation');
  assert.equal((await playback(f, 'paused-route')).userPaused, true);
  assert.equal(f.blocks().length, 1);
  assert.equal((await post(f, '/api/server-play', {})).phase, 'idle');
  await waitFor(() => f.blocks().length === 2, 'previously playing Flow to continue');
  assert.deepEqual(f.blocks()[1], { issue: 'active-route', block: 'second', pid: runtime.pid });
});

test('Update restarts with the pending delivery and unpublished local commits', async (t) => {
  const f = await startFixture(t);
  const local = updateFile(f.checkout, 'local.txt', 'private\n', 'Keep local changes');
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true, update: false });
  await f.send({ merge: request(f, 'batch') });
  assert.equal((await readRuntime(f.url)).server.autoRestart.phase, 'pending');
  useLocalUpstream(f);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: true, update: true });
  await waitFor(() => git(f.checkout, 'rev-parse', 'HEAD') !== local, 'local merge before restart');
  const runtime = await replacement(f, git(f.checkout, 'rev-parse', 'HEAD'));
  assert.ok(!runtime.server.autoRestart);
  assert.equal(git(f.checkout, 'merge-base', local, runtime.revision), local);
  assert.equal(git(f.checkout, 'merge-base', f.revision, runtime.revision), f.revision);
  assert.equal(git(f.upstream, 'rev-parse', 'HEAD'), f.revision);
  assert.equal(readFileSync(join(f.checkout, 'local.txt'), 'utf8'), 'private\n');
  assert.equal(readFileSync(join(f.checkout, 'tracked.txt'), 'utf8'), 'delivered\n');
});

test('Update waits for work to finish and restarts only for a newer upstream revision', async (t) => {
  const f = await startFixture(t);
  useLocalUpstream(f);
  git(f.upstream, 'update-ref', 'refs/heads/' + branch, f.initial);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: false, update: true });
  await delay(5500);
  assert.equal((await readRuntime(f.url)).pid, f.child.pid);
  assert.deepEqual(f.requests(), []);
  await startRoutes(f);
  git(f.upstream, 'update-ref', 'refs/heads/' + branch, f.revision);
  f.release('release-reservation');
  assert.equal((await readRuntime(f.url)).server.restartPhase, null);
  f.release('finish-active');

  const runtime = await replacement(f, f.revision);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.revision);
  assert.equal(runtime.server.restartPhase, null);
  assert.deepEqual(
    f.requests().map(({ source, phase }) => [source, phase]),
    [['update', 'completed']]
  );
});

test('required deliveries coalesce with Auto-restart off and drain before pulling into a dirty installation', async (t) => {
  const f = await startFixture(t);
  useLocalUpstream(f);
  await post(f, '/api/project-settings', { action: 'save-auto-restart', autoRestart: false, update: false });
  writeFileSync(join(f.checkout, 'draft'), 'private');
  await startRoutes(f);
  await f.send({ required: [f.integration, f.revision, f.integration] });
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), f.initial);
  await drainRoutes(f);
  const runtime = await replacement(f, f.revision);
  assert.equal(runtime.sourceChanged, false);
  assert.equal(readFileSync(join(f.checkout, 'draft'), 'utf8'), 'private');
  assert.equal(f.requests().length, 1);
  assert.deepEqual(f.requests()[0].requiredRevisions, [f.integration, f.revision]);
  await assertResumed(f, runtime);
});

async function blocked(f) {
  await waitFor(() => f.requests()[0]?.phase === 'blocked', 'actionable restart failure');
  return f.requests()[0];
}

test('failed startup restores previous listener, retains local files and retries a corrected upstream', async (t) => {
  const f = await startFixture(t);
  useLocalUpstream(f);
  const connection = { provider: 'github', repository, remote: 'origin' };
  const legacy = join(f.project, '.issues/issue-delivery-config.json');
  const original = JSON.stringify({ ...connection, target: 'dev' });
  git(f.project, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  writeFileSync(join(f.project, 'folder.md'), '---\nbranch: number_2\n---\n');
  writeFileSync(legacy, original);
  const entry = 'scripts/factory-ui.mjs';
  const live = readFileSync(resolve(entry), 'utf8');
  const failure =
    'import { Server } from "node:http"; Server.prototype.listen = () => { throw Error("fixture boot failure"); };\n';
  const broken = updateFile(f.upstream, entry, failure + live, 'Fail after migration before listening');
  writeFileSync(join(f.checkout, 'draft'), 'private');
  await f.send({ required: [broken] });
  const failed = await blocked(f);
  assert.match(failed.reason, /Restored previous Factory/);
  const restored = await replacement(f, f.initial, 'paused');
  assert.equal(restored.sourceChanged, false);
  assert.match(readFileSync(join(f.project, '.issues/factory-ui/server-restart.log'), 'utf8'), /fixture boot failure/);
  assert.deepEqual(f.connections(), [{ ...connection, target: branch }]);
  assert.equal(readFileSync(legacy + '.retired', 'utf8'), original);
  t.diagnostic(
    `Restored ${restored.revision} read ${repository} on origin targeting ${branch} after ${broken} failed.`
  );
  const fixed = updateFile(f.upstream, entry, live, 'Repair startup');
  await post(f, '/api/server-auto-restart-retry', {});
  await replacement(f, fixed);
  assert.equal(readFileSync(legacy + '.retired', 'utf8'), original);
  assert.deepEqual(JSON.parse(readFileSync(join(f.project, '.issues/git-settings.json'), 'utf8')), connection);
  t.diagnostic(`Retry served ${fixed} with the original backup and migrated connection intact.`);
  assert.equal(readFileSync(join(f.checkout, 'draft'), 'utf8'), 'private');
  assert.equal(f.requests()[0].phase, 'completed');
});

test('approval binds the resolution, push overlaps restart and a rejected push retries on the same listener', async (t) => {
  const f = await startFixture(t);
  useLocalUpstream(f);
  git(f.upstream, 'switch', 'batch');
  const local = updateFile(f.checkout, 'local', 'local', 'Unpublished local work');
  const hook = join(f.upstream, '.git/hooks/pre-receive');
  const marker = join(f.project, 'push-started');
  writeFileSync(
    hook,
    '#!/bin/sh\ntouch "' +
      marker +
      '"\nwhile ! test -f "' +
      marker +
      '.release"; do sleep 0.1; done\necho protected >&2\nexit 1\n',
    { mode: 0o755 }
  );
  await f.send({ required: [f.revision] });
  const { push } = await blocked(f);
  assert.deepEqual(push.commits, [local]);
  assert.equal(git(f.upstream, 'rev-parse', branch), f.revision);
  await assert.rejects(post(f, '/api/server-auto-restart-retry', { approvedRevision: local }), /approve/i);
  await post(f, '/api/server-auto-restart-retry', { approvedRevision: push.revision });
  await waitFor(() => existsSync(marker), 'push to start');
  const running = await replacement(f, push.revision, 'restarting');
  assert.equal(running.server.autoRestart.push.status, 'running');
  writeFileSync(marker + '.release', '');
  const failed = await blocked(f);
  assert.equal(failed.verifiedPid, running.pid);
  assert.match(failed.reason, /protected/);
  writeFileSync(hook, '#!/bin/sh\nexit 0\n');
  await post(f, '/api/server-auto-restart-retry', {});
  const complete = await replacement(f, push.revision);
  assert.equal(complete.pid, running.pid);
  assert.equal(git(f.upstream, 'rev-parse', branch), push.revision);
  assert.equal(f.requests()[0].push.status, 'completed');
});
