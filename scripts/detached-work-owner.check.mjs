import assert from 'node:assert/strict';
import { git } from './factory-ui/common.mjs';
import { bindDevice } from './factory-ui/device-authority.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectFlowRecovery, resumeFlowRecovery } from './factory-ui/flow-fixer.mjs';
import { saveConversationState } from './factory-ui/conversation-store.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { assignDeviceTurn, exchangeDeviceAttempt } from './factory-ui/device-attempts.mjs';

function detached(t) {
  const root = mkdtempSync(join(tmpdir(), 'detached-work-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const issueId = 'timey',
    attemptId = 'original',
    blockId = 'work',
    runnerId = 'authority';
  const owner = { issueId, attemptId, runnerId, token: 'initial' };
  const record = { value: owner, revision: 1 };
  const attempt = { id: attemptId, status: 'running' };
  const flow = {
    issueId,
    workspace: { checkout: root },
    workspaceRunnerId: runnerId,
    revision: 1,
    blocks: [{ kind: 'work', id: blockId, attempts: [attempt] }],
  };
  const pending = { owner, flow: structuredClone(flow) };
  const stores = {
    runnerId,
    coordination: { get: (key) => (key === 'claims/' + issueId ? record : undefined) },
    commands: () => [],
    readIssue: () => ({ flow }),
  };
  const confirmed = [];
  const flows = {
    service: { root, projectStores: stores, ownServer() {}, serverControl: { allow() {} } },
    autoplay: new Map(),
    active: new Map(),
    closureBusy: () => false,
    selected: () => ({ id: issueId }),
    store: { pendingFlow: () => pending },
    fixerConfirm: (_issue, _block, claim, result) => confirmed.push([claim, result]),
  };
  const assignment = { issueId, blocker: { blockId, attemptId, blockKind: 'work', code: 'FLOW_STALLED' } };
  return {
    flows,
    record,
    attempt,
    root,
    pending,
    confirmed,
    inspect: () => inspectFlowRecovery(flows, assignment),
    resume: (prior) => resumeFlowRecovery(flows, assignment, prior),
  };
}

test('Resume rechecks the exact claim revision and current Work route on replacement', async (t) => {
  const f = detached(t);
  const result = f.pending.flow.blocks[0].attempts[0];
  Object.assign(result, { status: 'completed', endedAt: new Date().toISOString() });
  const before = await f.inspect();
  assert.equal(before.status, 'retryable');
  f.record.revision++;
  await f.resume(before);
  assert.deepEqual(f.confirmed, []);
  const rechecked = await f.inspect();
  assert.notEqual(rechecked.fingerprint, before.fingerprint);
  f.attempt.pauseRequestedAt = new Date().toISOString();
  assert.equal((await f.resume(rechecked)).status, 'paused');
  delete f.attempt.pauseRequestedAt;
  f.attempt.invalidatedAt = new Date().toISOString();
  assert.equal((await f.resume(rechecked)).status, 'owned');
  delete f.attempt.invalidatedAt;
  assert.equal((await f.resume(rechecked)).status, 'confirmed');
  assert.deepEqual(f.confirmed, [[f.record.value, result]]);
});

test('Replacement waits for the exact paired terminal event before recovery', async (t) => {
  const f = detached(t);
  const { root, flows } = f;
  const { issueId, attemptId } = f.record.value;
  git(root, 'init', '-q');
  git(root, 'remote', 'add', 'origin', 'https://example.test/timey.git');
  const profile = {
    projectId: readStoreConfig(root).projectId,
    operatorId: 'me',
    runnerId: 'device',
    machine: 'local',
    method: 'chatgpt',
    credentialRef: 'example',
  };
  flows.service.codexDevices = {
    byRunner: () => ({
      online: true,
      projectId: profile.projectId,
      repository: 'example.test/timey',
      checkout: root,
      credentials: { chatgpt: { credentialRef: 'example' } },
    }),
  };
  f.attempt.executionConnection = profile;
  flows.store.pendingFlow = () => undefined;
  const threadId = 'device-11111111-1111-1111-1111-111111111111';
  const receipt = { attemptId, round: 1, threadId, turnId: 'turn', clientId: attemptId + '-1' };
  const save = () =>
    saveConversationState(root, issueId, {
      flowBlocks: { work: { executionConnection: profile, messageId: attemptId, threadId, flowReceipt: receipt } },
    });
  save();
  const stores = flows.service.projectStores;
  stores.projectId = profile.projectId;
  const { flow } = stores.readIssue(issueId);
  stores.coordination.getMany = (keys) =>
    keys.map((key) => (key === 'flows/' + issueId ? { key, value: flow, revision: 1 } : stores.coordination.get(key)));
  stores.coordination.commit = (_id, _checks, writes) => ({
    records: writes.map((write) => ({ ...write, revision: 1 })),
  });
  const binding = await bindDevice(flows.service, profile, root, {
    issueId,
    attemptId,
    blockId: 'work',
    claim: inputDigest(f.record.value.token),
  });
  const id = assignDeviceTurn(root, profile, { issueId, threadKey: threadId, attemptId: receipt.clientId }, binding);
  const { lease } = exchangeDeviceAttempt(root, profile, {});
  const events = [{ sequence: 1, type: 'accepted', turnId: receipt.turnId, threadId: 'provider' }];
  exchangeDeviceAttempt(root, profile, { id, lease, events });
  assert.equal((await f.inspect()).status, 'waiting');
  events.push({ sequence: 2, type: 'terminal', status: 'interrupted', providerStatus: 'interrupted' });
  exchangeDeviceAttempt(root, profile, { id, lease, events });
  exchangeDeviceAttempt(root, profile, { id, lease, events });
  const ready = await f.inspect();
  assert.equal(ready.status, 'retryable', ready.reason);
  receipt.clientId = 'another-1';
  save();
  assert.equal((await f.resume(ready)).status, 'owned');
  assert.deepEqual(f.confirmed, []);
  receipt.clientId = attemptId + '-1';
  save();
  assert.equal((await f.resume(ready)).status, 'confirmed');
  assert.equal(f.confirmed.length, 1);
  assert.equal(f.confirmed[0][1].id, attemptId);
  assert.equal(f.confirmed[0][1].status, 'blocked');
});

test('a recovered completed device Work response runs the reviewed import checks and preserves the original checkout', async (t) => {
  const { gitFixture } = await import('./git-fixture.mjs');
  const { validateProject } = await import('./factory-ui/import-operations.mjs');
  const { BlockCatalog } = await import('./factory-ui/block-catalog.mjs');
  const { recoverDeviceWork } = await import('./factory-ui/flow-executor.mjs');
  const { writeFileSync, readFileSync, existsSync, realpathSync } = await import('node:fs');
  const source = gitFixture(t, 'listly-source-');
  const root = realpathSync(source.root);
  const home = mkdtempSync(join(import.meta.dirname, '../node_modules/replacement-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const settings = { lint: 'test -f source', sequence: 'lint' };
  writeFileSync(join(root, 'factory.operations.json'), JSON.stringify(settings));
  writeFileSync(join(root, 'source'), 'original');
  source.git('add', '.');
  source.git('commit', '-qm', 'base');
  const previous = process.env;
  process.env = { ...previous, FACTORY_IMPORT_ROOT: root, FACTORY_IMPORT_HOME: home };
  t.after(() => {
    process.env = previous;
  });
  assert.equal((await validateProject({ root, home, settings })).status, 'passed');
  const service = { root: join(home, 'service') };
  const checkout = join(service.root, '.issues', 'issue-work', 'listly');
  source.git('worktree', 'add', '-q', '--detach', service.root, 'HEAD');
  source.git('worktree', 'add', '-q', '-b', 'device-work', checkout, 'HEAD');
  writeFileSync(join(root, 'source'), 'local edits');
  const definition = new BlockCatalog(service.root).read().entries.find((entry) => entry.id === 'work');
  const attempt = { id: 'current', definitionChecksum: definition.checksum };
  const block = { id: 'work', kind: 'work', attempts: [attempt] };
  const workspace = { checkout, branch: 'device-work', base: source.git('rev-parse', 'HEAD') };
  const flow = { issueId: 'listly', blocks: [block], workspace, target: {} };
  const manifest = {
    focusedTests: [],
    tutorialRequirements: [{ id: 'listly', command: null, reason: 'Internal check' }],
  };
  const output = ['Completed', '```flow-result', JSON.stringify(manifest), '```'].join('\n');
  const input = {
    issue: { id: 'listly' },
    flow,
    block,
    attempt,
    output,
    threadId: 'original-thread',
    turnId: 'original-turn',
  };
  const result = await recoverDeviceWork(service, input);
  assert.equal(result.status, 'completed');
  assert.equal(result.result.turnId, 'original-turn');
  assert.equal(result.result.commit, workspace.base);
  assert.ok(result.evidence.some((item) => item.label === 'Project operations'));
  assert.equal(existsSync(join(root, '.issues')), false);
  assert.equal(readFileSync(join(root, 'source'), 'utf8'), 'local edits');
  attempt.definitionChecksum = 'changed';
  await assert.rejects(recoverDeviceWork(service, input), /definition changed/);
});
