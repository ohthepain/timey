import { execFileSync } from 'node:child_process';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';
import { requireRunnerLock } from './factory-workspace.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSync, closeSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gitFixture } from './git-fixture.mjs';
import { createCoordination, inputDigest } from './factory-ui/stores/coordination.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { git } from './factory-ui/common.mjs';
import { DeviceTurnConnection, recoverDeviceTurn } from './factory-ui/device-turn.mjs';
import { deviceThreadRecord, exchangeDeviceAttempt } from './factory-ui/device-attempts.mjs';
import { deviceWorktree, collectDeviceContribution } from './factory-ui/device-contribution.mjs';

async function hosted(t, projectId = 'listly') {
  const host = gitFixture(t, 'host-');
  host.git('remote', 'add', 'origin', 'https://example.test/listly.git');
  writeFileSync(join(host.root, '.gitignore'), '.issues/\n');
  host.git('add', '.gitignore');
  host.git('commit', '-qm', 'base');
  const base = host.git('rev-parse', 'HEAD');

  const records = recordStore(await openFilesRecords({ id: 'fixture' }, { root: host.root, projectId }), null, {
    allowInlineLarge: true,
  });
  const coordination = createCoordination(records, { runnerId: 'host' });
  const profile = { machine: 'local', runnerId: 'laptop', projectId, operatorId: 'owner' };
  const service = {
    root: host.root,
    projectStores: { coordination, projectId, runnerId: 'host' },
    codexDevices: { byRunner: () => ({ ...profile, repository: 'example.test/listly', checkout: '/import' }) },
  };
  const laptop = gitFixture(t, 'laptop-');
  laptop.git('fetch', host.root, base);
  const issueId = 'work';
  const attempt = { id: 'original', status: 'running', executionConnection: profile };
  const flow = {
    issueId,
    workspace: { checkout: host.root },
    blocks: [{ id: 'work', kind: 'work', attempts: [attempt] }],
  };
  const owner = { issueId, token: 'first', attemptId: attempt.id, runnerId: 'host' };
  await coordination.acquire(owner, 'first');
  await coordination.commit('flow', [{ key: 'flows/work', revision: null }], [{ key: 'flows/work', value: flow }]);
  return { host, laptop, service, profile, owner, base, coordination };
}

async function dispatch(f, clientId) {
  const { host, laptop, profile, service, owner, base } = f;
  const flow = { issueId: owner.issueId, attemptId: owner.attemptId, blockId: 'work', claim: inputDigest(owner.token) };
  const connection = new DeviceTurnConnection({
    service,
    root: host.root,
    profile,
    issueId: owner.issueId,
    flow,
    onEvent: () => assert.fail('unexpected event'),
  });
  const thread = await connection.attach(host.root, {}, () => {}, 'workspace-write', undefined, f.tools);
  const pending = connection.turn(thread, host.root, 'work', undefined, [], { model: 'fixture' }, { clientId });
  let assignment;
  for (let count = 0; count < 100 && !assignment?.id; count++) {
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 10))]);
    assignment = exchangeDeviceAttempt(host.root, profile, {}, 1);
  }
  assert.ok(assignment.id);
  const { id, lease } = assignment;
  const directory = join(laptop.root, '.issues', id);
  mkdirSync(directory, { recursive: true });
  const checkout = deviceWorktree(laptop.root, directory, id, base);
  writeFileSync(join(checkout, 'change'), clientId);
  git(checkout, 'add', 'change');
  git(checkout, 'commit', '-qm', clientId);
  const contribution = collectDeviceContribution(checkout, id, base, 'done', true);
  const renewed = exchangeDeviceAttempt(
    host.root,
    profile,
    { id, lease, reconcile: true, renewalId: randomUUID() },
    Date.now()
  );
  assert.notEqual(renewed.lease, lease);
  const events = [{ type: 'terminal', sequence: 1, status: 'completed', output: 'done', contribution }];
  const send = (batch = events) =>
    exchangeDeviceAttempt(host.root, profile, { id, lease: renewed.lease, events: batch });
  return {
    connection,
    send,
    pending,
    checkout,
    head: contribution.head,
    row: () => deviceThreadRecord(host.root, thread, profile, clientId),
  };
}

test('takeover at application rejects the renewed old owner and preserves its bundle at the same base', async (t) => {
  const f = await hosted(t);
  const { host, coordination, owner, base } = f;
  const old = await dispatch(f, 'old');
  const commit = coordination.commit.bind(coordination);
  let transfer = true;
  coordination.commit = async (id, checks, writes) => {
    if (transfer && writes[0].key === 'device-effects/work') {
      transfer = false;
      await coordination.release(owner, 'release');
      owner.token = 'replacement';
      await coordination.acquire(owner, 'acquire');
    }
    return commit(id, checks, writes);
  };
  old.send();
  old.send();
  await assert.rejects(old.pending, { code: 'STORE_CONFLICT' });
  assert.equal(host.git('rev-parse', 'HEAD'), base);
  assert.equal(existsSync(join(host.root, '.issues/factory-device-evidence')), false);
  assert.ok(old.row().events[0].contribution.bundle.data);
  writeFileSync(join(old.checkout, 'edits'), 'unsaved');
  const current = await dispatch(f, 'current');
  current.send();
  current.send();
  assert.equal(await current.pending, 'done');
  assert.equal(host.git('rev-parse', 'HEAD'), current.head);
  assert.equal(host.git('rev-list', '--count', base + '..HEAD'), '1');
  assert.equal(git(old.checkout, 'rev-parse', 'HEAD'), old.head);
  assert.equal(readFileSync(join(old.checkout, 'edits'), 'utf8'), 'unsaved');
});

test('reservation blocks transfer through Git application while Timey and another Listly issue progress', async (t) => {
  const f = await hosted(t);
  const work = await dispatch(f, 'current');
  const { coordination, owner } = f;
  const commit = coordination.commit.bind(coordination);
  const other = await hosted(t, 'timey');
  let checked = false;
  coordination.commit = async (id, checks, writes) => {
    const result = await commit(id, checks, writes);
    if (writes[0].value && writes[0].key === 'device-effects/work') {
      await assert.rejects(coordination.release(owner, 'during'), { code: 'STORE_CONFLICT' });
      await coordination.acquire({ ...owner, issueId: 'listly-other' }, 'another');
      await other.coordination.acquire({ ...owner, issueId: 'timey' }, 'unrelated');
      checked = true;
    }
    return result;
  };
  work.send();
  assert.equal(await work.pending, 'done');
  assert.ok(checked);
  await work.connection.confirmCurrent(f.host.root);
  await coordination.release(owner, 'after');
  await assert.rejects(work.connection.confirmCurrent(f.host.root), { code: 'STORE_NOT_OWNER', lateDevice: true });
});

test('revoking the paired runner after terminal upload leaves the checkout and proof untouched', async (t) => {
  const f = await hosted(t);
  const work = await dispatch(f, 'late');
  work.send();
  f.service.codexDevices.byRunner = () => null;
  await assert.rejects(work.pending, { code: 'STORE_NOT_OWNER' });
  assert.equal(f.host.git('rev-parse', 'HEAD'), f.base);
  assert.equal(existsSync(join(f.host.root, '.issues/factory-device-evidence')), false);
  assert.equal(work.row().events.length, 1);
});

test('the old runner cannot deliver a terminal after the same-base claim changes', async (t) => {
  const f = await hosted(t);
  const work = await dispatch(f, 'stale');
  await f.coordination.release(f.owner, 'retire');
  await f.coordination.acquire({ ...f.owner, token: 'new-token' }, 'replace');
  work.send();
  await assert.rejects(work.pending, { code: 'STORE_NOT_OWNER' });
  assert.equal(f.host.git('rev-parse', 'HEAD'), f.base);
  assert.equal(work.row().events[0].contribution.head, work.head);
  assert.equal((await f.coordination.get('claims/work')).value.token, 'new-token');
});

test('a changed local route denies late work even with the original project, device and base', async (t) => {
  const f = await hosted(t);
  const { value: local } = await f.coordination.get('flows/work');
  delete f.service.projectStores;
  f.service.flows = { autoplay: new Map(), store: { readExisting: () => local } };
  const work = await dispatch(f, 'local');
  local.blocks[0].attempts[0].invalidatedAt = new Date().toISOString();
  work.send();
  await assert.rejects(work.pending, { code: 'STORE_NOT_OWNER' });
  assert.equal(f.host.git('rev-parse', 'HEAD'), f.base);
});

test('a stale tool request stays in the inbox without invoking the hosted tool', async (t) => {
  const f = await hosted(t);
  let calls = 0;
  f.tools = { definitions: [{ name: 'review' }], invoke: () => calls++ };
  const work = await dispatch(f, 'tool');
  await f.coordination.release(f.owner, 'retire');
  const request = { name: 'review', id: randomUUID() };
  work.send([
    { sequence: 1, type: 'tool', request },
    { sequence: 2, type: 'terminal', status: 'interrupted' },
  ]);
  await assert.rejects(work.pending, { code: 'STORE_NOT_OWNER' });
  assert.equal(calls, 0);
  assert.deepEqual(work.row().answers, {});
});

test('replacement resumes the exact reserved application after the original process exits', async (t) => {
  const { hostname } = await import('node:os');
  const f = await hosted(t);
  const work = await dispatch(f, 'restart');
  const key = 'device-effects/work';
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid']));
  const value = { host: hostname(), pid, id: work.row().id, token: randomUUID() };
  await f.coordination.commit('before-exit', [{ key, revision: null }], [{ key, value }]);
  await assert.rejects(f.coordination.release(f.owner, 'premature'), { code: 'STORE_CONFLICT' });
  work.send();
  assert.equal(await work.pending, 'done');
  assert.equal(f.host.git('rev-parse', 'HEAD'), work.head);
  assert.equal(await f.coordination.get(key), null);
});

const effectKey = 'device-effects/work';

async function interruptApplication(f, work, phase, owner) {
  const { coordination } = f;
  const commit = coordination.commit.bind(coordination);
  coordination.commit = async (id, checks, writes) => {
    const [write] = writes;
    if (write.key !== effectKey) return commit(id, checks, writes);
    if (write.value) {
      Object.assign(write.value, owner);
      const result = await commit(id, checks, writes);
      if (phase === 'after') return result;
    }
    throw Error('Factory exited');
  };
  work.send();
  await assert.rejects(work.pending, /Factory exited/);
  coordination.commit = commit;
  assert.equal(f.host.git('rev-parse', 'HEAD'), phase === 'before' ? f.base : work.head);
}

function replaceWriter(t, root, owner) {
  const lock = join(root, '.issues/factory-ui-server.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
  const path = join(root, '.issues/runner.lock');
  const fd = openSync(path, 'a');
  const env = { ...process.env, FACTORY_WORKSPACE: root, FACTORY_LOCK_PATH: path, FACTORY_RUNNER_FD: String(fd) };
  t.mock.property(process, 'env', env);
  const writer = acquireProjectWriter(root, requireRunnerLock);
  t.after(() => {
    writer.close();
    closeSync(fd);
  });
}

for (const phase of ['before', 'after']) {
  test('hosted replacement reconciles a reservation interrupted ' + phase + ' Git application', async (t) => {
    const f = await hosted(t);
    const { host, coordination, service, profile, owner } = f;
    const work = await dispatch(f, phase);
    const previous = { host: 'previous-task', pid: Number(execFileSync(process.execPath, ['-p', 'process.pid'])) };
    await interruptApplication(f, work, phase, previous);
    const recover = () => recoverDeviceTurn(service, work.connection.threadId, profile, host.root, phase);
    await assert.rejects(recover(), /pending device effect/);
    await assert.rejects(coordination.release(owner, 'uncertain'), { code: 'STORE_CONFLICT' });
    await coordination.acquire({ ...owner, issueId: 'independent' }, 'independent');
    replaceWriter(t, host.root, previous);

    const commit = coordination.commit.bind(coordination);
    coordination.commit = async (id, checks, writes) => {
      if (writes[0].key === effectKey && !writes[0].value) {
        assert.equal(host.git('rev-parse', 'HEAD'), work.head);
        assert.equal((await coordination.get(effectKey)).value.id, work.row().id);
      }
      return commit(id, checks, writes);
    };
    assert.equal((await recover()).output, 'done');
    assert.equal(await coordination.get(effectKey), null);
    assert.equal((await recover()).output, 'done');
    assert.equal(
      host
        .git('reflog', '--format=%H')
        .split('\n')
        .filter((head) => head === work.head).length,
      1
    );
    await coordination.release(owner, 'release');
    await coordination.acquire({ ...owner, token: 'replacement' }, 'transfer');
  });
}

test('an unresolved Git application keeps the retired owner fenced until the checkout is reconciled', async (t) => {
  const f = await hosted(t);
  const work = await dispatch(f, 'dirty');
  const previous = { host: 'previous-task', pid: 42 };
  await interruptApplication(f, work, 'before', previous);
  replaceWriter(t, f.host.root, previous);
  const recover = () => recoverDeviceTurn(f.service, work.connection.threadId, f.profile, f.host.root, 'dirty');
  writeFileSync(join(f.host.root, '.gitignore'), 'unresolved');
  await assert.rejects(recover(), /clean claimed checkout/);
  await assert.rejects(f.coordination.release(f.owner, 'blocked'), { code: 'STORE_CONFLICT' });
  assert.equal(f.host.git('rev-parse', 'HEAD'), f.base);
  f.host.git('restore', '.gitignore');
  assert.equal((await recover()).output, 'done');
  assert.equal(await f.coordination.get(effectKey), null);
});

test('a live owner and a different retired process cannot authorize a pending application', async (t) => {
  const f = await hosted(t);
  const work = await dispatch(f, 'live');
  const { hostname } = await import('node:os');
  await interruptApplication(f, work, 'before', { host: hostname(), pid: process.pid });
  const recover = () => recoverDeviceTurn(f.service, work.connection.threadId, f.profile, f.host.root, 'live');
  await assert.rejects(recover(), /pending device effect/);
  await assert.rejects(f.coordination.release(f.owner, 'live'), { code: 'STORE_CONFLICT' });
  const saved = await f.coordination.get(effectKey);
  await f.coordination.commit(
    'foreign',
    [{ key: effectKey, revision: saved.revision }],
    [{ key: effectKey, value: { ...saved.value, host: 'previous-task' } }]
  );
  replaceWriter(t, f.host.root, { host: 'previous-task', pid: process.pid + 1 });
  await assert.rejects(recover(), /pending device effect/);
  await assert.rejects(f.coordination.release(f.owner, 'mismatch'), { code: 'STORE_CONFLICT' });
  assert.equal(f.host.git('rev-parse', 'HEAD'), f.base);
});
