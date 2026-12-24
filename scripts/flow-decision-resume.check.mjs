import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { initializeFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { groupProofRequest } from './factory-ui/flow-group-proof.mjs';

test('new Work question survives Retry and restart and only its current owner can resume once', async (t) => {
  const { root, git } = gitFixture(t, 'decision-');
  mkdirSync(join(root, '.issues'));
  initializeFolderSettings(root);
  git('add', '.');
  git('commit', '-qm', 'original');
  git('branch', 'dev');
  const id = '20261113-one';
  const other = '20261113-two';
  for (const key of [id, other])
    writeFileSync(
      join(root, '.issues', key + '.md'),
      `---\nid: ${key}\ntitle: Reports\nstate: backlog\n---\n\n## Original request\n\nReview reports.\n`
    );
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const runs = [];
  const start = () =>
    createIssueFlows(service, {
      executor: {
        close() {},
        async run({ issue, block, continuing }) {
          runs.push([issue.id, continuing]);
          if (issue.id === id && !block.attempts.some((a) => a.decisionAnswer))
            return { status: 'blocked', summary: 'Should we keep or archive reports?', blocker: 'human-input' };
          return { summary: 'Done', artifacts: {} };
        },
      },
    });
  let flows = start();
  t.after(() => flows.close());
  const issue = flows.selected(id);
  const read = () => flows.read(issue);
  for (const key of [id, other]) {
    const flow = flows.read(flows.selected(key));
    flow.blocks.find((b) => b.kind === 'request').data.fields = { type: 'bug', goal: 'Review reports' };
    await flows.store.save(flow, flow.revision);
  }
  const work = (flow) => flow.blocks.find((b) => b.kind === 'work');
  async function run(key, action) {
    const flow = flows.read(flows.selected(key));
    await flows.action({ issueId: key, revision: flow.revision, blockId: work(flow).id, action });
    await flows.active.get(key)?.task;
  }
  await run(id, 'start');
  assert.equal(flows.decisionChats().length, 1);
  await run(other, 'start');
  await run(id, 'continue');
  assert.equal(flows.decisionChats().length, 1);
  flows.close();
  flows = start();
  const [decision] = (await flows.view(id)).decisions;
  assert.equal(flows.decisionChats().length, 1);
  const input = {
    issueId: id,
    revision: read().revision,
    decisionId: decision.id,
    action: 'answer-decision',
    answer: 'Archive',
  };
  service.lifecycleTasks.set(id, true);
  await assert.rejects(flows.action(input));
  service.lifecycleTasks.delete(id);
  await flows.action(input);
  await flows.active.get(id)?.task;
  await assert.rejects(flows.action(input));
  assert.deepEqual(runs, [
    [id, false],
    [other, false],
    [id, true],
    [id, true],
  ]);
  assert.equal(flows.decisionChats().length, 0);
  assert.equal(work(read()).attempts.at(-2).decisionAnswer.answer, 'Archive');
  assert.equal(work(read()).attempts.at(-1).status, 'completed');
});

test('one master answer accompanies each affected child proof request', () => {
  const children = ['359', '366', 'other'].map((id) => ({ id, title: id }));
  const decisionAnswer = { answer: 'Both', children: children.slice(0, 2) };
  const flow = { blocks: [{ attempts: [{ decisionAnswer }] }] };
  const request = groupProofRequest({
    issue: { issue_group: { children } },
    flow,
    block: { kind: 'work' },
    attempt: {},
  });
  assert.deepEqual(
    request.attached.map((c) => c.decisions),
    [[decisionAnswer], [decisionAnswer], undefined]
  );
});
