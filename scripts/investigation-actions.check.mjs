import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInvestigationActions, probeInvestigationActions } from './factory-ui/flow-investigation-actions.mjs';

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
  ]) {
    await assert.rejects(() => Promise.resolve().then(() => f.invoke(input)));
  }
  assert.equal(reads, 0);
});
