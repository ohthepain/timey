import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureFixture } from './factory-capture-fixture.mjs';
import { writeJson, git as runGit } from './factory-ui/common.mjs';
import { createBossAutoRestart } from './factory-ui/boss-auto-restart.mjs';
import { contributionDelivered } from './factory-ui/flow-issue-contribution.mjs';
import { scheduleDeliveryRestart } from './factory-ui/flow-issue-dependencies.mjs';
import { FlowRunCapacity, pumpRunCapacity } from './factory-ui/flow-run-capacity.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { saveAutoRestartSetting } from './factory-ui/project-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const dependent = { id: '20261025-existing', title: '#408', content: '' };
const merge = { id: 'merge', kind: 'merge', attempts: [] };

async function waitingFixture(t, issueNumber = 408) {
  const { root, service, git } = captureFixture(t);
  service.flows = createIssueFlows(service);
  const source = { id: '20261024-source', title: issueNumber === 614 ? '#613' : '#422', content: '' };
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
    issueNumber,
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

const original = 'export const value = 1;\n';
const changed = 'export const value = 2;\nexport const ready = true;\n';
const retained = 'export const value = 2;\nexport const later = 3;\nexport const ready = true;\n';

function editSource({ root, git }, contents) {
  writeFileSync(join(root, 'source.js'), contents);
  git('commit', '-qam', 'Update source');
  return git('rev-parse', 'HEAD');
}

test('remote prerequisite checks let Factory serve other work while resolving the destination', async (t) => {
  const fixture = await waitingFixture(t);
  const revision = editSource(fixture, changed);
  const { root, flow, service } = fixture;
  flow.target.remote = root;
  let serviced = false;
  setImmediate(() => (serviced = true));
  assert.equal(await contributionDelivered(service.runtimeIdentity.checkout, flow, { revision }), true);
  assert.equal(serviced, true);
  editSource(fixture, original);
  assert.equal(await contributionDelivered(service.runtimeIdentity.checkout, flow, { revision }), false);
});

async function directMerge(t) {
  const fixture = await waitingFixture(t);
  const { git, service, delivery, flow, source, root } = fixture;
  service.autoRestart = undefined;
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'prerequisite');
  const head = editSource(fixture, changed);
  delivery.target = { ...flow.target };
  delivery.blocks.push({
    kind: 'work',
    attempts: [{ status: 'completed', result: { base, head, uncommitted: false } }],
  });
  git('switch', '-q', flow.target.branch);
  git('merge', '--no-ff', '-qm', 'Direct merge', head);
  await moveStoredIssue(root, source.id, 'open', 'archive');
  Object.assign(source, service.flows.selected(source.id), { closure: { reason: 'obsolete' } });
  assert.equal(source.location, 'archive');
  return fixture;
}

function admit({ service, flows, flow, capacity }) {
  flows.runCapacity = capacity;
  return service.flows.requireWorkDependencies.call(flows, dependent, flow);
}

async function stillWaiting(fixture, reason) {
  const { capacity, queue, starts } = fixture;
  await pumpRunCapacity(capacity);
  assert.match((await queue.find(dependent.id))?.reason ?? '', reason);
  await assert.rejects(admit(fixture), reason);
  assert.deepEqual(starts, []);
}

async function startsOnce(fixture) {
  const { flows, queue, starts, ticket } = fixture;
  const capacity = new FlowRunCapacity(flows);
  const dispatched = [];
  capacity.runInBackground = (slot, work) => dispatched.push(capacity.run(slot, work));
  await admit({ ...fixture, capacity });
  await pumpRunCapacity(capacity);
  await Promise.all(dispatched);
  await pumpRunCapacity(capacity);
  assert.ok(!(await queue.find(dependent.id)));
  assert.deepEqual(
    starts.map(({ id }) => id),
    [ticket.id]
  );
}

test('a direct merge survives archive and overlapping additions but waits for the running Factory revision', async (t) => {
  const fixture = await directMerge(t);
  const revision = editSource(fixture, retained);
  await stillWaiting(fixture, /restart/i);
  const identity = fixture.service.runtimeIdentity;
  runGit(identity.checkout, 'pull', '--ff-only');
  identity.revision = revision;
  await startsOnce(fixture);
});

for (const [name, contents] of [
  ['full revert', original],
  ['partial revert', original + 'export const ready = true;\n'],
  ['ambiguous rewrite', 'export const value = 1 + 1;\nexport const ready = true;\n'],
]) {
  test('a direct merge stays blocked after ' + name, async (t) => {
    const fixture = await directMerge(t);
    const revision = editSource(fixture, contents);
    fixture.service.runtimeIdentity = { checkout: fixture.root, sourceChanged: false, revision };
    await stillWaiting(fixture, /remove.*dependency/i);
  });
}

test('a direct merge on another target cannot satisfy the dependency', async (t) => {
  const fixture = await directMerge(t);
  fixture.git('branch', 'other', 'HEAD^1');
  fixture.flow.target.branch = 'other';
  fixture.service.runtimeIdentity = {
    checkout: fixture.root,
    sourceChanged: false,
    revision: fixture.git('rev-parse', 'HEAD'),
  };
  await stillWaiting(fixture, /delivery|target|merge/i);
});

test('#614 waits for undelivered #613 until manual removal releases the saved request once', async (t) => {
  const fixture = await waitingFixture(t, 614);
  await stillWaiting(fixture, /delivery/i);
  assert.equal((await fixture.queue.find(dependent.id)).dependencies[0].title, '#613');
  await issueAnnotations(fixture.service).mutate(
    { action: 'clear', issueId: dependent.id, annotationId: 'restart' },
    { kind: 'user', id: 'fixture' }
  );
  await startsOnce(fixture);
});
