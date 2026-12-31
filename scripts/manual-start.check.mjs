import { digest } from './factory-ui/common.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { factoryGitFixture } from './git-fixture.mjs';
import { savedIssue } from './flow-chrome-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { remoteIssueTools } from './factory-ui/remote-issue-tools.mjs';
import { pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { makeBlock } from './factory-ui/flow-store.mjs';

async function fixture(t, { fresh = false, dependent = false } = {}) {
  const { root, git } = factoryGitFixture(t, 'manual-start-');
  git('commit', '-qm', 'Fixture');
  git('branch', '-M', 'dev');
  const service = new FactoryUI(root);
  const runs = [];
  const flows = createIssueFlows(service, {
    executor: {
      async run({ issue, block }) {
        runs.push([issue.id, block.kind, flows.selected(issue.id).state]);
        return { summary: 'Fixture completed.' };
      },
      close() {},
    },
  });
  service.flows = flows;
  t.after(() => service.close());
  const tools = createProjectDiscussTools(service);
  const prerequisite = dependent ? await savedIssue(service, 'prerequisite') : undefined;
  const { id } = await savedIssue(service, 'manual', { prerequisite });
  const issue = () => flows.selected(id);
  const flow = flows.read(issue());
  if (fresh) delete flow.blocks[0].data.fields;
  flows.clarify = async () => {
    runs.push([id, 'request', issue().state]);
    return { artifacts: { values: { type: 'feature', goal: 'Check request' } } };
  };
  const confirmation = makeBlock('delete-worktree', [flow.blocks.at(-1).id]);
  flow.blocks.push(confirmation);
  const { revision } = await flows.store.save(flow, flow.revision);
  await updateStoredIssueMetadata(service.root, issue(), { state: 'needs-approval' });
  assert.equal(issue().state, 'needs-approval');
  assert.equal((await service.projectStores.readIssueReport(id)).report, issue().content);
  const input = { action: 'play', issueId: id, revision };
  return {
    service,
    flows,
    runs,
    confirmation,
    issue,
    input,
    chat: (command) => tools.invoke('issue_control', command),
  };
}

test('explicit Discuss start approves one issue and waits for the later protected operation', async (t) => {
  const { service, flows, runs, confirmation, issue, input, chat } = await fixture(t);
  const other = await savedIssue(service, 'other');
  await updateStoredIssueMetadata(service.root, flows.selected(other.id), { state: 'needs-approval' });
  assert.equal((await chat(input)).status, 'accepted');
  for (let i = 0; i < 100 && flows.autoplay.get(issue().id)?.mode !== 'waiting'; i++) await delay(50);
  assert.equal(issue().state, 'backlog');
  assert.equal(flows.selected(other.id).state, 'needs-approval');
  const { autoplay, flow } = await flows.view(issue().id);
  assert.equal(autoplay.mode, 'waiting');
  assert.equal(autoplay.blockId, confirmation.id);
  assert.deepEqual(flow.blocks.at(-1).attempts, []);
  await assert.rejects(
    chat({ ...input, action: 'start', revision: flow.revision, blockId: confirmation.id }),
    /Confirm this specific/
  );
  assert.deepEqual(runs, [[input.issueId, 'work', 'backlog']]);
});

test('manual start with stale revision or missing protected confirmation leaves the proposal idle', async (t) => {
  const { flows, issue, runs, input, confirmation, chat } = await fixture(t);
  await holdSlot(flows);
  await assert.rejects(chat({ ...input, revision: input.revision + 1 }), /changed/);
  await assert.rejects(
    flows.action({ ...input, reportBasis: digest('outdated report') }, { manual: true }),
    /proposed issue changed/
  );
  await assert.rejects(
    flows.action({ ...input, action: 'start', blockId: 'missing' }, { manual: true }),
    /Choose a saved block/
  );
  await assert.rejects(chat({ ...input, action: 'start', blockId: confirmation.id }), /Confirm this specific/);
  assert.equal(issue().state, 'needs-approval');
  assert.ok(!(await flows.runCapacity.queue().find(input.issueId)));
  assert.deepEqual(
    flows.read(issue()).blocks.flatMap((b) => b.attempts),
    []
  );
  assert.deepEqual(runs, []);
});

test('Night Run, internal playback and automated block actions cannot approve an issue', async (t) => {
  const { service, flows, issue, runs, input } = await fixture(t);
  const remote = remoteIssueTools(service, { flows: () => flows });
  await assert.rejects(
    remote.issue_start.run({ issueId: input.issueId, revision: input.revision }),
    /Approve this issue/
  );
  const draft = await flows.action({
    action: 'project-night-save',
    issueIds: [input.issueId],
    strategy: 'different-blast-radii',
  });
  await assert.rejects(
    flows.action({ action: 'project-night-start', runId: draft.id, revision: draft.revision }, { manual: true }),
    /Approve this issue/
  );
  for (const action of ['play', 'start', 'continue', 'run-request']) {
    await assert.rejects(flows.action({ ...input, action, blockId: 'work', manual: true }), /Approve this issue/);
  }
  assert.equal(issue().state, 'needs-approval');
  assert.deepEqual(runs, []);
  assert.deepEqual(
    flows.read(issue()).blocks.flatMap((b) => b.attempts),
    []
  );
});

async function holdSlot(flows) {
  const queue = flows.runCapacity.queue();
  await queue.configure(1);
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  assert.ok(holder);
  return async () => {
    await queue.transition(holder);
    await pumpRunCapacity(flows.runCapacity);
  };
}

async function drained(flows, id) {
  for (let i = 0; i < 100 && (await flows.runCapacity.queue().find(id)); i++) await delay(50);
  assert.ok(!(await flows.runCapacity.queue().find(id)));
  await flows.active.get(id)?.task;
}

for (const [entry, action] of [
  ['route', 'play'],
  ['block', 'start'],
  ['Request', 'run-request'],
  ['Discuss route', 'play'],
  ['Discuss block', 'start'],
  ['Continue', 'continue'],
]) {
  test(entry + ' approves before capacity and starts once', async (t) => {
    const { service, flows, issue, input, chat, runs } = await fixture(t);
    const release = await holdSlot(flows);
    const blockId = action === 'run-request' ? 'request' : 'work';
    const command = action === 'play' ? input : { ...input, action, blockId };
    if (entry.startsWith('Discuss')) await chat(command);
    else await flows.action(command, { manual: true });
    const queue = flows.runCapacity.queue();
    const ticket = await queue.find(input.issueId);
    assert.equal(issue().state, 'backlog');
    await service.projectStores.refresh({ issueIds: [input.issueId] });
    const view = await flows.view(input.issueId);
    assert.equal(view.issue.state, 'backlog');
    assert.equal(view.issues.find((row) => row.id === input.issueId).state, 'backlog');
    assert.equal(ticket.state, 'queued');
    assert.equal(ticket.reason, 'Waiting for Run capacity.');
    assert.deepEqual((await queue.read()).entries.map((row) => row.id).slice(1), [ticket.id]);
    assert.deepEqual(await queue.find(input.issueId), ticket);
    assert.deepEqual(runs, []);
    assert.deepEqual(
      flows.read(issue()).blocks.flatMap((b) => b.attempts),
      []
    );
    await release();
    await drained(flows, input.issueId);
    assert.deepEqual(runs, [[input.issueId, blockId, 'backlog']]);
  });
}

test('approval preserves the prerequisite wait after capacity returns', async (t) => {
  const { flows, issue, input, runs, chat } = await fixture(t, { dependent: true });
  const release = await holdSlot(flows);
  await chat(input);
  assert.equal(issue().state, 'backlog');
  await release();
  const ticket = await flows.runCapacity.queue().find(input.issueId);
  assert.equal(ticket.state, 'queued');
  assert.equal(ticket.dependencies[0].id, '20261218-flow-prerequisite');
  assert.deepEqual(runs, []);
});

test('grant, retry and dequeue cannot use a legacy approval basis to start a proposal', async (t) => {
  const { flows, issue, input, runs } = await fixture(t);
  const queue = flows.runCapacity.queue();
  const ticket = await queue.request({
    ...input,
    kind: 'route',
    blockId: 'work',
    approvalBasis: digest(issue().content),
  });
  const slot = await queue.grant(ticket, flows.runCapacity.session);
  assert.ok(slot);
  await assert.rejects(
    flows.service.projectStores.beginAttempt({
      issueId: input.issueId,
      blockId: 'work',
      attempt: { id: 'unapproved', status: 'running' },
      expectedRevision: input.revision,
      operationId: 'unapproved-start',
      runSlot: slot,
    }),
    /Approve this issue/
  );
  await assert.rejects(flows.resumeRunRequest(slot), /Approve this issue/);
  await queue.requeue(slot);
  await pumpRunCapacity(flows.runCapacity);
  await drained(flows, input.issueId);
  assert.equal(issue().state, 'needs-approval');
  assert.deepEqual(runs, []);
  assert.deepEqual(
    flows.read(issue()).blocks.flatMap((b) => b.attempts),
    []
  );
});

test('queued Start refuses a proposal edited before capacity becomes available', async (t) => {
  const { service, flows, runs, issue, input, chat } = await fixture(t);
  const release = await holdSlot(flows);
  await chat(input);
  assert.equal(issue().state, 'backlog');
  await updateStoredIssueMetadata(service.root, issue(), { title: 'Revised proposal' });
  await release();
  await drained(flows, input.issueId);
  assert.match(flows.autoplay.get(input.issueId).reason, /proposed issue changed/);
  assert.deepEqual(runs, []);
});

test('running Request individually approves and runs only the selected Request', async (t) => {
  const { flows, issue, runs, input } = await fixture(t);
  const request = flows.read(issue()).blocks[0];
  await flows.action({ ...input, action: 'run-request', blockId: request.id }, { manual: true });
  for (let i = 0; i < 100 && flows.active.has(input.issueId); i++) await delay(30);
  assert.deepEqual(runs, [[input.issueId, 'request', 'backlog']]);
  assert.deepEqual(
    flows.read(issue()).blocks.map((b) => b.attempts.length),
    [1, 0, 0]
  );
});

test('a fresh route starts Request once and runs the protected block only after confirmation', async (t) => {
  const { flows, issue, runs, input, confirmation, chat } = await fixture(t, { fresh: true });
  await chat(input);
  for (let i = 0; i < 100 && flows.autoplay.get(input.issueId)?.mode !== 'waiting'; i++) await delay(50);
  const { autoplay, flow } = await flows.view(input.issueId);
  assert.equal(autoplay.mode, 'waiting');
  assert.equal(autoplay.blockId, confirmation.id);
  assert.deepEqual(runs, [
    [input.issueId, 'request', 'backlog'],
    [input.issueId, 'work', 'backlog'],
  ]);
  await flows.action(
    { ...input, action: 'start', revision: flow.revision, blockId: confirmation.id, confirmed: true },
    { manual: true }
  );
  for (let i = 0; i < 100 && flows.active.has(input.issueId); i++) await delay(30);
  assert.deepEqual(runs.at(-1), [input.issueId, 'delete-worktree', 'backlog']);
  assert.deepEqual(
    flows.read(issue()).blocks.map((b) => b.attempts.length),
    [1, 1, 1]
  );
});

test('Discuss wording edits clarify a pending proposal without approving or starting it', async (t) => {
  const { service, flows, issue, input, runs } = await fixture(t);
  const originalPrompt = 'Match titles and normalize spacing. Add regression coverage.';
  const edit = { ...input, action: 'edit-request', originalPrompt };
  const tools = createProjectDiscussTools(service);
  const result = await tools.invoke('issue_edit', edit);
  assert.equal(result.status, 'accepted', result.error);
  const saved = flows.read(issue());
  const [request, ...downstream] = saved.blocks;
  assert.equal(request.data.wording, originalPrompt);
  assert.equal(request.attempts.at(-1).status, 'completed');
  assert.equal(issue().state, 'needs-approval');
  assert.deepEqual(runs, [[input.issueId, 'request', 'needs-approval']]);
  assert.deepEqual(
    downstream.flatMap((block) => block.attempts),
    []
  );
  assert.equal(flows.autoplay.get(input.issueId)?.mode ?? 'paused', 'paused');
  await assert.rejects(tools.invoke('issue_edit', { ...edit, originalPrompt: 'Stale wording' }), /changed/);
  await assert.rejects(flows.action({ ...input, revision: saved.revision }), /Approve this issue/);
});
