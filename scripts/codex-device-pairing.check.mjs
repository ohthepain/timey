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
  const request = f.signed('heartbeat');
  assert.equal(f.devices.authenticate(request).runnerId, device.runnerId);
  assert.throws(() => f.devices.authenticate(request), /already received/);
  assert.throws(() => f.devices.authenticate({ ...request, projectId: 'other' }), /another project/);
  assert.equal(f.devices.local('first', 'a-browser-instance-2'), null);
  assert.equal(f.devices.local('second', f.browserId), null);
  f.hosted.subjects = ['second'];
  assert.throws(() => f.devices.authenticate(f.signed('heartbeat')), /no longer/);
  f.hosted.subjects.push('first');
  f.browser('disconnect');
  assert.throws(() => f.devices.authenticate(f.signed('heartbeat')), /revoked/);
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
