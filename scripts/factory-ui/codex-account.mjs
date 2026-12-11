import { codexApiAuthentication } from './codex-authentication.mjs';
import { AgentProcess } from './agent-process.mjs';
import { cleanEnvironment, requireThat } from './common.mjs';

// Metadata-only connection: it cannot start an AI turn or alter sign-in.
export class CodexAccountConnection {
  constructor(root) {
    this.root = root;
  }
  async ready() {
    if (!this.starting) this.starting = this.initialize();
    return this.starting;
  }
  async initialize() {
    const authentication = codexApiAuthentication(this.root);
    this.process = new AgentProcess({
      command: 'codex',
      args: [...authentication.args, 'app-server', '--listen', 'stdio://'],
      cwd: process.cwd(),
      env: cleanEnvironment(),
      protocol: 'codex',
      event() {},
      request() {
        throw Error('Account inspection cannot grant permissions.');
      },
    });
    const result = await this.call('initialize', {
      clientInfo: { name: 'timey_provider_settings', version: '1' },
      capabilities: { experimentalApi: false },
    });
    this.process.send({ method: 'initialized' });
    await authentication.authenticate((method, params) => this.process.call(method, params));
    return result;
  }
  call(method, params, _onSlow = null, timeoutMs = 15000) {
    requireThat(
      ['initialize', 'account/read', 'account/rateLimits/read', 'model/list'].includes(method),
      'Provider discovery supports account and model metadata only.'
    );
    return this.process.call(method, params, timeoutMs);
  }
  close() {
    this.process?.close();
  }
}
