import { checkCodexRunnerVersion } from './codex-runner-capabilities.mjs';
import {
  codexApiAuthentication,
  codexCredentialVersion,
  codexCredentialRef,
  verifyCodexAccount,
} from './codex-authentication.mjs';
import { AgentProcess } from './agent-process.mjs';
import { cleanEnvironment, requireThat } from './common.mjs';

// Metadata-only connection: it cannot start an AI turn or alter sign-in.
export class CodexAccountConnection {
  constructor(root, profile) {
    this.profile = profile;
    this.root = root;
  }
  async ready() {
    if (!this.starting) this.starting = this.initialize();
    return this.starting;
  }
  async initialize() {
    if (this.profile) await checkCodexRunnerVersion();
    const authentication = codexApiAuthentication(this.root, this.profile);
    this.process = new AgentProcess({
      command: 'codex',
      args: [...authentication.args, 'app-server', '--listen', 'stdio://'],
      cwd: process.cwd(),
      env: { ...cleanEnvironment(), ...(authentication.home && { CODEX_HOME: authentication.home }) },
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

const connections = new Map();
const scope = (root, profile) =>
  JSON.stringify([root, profile.projectId, profile.operatorId, profile.runnerId, profile.method]);
function drain(key, entry) {
  if (!entry) return;
  if (connections.get(key) === entry) connections.delete(key);
  entry.drain = true;
  clearTimeout(entry.timer);
  if (!entry.users) entry.account.close();
}

export function closeCodexMetadata(root, profile) {
  const key = scope(root, profile);
  drain(key, connections.get(key));
}

function metadataEntry(root, profile, key) {
  const version = codexCredentialVersion(root, profile);
  requireThat(
    version && codexCredentialRef(root, profile) === profile.credentialRef,
    'Set up a credential on this machine.'
  );
  let entry = connections.get(key);
  if (entry?.version !== version) {
    drain(key, entry);
    entry = { version, account: new CodexAccountConnection(root, profile), users: 0 };
    connections.set(key, entry);
  }
  clearTimeout(entry.timer);
  entry.users++;
  return entry;
}

function release(key, entry) {
  entry.users--;
  if (entry.users) return;
  if (entry.drain) return entry.account.close();
  entry.timer = setTimeout(() => drain(key, entry), 60000);
  entry.timer.unref();
}

// Quota and account reads share one process. A rotated connection closes after
// its final reader releases it; later requests authenticate on the new version.
export function acquireCodexMetadata(root, profile) {
  const key = scope(root, profile);
  const entry = metadataEntry(root, profile, key);
  const retire = (error) => {
    drain(key, entry);
    throw error;
  };
  return {
    ready: () => entry.account.ready().catch(retire),
    call: (method, ...args) =>
      entry.account
        .call(method, ...args)
        .then((result) => {
          if (method === 'account/read') verifyCodexAccount(root, profile, result.account);
          return result;
        })
        .catch(retire),
    close: () => release(key, entry),
  };
}
