import { factoryCredential, owningProjectRoot } from './project-env.mjs';
import { readProviderConfig } from './provider-config.mjs';

function codexProviderConfig(root) {
  return readProviderConfig(root) ?? readProviderConfig(owningProjectRoot(root));
}

function projectApiKey(root) {
  if (!root || codexProviderConfig(root)?.providers.codex.useProjectApiKey === false) return;
  return factoryCredential(root, 'FACTORY_OPENAI_API_KEY');
}

export function usesCodexProjectApiKey(root) {
  return Boolean(projectApiKey(root));
}

export function codexApiAuthentication(root) {
  const apiKey = projectApiKey(root);
  return apiKey ? ephemeralApiAuthentication(apiKey) : { args: [], authenticate: async () => {} };
}

export function codexProjectKeyAuthentication(root) {
  const apiKey = factoryCredential(root, 'FACTORY_OPENAI_API_KEY');
  if (!apiKey || apiKey === 'replace-me') {
    throw Error('Set FACTORY_OPENAI_API_KEY on the Factory host before checking the project connection.');
  }
  return ephemeralApiAuthentication(apiKey);
}

function ephemeralApiAuthentication(apiKey) {
  return {
    args: ['-c', 'cli_auth_credentials_store="ephemeral"'],
    async authenticate(call) {
      try {
        const { type } = await call('account/login/start', { type: 'apiKey', apiKey });
        if (type === 'apiKey') return;
      } catch {
        // The native login error can contain credentials.
      }
      throw Error('Codex could not use FACTORY_OPENAI_API_KEY. Check the key and update Codex CLI.');
    },
  };
}
