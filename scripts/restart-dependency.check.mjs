import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureFixture } from './factory-capture-fixture.mjs';
import { writeJson, git as runGit } from './factory-ui/common.mjs';
import { createBossAutoRestart } from './factory-ui/boss-auto-restart.mjs';
import { scheduleDeliveryRestart } from './factory-ui/flow-issue-dependencies.mjs';
import { FlowRunCapacity, pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { saveAutoRestartSetting } from './factory-ui/project-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const dependent = { id: '20261025-existing', title: '#408', content: '' };
const merge = { id: 'merge', kind: 'merge', attempts: [] };

async function waitingFixture(t) {
  const { root, service, git } = captureFixture(t);
  const source = { id: '20261024-source', title: '#422', content: '' };
  writeFileSync(
    join(root, '.issues', source.id + '.md'),
    `---\nid: ${source.id}\ntitle: Delivery\nstate: backlog\n---\nDelivery\n`
  );
  await ensureProjectStores(service, { fresh: true });
  await issueAnnotations(service).mutate(
    {
      action: 'add',
      issueId: dependent.id,
      annotationId: 'restart',
      type: 'dependency',
      targetIssueId: source.id,
      requireRestart: true,
    },
    { kind: 'user', id: 'fixture' }
  );
  const branch = git('branch', '--show-current');
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'scripts/factory-ui.mjs'), 'export default true;');
  writeFileSync(join(root, '.gitignore'), '.issues/\nnode_modules\n');
  git('add', 'scripts', '.gitignore');
  git('commit', '-qm', 'Install Factory');
  const installed = join(root, '.issues', 'installed');
  git('clone', root, installed);
  service.runtimeIdentity = { checkout: installed, branch, sourceChanged: false, revision: git('rev-parse', 'HEAD') };
  saveAutoRestartSetting(root, false, false);
  service.autoRestart = createBossAutoRestart(service);
  const prior = { kind: 'work', id: 'work', attempts: [{ status: 'completed', id: 'saved-work' }] };
  const flow = { target: { branch }, blocks: [prior, merge], revision: 7 };
  const delivery = { blocks: [] };
  const starts = [];
  const flows = {
    service,
    active: new Map(),
    overnight: { owns: () => false },
    groups: { masterId: () => null },
    issues: (id) => [id === dependent.id ? dependent : source],
    selected: (id) => flows.issues(id)[0],
    read: ({ id }) => (id === dependent.id ? flow : delivery),
    resumeRunRequest: async (ticket) => starts.push(ticket),
  };
  const capacity = new FlowRunCapacity(flows);
  const queue = capacity.queue();
  const input = {
    action: 'continue',
    blockId: merge.id,
    issueId: dependent.id,
    revision: flow.revision,
    approval: 'saved-approval',
  };
  const ticket = await queue.request({
    kind: 'action',
    issueNumber: 408,
    blockId: merge.id,
    issueId: dependent.id,
    revision: flow.revision,
    input,
  });
  return { service, root, git, source, delivery, flows, capacity, queue, ticket, starts, flow };
}

test('#408 resumes its saved Merge once after #422 closes and the verified replacement finishes publishing', async (t) => {
  const { service, root, git, source, delivery, flows, capacity, queue, ticket, starts, flow } =
    await waitingFixture(t);
  const before = structuredClone(flow);
  await pumpRunCapacity(capacity);
  assert.match((await queue.find(dependent.id)).reason, /delivery/i);
  assert.ok(!service.autoRestart.active());
  source.closed = true;
  await scheduleDeliveryRestart(flows, source);
  assert.ok(!service.autoRestart.active());
  writeFileSync(join(root, 'source.js'), 'export const value = 2;\n');
  git('commit', '-qam', 'Deliver #422');
  const revision = git('rev-parse', 'HEAD');
  delivery.merged = { revision };
  await scheduleDeliveryRestart(flows, source);
  service.autoRestart.poll();
  assert.equal(service.autoRestart.active().pull, true);
  assert.equal(service.autoRestart.waitingForDelivery(revision), true);
  await service.autoRestart.start(
    async () => {},
    () => true
  );
  const restarting = service.autoRestart.active();
  assert.equal(restarting.phase, 'restarting', restarting.reason);
  assert.equal(runGit(service.runtimeIdentity.checkout, 'rev-parse', 'HEAD'), revision);
  service.runtimeIdentity.revision = revision;
  const replacement = new FlowRunCapacity(flows);
  const dispatched = [];
  replacement.runInBackground = (slot, work) => dispatched.push(replacement.run(slot, work));
  await pumpRunCapacity(replacement);
  assert.match((await queue.find(dependent.id)).reason, /verification/);
  assert.deepEqual(starts, []);
  await listener(service, restarting, [revision, 'f'.repeat(40)]);
  assert.match(service.autoRestart.active().reason, /missing delivery/);
  assert.equal(service.autoRestart.waitingForDelivery(revision), true);
  await pumpRunCapacity(replacement);
  assert.deepEqual(starts, []);
  await listener(service, restarting, [revision]);
  assert.equal(service.autoRestart.waitingForDelivery(revision), false);
  await queue.configure(1);
  const other = await queue.request({ kind: 'action', issueId: 'other' });
  const reservation = await queue.grant(other, replacement.session);
  await pumpRunCapacity(replacement);
  assert.deepEqual(starts, []);
  await queue.transition(reservation);
  await pumpRunCapacity(replacement);
  await Promise.all(dispatched);
  await pumpRunCapacity(replacement);
  assert.deepEqual(
    starts.map(({ id, input }) => ({ id, input })),
    [{ id: ticket.id, input: ticket.input }]
  );
  assert.deepEqual(flow, before);
});

async function listener(service, request, requiredRevisions) {
  writeJson(request.receipt, { pid: process.pid });
  writeJson(join(service.store.directory, 'boss-auto-restart.json'), [
    { ...request, previousPid: process.pid + 1, requiredRevisions },
  ]);
  service.autoRestart = createBossAutoRestart(service);
  await service.autoRestart.ready(async () => {});
}

test('cancelling a required restart survives queue dispatch and leaves the saved Merge waiting for its revision', async (t) => {
  const { service, git, source, delivery, flows, capacity, queue, starts, ticket } = await waitingFixture(t);
  writeFileSync(join(service.root, 'source.js'), 'export const value = 3;\n');
  git('commit', '-qam', 'Required change');
  const revision = git('rev-parse', 'HEAD');
  source.closed = true;
  delivery.merged = { revision };
  await scheduleDeliveryRestart(flows, source);
  assert.equal(service.autoRestart.active().phase, 'draining');
  service.autoRestart.cancel();
  service.autoRestart = createBossAutoRestart(service);
  await scheduleDeliveryRestart(flows, source);
  await pumpRunCapacity(capacity);
  const waiting = await queue.find(dependent.id);
  assert.equal(waiting.id, ticket.id);
  assert.match(waiting.reason, new RegExp(revision));
  assert.deepEqual(starts, []);
  assert.equal(service.autoRestart.status(), null);
});

test('cancelling during pull preparation prevents the handoff', async (t) => {
  const { service } = await waitingFixture(t);
  const restart = service.autoRestart;
  restart.requestUser(true);
  let handedOff = false;
  const pulling = restart.start(
    () => {
      handedOff = true;
    },
    () => true
  );
  assert.equal(restart.status().stage, 'pulling');
  restart.cancel();
  await pulling;
  assert.equal(handedOff, false);
  assert.equal(createBossAutoRestart(service).status(), null);
});
