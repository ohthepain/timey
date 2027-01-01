import { modelManifest } from './factory-ui/flow-block-data.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assignDeviceTurn,
  exchangeDeviceAttempt,
  interruptDeviceAttempt,
  observeDeviceAttempt,
  reserveDeviceTool,
  answerDeviceAttempt,
} from './factory-ui/device-attempts.mjs';
import {
  deviceWorktree,
  collectDeviceContribution,
  acceptDeviceContribution,
} from './factory-ui/device-contribution.mjs';
import { digest, git } from './factory-ui/common.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'factory-device-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const device = { projectId: 'project', runnerId: 'runner', operatorId: 'operator' };
function pairedService(root) {
  git(root, 'remote', 'add', 'origin', 'https://example.test/project.git');
  return {
    root,
    codexDevices: { byRunner: () => ({ ...device, repository: 'example.test/project', checkout: root }) },
  };
}
const task = { issueId: 'issue', attemptId: 'one', base: 'base' };
test('only the assigned device can resume the same attempt, replay missed events and acknowledge an interruption', async (t) => {
  const root = fixture(t);
  const id = assignDeviceTurn(root, device, task);
  assert.equal(assignDeviceTurn(root, device, task), id);
  assert.throws(() => assignDeviceTurn(root, device, { ...task, attemptId: 'another' }), /original/);
  const first = exchangeDeviceAttempt(root, device, { pollId: 'same-runner-process' }, 100);
  assert.deepEqual(exchangeDeviceAttempt(root, device, { pollId: 'same-runner-process' }, 101), first);
  assert.deepEqual(exchangeDeviceAttempt(root, { ...device, operatorId: 'another' }, {}), {});
  assert.deepEqual(exchangeDeviceAttempt(root, device, {}), { resume: id });
  const old = { id, lease: first.lease };
  const partial = { sequence: 1, type: 'delta', text: 'partial' };
  exchangeDeviceAttempt(root, device, { ...old, events: [partial] }, 102);
  assert.throws(
    () => exchangeDeviceAttempt(root, device, { ...old, events: [{ sequence: 3, type: 'terminal' }] }, 103),
    /order/
  );
  interruptDeviceAttempt(root, id);
  const renewal = { ...old, reconcile: true, renewalId: '577d1126-2403-40fa-be49-292aa2605c7e' };
  const renewed = exchangeDeviceAttempt(root, device, renewal, 50000);
  assert.equal(renewed.stop, true);
  assert.notEqual(renewed.lease, old.lease);
  assert.equal(exchangeDeviceAttempt(root, device, renewal, 50001).lease, renewed.lease);
  assert.throws(() => exchangeDeviceAttempt(root, device, old, 50001), /current/);
  assert.throws(
    () => exchangeDeviceAttempt(root, device, { ...renewal, renewalId: '08ecc817-655e-49d2-aa09-aedbdab9c707' }, 50001),
    /current/
  );
  const terminal = { sequence: 3, type: 'terminal', status: 'interrupted' };
  const replay = { id, lease: renewed.lease, events: [partial, { sequence: 2, type: 'interruptAck' }, terminal] };
  assert.equal(exchangeDeviceAttempt(root, device, replay, 50002).acknowledged, 3);
  assert.equal(exchangeDeviceAttempt(root, device, replay, 50003).acknowledged, 3);
  const observed = [];
  assert.deepEqual(await observeDeviceAttempt(root, id, (event) => observed.push(event)), terminal);
  assert.equal(observed[0].text, 'partial');
  assert.equal(observed.length, 2);
});
test('only a verified device commit and its declared evidence reach the claimed checkout', (t) => {
  const root = fixture(t);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Device fixture');
  git(root, 'config', 'user.email', 'fixture@example.test');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const id = 'a'.repeat(64);
  const runner = join(root, '.issues', 'device');
  mkdirSync(runner, { recursive: true });
  assert.throws(() => deviceWorktree(root, runner, id, '0'.repeat(40)));
  const checkout = deviceWorktree(root, runner, id, base);
  writeFileSync(join(checkout, 'change'), 'contribution');
  git(checkout, 'add', 'change');
  git(checkout, 'commit', '-qm', 'contribution');
  mkdirSync(join(checkout, '.issues'));
  writeFileSync(join(checkout, '.issues', 'proof'), 'verified evidence');
  const replay = {
    results: [{ name: 'first' }, { name: 'second' }],
    files: [{ name: 'trace.log', sha256: digest('trace') }],
  };
  writeFileSync(join(checkout, '.issues', 'trace.log'), 'trace');
  writeFileSync(join(checkout, '.issues', 'results.json'), JSON.stringify(replay));
  const output = [
    'Proof',
    '```flow-result',
    JSON.stringify({
      files: { proof: '.issues/proof' },
      orderedBrowserReplay: { results: '.issues/results.json', comparison: '.issues/results.json' },
    }),
    '```',
  ].join('\n');
  const contribution = collectDeviceContribution(checkout, id, base, output, true);
  assert.throws(
    () =>
      acceptDeviceContribution(
        root,
        id,
        base,
        { ...contribution, bundle: { ...contribution.bundle, sha256: 'bad' } },
        output,
        true
      ),
    /digest/
  );
  assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  const host = join(root, '.issues', 'host');
  git(root, 'clone', '-q', '--no-local', root, host);
  const delivered = acceptDeviceContribution(host, id, base, contribution, output, true);
  assert.match(delivered, /factory-device-evidence/);
  const mapped = modelManifest(delivered);
  for (const path of Object.values(mapped.orderedBrowserReplay)) {
    assert.deepEqual(JSON.parse(readFileSync(path)), replay);
    assert.equal(readFileSync(join(dirname(path), 'trace.log'), 'utf8'), 'trace');
  }
  const classicOutput = JSON.stringify({
    implementation_complete: true,
    artifacts: [{ path: join(checkout, '.issues/proof'), sha256: digest('verified evidence') }],
  });
  const schema = { required: ['implementation_complete', 'artifacts'] };
  const classic = collectDeviceContribution(checkout, id, base, classicOutput, true, schema);
  const [artifact] = JSON.parse(
    acceptDeviceContribution(host, id, base, classic, classicOutput, true, schema)
  ).artifacts;
  assert.equal(readFileSync(artifact.path, 'utf8'), 'verified evidence');
  assert.equal(readFileSync(join(host, 'change'), 'utf8'), 'contribution');
  assert.equal(git(host, 'rev-parse', 'HEAD'), contribution.head);
  assert.equal(acceptDeviceContribution(host, id, base, contribution, output, true), delivered);
});

test('both methods run in the paired repository and survive a lost terminal acknowledgement with one contribution', async (t) => {
  const { runDeviceAttempts } = await import('./factory-ui/device-attempt-runner.mjs');
  const { DeviceTurnConnection } = await import('./factory-ui/device-turn.mjs');
  const host = fixture(t),
    parent = fixture(t),
    state = join(parent, 'runner-state'),
    laptop = join(parent, 'laptop');
  git(host, 'init', '-q');
  git(host, 'config', 'user.name', 'Fixture');
  git(host, 'config', 'user.email', 'fixture@example.test');
  writeFileSync(join(host, '.gitignore'), '.issues/\n');
  git(host, 'add', '.gitignore');
  git(host, 'commit', '-qm', 'base');
  git(parent, 'clone', '-q', host, laptop);
  git(laptop, 'config', 'user.name', 'Fixture');
  git(laptop, 'config', 'user.email', 'fixture@example.test');
  const service = pairedService(host);
  for (const method of ['apiKey', 'chatgpt']) {
    const controller = new AbortController();
    let starts = 0,
      disconnect = true;
    const profile = { ...device, machine: 'local', method, credentialRef: 'opaque-' + method };
    const create = ({ profile: selected, root, onEvent }) => ({
      requests: new Map(),
      async ready() {},
      async start(cwd, _sandbox, retain) {
        assert.equal(root, laptop);
        assert.equal(selected.method, method);
        assert.ok(cwd.startsWith(state + '/'));
        starts++;
        retain({ status: 'ready', threadId: 'mock-native' });
        return 'mock-native';
      },
      async turn(thread, cwd, prompt, _schema, inputs, _settings, receipt) {
        assert.equal(thread, 'mock-native');
        assert.equal(inputs[0].text, 'supplied');
        receipt.accepted({ threadId: thread, turnId: 'native-turn' });
        onEvent({ method: 'item/agentMessage/delta', params: { delta: 'working' } });
        writeFileSync(join(cwd, method), prompt);
        git(cwd, 'add', method);
        git(cwd, 'commit', '-qm', method);
        return 'Verified';
      },
      close() {},
    });
    const runner = runDeviceAttempts({
      root: laptop,
      state,
      device,
      create,
      signal: controller.signal,
      async request(_action, body) {
        const result = exchangeDeviceAttempt(host, device, body);
        if (result.terminal && disconnect) {
          disconnect = false;
          throw Error('Temporary outage after server saved the terminal result');
        }
        if (result.terminal) controller.abort();
        return result;
      },
    });
    const events = [];
    const conn = new DeviceTurnConnection({
      service,
      root: host,
      profile,
      issueId: 'fixture',
      onEvent: (event) => events.push(event),
    });
    const thread = await conn.attach(host, {}, () => {}, 'workspace-write');
    const text = await conn.turn(
      thread,
      host,
      'paired ' + method,
      undefined,
      [{ type: 'text', text: 'supplied' }],
      { model: 'fixture' },
      { clientId: method, accepted() {} }
    );
    await runner;
    assert.equal(existsSync(join(laptop, '.issues')), false);
    const journal = join(
      state,
      'assignments',
      digest(device.runnerId),
      digest(JSON.stringify([device.projectId, method])),
      'journal.json'
    );
    const saved = JSON.parse(readFileSync(journal, 'utf8'));
    assert.equal(saved.acknowledged, saved.events.length);
    assert.equal(saved.events.at(-1).status, 'completed');
    assert.ok(readdirSync(join(state, 'threads')).length);
    assert.equal(text, 'Verified');
    assert.equal(starts, 1);
    assert.equal(events.filter((x) => x.params.delta === 'working').length, 1);
    assert.equal(readFileSync(join(host, method), 'utf8'), 'paired ' + method);
    git(laptop, 'fetch', 'origin');
  }
});

test('hosted tools keep one reservation and response across duplicate device events', (t) => {
  const root = fixture(t);
  const id = assignDeviceTurn(root, device, task);
  const assignment = exchangeDeviceAttempt(root, device, {});
  const requestId = '96e842ef-ef14-49b6-b931-7726d40f4342';
  const event = { sequence: 1, type: 'tool', request: { id: requestId, name: 'metadata', args: {} } };
  const payload = { id, lease: assignment.lease, events: [event] };
  exchangeDeviceAttempt(root, device, payload);
  assert.equal(reserveDeviceTool(root, id, requestId), true);
  assert.equal(reserveDeviceTool(root, id, requestId), false);
  answerDeviceAttempt(root, id, requestId, { result: 'original' });
  answerDeviceAttempt(root, id, requestId, { result: 'replacement' });
  assert.deepEqual(exchangeDeviceAttempt(root, device, payload).answers[requestId], { result: 'original' });
  assert.equal(reserveDeviceTool(root, id, requestId), false);
});
test('temporary discussions resolve named skills in the paired checkout', async (t) => {
  const { localProjectSkill } = await import('./factory-ui/device-attempt-runner.mjs');
  const root = fixture(t);
  const path = join(root, '.agents', 'skills', 'review', 'SKILL.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'Only this local skill');
  assert.equal(localProjectSkill(root, 'review').sha256, digest('Only this local skill'));
  assert.throws(() => localProjectSkill(root, '../review'), /by name/);
});

test('an interrupted native device turn retains its confirmed status and partial output', async (t) => {
  const { runDeviceAttempts } = await import('./factory-ui/device-attempt-runner.mjs');
  const { DeviceTurnConnection } = await import('./factory-ui/device-turn.mjs');
  const root = fixture(t);
  git(root, 'init', '-q');
  git(
    root,
    '-c',
    'user.name=Device',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--allow-empty',
    '-qm',
    'base'
  );
  const profile = { ...device, machine: 'local', method: 'apiKey', credentialRef: 'opaque' };
  const controller = new AbortController();
  const native = {
    requests: new Map(),
    async ready() {},
    async start(_cwd, _sandbox, retain) {
      retain({ status: 'ready', threadId: 'native' });
      return 'native';
    },
    async turn() {
      throw Object.assign(Error('operator interrupted the turn'), {
        terminalStatus: 'interrupted',
        partialText: 'saved partial',
      });
    },
    close() {},
  };
  const runner = runDeviceAttempts({
    root,
    device,
    create: () => native,
    signal: controller.signal,
    async request(_action, body) {
      const reply = exchangeDeviceAttempt(root, device, body);
      if (reply.terminal) controller.abort();
      return reply;
    },
  });
  const conn = new DeviceTurnConnection({
    service: pairedService(root),
    root,
    profile,
    issueId: 'interrupted',
    onEvent() {},
  });
  const thread = await conn.attach(root, {}, () => {}, 'read-only');
  await assert.rejects(conn.turn(thread, root, 'check', null, [], { model: 'fixture' }), {
    terminalStatus: 'interrupted',
    partialText: 'saved partial',
  });
  await runner;
});

test('offline checkpoint retains the assignment and resumes the original cursor once', async (t) => {
  const root = fixture(t);
  const id = assignDeviceTurn(root, device, task);
  const { lease } = exchangeDeviceAttempt(root, device, {}, 0);
  const resumed = [];
  const terminal = { sequence: 2, type: 'terminal', status: 'interrupted' };
  const delivered = [];
  const receive = (event) => delivered.push(event);
  const reply = await observeDeviceAttempt(root, id, receive, async (reason, wait) => {
    assert.match(reason, /original/);
    assert.throws(() => assignDeviceTurn(root, device, { ...task, attemptId: 'replacement' }), /original/);
    const renewed = exchangeDeviceAttempt(root, device, {
      id,
      lease,
      reconcile: true,
      renewalId: '577d1126-2403-40fa-be49-292aa2605c7e',
    });
    exchangeDeviceAttempt(root, device, {
      id,
      lease: renewed.lease,
      events: [{ type: 'delta', text: 'missed', sequence: 1 }, terminal],
    });
    await wait();
    resumed.push(id);
  });
  assert.deepEqual(resumed, [id]);
  assert.deepEqual(reply, terminal);
  await observeDeviceAttempt(root, id, receive);
  assert.deepEqual(
    delivered.filter((event) => event.type === 'delta').map((event) => event.text),
    ['missed']
  );
});
