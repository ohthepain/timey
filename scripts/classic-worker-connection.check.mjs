import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { openAiOperator } from './factory-ui/openai-operator.mjs';
import { saveConversationState } from './factory-ui/conversation-store.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { classicWorkerScope, attachClassicDevice } from './factory-ui/classic-worker-connection.mjs';
import { codexCredentialRef } from './factory-ui/codex-authentication.mjs';

function fixture(t) {
  const { root, git } = gitFixture(t, 'classic-connection-');
  git('remote', 'add', 'origin', 'https://github.com/example/sample.git');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(join(root, '.env'), 'FACTORY_OPENAI_API_KEY=fixture-key-for-worker\n');
  const profile = {
    operatorId: 'owner',
    runnerId: 'laptop-id',
    machine: 'local',
    method: 'chatgpt',
    projectId: readStoreConfig(root).projectId,
    credentialRef: 'a'.repeat(64),
  };
  const service = {
    root,
    lifecycleTasks: new Map(),
    lifecycleRuns: {},
    workerConnections: new Map(),
    workerTools: () => ({ definitions: [] }),
    store: {
      runs: [],
      connected: new Set(),
      add(action, kind, base) {
        const run = { id: 'worker-id', actionId: action.id, kind, base, events: [] };
        this.runs.push(run);
        return run;
      },
      update: Object.assign,
    },
    api: { inspect: () => ({ registry: { actions: [] } }), reserve() {}, attach() {} },
    perform(run, work) {
      this.task = work;
    },
    codexDevices: {
      byRunner: () => ({ online: true, credentials: { chatgpt: { credentialRef: profile.credentialRef } } }),
    },
  };
  const action = { id: 'worker-action', issues: ['issue-1'], basis: { head: 'a'.repeat(40) } };
  const queue = { issues: [{ id: 'issue-1' }], lifecycle: [] };
  const as = (operatorId, fn) =>
    openAiOperator.run({ operatorId, browserId: 'my-browser-key-abcdefghijkl', service }, fn);
  const launch = () => FactoryUI.prototype.launchOwned.call(service, { action, queue });
  return { root, profile, service, as, launch };
}

test('Classic worker retains the issue thread’s device and rejects another operator before reserving work', async (t) => {
  const { root, profile, service, as, launch } = fixture(t);
  const threadId = 'device-1a3a6086-6bbd-4876-b032-b4fb929efbcb';
  saveConversationState(root, 'issue-1', { threadId, executionConnection: profile });
  assert.throws(() => as('other', launch), /Only the operator/);
  assert.equal(service.store.runs.length, 0);
  as('owner', launch);
  const [run] = service.store.runs;
  assert.deepEqual(run.executionConnection, profile);
  const scoped = as('owner', () => classicWorkerScope(service, run));
  assert.equal(scoped.codex.device, true);
  assert.equal(await attachClassicDevice(scoped, run, root, 'workspace-write', threadId), threadId);
  assert.equal(run.threadId, threadId);
  assert.deepEqual(run.executionConnection, profile);
  service.codexDevices.byRunner = () => ({ online: false });
  assert.throws(() => as('owner', () => classicWorkerScope(service, run)), /Reconnect the original computer/);
});

test('Classic server worker binds its operator and key without consulting a paired runner', (t) => {
  const { root, service, as, launch } = fixture(t);
  service.codexDevices.byRunner = () => assert.fail('Remote launch consulted a device.');
  as('owner', launch);
  const [run] = service.store.runs;
  assert.equal(run.executionConnection.machine, 'remote');
  assert.equal(run.executionConnection.operatorId, 'owner');
  assert.equal(codexCredentialRef(root, run.executionConnection), run.executionConnection.credentialRef);
  assert.equal(as('owner', () => classicWorkerScope(service, run)).codex.profile, run.executionConnection);
  assert.throws(() => as('other', () => classicWorkerScope(service, run)), /Only the operator/);
});
