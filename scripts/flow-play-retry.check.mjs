import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { factoryGitFixture } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';

const issueId = '20261113-play';
async function setup(t, behind) {
  const { root, git } = factoryGitFixture(t, 'play-retry-');
  git('commit', '-qm', 'initial');
  git('branch', 'dev');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(
    join(root, '.issues', issueId + '.md'),
    `---\nid: ${issueId}\ntitle: Retry\nstate: backlog\n---\n\n## Original request\n\nFix Save.\n`
  );
  const dispatches = [];
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const flows = createIssueFlows(service, {
    observer: {
      async observe() {
        return { startingBranchBehind: Number(behind), startingBranchRevision: 'base' };
      },
    },
    executor: {
      close() {},
      async run({ block, attempt, flow, continuing }) {
        dispatches.push({ block: block.id, attempt: attempt.id, revision: flow.revision, continuing });
        started.resolve();
        if (block.kind === 'work') return { status: 'failed', summary: 'Another failure' };
        await release.promise;
        return { summary: 'Updated' };
      },
    },
  });
  t.after(() => {
    release.resolve();
    flows.close();
  });
  const issue = flows.selected(issueId);
  const read = () => flows.read(issue);
  const flow = read();
  flow.blocks[0].data.fields = { type: 'bug', goal: 'Fix Save' };
  const work = flow.blocks.find((b) => b.kind === 'work');
  flow.blocks = [flow.blocks[0], work];
  work.after = ['request'];
  work.attempts.push({
    id: 'original',
    status: 'blocked',
    summary: 'Retry needed',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
  });
  flow.workspace = { checkout: root, branch: 'fixture' };
  const saved = await flows.store.save(flow, flow.revision);
  const play = { issueId, revision: saved.revision, action: 'play' };
  await assert.rejects(flows.action({ ...play, revision: 0 }), /flow changed/);
  await flows.action(play);
  await started.promise;
  async function finish() {
    release.resolve();
    while (flows.active.has(issueId)) await flows.active.get(issueId).task;
    const current = read();
    t.diagnostic(
      JSON.stringify({
        behind,
        play,
        dispatches,
        revision: current.revision,
        attempts: current.blocks.at(-1).attempts.map(({ id, status }) => ({ id, status })),
        playback: (await flows.view(issueId)).autoplay,
      })
    );
    return current.blocks.at(-1).attempts;
  }
  return { finish, flows, read, dispatches, service };
}

for (const behind of [false, true])
  test(
    'Play retries blocked Work once on ' + (behind ? 'behind' : 'current') + ' branch',
    { timeout: 10000 },
    async (t) => {
      const { finish, dispatches } = await setup(t, behind);
      const attempts = await finish();
      assert.deepEqual(
        dispatches.map((d) => d.block),
        behind ? ['target-base', 'work'] : ['work']
      );
      assert.equal(dispatches.at(-1).continuing, true);
      assert.deepEqual(
        attempts.map((a) => a.status),
        ['blocked', 'failed']
      );
      assert.equal(attempts[1].id, dispatches.at(-1).attempt);
    }
  );

for (const gate of ['replacement', 'pause', 'owner'])
  test('Play rechecks ' + gate + ' after Update Branch', { timeout: 10000 }, async (t) => {
    const { flows, read, finish, dispatches, service } = await setup(t, true);
    const flow = read();
    if (gate === 'replacement') {
      const attempts = flow.blocks.at(-1).attempts;
      attempts.push({ ...attempts[0], id: 'replacement' });
      await flows.store.save(flow, flow.revision);
    } else if (gate === 'pause') await flows.action({ issueId, action: 'pause', revision: flow.revision });
    else service.lifecycleTasks.set(issueId, true);
    const attempts = await finish();
    assert.deepEqual(
      dispatches.map((d) => d.block),
      ['target-base']
    );
    assert.equal(attempts.at(-1).id, gate === 'replacement' ? 'replacement' : 'original');
    assert.equal(read().blocks[1].attempts.at(-1).status, 'completed');
  });

test(
  'replaying a route saved during Update Branch cannot retry the subsequent failure',
  { timeout: 10000 },
  async (t) => {
    const { flows, finish, dispatches, read } = await setup(t, true);
    const snapshot = structuredClone(flows.restartPlaybacks());
    assert.equal(snapshot.length, 1);
    await finish();
    await flows.resumeRestartPlaybacks(snapshot);
    await flows.active.get(issueId)?.task;
    assert.deepEqual(
      dispatches.map((d) => d.block),
      ['target-base', 'work']
    );
    assert.equal(read().blocks.at(-1).attempts.length, 2);
  }
);
