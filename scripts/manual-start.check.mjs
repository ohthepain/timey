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

async function fixture(t, { fresh = false } = {}) {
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
  const { id } = await savedIssue(service, 'manual');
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
  await assert.rejects(chat({ ...input, revision: input.revision + 1 }), /changed/);
  await assert.rejects(chat({ ...input, action: 'start', blockId: confirmation.id }), /Confirm this specific/);
  assert.equal(issue().state, 'needs-approval');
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

test('queued Start cannot approve a proposal edited before capacity becomes available', async (t) => {
  const { service, flows, runs, issue, input, chat } = await fixture(t);
  const queue = flows.runCapacity.queue();
  await queue.configure(1);
  const holder = await queue.grant(await queue.request({ issueId: 'holder' }), flows.runCapacity.session);
  await chat(input);
  assert.equal((await queue.find(input.issueId)).state, 'queued');
  assert.equal(issue().state, 'needs-approval');
  await updateStoredIssueMetadata(service.root, issue(), { title: 'Revised proposal' });
  await queue.transition(holder);
  await pumpRunCapacity(flows.runCapacity);
  for (let i = 0; i < 100 && (await queue.find(input.issueId)); i++) await delay(30);
  assert.match(flows.autoplay.get(input.issueId).reason, /proposed issue changed/);
  assert.equal(issue().state, 'needs-approval');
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
