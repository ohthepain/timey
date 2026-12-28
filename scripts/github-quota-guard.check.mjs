import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFixture } from './factory-capture-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';

const id = '20261025-existing';
const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
const repo = { full_name: config.repository };
const open = {
  number: 42,
  html_url: 'https://github.com/fixture/repo/pull/42',
  state: 'open',
  head: { sha: 'candidate', repo },
  base: { ref: 'dev', repo },
};
const merged = {
  ...open,
  state: 'closed',
  merged_at: '2026-12-26T23:10:00Z',
  merge_commit_sha: 'delivered',
};

async function fixture(t) {
  const { root, service } = captureFixture(t);
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const requests = [];
  const world = { pr: open, requests };
  const provider = {
    config,
    async inspect(number) {
      requests.push(number);
      if (world.inspect) return world.inspect();
      if (world.error) throw world.error;
      return world.pr;
    },
  };
  const calls = [];
  const executor = { run: (...args) => calls.push(args), close() {} };
  const flows = createIssueFlows(service, {
    deliveryOptions: { provider, mergeDelay: (...args) => world.wait(...args) },
    executor,
  });
  service.flows = flows;
  const read = () => flows.read(flows.selected(id));
  const initial = read();
  initial.destination = { branch: 'dev', pr: 42 };
  const saved = await flows.store.save(initial, initial.revision);
  const act = (input) => flows.action({ issueId: id, revision: read().revision, ...input });
  return { world, read, saved, act, flows, calls };
}

const edit = { action: 'rename-issue', previousTitle: 'Existing issue', title: 'Changed' };
const work = { action: 'start', blockId: 'work' };

test('quota recovery confirms an external merge without accepting the issue or replaying work', async (t) => {
  const { world, read, saved, act, flows, calls } = await fixture(t);
  assert.equal((await flows.observer.observe(saved)).pr.state, 'open');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const retryAt = Date.now() + 30000;
  world.error = Object.assign(Error('GitHub quota exhausted. Retry at ' + new Date(retryAt).toISOString()), {
    code: 'GITHUB_QUOTA',
    retryAt,
  });
  await assert.rejects(act(edit), /quota exhausted.*Retry at/);
  world.pr = merged;
  await assert.rejects(act(work), /Cannot confirm whether this PR merged/);
  const stale = await flows.observer.observe(saved);
  assert.equal(stale.pr.state, 'open');
  assert.equal(stale.remoteRetryAt, retryAt);
  assert.equal(read().merged, undefined);
  assert.equal(flows.selected(id).title, edit.previousTitle);
  world.error = null;
  t.mock.timers.tick(29999);
  assert.deepEqual(world.requests, [42, 42, 42]);
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await t.waitFor(() => assert.equal(read().merged?.revision, 'delivered'));
  assert.deepEqual(read().merged, {
    pr: 42,
    url: open.html_url,
    head: 'candidate',
    branch: 'dev',
    mergedAt: merged.merged_at,
    revision: 'delivered',
  });
  for (const action of [edit, work, { action: 'start', blockId: 'publish' }, { action: 'continue', blockId: 'merge' }])
    await assert.rejects(act(action), /merged.*read.only/i);
  assert.equal(Boolean(flows.selected(id).closed), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(world.requests, [42, 42, 42, 42]);
});

test('a missing, unrelated or retargeted linked PR cannot authorize Work or record a merge', async (t) => {
  const { world, act, read, calls } = await fixture(t);
  for (const pr of [null, { ...merged, number: 43 }, { ...merged, base: { ref: 'main', repo } }]) {
    world.pr = pr;
    await assert.rejects(act(work), /Cannot confirm whether this PR merged|PR target changed/);
    assert.equal(read().merged, undefined);
  }
  assert.deepEqual(calls, []);
});

async function mergeResume(t) {
  const f = await fixture(t);
  const flow = f.read();
  const merge = flow.blocks.find((block) => block.kind === 'merge');
  const request = flow.blocks[0];
  request.data.fields = { type: 'bug', goal: 'Resume delivery' };
  merge.after = [request.id];
  merge.attempts.push({ id: 'paused', status: 'stopped', details: [], artifacts: [] });
  flow.blocks = [request, merge];
  await f.flows.store.save(flow, flow.revision);
  const waits = [];
  f.world.wait = async (ms) => waits.push(ms);
  const play = () => f.act({ action: 'play' });
  return { ...f, waits, play };
}

test('Merge Resume recovers an offline PR lookup and starts Merge once', async (t) => {
  const { world, play, calls, waits, flows } = await mergeResume(t);
  world.inspect = async () => {
    if (world.requests.length === 1) throw Object.assign(Error('fetch failed'), { cause: { code: 'ENETUNREACH' } });
    return open;
  };
  await play();
  await t.waitFor(() => assert.equal(calls.length, 1, JSON.stringify(flows.autoplay.get(id))));
  await flows.active.get(id)?.task;
  assert.deepEqual(
    calls.map(([ctx]) => ctx.block.kind),
    ['merge']
  );
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(world.requests, [42, 42, 42]);
});
