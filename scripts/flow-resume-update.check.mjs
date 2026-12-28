import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { gitFixture } from './git-fixture.mjs';
import { pendingIssueMerge } from './factory-ui/flow-merge-state.mjs';

function conflict(t) {
  const { root, git } = gitFixture(t, 'resume-update-');
  const write = (text) => writeFileSync(join(root, 'source.txt'), text + '\n');
  write('base');
  git('add', 'source.txt');
  git('commit', '-qm', 'Base');
  git('checkout', '-qb', 'fixture');
  write('implementation');
  git('commit', '-qam', 'Work');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'destination', 'HEAD^');
  write('destination');
  git('commit', '-qam', 'Advance destination');
  const target = git('rev-parse', 'HEAD');
  git('checkout', 'fixture');
  assert.throws(() => git('merge', 'destination'));
  assert.deepEqual(pendingIssueMerge(root).conflicts, ['source.txt']);
  return {
    root,
    head,
    target,
    resolve() {
      write('implementation and destination');
      git('add', 'source.txt');
      git('commit', '-qm', 'Resolve merge');
      assert.equal(git('rev-parse', 'HEAD^2'), target);
      assert.equal(git('rev-parse', 'HEAD^1'), head);
    },
  };
}

async function interrupted(t, name, operation) {
  const app = await flowChromeFixture(t);
  const { flows } = app.service;
  const { id } = await savedIssue(app.service, name, { count: 10 });
  const issue = flows.selected(id);
  const read = () => flows.read(issue);
  const flow = read();
  const repo = conflict(t);
  flow.workspace = { checkout: repo.root, branch: 'fixture' };
  flow.blocks = flow.blocks.filter((b) => ['request', 'work', 'publish', 'merge'].includes(b.kind));
  const [request, work, publish, merge] = flow.blocks;
  request.data.fields = { type: 'bug', goal: 'Repair Save' };
  work.after = [request.id];
  work.attempts.push({
    id: 'work-done',
    status: 'completed',
    result: { head: repo.head },
    artifacts: { proof: { value: 'retained evidence' }, candidate: { value: repo.head } },
  });
  publish.after = [work.id];
  merge.after = [publish.id];
  if (operation === 'merge')
    publish.attempts.push({ id: 'published', status: 'completed', result: { head: repo.head } });
  const consumer = operation === 'publish' ? publish : merge;
  consumer.lane = 2;
  consumer.attempts.push({ id: 'interrupted', status: 'blocked', summary: 'Resolve source.txt' });
  for (const block of flow.blocks)
    for (const attempt of block.attempts) {
      attempt.startedAt = '2026-01-01T00:00:00.000Z';
      attempt.endedAt = '2026-01-01T00:01:00.000Z';
    }
  await flows.store.save(flow, flow.revision);
  const observe = flows.observer.observe.bind(flows.observer);
  flows.observer.observe = async (...args) => ({
    ...(await observe(...args)),
    startingBranchBehind: Number(Boolean(pendingIssueMerge(repo.root))),
    startingBranchRevision: repo.target,
    merge: pendingIssueMerge(repo.root),
  });
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const calls = [];
  flows.executor.run = async ({ block }) => {
    calls.push(block.kind);
    if (block.kind === 'update-branch') {
      await release.promise;
      repo.resolve();
    }
    return { summary: 'Done' };
  };
  const page = await app.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on('pageerror', (e) => t.diagnostic(e.message));
  page.setDefaultTimeout(6000);
  await page.goto('http://127.0.0.1:' + app.server.address().port + '/?issue=' + id);
  return { page, read, id, flows, calls, release, consumer };
}

const command = ['node', '--test', 'scripts/flow-resume-update.check.mjs'];
for (const [name, operation] of [
  ['528', 'publish'],
  ['539', 'publish'],
  ['published', 'merge'],
]) {
  test('Resume ' + name + ' gates ' + operation + ' after completed Work', { timeout: 30000 }, async (t) => {
    const { page, read, id, flows, calls, release, consumer } = await interrupted(t, name, operation);
    const initial = read().blocks;
    const at = initial.findIndex((b) => b.kind === operation);
    const expected = initial.map((b) => b.kind);
    expected.splice(at, 0, 'update-branch');
    const control = page.getByRole('button', { name: 'Resume issue', exact: true });
    await control.waitFor({ timeout: 2500 }).catch(async (e) => {
      t.diagnostic((await page.locator('body').innerText()).slice(-800));
      throw e;
    });
    async function check() {
      const blocks = read().blocks;
      assert.deepEqual(
        blocks.map((b) => b.kind),
        expected
      );
      assert.deepEqual(blocks.slice(0, at), initial.slice(0, at));
      assert.equal(blocks[at].lane, consumer.lane);
      assert.deepEqual(blocks[at].after, consumer.after);
      assert.deepEqual(blocks[at + 1].after, [blocks[at].id]);
      await page.locator('#graph [data-block^="target-"]').waitFor();
      assert.deepEqual(
        await page.locator('#graph .block-card[data-block]').evaluateAll((nodes) => nodes.map((n) => n.dataset.block)),
        blocks.map((b) => b.id)
      );
    }
    const recording = await captureTutorial('Factory', [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Resume the interrupted delivery.',
        expected: 'Update Branch runs immediately before ' + consumer.label + '. Completed Work stays in place.',
        async act() {
          await control.click();
          for (let i = 0; i < 60 && !calls.length; i++) await new Promise((resolve) => setTimeout(resolve, 50));
          assert.deepEqual(calls, ['update-branch']);
          await check();
        },
      },
    ]);
    await page.reload();
    await check();
    assert.deepEqual(calls, ['update-branch']);
    release.resolve();
    for (let i = 0; i < 60 && calls.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    await flows.active.get(id)?.task;
    assert.deepEqual(calls.slice(0, 2), ['update-branch', operation]);
    assert.equal(read().blocks[at + 1].attempts.at(-1).status, 'completed');
    await check();
    mkdirSync('.issues/evidence', { recursive: true });
    writeFileSync('.issues/evidence/resume-' + name + '.json', JSON.stringify({ ...recording, command }));
  });
}
