import { AgentProcess } from './agent-process.mjs';
import { runtimeAuthentication, codexProjectKeyAuthentication } from './codex-authentication.mjs';
import { cleanEnvironment, requireThat } from './common.mjs';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const expectedReply = 'FACTORY_CONNECTION_OK';

function watchResponse() {
  const { promise, resolve, reject } = Promise.withResolvers();
  promise.catch(() => {});
  return {
    promise,
    reject,
    usedTool: false,
    threadId: null,
    reply: null,
    recordItem(item) {
      if (item.type === 'agentMessage') this.reply = item.text;
      else if (!['userMessage', 'reasoning', 'plan'].includes(item.type)) this.usedTool = true;
    },
    event({ method, params = {} }) {
      if (params.threadId !== this.threadId) return;
      if (method === 'turn/completed') resolve(params.turn);
      if (method === 'item/completed') this.recordItem(params.item);
    },
  };
}

function checkRuntime(auth, home, profile, watch) {
  if (profile?.method === 'chatgpt' && !auth.expiresAt)
    symlinkSync(join(auth.home, 'auth.json'), join(home, 'auth.json'));
  writeFileSync(
    join(home, 'config.toml'),
    'web_search = "disabled"\n[features]\nshell_tool = false\napps = false\nplugins = false\nhooks = false\nbrowser_use = false\ncomputer_use = false\nimage_generation = false\nmulti_agent = false\nview_image = false\n',
    { mode: 0o600 }
  );
  return new AgentProcess({
    command: 'codex',
    args: [...auth.args, 'app-server', '--listen', 'stdio://'],
    env: { ...cleanEnvironment(), ...auth.environment(), CODEX_HOME: home },
    cwd: home,
    protocol: 'codex',
    event: (message) => watch.event(message),
    request() {
      throw Error('Connection checks cannot grant permissions.');
    },
  });
}

async function startCheck(agent, auth, home) {
  await agent.call('initialize', {
    clientInfo: auth.clientInfo ?? { name: 'timey_connection_check', version: '1' },
    capabilities: { experimentalApi: true },
  });
  agent.send({ method: 'initialized' });
  await auth.authenticate((method, params) => agent.call(method, params));
  const { thread } = await agent.call('thread/start', {
    cwd: home,
    ephemeral: true,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    environments: [],
    runtimeWorkspaceRoots: [],
    selectedCapabilityRoots: [],
    dynamicTools: [],
  });
  requireThat(thread?.ephemeral, 'Codex did not open an ephemeral connection check.');
  await auth.verify?.((method, params) => agent.call(method, params));
  return thread.id;
}

function checkResult(turn, watch, profile) {
  const completed = [turn.status === 'completed', !watch.usedTool, watch.reply?.trim() === expectedReply].every(
    Boolean
  );
  requireThat(
    completed,
    profile
      ? 'Codex did not complete the selected connection check. Check the login, model access and billing.'
      : 'Codex did not complete the API-key connection check. Check the key, model access, and billing.'
  );
}
function success(profile) {
  return {
    ready: true,
    checkedAt: new Date().toISOString(),
    ...(profile && { credentialRef: profile.credentialRef }),
    message: profile
      ? 'Codex completed a test turn on the selected machine.'
      : 'Codex completed a test turn with the project API key on the Factory host.',
  };
}

export async function checkCodexProjectConnection(root, profile) {
  const auth = profile
    ? await runtimeAuthentication(root, profile)
    : { ...codexProjectKeyAuthentication(root), environment: () => ({}) };
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'factory-codex-check-')));
  const watch = watchResponse();
  let agent, timer;
  try {
    agent = checkRuntime(auth, home, profile, watch);
    agent.onFailure = watch.reject;
    watch.threadId = await startCheck(agent, auth, home);
    timer = setTimeout(() => watch.reject(Error('The Codex connection check timed out.')), 45000);
    await agent.call('turn/start', {
      threadId: watch.threadId,
      input: [{ type: 'text', text: `Use no tools. Reply with exactly ${expectedReply}.` }],
    });
    checkResult(await watch.promise, watch, profile);
    return success(profile);
  } finally {
    clearTimeout(timer);
    agent?.close();
    rmSync(home, { force: true, recursive: true });
  }
}
