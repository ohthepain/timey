import { AgentProcess } from './agent-process.mjs';
import { codexProjectKeyAuthentication } from './codex-authentication.mjs';
import { cleanEnvironment, requireThat } from './common.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const expectedReply = 'FACTORY_CONNECTION_OK';

export async function checkCodexProjectConnection(root) {
  const auth = codexProjectKeyAuthentication(root);
  const home = mkdtempSync(join(tmpdir(), 'factory-codex-check-'));
  let agent;
  let timer;
  try {
    let finish;
    let fail;
    let reply;
    let threadId = null;
    const completion = new Promise((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    completion.catch(() => {});
    const events = new Map([
      [
        'item/completed',
        ({ item }) => {
          if (item?.type === 'agentMessage') reply = item.text;
        },
      ],
      ['turn/completed', ({ turn }) => finish(turn)],
    ]);
    agent = new AgentProcess({
      command: 'codex',
      args: [...auth.args, 'app-server', '--listen', 'stdio://'],
      env: { ...cleanEnvironment(), CODEX_HOME: home },
      cwd: home,
      protocol: 'codex',
      request() {
        throw Error('Connection checks cannot grant permissions.');
      },
      event({ method, params }) {
        if (params?.threadId === threadId) events.get(method)?.(params);
      },
    });
    agent.onFailure = fail;
    await agent.call('initialize', { clientInfo: { name: 'timey_connection_check', version: '1' } });
    agent.send({ method: 'initialized' });
    await auth.authenticate((method, params) => agent.call(method, params));
    const { thread } = await agent.call('thread/start', {
      cwd: home,
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    requireThat(thread?.ephemeral, 'Codex did not open an ephemeral connection check.');
    threadId = thread.id;
    timer = setTimeout(() => fail(Error('The Codex connection check timed out.')), 45000);
    await agent.call('turn/start', {
      threadId,
      input: [{ type: 'text', text: `Use no tools. Reply with exactly ${expectedReply}.` }],
    });
    const turn = await completion;
    requireThat(
      turn?.status === 'completed' && reply?.trim() === expectedReply,
      'Codex did not complete the API-key connection check. Check the key, model access, and billing.'
    );
    return { ready: true, message: 'Codex completed a test turn with the project API key on the Factory host.' };
  } finally {
    clearTimeout(timer);
    agent?.close();
    rmSync(home, { recursive: true, force: true });
  }
}
