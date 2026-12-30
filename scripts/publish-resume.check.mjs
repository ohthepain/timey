import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { safeGitHubFailure } from './factory-ui/github-request-failure.mjs';

const issueId = '20261025-existing';
const branch = 'issue-544';
const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };

async function fixture(t) {
  const { root, service } = captureFixture(t);
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const requests = [];
  const waits = [];
  const calls = [];
  const world = {
    wait: async (ms) => waits.push(ms),
    error: () =>
      safeGitHubFailure(Object.assign(Error('private payload'), { killed: true, signal: 'SIGTERM' }), null, {}),
  };
  const provider = {
    config,
    async findIssueBranchPR(source, number) {
      requests.push({ source, number });
      if (world.error) throw world.error();
      return world.pr;
    },
  };
  const flows = createIssueFlows(service, {
    deliveryOptions: { provider, mergeDelay: (...args) => world.wait(...args) },
    executor: { run: (ctx) => calls.push(ctx.block.kind), close() {} },
  });
  service.flows = flows;
  t.after(() => flows.close());
  const read = () => flows.read(flows.selected(issueId));
  const flow = read();
  flow.destination = { branch: 'dev' };
  flow.workspace = { branch };
  const publish = flow.blocks.find((block) => block.kind === 'publish');
  const request = flow.blocks[0];
  request.data.fields = { type: 'bug', goal: 'Publish shared delivery' };
  publish.after = [request.id];
  publish.attempts.push({ id: 'upload', status: 'failed', details: [], artifacts: [] });
  flow.blocks = [request, publish];
  await flows.store.save(flow, flow.revision);
  const act = (action = 'play') => flows.action({ issueId, revision: read().revision, action });
  return { world, requests, waits, calls, act, read, flows };
}

test('Publish Resume exhausts branch timeouts without authorizing publication or retrying on refresh', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.act(), /recovery paused.*Resume/i);
  assert.deepEqual(f.waits, [1000, 2000, 4000]);
  assert.deepEqual(f.requests, Array(4).fill({ source: branch, number: undefined }));
  const failure = f.read().blockingErrors.at(-1);
  assert.equal(failure.github.category, 'timeout');
  assert.match(failure.message, /issue-544/);
  assert.doesNotMatch(JSON.stringify(failure), /private payload/);
  f.world.error = null;
  await f.flows.view(issueId, { refresh: true });
  assert.equal(f.read().blocks.at(-1).attempts.length, 1);
  assert.deepEqual(f.calls, []);
});

test('Publish Resume respects quota then refuses a discovered PR with a changed destination', async (t) => {
  const f = await fixture(t);
  const repo = { full_name: config.repository };
  f.world.error = () => Object.assign(Error('Quota exhausted'), { code: 'GITHUB_QUOTA', retryAt: Date.now() + 30000 });
  f.world.wait = async (ms) => {
    assert.ok(ms > 29000 && ms <= 30000);
    assert.equal(f.requests.length, 1);
    f.world.error = null;
    f.world.pr = { number: 44, state: 'open', head: { ref: branch, repo }, base: { ref: 'main', repo } };
  };
  await assert.rejects(f.act(), /PR target changed/);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.calls, []);
});

test('a saved change during Publish Resume supersedes the pending route', async (t) => {
  const f = await fixture(t);
  f.world.wait = async () => {
    const flow = f.read();
    flow.destination.branch = 'main';
    await f.flows.store.save(flow, flow.revision);
  };
  await assert.rejects(f.act(), /changed|superseded/i);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.calls, []);
});

for (const action of ['pause', 'stop']) {
  test(action + ' cancels Publish Resume during branch lookup backoff', async (t) => {
    const f = await fixture(t);
    f.world.wait = async (_ms, _value, { signal }) => {
      await f.act(action);
      signal.throwIfAborted();
    };
    await assert.rejects(f.act(), { name: 'AbortError' });
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.calls, []);
  });
}
