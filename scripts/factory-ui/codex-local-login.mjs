import { randomUUID } from 'node:crypto';
import { AgentProcess } from './agent-process.mjs';
import { cleanEnvironment, requireThat } from './common.mjs';
import { loginChallenge } from './codex-runner-login.mjs';

const messages = {
  pending: 'Complete sign-in in your browser.',
  completed: 'Signed in to ChatGPT on the Factory host.',
  failed: 'ChatGPT sign-in failed. Please try again.',
  expired: 'ChatGPT sign-in expired. Please try again.',
  cancelled: 'ChatGPT sign-in cancelled.',
};

let current;

function finish(session, status) {
  if (session.status !== 'pending') return;
  session.status = session.cancelling && status === 'failed' ? 'cancelled' : status;
  clearTimeout(session.timer);
  session.agent?.close();
  delete session.agent;
  delete session.start;
}

function completed(session, params) {
  if (!session.nativeId) {
    session.early = params;
    return;
  }
  if (params.loginId !== session.nativeId) return;
  finish(session, params.success ? 'completed' : 'failed');
}

async function start(session) {
  try {
    const agent = new AgentProcess({
      command: 'codex',
      args: ['app-server', '--listen', 'stdio://'],
      cwd: session.root,
      env: cleanEnvironment(),
      protocol: 'codex',
      request() {
        throw Error('Sign-in cannot grant permissions.');
      },
      event({ method, params }) {
        if (method === 'account/login/completed') completed(session, params);
      },
    });
    session.agent = agent;
    agent.onFailure = () => finish(session, 'failed');
    await agent.call('initialize', { clientInfo: { name: 'factory_local_login', version: '1' } }, 15000);
    agent.send({ method: 'initialized' });
    const response = await agent.call('account/login/start', { type: 'chatgpt' }, 15000);
    const challenge = loginChallenge(response, 'chatgpt');
    session.nativeId = response.loginId;
    session.timer = setTimeout(() => finish(session, 'expired'), 600000).unref();
    if (session.early) completed(session, session.early);
    return { installed: true, loginId: session.id, ...challenge, message: messages[session.status] };
  } catch {
    finish(session, 'failed');
    throw Error('Codex could not start browser sign-in. Check the CLI and login policy on this machine.');
  }
}

export function startLocalLogin(root) {
  if (current?.status === 'pending') {
    requireThat(current.root === root, 'A sign-in is already in progress on this machine.');
    return current.start;
  }
  current = { root, id: randomUUID(), status: 'pending' };
  current.start = start(current);
  return current.start;
}

export async function localLoginStatus(root, loginId, cancel = false) {
  const session = current;
  requireThat(
    session?.root === root && session.id === loginId,
    'This sign-in expired or belongs to another connection.'
  );
  if (cancel) await cancelLogin(session);
  return { status: session.status, message: messages[session.status] };
}

async function cancelLogin(session) {
  if (session.status === 'pending') {
    session.cancelling = true;
    await session.agent.call('account/login/cancel', { loginId: session.nativeId }, 3000).catch(() => {});
    finish(session, 'cancelled');
  }
}
