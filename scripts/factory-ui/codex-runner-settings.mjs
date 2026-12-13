import { isolatedHostedCodex } from './codex-host-isolation.mjs';
import { acquireCodexMetadata, closeCodexMetadata } from './codex-account.mjs';
import { codexCredentialRef, codexProjectKeyPresent } from './codex-authentication.mjs';
import { checkCodexProjectConnection } from './codex-connection-check.mjs';
import { codexProfileDirectory, savedCodexLogin } from './codex-profile-home.mjs';
import { checkCodexRunnerVersion } from './codex-runner-capabilities.mjs';
import { runnerLogin } from './codex-runner-login.mjs';
import { requireThat } from './common.mjs';

const observations = new Map();
const disabled = {
  status: 'disabled',
  message: 'Hosted ChatGPT requires an isolated operator and project environment.',
};

export function cachedRunnerChat(root, profile) {
  const id = codexProfileDirectory(root, profile);
  const login = savedCodexLogin(root, profile);
  if (!login) return { status: 'sign-in' };
  const observed = observations.get(id) || {};
  if (observed.version === login.version) return { ...observed.view, credentialVersion: login.version };
  return { status: 'unverified', credentialVersion: login.version };
}

async function signedIn(root, profile, login) {
  const id = codexProfileDirectory(root, profile);
  const connection = acquireCodexMetadata(root, profile);
  try {
    await connection.ready();
    await connection.call('account/read', { refreshToken: false });
    const [name, domain] = login.email.split('@');
    const view = {
      status: 'signed-in',
      credentialVersion: login.version,
      identity: name.slice(0, 1) + '•••@' + domain,
    };
    observations.set(id, { version: login.version, view });
    return view;
  } catch {
    closeCodexMetadata(root, profile);
    const view = { status: 'expired', credentialVersion: login.version, message: 'Sign in again on this machine.' };
    observations.set(id, { version: login.version, view });
    return view;
  } finally {
    connection.close();
  }
}

async function chatStatus(root, profile, hosted) {
  if (hosted) return disabled;
  const login = savedCodexLogin(root, profile);
  if (!login) return { status: 'sign-in' };
  return signedIn(root, { ...profile, credentialRef: codexCredentialRef(root, profile) }, login);
}

async function status(root, profile, hosted) {
  const apiKey = codexCredentialRef(root, { ...profile, method: 'apiKey' });
  const chat = { ...profile, method: 'chatgpt' };
  const chatgpt = await chatStatus(root, chat, hosted);
  return {
    keyStatus: codexProjectKeyPresent(root) ? 'Found' : 'Missing',
    chatgpt,
    credentialVersions: { apiKey, chatgpt: chatgpt.credentialVersion ?? null },
    credentials: { apiKey, chatgpt: chatgpt.status === 'signed-in' ? codexCredentialRef(root, chat) : null },
  };
}

async function testCredential(root, profile) {
  const ref = codexCredentialRef(root, profile);
  requireThat(
    ref && (!profile.credentialRef || ref === profile.credentialRef),
    'Set up the requested credential on this machine.'
  );
  try {
    return await checkCodexProjectConnection(root, { ...profile, credentialRef: ref });
  } catch {
    return {
      ready: false,
      checkedAt: new Date().toISOString(),
      credentialRef: ref,
      message: 'Codex could not complete the test turn. Check the selected account, model access and billing.',
    };
  }
}
function loginType(root, profile) {
  if (!process.env.FACTORY_PUBLIC_ORIGIN && profile.machine !== 'remote') return 'chatgpt';
  return isolatedHostedCodex(root, profile) ? 'chatgptDeviceCode' : null;
}

export async function codexRunnerSettings(root, profile, action = 'status', loginId) {
  const type = loginType(root, profile);
  const version = await checkCodexRunnerVersion(type === 'chatgptDeviceCode' && action === 'login');
  if (action === 'status') return { ...(await status(root, profile, !type)), version };
  if (action === 'test') return testCredential(root, profile);
  requireThat(['login', 'login-status', 'cancel-login'].includes(action), 'Choose a supported connection action.');
  requireThat(type, disabled.message);
  return runnerLogin(root, profile, action, loginId, type);
}
