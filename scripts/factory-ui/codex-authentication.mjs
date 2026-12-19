import { isPlanProfile, planIdentity, planVersion } from './chatgpt-plan-store.mjs';
import { planAuthentication } from './chatgpt-plan-runtime.mjs';
import { isolatedHostedCodex } from './codex-host-isolation.mjs';
import { codexProfileHome, savedCodexLogin } from './codex-profile-home.mjs';
import { digest, requireThat } from './common.mjs';
import { factoryCredential, owningProjectRoot } from './project-env.mjs';
import { readProviderConfig } from './provider-config.mjs';

function codexProviderConfig(root) {
  return readProviderConfig(root) ?? readProviderConfig(owningProjectRoot(root));
}

function configuredKey(root) {
  const value = root && factoryCredential(root, 'FACTORY_OPENAI_API_KEY');
  return value &&
    !/^(?:replace[-_ ]?me|changeme|your[-_ ](?:openai[-_ ])?(?:api[-_ ])?key|<[^>]+>|\$\{[^}]+\})$/i.test(value)
    ? value
    : null;
}

export function codexProjectKeyPresent(root) {
  return Boolean(configuredKey(root));
}

export function usesCodexProjectApiKey(root) {
  return Boolean(root && codexProviderConfig(root)?.providers.codex.useProjectApiKey !== false && configuredKey(root));
}

// Profiles come from an authorized assignment on this runner. The browser never supplies credentials.
function chatIdentity(root, profile) {
  return isPlanProfile(root, profile) ? planIdentity(root, profile) : savedCodexLogin(root, profile)?.email;
}

export function codexCredentialRef(root, profile) {
  if (![profile.projectId, profile.operatorId, profile.runnerId].every(Boolean)) return null;
  const identities = { apiKey: configuredKey, chatgpt: (path) => chatIdentity(path, profile) };
  if (!Object.hasOwn(identities, profile.method)) return null;
  const identity = identities[profile.method](root);
  if (!identity) return null;
  return digest(
    JSON.stringify([
      owningProjectRoot(root),
      profile.projectId,
      profile.runnerId,
      profile.operatorId,
      profile.method,
      identity,
    ])
  );
}

export function defaultCodexCredentialVersion(root) {
  return usesCodexProjectApiKey(root) ? digest(configuredKey(root)) : 'saved';
}

function legacyKeyHome(profile) {
  requireThat(
    profile.method === 'apiKey' && profile.machine === 'remote',
    'Only an existing server key thread can resume in the original Codex home.'
  );
  return process.env.CODEX_HOME;
}

function defaultAuthentication(root) {
  if (usesCodexProjectApiKey(root)) return codexProjectKeyAuthentication(root);
  requireThat(
    !process.env.FACTORY_PUBLIC_ORIGIN,
    'Hosted ChatGPT requires an isolated operator and project environment. Configure the project API key for unattended work.'
  );
  return { args: [], authenticate: async () => {} };
}

function authorizePersonalLogin(root, profile) {
  const local = !process.env.FACTORY_PUBLIC_ORIGIN && profile.machine !== 'remote';
  requireThat(
    local || isolatedHostedCodex(root, profile),
    'Hosted ChatGPT requires an isolated operator and project environment.'
  );
}

export function codexCredentialVersion(root, profile) {
  if (isPlanProfile(root, profile)) return planVersion(root, profile);
  if (profile.method === 'chatgpt') return savedCodexLogin(root, profile)?.version;
  return codexCredentialRef(root, profile);
}

function profileAuthentication(root, profile) {
  if (profile.method === 'chatgpt') {
    authorizePersonalLogin(root, profile);
    return { args: [] };
  }
  return codexProjectKeyAuthentication(root);
}

export function verifyCodexAccount(root, profile, account) {
  requireThat(
    account?.type === profile.method,
    'Codex is signed out or uses a different account type. Check this machine’s OpenAI settings.'
  );
  if (profile.method === 'chatgpt')
    requireThat(
      account.email?.trim().toLowerCase() === savedCodexLogin(root, profile)?.email,
      'The current Codex login belongs to a different account. Sign in with the verified operator account.'
    );
}

function requireReference(root, profile) {
  const ref = codexCredentialRef(root, profile);
  requireThat(
    [Boolean(ref), ref === profile.credentialRef].every(Boolean),
    'The saved OpenAI credential is unavailable or has changed. Open settings on this machine.'
  );
}

export async function runtimeAuthentication(root, profile) {
  if (!isPlanProfile(root, profile)) {
    const auth = codexApiAuthentication(root, profile);
    return { ...auth, projectKey: Boolean(auth.args.length), redact: (line) => line, environment: () => ({}) };
  }
  requireReference(root, profile);
  const auth = await planAuthentication(root, profile, planIdentity(root, profile), planVersion(root, profile));
  requireReference(root, profile);
  return auth;
}

export function codexApiAuthentication(root, profile) {
  if (!profile) return defaultAuthentication(root);
  requireReference(root, profile);
  requireThat(!isPlanProfile(root, profile), 'ChatGPT plan usage requires the Responses provider.');
  const auth = profileAuthentication(root, profile);
  const version = codexCredentialVersion(root, profile);
  async function verify(call) {
    requireThat(
      codexCredentialVersion(root, profile) === version,
      'The saved OpenAI credential has changed. Reconnect before resuming.'
    );
    const { account } = await call('account/read', { refreshToken: false });
    verifyCodexAccount(root, profile, account);
    return account;
  }
  return {
    args: auth.args,
    home: profile.legacyThreadHome ? legacyKeyHome(profile) : codexProfileHome(root, profile),
    verify,
    async authenticate(call) {
      await auth.authenticate?.(call);
      await verify(call);
    },
  };
}

export function codexProjectKeyAuthentication(root) {
  const apiKey = configuredKey(root);
  requireThat(apiKey, 'Set FACTORY_OPENAI_API_KEY on the Factory host before checking the project connection.');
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
