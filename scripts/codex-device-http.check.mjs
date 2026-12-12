import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { FactoryUI } from './factory-test-service.mjs';
import { factoryGitFixture } from './git-fixture.mjs';
import { digest } from './factory-ui/common.mjs';
import { signDeviceRequest } from './factory-ui/device-proof.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';

const host = 'factory.staging.example.org';
const origin = 'https://' + host;

function ask(port, path, { payload, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: payload ? 'POST' : 'GET',
        headers: {
          host,
          ...(payload && { 'content-type': 'application/json' }),
          ...headers,
        },
      },
      async (response) => {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString() });
      }
    );
    req.on('error', reject);
    req.end(payload && JSON.stringify(payload));
  });
}

function json(response) {
  assert.equal(response.status, 200, response.text);
  return JSON.parse(response.text);
}

test('hosted listener keeps browser OIDC and origin checks while a paired runner sends signed heartbeats until revoked', async (t) => {
  const { root, git } = factoryGitFixture(t, 'codex-device-http-');
  git('remote', 'add', 'origin', 'https://github.com/example/sample.git');
  const service = new FactoryUI(root, { preview: true });
  const server = createFactoryServer(service, { hosted: { origin, host, subjects: ['first', 'second'] } });
  t.after(() => service.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const post = (path, payload, headers) => ask(port, path, { payload, headers });
  const browserPath = '/api/codex-device';
  assert.equal((await ask(port, '/')).status, 401);
  assert.equal((await post(browserPath, { action: 'start' })).status, 401);
  const identity = { 'x-amzn-oidc-identity': 'first' };
  const page = await ask(port, '/', { headers: identity });
  assert.equal(page.status, 200, page.text);
  const cookie = page.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ');
  const browserHeaders = { ...identity, origin, cookie, 'x-factory-action': 'manual' };
  const browser = (payload) => post(browserPath, payload, browserHeaders);
  assert.equal(
    (await post(browserPath, { action: 'start' }, { ...browserHeaders, origin: 'https://elsewhere.test' })).status,
    400
  );
  const { code, repository } = json(await browser({ action: 'start' }));
  const keys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const device = { ...keys, origin, projectId: null, runnerId: null };
  const redeem = signDeviceRequest(device, 'redeem', {
    code,
    publicKey: keys.publicKey,
    label: 'My laptop',
    checkout: '/sample',
    repository,
  });
  const binding = json(await post('/factory-device', redeem));
  assert.equal((await post('/factory-device', redeem)).status, 400);
  Object.assign(device, { projectId: binding.projectId, runnerId: binding.runnerId });
  function signed(action, payload) {
    const proof = signDeviceRequest(device, action, { hash: digest(JSON.stringify(payload)) });
    return { 'x-factory-device-proof': Buffer.from(JSON.stringify(proof)).toString('base64url') };
  }
  const confirm = { fingerprint: binding.fingerprint };
  assert.equal((await post('/factory-device', {}, signed('heartbeat', {}))).status, 403);
  json(await post('/factory-device', confirm, signed('confirm', confirm)));
  assert.equal(json(await browser({ action: 'inspect' })).device.fingerprint, binding.fingerprint);
  assert.equal(json(await browser({ action: 'confirm', ...confirm })).device.runnerId, binding.runnerId);
  const heartbeat = { generation: randomUUID() };
  const envelope = signed('heartbeat', heartbeat);
  assert.deepEqual(json(await post('/factory-device', heartbeat, envelope)), {});
  assert.equal((await post('/factory-device', heartbeat, envelope)).status, 403);
  assert.equal((await post('/api/deployment-drain', {}, envelope)).status, 401);
  assert.deepEqual(json(await browser({ action: 'disconnect' })), { device: null });
  assert.equal((await post('/factory-device', {}, signed('heartbeat', {}))).status, 403);
});
