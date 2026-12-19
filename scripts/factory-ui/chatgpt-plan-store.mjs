import { randomUUID } from 'node:crypto';
import { digest, requireThat } from './common.mjs';
import * as oauth from './chatgpt-plan-oauth.mjs';
import { planVault } from './chatgpt-plan-vault.mjs';
export { isPlanProfile } from './chatgpt-plan-vault.mjs';

const signIn = 'Sign in to Remote ChatGPT again and allow ChatGPT plan usage.';
const authorizationLifetime = 5 * 60_000;

function identity(registration) {
  return registration ? digest(JSON.stringify(['siwc', registration.clientId, registration.subject])) : null;
}

export function planStatus(root, profile) {
  try {
    const { registration, tokens, version } = planVault(root, profile).read();
    return {
      plan: true,
      available: Boolean(tokens),
      expired: Boolean(registration && !tokens),
      maskedIdentity: registration?.maskedIdentity,
      credentialVersion: version,
    };
  } catch {
    return {
      plan: true,
      available: false,
      message: 'Check the private ChatGPT plan directory and encryption key on the runner.',
    };
  }
}

export function planIdentity(root, profile) {
  const { registration, tokens } = planVault(root, profile).read();
  return tokens ? identity(registration) : null;
}

export function planVersion(root, profile) {
  return planVault(root, profile).read().version ?? null;
}

function registrationFor(tokens) {
  const { clientId, subject, email } = tokens;
  const [name, domain] = email?.split('@') || [];
  return { clientId, subject, maskedIdentity: domain ? name.slice(0, 1) + '•••@' + domain : 'verified account' };
}

function checkGrant(tokens, previous) {
  requireThat(tokens.scopes.includes('chatgpt.tokens.use.direct'), signIn);
  requireThat(
    !previous || identity(previous) === identity(tokens),
    'Sign in with the previously connected ChatGPT account.'
  );
}

async function renew(api, vault, record) {
  try {
    const tokens = await api.refreshAuthorization(record.tokens);
    checkGrant(tokens, record.registration);
    vault.save({ ...record, tokens });
    return tokens;
  } catch (error) {
    if (error.reauthorize) {
      vault.save({ hostId: record.hostId, registration: record.registration });
      throw Error(signIn);
    }
    throw Error('Could not refresh Remote ChatGPT. Check the connection before retrying.');
  }
}

async function access(api, vault) {
  const record = vault.read();
  requireThat(record.tokens, signIn);
  const tokens = record.tokens.expiresAt > Date.now() + 60_000 ? record.tokens : await renew(api, vault, record);
  const id = identity(record.registration);
  return {
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
    version: record.version,
    identity: id,
    home: vault.home(id),
  };
}

function begin(api, vault, pending, browserId) {
  const record = vault.read();
  if (!record.hostId) {
    record.hostId = 'urn:uuid:' + randomUUID();
    vault.save(record);
  }
  const { url, attempt } = api.createAuthorization(record.hostId, record.registration);
  pending.set(vault.id, { attempt, browserId, expires: Date.now() + authorizationLifetime });
  return { url };
}

async function finish(api, vault, pending, browserId, receipt) {
  const request = pending.get(vault.id);
  requireThat(request?.browserId === browserId, 'Start ChatGPT sign-in again in this browser.');
  pending.delete(vault.id);
  requireThat(request.expires > Date.now(), 'ChatGPT sign-in expired. Start again.');
  const record = vault.read();
  const tokens = await api.finishAuthorization(request.attempt, receipt);
  checkGrant(tokens, record.registration);
  vault.save({ hostId: record.hostId, registration: registrationFor(tokens), tokens, version: randomUUID() });
  return { connected: true, firstUse: !record.registration };
}

async function disconnect(api, vault) {
  const { hostId, registration, tokens } = vault.read();
  if (!tokens) return { revoked: true };
  const revoked = await api.revokeAuthorization(tokens).catch(() => false);
  vault.save({ hostId, registration });
  return { revoked };
}

export function createPlanStore(api) {
  const pending = new Map();
  const operations = new Map();
  async function serialize(vault, action) {
    const previous = operations.get(vault.id) ?? Promise.resolve();
    const result = previous.then(action, action);
    operations.set(vault.id, result);
    try {
      return await result;
    } finally {
      if (operations.get(vault.id) === result) operations.delete(vault.id);
    }
  }
  return {
    async planAction(root, profile, browserId, input) {
      requireThat(browserId, 'Open Factory in an authenticated browser.');
      const vault = planVault(root, profile);
      const actions = new Map([
        ['plan-start', () => begin(api, vault, pending, browserId)],
        ['plan-finish', () => finish(api, vault, pending, browserId, input.receipt)],
        [
          'plan-cancel',
          () => {
            if (pending.get(vault.id)?.browserId === browserId) pending.delete(vault.id);
            return {};
          },
        ],
        [
          'plan-disconnect',
          () => {
            pending.delete(vault.id);
            return disconnect(api, vault);
          },
        ],
      ]);
      requireThat(actions.has(input.action), 'Unknown ChatGPT plan action.');
      return serialize(vault, actions.get(input.action));
    },
    async planAccess(root, profile) {
      const vault = planVault(root, profile);
      return serialize(vault, () => access(api, vault));
    },
  };
}

export const { planAction, planAccess } = createPlanStore(oauth);
