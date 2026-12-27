import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { appendMessage } from './factory-ui/conversation-store.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';

function project(t) {
  const { root, git } = gitFixture(t, 'decision-');
  mkdirSync(join(root, '.issues'));
  configureFixtureBranch(root);
  writeFileSync(join(root, '.issues/triage-labels.md'), 'Fixture policy.');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git('add', '.');
  git('commit', '-qm', 'original');
  git('branch', 'dev');
  return {
    root: realpathSync(root),
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set(), event() {} },
    issueChats: { active: new Map(), tasks: new Map(), release() {}, scheduler: { view: () => ({ entries: [] }) } },
    issueCleanupTasks: new Map(),
    guard() {},
    ownServer() {},
  };
}

test('new Work question survives Retry and restart and only its current owner can resume once', async (t) => {
  const service = project(t);
  const { root } = service;
  const id = '20261113-one';
  const other = '20261113-two';
  for (const key of [id, other])
    writeFileSync(
      join(root, '.issues', key + '.md'),
      `---\nid: ${key}\ntitle: Reports\nstate: backlog\n---\n\n## Original request\n\nReview reports.\n`
    );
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

const master = '20261223-master';
const children = [
  { id: '20261223-359', title: 'Box', wording: '#359 requests a separate box below the dashboard' },
  { id: '20261223-366', title: 'Card', wording: '#366 requests a card alongside Investigate and Review' },
  { id: '20261223-other', title: 'Export', wording: 'Export reports' },
];
const answer = 'One card alongside Investigate and Review. No separate box below the dashboard.';

async function seedMaster(service, flows, summary = 'Conflicting placement for Automate me. #359 and #366 disagree.') {
  writeFileSync(
    join(service.root, '.issues/issue-numbers.json'),
    JSON.stringify({
      version: 1,
      next: 369,
      issues: { [children[0].id]: 359, [children[1].id]: 366, [children[2].id]: 367 },
    })
  );
  for (const { id, title, wording } of [
    ...children,
    { id: master, title: 'Group Inbox', wording: 'Resolve dashboard placement' },
  ]) {
    const group = id === master ? 'issue_group: ' + JSON.stringify({ children }) + '\n' : '';
    writeFileSync(
      join(service.root, '.issues', id + '.md'),
      `---\nid: ${id}\ntitle: ${title}\nstate: backlog\n${group}---\n\n## Original request\n\n${wording}\n`
    );
  }
  const flow = flows.read(flows.selected(master));
  const request = flow.blocks[0];
  request.data.fields = { type: 'feature' };
  const update = makeBlock('update-branch', [request.id]);
  const work = makeBlock('work', [update.id]);
  work.skill = null;
  work.skillExplicit = true;
  work.prompt = 'Resolve the placement.';
  work.attempts.push({
    id: 'placement',
    startedAt: '2026-12-23T12:01:00Z',
    endedAt: '2026-12-23T12:02:00Z',
    status: 'blocked',
    summary,
  });
  flow.blocks = [request, update, work];
  await flows.store.save(flow, flow.revision);
  appendMessage(service.root, master, { id: 'comment', kind: 'comment', body: answer });
  return update;
}

function captureWork(service, inputs) {
  const worker = createFlowExecutor(service, {
    verifyWork: async () => ({ evidence: [] }),
    createConnection: () => ({
      async ready() {},
      async start(_cwd, _sandbox, retain) {
        retain({ status: 'ready', threadId: 'placement' });
        return 'placement';
      },
      async turn(threadId, cwd, prompt, _schema, _skills, _settings, receipt) {
        receipt.accepted({ threadId, turnId: 'reply' });
        const { confirmedDecisions, subIssues } = JSON.parse(prompt);
        inputs.push({ confirmedDecisions, attached: subIssues.attached });
        const rows = children.map(({ id }) => ({ id, status: 'passed', observation: 'Fixture checked' }));
        mkdirSync(join(cwd, '.issues'), { recursive: true });
        writeFileSync(join(cwd, '.issues/verdicts.json'), JSON.stringify(rows));
        const tutorialRequirements = subIssues.attached.map(({ id }) => ({
          id,
          command: null,
          reason: 'The fixture verifies decision routing.',
        }));
        return (
          'Done\n```flow-result\n' +
          JSON.stringify({ files: { subIssueProof: '.issues/verdicts.json' }, tutorialRequirements }) +
          '\n```'
        );
      },
      close() {},
    }),
  });
  return {
    close: () => worker.close(),
    run(ctx) {
      if (ctx.block.kind === 'update-branch') return { summary: 'Updated', artifacts: {} };
      return worker.run(ctx);
    },
  };
}

for (const timing of ['before', 'after'])
  test('master confirms placement ' + timing + ' Update Branch completes', async (t) => {
    const service = project(t);
    const inputs = [];
    const start = () => createIssueFlows(service, { executor: captureWork(service, inputs) });
    let flows = start();
    t.after(() => flows.close());
    const update = await seedMaster(service, flows);
    const read = () => flows.read(flows.selected(master));
    const view = await flows.view(master);
    assert.equal(view.decisions.length, 1);
    assert.deepEqual(
      view.decisions[0].children.map((c) => c.id),
      children.slice(0, 2).map((c) => c.id)
    );
    assert.deepEqual(view.answeredDecisions, []);
    assert.deepEqual(view.agentApprovals, []);
    const reply = { action: 'answer-decision', decisionId: view.decisions[0].id, answer };
    async function send(input) {
      await flows.action({ issueId: master, revision: read().revision, ...input });
      await flows.active.get(master)?.task;
    }
    await assert.rejects(send({ ...reply, revision: read().revision - 1 }));
    const prerequisite = { action: 'start', blockId: update.id };
    await send(timing === 'before' ? reply : prerequisite);
    assert.deepEqual(inputs, []);
    flows.close();
    flows = start();
    await flows.view(master);
    await send(timing === 'before' ? { action: 'play' } : reply);
    await t.waitFor(() => !flows.active.has(master) && flows.autoplay.get(master)?.mode !== 'playing', {
      timeout: 10000,
    });
    t.diagnostic(
      JSON.stringify({
        playback: (await flows.view(master)).autoplay,
        blocks: read().blocks.map((b) => [b.kind, b.attempts.at(-1)?.summary]),
      })
    );
    await assert.rejects(send(reply));
    flows.close();
    flows = start();
    const refreshed = await flows.view(master);
    const history = read().blocks.at(-1).attempts;
    assert.deepEqual(
      history.map((a) => a.status),
      ['blocked', 'completed'],
      history.at(-1).summary
    );
    assert.equal(history[0].decisionAnswer.answer, answer);
    assert.deepEqual(refreshed.decisions, []);
    assert.ok(!refreshed.humanInput);
    assert.equal(flows.decisionChats().length, 0);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0].confirmedDecisions, [history[0].decisionAnswer]);
    assert.deepEqual(
      inputs[0].attached.map((c) => [c.id, c.decisions?.map((d) => d.answer) ?? []]),
      children.map((c, i) => [c.id, i < 2 ? [answer] : []])
    );
    t.diagnostic(JSON.stringify({ timing, inputs, revision: read().revision, attempts: history.map((a) => a.id) }));
  });

test('a confirmed placement answer cannot approve a protected prerequisite', async (t) => {
  const service = project(t);
  const runs = [];
  const flows = createIssueFlows(service, {
    executor: {
      close() {},
      async run({ block }) {
        runs.push(block.kind);
        return { summary: 'Unexpected launch' };
      },
    },
  });
  t.after(() => flows.close());
  await seedMaster(service, flows);
  const read = () => flows.read(flows.selected(master));
  const flow = read();
  const protectedBlock = makeBlock('delete-worktree', [flow.blocks[0].id]);
  flow.blocks[1] = protectedBlock;
  flow.blocks[2].after = [protectedBlock.id];
  await flows.store.save(flow, flow.revision);
  const [decision] = (await flows.view(master)).decisions;
  await flows.action({
    issueId: master,
    revision: read().revision,
    action: 'answer-decision',
    decisionId: decision.id,
    answer,
  });
  await flows.action({ issueId: master, revision: read().revision, action: 'play' });
  await t.waitFor(() => flows.autoplay.get(master)?.mode === 'waiting');
  assert.equal(flows.autoplay.get(master).blockId, protectedBlock.id);
  assert.deepEqual(runs, []);
});

test('ambiguous placement waits for a valid subset before asking for an answer', async (t) => {
  const service = project(t);
  const flows = createIssueFlows(service, { executor: captureWork(service, []) });
  t.after(() => flows.close());
  await seedMaster(service, flows, 'Conflicting placement for Automate me.');
  const [question] = (await flows.view(master)).decisions;
  assert.match(question.question, /Which sub-issues/);
  const reply = (answer) =>
    flows.action({
      issueId: master,
      action: 'answer-decision',
      decisionId: question.id,
      revision: flows.read(flows.selected(master)).revision,
      answer,
    });
  await assert.rejects(reply('#359, #999'), /listed sub-issue/);
  await reply('#359, #366');
  const view = await flows.view(master);
  assert.deepEqual(view.answeredDecisions, []);
  assert.match(view.decisions[0].question, /Where should Automate me/);
  assert.deepEqual(
    view.decisions[0].children.map((c) => c.id),
    children.slice(0, 2).map((c) => c.id)
  );
  await assert.rejects(reply('Both'), /question changed/);
});
