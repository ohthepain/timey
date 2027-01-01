import { deviceBindingPath } from './delivery-authority.mjs';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { cleanEnvironment, digest, requireThat, writeJson } from './common.mjs';
import { deviceFingerprint, signDeviceRequest } from './device-proof.mjs';
import { repositoryIdentity } from './stores/config.mjs';
import { codexCredentialRef } from './codex-authentication.mjs';
import { deviceQuota } from './device-quota.mjs';
import { readCodexQuota } from './codex-quota.mjs';
import { codexRunnerSettings } from './codex-runner-settings.mjs';
import { runDeviceAttempts } from './device-attempt-runner.mjs';

function identityPath(origin, root) {
  return join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
    'factory-codex',
    'devices',
    digest(JSON.stringify([origin, root])) + '.json'
  );
}

function bindCheckout(origin, { checkout, repository, projectId, runnerId }) {
  const path = deviceBindingPath(checkout);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeJson(path, { origin, checkout, repository, projectId, runnerId });
  return join(dirname(identityPath(origin, checkout)), digest(runnerId));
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
  bindCheckout(origin, { ...binding, checkout });
  return binding.fingerprint;
}

function credentials(status) {
  return {
    apiKey: { available: status.keyStatus === 'Found', credentialRef: status.credentials.apiKey },
    chatgpt: {
      available: status.chatgpt.status === 'signed-in',
      credentialRef: status.credentials.chatgpt,
      maskedIdentity: status.chatgpt.identity,
      credentialVersion: status.credentialVersions?.chatgpt,
      expired: status.chatgpt.status === 'expired',
    },
  };
}

function openLogin(url) {
  const target = new URL(url);
  requireThat(
    target.protocol === 'https:' && target.origin === 'https://auth.openai.com',
    'Codex returned an unrecognized sign-in site.'
  );
  const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [target.href], {
    stdio: 'ignore',
    env: cleanEnvironment(),
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(Error('Could not open the sign-in browser.'))));
  });
}

async function allowance(root, device, payload) {
  const profile = { ...device, method: 'chatgpt', credentialRef: payload.credentialRef };
  const verified = () =>
    requireThat(
      profile.credentialRef && profile.credentialRef === codexCredentialRef(root, profile),
      'Refresh the selected ChatGPT credential before reading quota.'
    );
  verified();
  const quota = await readCodexQuota({ root, profile, force: payload.force === true });
  verified();
  return deviceQuota(quota);
}

async function testDeviceMethod(root, device, payload, id, settings) {
  requireThat(['chatgpt', 'apiKey'].includes(payload.method), 'Unsupported Codex authentication method.');
  requireThat(
    typeof payload.credentialRef === 'string' && payload.credentialRef.length > 0,
    'Refresh the selected credential before testing.'
  );
  const profile = { ...device, method: payload.method, credentialRef: payload.credentialRef };
  const { ready } = await settings(root, profile, 'test');
  return { id, failed: ready !== true };
}

export async function deviceSettingsCommand(root, device, { id, action, payload }, settings = codexRunnerSettings) {
  if (action === 'quota') return { id, quota: await allowance(root, device, payload) };
  requireThat(['test', 'login', 'login-status', 'cancel-login'].includes(action), 'Unsupported settings operation.');
  if (action === 'test') return testDeviceMethod(root, device, payload, id, settings);
  const profile = { ...device, method: 'chatgpt' };
  const value = await settings(root, profile, action, payload.loginId);
  if (value.authUrl) await openLogin(value.authUrl);
  return { id, status: value.status, loginId: value.loginId };
}

async function keepDeviceOnline(root, device, request, signal) {
  let result;
  let generation = randomUUID();
  async function heartbeat() {
    const current = await codexRunnerSettings(root, { ...device, method: 'chatgpt' }, 'status').then(
      credentials,
      () => ({ upgrade: true })
    );
    const sent = result;
    const { command } = await request('heartbeat', { credentials: current, generation, result: sent });
    if (sent) result = undefined;
    if (command) {
      void deviceSettingsCommand(root, device, command).then(
        (value) => {
          result = value;
        },
        () => {
          result = { id: command.id, failed: true };
        }
      );
    }
  }
  while (!signal.aborted) {
    try {
      await heartbeat();
    } catch (error) {
      if (error.status === 403) throw error;
      generation = randomUUID();
    }
    await delay(3500, undefined, { signal });
  }
}

export async function serveDevice(origin, root) {
  const checkout = realpathSync(root);
  const { identity, device } = JSON.parse(readFileSync(identityPath(origin, checkout), 'utf8'));
  requireThat(
    identity.origin === origin && device.checkout === checkout && repositoryIdentity(checkout) === device.repository,
    'Pair the current checkout before running it.'
  );
  const request = deviceRequest(identity);
  const state = bindCheckout(origin, device);
  const controller = new AbortController();
  try {
    await Promise.all([
      keepDeviceOnline(checkout, device, request, controller.signal),
      runDeviceAttempts({ request, state, root: checkout, device, signal: controller.signal }),
    ]);
  } finally {
    controller.abort();
  }
}
