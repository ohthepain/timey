import { requireThat } from './common.mjs';
import { planAccess, planIdentity, planVersion } from './chatgpt-plan-store.mjs';

const provider = 'model_providers.openai_chatgpt_plan.';
const configuration = [
  'model_provider="openai_chatgpt_plan"',
  provider + 'name="ChatGPT plan"',
  provider + 'base_url="https://api.openai.com/v1"',
  provider + 'env_key="ACCESS_TOKEN"',
  provider + 'wire_api="responses"',
  provider + 'requires_openai_auth=false',
  provider + 'supports_websockets=false',
  'shell_environment_policy.exclude=["ACCESS_TOKEN"]',
  'agents.enabled=false',
  'features.apps=false',
  'features.image_generation=false',
  'features.computer_use=false',
  'features.code_mode_tool_search=false',
  'features.plugins=false',
  'features.hooks=false',
].flatMap((setting) => ['-c', setting]);

export async function planAuthentication(root, profile, identity, version) {
  const access = await planAccess(root, profile);
  function verify() {
    requireThat(
      [identity === planIdentity(root, profile), version === planVersion(root, profile)].every(Boolean),
      'The ChatGPT plan connection changed. Reconnect before continuing.'
    );
    return { type: 'chatgptPlan' };
  }
  requireThat(
    [access.identity === identity, access.version === version, access.accessToken, access.expiresAt > Date.now()].every(
      Boolean
    ),
    'Reconnect the original ChatGPT plan before continuing.'
  );
  verify();
  return {
    args: configuration,
    projectKey: false,
    home: access.home,
    expiresAt: access.expiresAt,
    clientInfo: { name: 'timey_factory', title: 'Timey Factory', version: '1.0.0' },
    environment: () => ({ ACCESS_TOKEN: access.accessToken }),
    redact: (line) => line.replaceAll(access.accessToken, '[redacted]'),
    authenticate: verify,
    verify,
  };
}

export function retainPlanThread(connection, threadId, params) {
  if (!connection.authentication?.expiresAt) return;
  const { cwd, sandbox, approvalPolicy, approvalsReviewer, config, developerInstructions, model, ephemeral } = params;
  connection.detachedThreads.delete(threadId);
  connection.planThreads.set(threadId, {
    cwd,
    sandbox,
    approvalPolicy,
    approvalsReviewer,
    config,
    developerInstructions,
    model,
    ephemeral,
  });
}

export function guardPlanParams(method, params) {
  if (!['thread/start', 'thread/resume'].includes(method)) return;
  const override = Object.keys(params.config || {}).some((key) =>
    /^(?:model_provider|shell_environment_policy)/.test(key)
  );
  requireThat(
    !override && !params.modelProvider,
    'A ChatGPT plan thread cannot override its provider or shell environment.'
  );
}

export async function resumePlanTurn(connection, threadId) {
  connection.authentication.verify();
  if (connection.renewing) await connection.renewing;
  if (connection.authentication.expiresAt <= Date.now() + 60000) await renew(connection, threadId);
  const params = connection.detachedThreads.get(threadId);
  if (!params) return;
  return resumeDetached(connection, threadId, params);
}

async function resumeDetached(connection, threadId, params) {
  await connection.ready();
  const { ephemeral, ...options } = params;
  const result = await connection.call('thread/resume', { ...options, threadId, excludeTurns: true });
  requireThat(
    result.thread?.id === threadId && result.thread.status?.type === 'idle',
    'Codex did not confirm the original conversation is idle after renewal.'
  );
  connection.detachedThreads.delete(threadId);
}

async function renew(connection, threadId) {
  const current = connection.planThreads.get(threadId);
  requireThat(current && !current.ephemeral, 'Restart this temporary discussion to renew ChatGPT plan access.');
  requireThat(
    [connection.turns, connection.pending, connection.requests].every((map) => map.size === 0),
    'Wait for active Codex work to finish before renewing ChatGPT plan access.'
  );
  connection.renewing = restart(connection).finally(() => {
    connection.renewing = null;
  });
  connection.starting = connection.renewing;
  await connection.starting;
}
async function restart(connection) {
  const child = connection.child;
  requireThat(child?.exitCode === null && !child.signalCode, 'Reconnect Codex before renewing ChatGPT access.');
  connection.child = null;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
  timeout.unref();
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
  connection.detachedThreads = new Map(connection.planThreads);
  await connection.closeChatTools();
  return connection.connect();
}
