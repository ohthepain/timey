import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, requireThat, writeJson } from './common.mjs';
import { deviceFingerprint, signDeviceRequest } from './device-proof.mjs';
import { repositoryIdentity } from './stores/config.mjs';

function identityPath(origin, root) {
  return join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
    'factory-codex',
    'devices',
    digest(JSON.stringify([origin, root])) + '.json'
  );
}

function deviceRequest(identity) {
  return async (action, payload = {}) => {
    const body = JSON.stringify(payload);
    const headers = { 'content-type': 'application/json' };
    if (action !== 'redeem')
      headers['x-factory-device-proof'] = Buffer.from(
        JSON.stringify(signDeviceRequest(identity, action, { hash: digest(body) }))
      ).toString('base64url');
    const response = await fetch(new URL('/factory-device', identity.origin), {
      method: 'POST',
      redirect: 'error',
      headers,
      body: action === 'redeem' ? JSON.stringify(signDeviceRequest(identity, action, payload)) : body,
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok)
      throw Object.assign(
        Error('Factory rejected the device request. Check pairing, operator access and connection.'),
        { status: response.status }
      );
    return response.json();
  };
}

function deviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey };
}

export async function pairDevice(origin, root, ui) {
  const checkout = realpathSync(root);
  const repository = repositoryIdentity(checkout);
  requireThat(repository, 'Choose the matching Git repository with an origin remote.');
  const code = (await ui.question('Single-use code from Factory: ')).trim();
  const identity = { ...deviceKey(), origin, projectId: null, runnerId: null };
  const request = deviceRequest(identity);
  const binding = await request('redeem', {
    code,
    publicKey: identity.publicKey,
    checkout,
    label: hostname(),
    repository,
  });
  requireThat(
    binding.fingerprint === deviceFingerprint(identity.publicKey) && binding.repository === repository,
    'The pairing details do not match.'
  );
  const answer = await ui.question(
    `Operator ${binding.operatorId}\nProject ${binding.projectId}\nDevice ${hostname()}\nRepository ${repository}\nCheckout ${checkout}\nFingerprint ${binding.fingerprint}\nAllow approved Factory work here and return logs and changes? Type yes: `
  );
  requireThat(answer.trim() === 'yes', 'Pairing cancelled.');
  Object.assign(identity, { runnerId: binding.runnerId, projectId: binding.projectId });
  await request('confirm', { fingerprint: binding.fingerprint });
  const path = identityPath(origin, checkout);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeJson(path, { identity, device: { ...binding, checkout } });
  return binding.fingerprint;
}

export async function serveDevice(origin, root) {
  const checkout = realpathSync(root);
  const { identity, device } = JSON.parse(readFileSync(identityPath(origin, checkout), 'utf8'));
  requireThat(
    identity.origin === origin && device.checkout === checkout && repositoryIdentity(checkout) === device.repository,
    'Pair the current checkout before running it.'
  );
  return heartbeatLoop(deviceRequest(identity));
}
async function heartbeatLoop(request) {
  let generation = randomUUID();
  for (;;) {
    try {
      await request('heartbeat', { generation });
    } catch (error) {
      if (error.status === 403) throw error;
      generation = randomUUID();
    }
    await delay(3500);
  }
}
