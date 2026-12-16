import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { AgentProcess } from './agent-process.mjs';
import { cleanEnvironment, requireThat, writeJson } from './common.mjs';
import { chatAccountHome, codexProfileDirectory, savedCodexLogin } from './codex-profile-home.mjs';

const sessions = new Map();
const loginUnavailable = {
  chatgptDeviceCode:
    'Codex device sign-in is unavailable. Check that the workspace allows device-code login, or use the API-key method.',
  chatgpt: 'Codex could not start browser sign-in. Check the CLI and the login policy on this machine.',
};

function finish(session, status) {
  if (session.status !== 'pending') return;
  session.status = status;
  clearTimeout(session.timer);
  session.process?.close();
  rmSync(session.home, { recursive: true, force: true });
  session.timer = setTimeout(() => {
    if (sessions.get(session.directory) === session) sessions.delete(session.directory);
  }, 300000);
  session.timer.unref();
}

function verifiedEmail(account, previous) {
  requireThat(account?.type === 'chatgpt', 'Codex did not verify a ChatGPT identity.');
  const email = account.email.trim().toLowerCase();
  requireThat(email.includes('@'), 'Codex did not report an account identity.');
  requireThat(!previous || previous.email === email, 'Use the account bound to this operator.');
  return email;
}

async function saveCompletedLogin(session) {
  const { account } = await session.process.call('account/read', { refreshToken: false });
  const email = verifiedEmail(account, session.previous);
  if (session.status !== 'pending') return;
  renameSync(join(session.home, 'auth.json'), join(chatAccountHome(session.directory), 'auth.json'));
  writeJson(join(session.directory, 'login.json'), { email, version: session.version });
  finish(session, 'completed');
}
async function completed(session, params) {
  if (![session.status === 'pending', params.loginId === session.loginId].every(Boolean)) return;
  if (!params.success) return finish(session, /expir/i.test(String(params.error)) ? 'expired' : 'failed');
  await saveCompletedLogin(session).catch(() => finish(session, 'failed'));
}

function verificationSite(address) {
  const url = new URL(address);
  requireThat(
    [url.origin === 'https://auth.openai.com', !url.username, !url.password].every(Boolean),
    'Codex returned an unrecognized sign-in site.'
  );
  return url.href;
}

export function loginChallenge(response, type) {
  requireThat(
    [response.type === type, typeof response.loginId === 'string'].every(Boolean),
    'Codex did not start the requested sign-in method.'
  );
  const device = type === 'chatgptDeviceCode';
  const url = verificationSite(device ? response.verificationUrl : response.authUrl);
  if (!device) return { authUrl: url };
  requireThat(/^[A-Z0-9-]{4,24}$/i.test(response.userCode ?? ''), 'Codex did not return a valid one-time code.');
  return { verificationUrl: url, userCode: response.userCode };
}

async function start(root, profile, directory, type) {
  const prior = sessions.get(directory);
  requireThat(prior?.status !== 'pending', 'A sign-in is already in progress. Finish or cancel it first.');
  const version = randomUUID();
  const home = join(directory, version);
  const session = { directory, home, version, status: 'pending', previous: savedCodexLogin(root, profile) };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  sessions.set(directory, session);
  try {
    const agent = new AgentProcess({
      command: 'codex',
      args: ['-c', 'cli_auth_credentials_store="file"', 'app-server', '--listen', 'stdio://'],
      cwd: home,
      env: { ...cleanEnvironment(), CODEX_HOME: home },
      protocol: 'codex',
      request() {
        throw Error('Sign-in cannot grant permissions.');
      },
      event({ method, params }) {
        if (method !== 'account/login/completed') return;
        if (!session.loginId) session.early = params;
        else void completed(session, params);
      },
    });
    session.process = agent;
    agent.onFailure = () => finish(session, 'failed');
    await agent.call('initialize', { clientInfo: { name: 'factory_operator_login', version: '1' } });
    agent.send({ method: 'initialized' });
    const response = await agent.call('account/login/start', { type });
    const challenge = loginChallenge(response, type);
    session.loginId = response.loginId;
    session.timer = setTimeout(() => finish(session, 'expired'), 600000);
    session.timer.unref();
    if (session.early) await completed(session, session.early);
    return { loginId: session.loginId, ...challenge };
  } catch {
    finish(session, 'failed');
    throw Error(loginUnavailable[type]);
  }
}

export async function runnerLogin(root, profile, action, loginId, type) {
  const directory = codexProfileDirectory(root, profile);
  if (action === 'login') return start(root, profile, directory, type);
  const session = sessions.get(directory);
  requireThat(Boolean(loginId), 'This login expired or belongs to another connection.');
  requireThat(session?.loginId === loginId, 'This login expired or belongs to another connection.');
  if (action === 'cancel-login') await cancel(session, loginId);
  return { status: session.status };
}
async function cancel(session, loginId) {
  if (session.status === 'pending') {
    // Close admission before awaiting the native cancellation acknowledgement.
    session.status = 'cancelling';
    try {
      await session.process.call('account/login/cancel', { loginId });
    } finally {
      session.status = 'pending';
      finish(session, 'cancelled');
    }
  }
}
