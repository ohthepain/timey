import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInvestigationActions, probeInvestigationActions } from './factory-ui/flow-investigation-actions.mjs';
import { githubAppEnvironmentKeys } from './factory-ui/project-env.mjs';

const repository = 'example/factory';
const request = { kind: 'run', runId: 46285675698 };
const blocked = { failure: 'The requested Verify run could not be read.', githubActionsPending: true };
const minute = 60_000;

function outage(retryAt) {
  return Object.assign(Error('GitHub Actions is temporarily unavailable.'), { transient: true, retryAt });
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'timey-investigation-actions-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, '.issues'));
  writeFileSync(
    join(root, '.issues/issue-delivery-config.json'),
    JSON.stringify({ provider: 'github', repository, target: 'main' })
  );
  const controller = new AbortController();
  const service = { root };
  const context = { signal: controller.signal, onProgress() {} };
  let time = Date.parse('2026-12-05T20:00:00Z');
  const startedAt = time;
  const now = () => time;
  const advance = (ms) => {
    time += ms;
  };
  const dependencies = { now, delay: async (ms) => advance(ms), ...options };
  const actions = createInvestigationActions(service, context, dependencies);
  const invoke = (input = request) => actions.tools.invoke('github_actions_read', input);
  return { service, actions, invoke, controller, now, advance, startedAt };
}

void test('an Investigate read recovers and makes the originally requested run available to the model', async (t) => {
  const observations = [];
  const run = { id: request.runId, conclusion: 'success' };
  const f = fixture(t, {
    async read(repo, input) {
      observations.push({ repo, input });
      if (observations.length === 1) throw outage();
      return run;
    },
  });
  assert.equal((await f.invoke()).status, 'retrying');
  assert.ok(await f.actions.recover(blocked));
  assert.deepEqual(await f.invoke(), { status: 'ok', value: run });
  assert.ok(observations.length >= 2);
  for (const observation of observations) assert.deepEqual(observation, { repo: repository, input: request });
  assert.equal(f.actions.recoveryResult(), undefined);
});

for (const [status, message] of [
  [403, 'The GitHub App does not have Actions read permission.'],
  [404, 'The requested GitHub Actions evidence was not found.'],
]) {
  void test(`Investigate stops recovery when Actions returns HTTP ${status}`, async (t) => {
    let reads = 0;
    const f = fixture(t, {
      async read() {
        reads++;
        throw Object.assign(Error(message), { githubStatus: status });
      },
    });
    assert.equal((await f.invoke()).status, 'unavailable');
    assert.equal(await f.actions.recover(blocked), undefined);
    assert.equal(reads, 1);
    assert.equal(f.actions.recoveryResult(), undefined);
  });
}

void test('GitHub can defer the next Investigate read until its rate limit resets', async (t) => {
  const reads = [];
  const f = fixture(t, {
    async read() {
      reads.push(f.now());
      if (reads.length === 1) throw outage(f.startedAt + 2 * minute);
      return { id: request.runId };
    },
  });
  assert.equal((await f.invoke()).status, 'retrying');
  assert.ok(await f.actions.recover(blocked));
  assert.ok(reads[1] >= f.startedAt + 2 * minute);
});

void test('a prolonged GitHub outage leaves an exact bounded read for the Fixer', async (t) => {
  const f = fixture(t, {
    async read() {
      throw outage();
    },
  });
  assert.equal((await f.invoke()).status, 'retrying');
  assert.equal(await f.actions.recover(blocked), undefined);
  const result = f.actions.recoveryResult();
  assert.equal(result.operationalBlocker, 'GITHUB_ACTIONS_UNAVAILABLE');
  const recovery = result.githubActionsRecovery;
  assert.equal(recovery.repository, repository);
  assert.deepEqual(recovery.requests, [request]);
  assert.equal(f.now(), f.startedAt + 15 * minute);
  assert.equal(recovery.deadline, f.startedAt + 75 * minute);
});

void test('unrelated investigation blockers leave temporary Actions reads alone', async (t) => {
  let reads = 0;
  const f = fixture(t, {
    async read() {
      reads++;
      throw outage();
    },
  });
  assert.equal((await f.invoke()).status, 'retrying');
  f.advance(15 * minute);
  assert.equal(await f.actions.recover({ failure: 'A real microphone observation is still required.' }), undefined);
  assert.equal(await f.actions.recover({ ...blocked, blocker: 'human-input' }), undefined);
  assert.equal(f.actions.recoveryResult(), undefined);
  assert.equal(reads, 1);
});

void test('Stop cancels Investigate Actions recovery before another request', async (t) => {
  let reads = 0;
  const f = fixture(t, {
    async delay(_ms, _value, { signal }) {
      f.controller.abort();
      signal.throwIfAborted();
    },
    async read() {
      reads++;
      throw outage(f.startedAt + minute);
    },
  });
  assert.equal((await f.invoke()).status, 'retrying');
  await assert.rejects(() => f.actions.recover(blocked), { name: 'AbortError' });
  assert.equal(reads, 1);
  assert.equal(f.actions.recoveryResult(), undefined);
});

void test('a Fixer rejects a saved Actions read for a different configured repository', async (t) => {
  const f = fixture(t);
  const recovery = {
    repository: 'other/factory',
    requests: [request],
    retryAt: f.now(),
    deadline: f.now() + 60 * minute,
  };
  let reads = 0;
  const probe = () =>
    probeInvestigationActions(f.service, recovery, f.controller.signal, {
      now: f.now,
      async read() {
        reads++;
      },
    });
  assert.equal((await probe()).status, 'blocked');
  assert.equal(reads, 0);
});

void test('the Investigate tool cannot choose a different repository or API route', async (t) => {
  let reads = 0;
  const f = fixture(t, {
    async read() {
      reads++;
    },
  });
  for (const input of [
    { ...request, repository: 'other/factory' },
    { kind: 'runs', workflow: '../artifacts' },
    { kind: 'dispatch', runId: request.runId },
    { kind: 'browser-timings', runId: request.runId, attempt: 2, suite: '../../other' },
    { kind: 'browser-timings', runId: request.runId, attempt: 0, suite: 'flow-browser-2b' },
  ]) {
    await assert.rejects(() => Promise.resolve().then(() => f.invoke(input)));
  }
  assert.equal(reads, 0);
});

void test('Investigate reads exact-attempt job phases and retained partial Flow browser timings', async (t) => {
  const { invoke, service } = fixture(t);
  const inheritedCredentials = githubAppEnvironmentKeys.map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, value] of inheritedCredentials) {
      if (value !== undefined) process.env[key] = value;
    }
  });
  for (const key of githubAppEnvironmentKeys) delete process.env[key];

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(
    join(service.root, '.env'),
    `FACTORY_GITHUB_APP_ID=42\nFACTORY_GITHUB_APP_INSTALL_ID=21\nFACTORY_GITHUB_APP_PRIVATE_KEY=${JSON.stringify(privateKey)}\n`
  );
  const input = { kind: 'browser-timings', runId: request.runId, attempt: 2, suite: 'flow-browser-2b' };
  const artifact = { id: 14, name: 'verify-browser-timings-flow-browser-2b-2', size_in_bytes: 399 };
  const timing = {
    revision: '1'.repeat(40),
    tree: '2'.repeat(40),
    part: '2b',
    setupMs: { dependencyInstall: 30000, browserInstall: 45000 },
    elapsedMs: 92,
    completed: false,
    scenarios: [
      { name: 'first scenario', offsetMs: 30, elapsedMs: 55, passed: false, failureKind: 'timeout' },
      { name: 'active scenario', offsetMs: 91, elapsedMs: null, passed: null },
    ],
  };
  const steps = [
    {
      number: 2,
      name: 'Install dependencies',
      conclusion: 'success',
      started_at: '2026-12-05T20:01:00Z',
      completed_at: '2026-12-05T20:01:30Z',
    },
  ];
  const job = { id: 237, name: 'flow-browser-2b', conclusion: 'failure', labels: ['ubuntu-latest'], steps };
  let retained = [artifact];
  const reads = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'api.github.com');
    const path = url.pathname;
    if (path === '/app') return Response.json({ id: 42, slug: 'fixture' });
    if (path.endsWith('/installation')) return Response.json({ id: 21, app_id: 42 });
    if (path.endsWith('/access_tokens')) {
      return Response.json({ token: 'fixture-token', expires_at: new Date(Date.now() + 3600000).toISOString() });
    }
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    const route = path + url.search;
    reads.push(route);
    if (path.endsWith('/jobs')) return Response.json({ jobs: [job] });
    return Response.json({ artifacts: retained });
  });
  const bin = join(service.root, 'bin');
  mkdirSync(bin);
  const path = process.env.PATH;
  process.env.PATH = bin + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  writeFileSync(join(bin, 'flow-browser.json'), JSON.stringify(timing));
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\n' +
      'test "$1 $2 $3 $4 $5 $6 $7 $8" = "run download 46285675698 --repo example/factory --name verify-browser-timings-flow-browser-2b-2 --dir" || exit 1\n' +
      'cp "$(dirname "$0")/flow-browser.json" "$9/flow-browser.json"\n',
    { mode: 0o700 }
  );
  const observed = await invoke(input);
  assert.equal(observed.status, 'ok', JSON.stringify(observed));
  assert.equal(observed.value.job.id, job.id);
  assert.deepEqual(observed.value.runnerLabels, job.labels);
  assert.deepEqual(observed.value.steps, steps);
  assert.deepEqual(observed.value.timing, { artifactId: artifact.id, ...timing });
  const runPath = '/repos/example/factory/actions/runs/' + request.runId;
  const artifactPath = runPath + '/artifacts?name=' + artifact.name;
  assert.deepEqual(reads, [runPath + '/attempts/2/jobs?per_page=100', artifactPath, artifactPath]);

  writeFileSync(join(bin, 'flow-browser.json'), JSON.stringify({ ...timing, setupMs: undefined }));
  const secondRead = createInvestigationActions(service, { signal: new AbortController().signal });
  const withoutSetup = await secondRead.tools.invoke('github_actions_read', input);
  assert.equal(withoutSetup.status, 'ok');
  assert.deepEqual(withoutSetup.value.timing.setupMs, { dependencyInstall: null, browserInstall: null });
  assert.deepEqual(withoutSetup.value.timing.scenarios, timing.scenarios);

  retained = [{ ...artifact, name: 'verify-browser-timings-flow-browser-2b-1', expired: true }];
  job.name = 'Flow browser (2b/2)';
  const old = await invoke({ ...input, attempt: 1 });
  assert.equal(old.status, 'ok');
  assert.equal(old.value.timing, null);
  assert.deepEqual(old.value.steps, steps);
});
