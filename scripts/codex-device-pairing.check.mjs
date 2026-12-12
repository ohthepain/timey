import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git } from './factory-ui/common.mjs';
import { CodexDevices } from './factory-ui/codex-devices.mjs';
import { signDeviceRequest } from './factory-ui/device-proof.mjs';

function pairing(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-device-'));
  git(root, 'init');
  git(root, 'remote', 'add', 'origin', 'https://github.com/example/sample.git');
  const hosted = { origin: 'https://factory.example.org', subjects: ['first', 'second'] };
  const clock = { time: 1700000000000 };
  const devices = new CodexDevices(root, hosted, { now: () => clock.time });
  t.after(() => {
    devices.database?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const browserId = 'a-browser-instance-1';
  const keys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const identity = { ...keys, origin: hosted.origin, projectId: null, runnerId: null };
  const browser = (action, extra) => devices.browser('first', browserId, { action, ...extra });
  const signed = (action, payload = {}) => signDeviceRequest(identity, action, payload, clock.time);
  function redeem() {
    const { code, repository } = browser('start');
    return signed('redeem', {
      code,
      publicKey: keys.publicKey,
      label: 'My laptop',
      checkout: '/projects/sample',
      repository,
    });
  }
  function approve() {
    const binding = devices.redeem(redeem());
    Object.assign(identity, { projectId: binding.projectId, runnerId: binding.runnerId });
    devices.confirmRunner(devices.authenticate(signed('confirm', {})), { fingerprint: binding.fingerprint });
    return browser('confirm', { fingerprint: binding.fingerprint }).device;
  }
  return { devices, browserId, browser, clock, hosted, signed, identity, redeem, approve };
}

test('pairing code is single-use, time limited and bound to the repository', (t) => {
  const f = pairing(t);
  const expired = f.redeem();
  f.clock.time += 300001;
  assert.throws(() => f.devices.redeem(expired), /expired/);
  const valid = f.redeem();
  assert.throws(
    () => f.devices.redeem(f.signed('redeem', { ...valid.payload, repository: 'other' })),
    /another project/
  );
  const device = f.devices.redeem(valid);
  assert.throws(() => f.devices.redeem(valid), /already used/);
  assert.throws(() => f.browser('confirm', { fingerprint: device.fingerprint }), /both ends/);
  assert.equal(f.devices.local('first', f.browserId), null);
});

test('both confirmations bind the device to this operator, browser and project; revocation blocks the next call', (t) => {
  const f = pairing(t);
  const device = f.approve();
  const request = f.signed('exchange');
  assert.equal(f.devices.authenticate(request).runnerId, device.runnerId);
  assert.throws(() => f.devices.authenticate(request), /already received/);
  assert.throws(() => f.devices.authenticate({ ...request, projectId: 'other' }), /another project/);
  assert.equal(f.devices.local('first', 'a-browser-instance-2'), null);
  assert.equal(f.devices.local('second', f.browserId), null);
  f.hosted.subjects = ['second'];
  assert.throws(() => f.devices.authenticate(f.signed('exchange')), /no longer/);
  f.hosted.subjects.push('first');
  f.browser('disconnect');
  assert.throws(() => f.devices.authenticate(f.signed('exchange')), /revoked/);
});

test('device request authenticates action and payload and expires before reuse', (t) => {
  const f = pairing(t);
  f.approve();
  const request = f.signed('heartbeat', { credentials: {} });
  assert.throws(() => f.devices.authenticate({ ...request, action: 'exchange' }), /invalid/);
  assert.throws(() => f.devices.authenticate({ ...request, payload: { different: true } }), /invalid/);
  f.clock.time += 61000;
  assert.throws(() => f.devices.authenticate(request), /expired/);
});

test('settings results belong to the paired operator and the requested action', async (t) => {
  const f = pairing(t);
  const device = f.approve();
  f.devices.heartbeat(device, { credentials: {} });
  const payload = { method: 'apiKey', credentialRef: 'opaque-key-identity' };
  const result = f.devices.invoke('first', f.browserId, 'test', payload);
  assert.throws(() => f.devices.invoke('second', f.browserId, 'test', payload), /Connect/);
  const { command } = f.devices.heartbeat(device, { credentials: {} });
  assert.deepEqual(command.payload, payload);
  assert.equal(command.action, 'test');
  assert.deepEqual(f.devices.heartbeat(device, { credentials: {} }), {});
  f.devices.heartbeat(device, { credentials: {}, result: { id: command.id } });
  assert.equal((await result).ok, true);
  f.clock.time += 30000;
  assert.equal(f.devices.local('first', f.browserId).online, false);
  assert.throws(() => f.devices.invoke('first', f.browserId, 'test', payload), /Connect/);
});

test('a failed paid test on the device reports failure even when its credential is present', async () => {
  const { deviceSettingsCommand } = await import('./factory-ui/device-client.mjs');
  const command = {
    id: 'test-request',
    action: 'test',
    payload: { method: 'apiKey', credentialRef: 'opaque-key-identity' },
  };
  const calls = [];
  const result = await deviceSettingsCommand('.', {}, command, async (root, profile, action) => {
    calls.push([action, profile.method]);
    return action === 'status' ? { credentials: { apiKey: 'opaque-key-identity' } } : { ready: false };
  });
  assert.equal(result.failed, true);
  assert.deepEqual(calls, [['test', 'apiKey']]);
});

test('listener verifies signed payloads and revocation before dispatch and restricts unsigned requests to pairing', async (t) => {
  const { codexDeviceRoutes } = await import('./factory-ui/device-routes.mjs');
  const { digest } = await import('./factory-ui/common.mjs');
  const f = pairing(t);
  const device = f.approve();
  const service = { root: f.devices.root };
  const hosted = { ...f.hosted, host: 'factory.example.org' };
  const route = codexDeviceRoutes(service, hosted, (req) => {
    req.read?.();
    return req.payload;
  });
  service.codexDevices.now = () => f.clock.time;
  t.after(() => service.codexDevices.database?.close());
  const headers = { host: hosted.host, 'content-type': 'application/json' };
  const req = (payload, extra = {}) => ({ method: 'POST', headers: { ...headers, ...extra }, payload });
  const response = {
    setHeader() {},
    end(text) {
      return JSON.parse(text);
    },
  };
  const proof = (payload) => ({
    'x-factory-device-proof': Buffer.from(
      JSON.stringify(f.signed('heartbeat', { hash: digest(JSON.stringify(payload)) }))
    ).toString('base64url'),
  });
  await assert.rejects(route(req({ action: 'exchange' }), response), /proof required/);
  const payload = {
    credentials: { chatgpt: { available: true, credentialRef: 'a'.repeat(64), maskedIdentity: 'd•••@example.com' } },
  };
  assert.deepEqual(await route(req(payload, proof(payload)), response), {});
  assert.equal(
    service.codexDevices.byRunner('first', device.runnerId).credentials.chatgpt.maskedIdentity,
    'd•••@example.com'
  );
  await route(req({ ...payload, different: true }, proof(payload)), response);
  assert.equal(response.statusCode, 403);
  response.statusCode = 200;
  const request = req(payload, proof(payload));
  request.read = () => f.browser('disconnect');
  await route(request, response);
  assert.equal(response.statusCode, 403);
});

test('on-demand quota forwards only numeric allowance windows to the requesting browser', async (t) => {
  const f = pairing(t);
  const device = f.approve();
  f.devices.heartbeat(device, { credentials: {} });
  const result = f.devices.invoke('first', f.browserId, 'quota', { credentialRef: 'opaque-key-identity' });
  const { command } = f.devices.heartbeat(device, { credentials: {} });
  assert.equal(command.action, 'quota');
  const window = { remainingPercent: 65, durationMinutes: 300, resetsAt: 1700100000 };
  const quota = {
    status: 'available',
    checkedAt: f.clock.time,
    accountId: 'private-id',
    limits: [{ label: 'private-label', windows: [window] }],
  };
  f.devices.heartbeat(device, { credentials: {}, result: { id: command.id, quota } });
  assert.deepEqual(await result, {
    status: 'available',
    checkedAt: f.clock.time,
    limits: [{ id: '0', label: 'Codex', windows: [window] }],
  });
});
