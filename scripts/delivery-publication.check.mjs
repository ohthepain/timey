import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { gitFixture } from './git-fixture.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { prepareFlowPublication, publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';

const config = { provider: 'github', repository: 'test/delivery', target: 'dev', remote: 'origin' };

function destination(t) {
  const shared = gitFixture(t, 'slot-target-');
  writeProjectGitSettings(shared.root, config);
  shared.git('commit', '--allow-empty', '-m', 'Base');
  shared.checks = new Map();
  return shared;
}

async function runner(t, shared, id) {
  const records = await openFilesRecords({ id: 'coordination' }, { root: shared.root, projectId: 'delivery' });
  const coordination = createCoordination(recordStore(records, null));
  const boss = new BossDelivery(coordination, config.repository, config.target);
  const service = { root: shared.root, projectStores: { coordination }, guard() {} };
  const { root, git } = gitFixture(t, 'slot-issue-');
  const branch = 'issue-' + id;
  git('fetch', shared.root, 'HEAD');
  git('checkout', '-b', branch, 'FETCH_HEAD');
  git('remote', 'add', 'origin', 'git@github.com:test/delivery.git');
  const workspace = { checkout: root, base: git('rev-parse', 'HEAD'), branch };
  writeFileSync(join(root, branch), branch);
  git('add', branch);
  git('commit', '-m', branch);
  const head = git('rev-parse', 'HEAD');
  const waiting = Promise.withResolvers();
  const block = { kind: 'publish', id: 'publish', attempts: [] };
  const ctx = {
    block,
    issue: { id: branch, title: branch },
    attempt: { id: 'publish-' + id },
    input: { automaticPublication: true },
    signal: new AbortController().signal,
    flow: {
      issueId: branch,
      target: { branch: config.target, remote: config.remote },
      blocks: [
        { kind: 'work', attempts: [{ status: 'completed', result: { head } }] },
        block,
        { kind: 'merge', attempts: [] },
      ],
    },
    onProgress() {},
    waitAtCheckpoint(reason, wait) {
      waiting.resolve(reason);
      return wait();
    },
  };
  const events = [];
  let pr;
  const repo = { full_name: config.repository };
  const provider = {
    config,
    credentials: { session: async () => ({ slug: 'factory' }) },
    gh: async () => 'dev\t' + shared.git('rev-parse', 'HEAD'),
    findIssueBranchPR: async () => pr,
    inspect: async () => pr,
    async publish(work, sha, { title }) {
      events.push(['publish', sha]);
      shared.checks.set(id, sha);
      pr = {
        number: id,
        title,
        user: { login: 'factory[bot]' },
        state: 'open',
        head: { ref: branch, sha, repo },
        base: { ref: 'dev', repo },
      };
      return pr;
    },
  };
  const options = {
    provider,
    async execute({ command, args }) {
      assert.equal(command, 'git');
      if (args[0] === 'merge') return git(...args);
      assert.equal(args[0], 'push');
      events.push(['push', args[2]]);
    },
  };
  const run = () =>
    withDeliverySlot(service, ctx, workspace, options, (opts) =>
      publishFlowPR(service, ctx, workspace, shared.root, opts)
    );
  const advance = () => {
    shared.git('commit', '--allow-empty', '-m', 'Advance');
    git('fetch', shared.root, 'HEAD');
    return git('rev-parse', 'FETCH_HEAD');
  };
  const preview = async () => (await prepareFlowPublication(service, ctx, workspace, options)).preview;
  return { boss, ctx, run, advance, preview, events, git, head, branch, waiting: waiting.promise };
}

test('ordinary delivery slots delay publication and refresh the exact candidate', async (t) => {
  const shared = destination(t);
  const [a, b, c] = await Promise.all([1, 2, 3].map((id) => runner(t, shared, id)));
  await a.run();
  await b.run();
  assert.equal(a.events[1][0], 'publish');
  assert.equal(b.events[1][0], 'publish');
  const pending = c.run();
  await Promise.race([c.waiting, pending.then(() => assert.fail('published before a slot opened'))]);
  assert.deepEqual(c.events, []);
  assert.deepEqual(
    [...shared.checks],
    [
      [1, a.head],
      [2, b.head],
    ]
  );
  shared.checks.delete(1);
  const latest = c.advance();
  await a.boss.releaseDelivery(a.ctx.attempt.id);
  const { result } = await pending;
  assert.deepEqual(
    [...shared.checks],
    [
      [2, b.head],
      [3, result.head],
    ]
  );
  assert.equal(c.git('show', '-s', '--format=%P', result.head), c.head + ' ' + latest);
  assert.deepEqual(c.events, [
    ['push', result.head + ':refs/heads/' + c.branch],
    ['publish', result.head],
  ]);
  c.ctx.attempt.id = 'retry';
  assert.equal((await c.run()).result.pr, result.pr);
  assert.equal(c.events.length, 2);
});

test('a destination merge invalidates manual approval before any delivery push', async (t) => {
  const issue = await runner(t, destination(t), 4);
  issue.ctx.input = { confirmed: true, previewToken: (await issue.preview()).token };
  issue.advance();
  await assert.rejects(issue.run(), /Review the updated preview/);
  assert.deepEqual(issue.events, []);
  const updated = await issue.preview();
  assert.notEqual(updated.head, issue.head);
  issue.ctx.input.previewToken = updated.token;
  issue.ctx.attempt.id = 'confirm-updated';
  assert.equal((await issue.run()).result.head, updated.head);
});

test('cancellation and failed publication let waiting issues proceed', async (t) => {
  const shared = destination(t);
  const a = await runner(t, shared, 5);
  const b = await runner(t, shared, 6);
  const c = await runner(t, shared, 7);
  await a.boss.setMergeSlots(1);
  await a.run();
  const controller = new AbortController();
  b.ctx.signal = controller.signal;
  const cancelled = b.run();
  await b.waiting;
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(b.events, []);
  const pending = c.run();
  await c.waiting;
  await a.boss.releaseDelivery(a.ctx.attempt.id);
  c.ctx.input = { confirmed: true, previewToken: 'stale' };
  await assert.rejects(pending, /Review the updated preview/);
  assert.deepEqual((await a.boss.store.get(a.boss.key)).value.deliveries, []);
  b.ctx.attempt.id = 'retry-publish';
  b.ctx.signal = new AbortController().signal;
  assert.equal((await b.run()).result.pr, 6);
});
