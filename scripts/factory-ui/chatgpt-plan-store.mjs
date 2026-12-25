import { randomUUID } from 'node:crypto';
import { digest, requireThat } from './common.mjs';
import { credentialReference } from './codex-profile-home.mjs';
import * as oauth from './chatgpt-plan-oauth.mjs';
import { planVault } from './chatgpt-plan-vault.mjs';
export { isPlanProfile } from './chatgpt-plan-vault.mjs';

const signIn = 'Sign in to Remote ChatGPT again and allow ChatGPT plan usage.';
const authorizationLifetime = 5 * 60_000;

function identity(registration) {
  return registration ? digest(JSON.stringify(['siwc', registration.clientId, registration.subject])) : null;
}

function readAccounts(vault) {
  const saved = vault.read();
  if (saved.accounts) return saved;
  const { hostId, ...account } = saved;
  return {
    hostId,
    active: identity(account.registration),
    accounts: account.registration ? [account] : [],
  };
}

function findAccount(state, id) {
  return state.accounts.find((account) => identity(account.registration) === id);
}

function assignedAccount(root, profile, state = readAccounts(planVault(root, profile))) {
  if (!profile.credentialRef) return findAccount(state, state.active);
  return state.accounts.find(
    (account) => credentialReference(root, profile, identity(account.registration)) === profile.credentialRef
  );
}

function accountList(state) {
  return state.accounts.map(({ registration, tokens }, index) => {
    const id = identity(registration);
    return {
      id,
      label: 'Account ' + (index + 1) + ' · ' + registration.maskedIdentity,
      active: id === state.active,
      available: Boolean(tokens),
    };
  });
}

export function planStatus(root, profile) {
  try {
    const state = readAccounts(planVault(root, profile));
    const current = findAccount(state, state.active);
    if (!current) return { plan: true, available: false, accounts: [] };
    const { registration, tokens, version } = current;
    const accounts = accountList(state);
    return {
      plan: true,
      available: Boolean(tokens),
      expired: !tokens,
      accounts,
      maskedIdentity: registration.maskedIdentity,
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
  const { registration, tokens } = assignedAccount(root, profile) ?? {};
  return tokens ? identity(registration) : null;
}

export function planVersion(root, profile) {
  return assignedAccount(root, profile)?.version ?? null;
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

async function renew(api, vault, state, record) {
  try {
    const tokens = await api.refreshAuthorization(record.tokens);
    checkGrant(tokens, record.registration);
    record.tokens = tokens;
    vault.save(state);
    return tokens;
  } catch (error) {
    if (error.reauthorize) {
      clearAccount(vault, state, record);
      throw Error(signIn);
    }
    throw Error('Could not refresh Remote ChatGPT. Check the connection before retrying.');
  }
}

async function access(api, vault, root, profile) {
  const state = readAccounts(vault);
  const record = assignedAccount(root, profile, state);
  requireThat(record?.tokens, signIn);
  const tokens = record.tokens.expiresAt > Date.now() + 60_000 ? record.tokens : await renew(api, vault, state, record);
  const id = identity(record.registration);
  return {
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
    version: record.version,
    identity: id,
    home: vault.home(id),
  };
}

function selectedAccount(state, id = state.active) {
  const record = findAccount(state, id);
  requireThat(record, 'Reopen settings and choose a saved ChatGPT account.');
  return record;
}

function registeredHost(vault) {
  const state = readAccounts(vault);
  if (!state.hostId) {
    state.hostId = 'urn:uuid:' + randomUUID();
    vault.save(state);
  }
  return state;
}
function begin(api, vault, pending, browserId, input) {
  const state = registeredHost(vault);
  const id = input.action === 'plan-add' ? null : (input.accountId ?? state.active);
  const registration = id ? selectedAccount(state, id).registration : undefined;
  const { url, attempt } = api.createAuthorization(state.hostId, registration);
  pending.set(vault.id, { id, attempt, browserId, expires: Date.now() + authorizationLifetime });
  return { url };
}

async function finish(api, vault, pending, browserId, receipt) {
  const request = pending.get(vault.id);
  requireThat(request?.browserId === browserId, 'Start ChatGPT sign-in again in this browser.');
  pending.delete(vault.id);
  requireThat(request.expires > Date.now(), 'ChatGPT sign-in expired. Start again.');
  const tokens = await api.finishAuthorization(request.attempt, receipt);
  return saveGrant(vault, request.id, tokens);
}
function saveGrant(vault, accountId, tokens) {
  const state = readAccounts(vault);
  const existing = accountId ? selectedAccount(state, accountId) : null;
  checkGrant(tokens, existing?.registration);
  const registration = registrationFor(tokens);
  const id = identity(registration);
  const account = { registration, tokens, version: randomUUID() };
  if (existing) Object.assign(existing, account);
  else {
    requireThat(!findAccount(state, id), 'Choose the existing ChatGPT account instead.');
    state.accounts.push(account);
  }
  state.active = id;
  vault.save(state);
  return { connected: true, firstUse: !existing };
}

function switchAccount(vault, id) {
  const state = readAccounts(vault);
  requireThat(id && selectedAccount(state, id).tokens, signIn);
  state.active = id;
  vault.save(state);
  return { connected: true };
}

function clearAccount(vault, state, record) {
  delete record.tokens;
  delete record.version;
  vault.save(state);
}

async function disconnect(api, vault, id) {
  const state = readAccounts(vault);
  const record = selectedAccount(state, id);
  if (!record.tokens) return { revoked: true };
  const revoked = await api.revokeAuthorization(record.tokens).catch(() => false);
  clearAccount(vault, state, record);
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
      const start = () => begin(api, vault, pending, browserId, input);
      const actions = new Map([
        ['plan-start', start],
        ['plan-add', start],
        [
          'plan-switch',
          () => {
            pending.delete(vault.id);
            return switchAccount(vault, input.accountId);
          },
        ],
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
            return disconnect(api, vault, input.accountId);
          },
        ],
      ]);
      requireThat(actions.has(input.action), 'Unknown ChatGPT plan action.');
      return serialize(vault, actions.get(input.action));
    },
    async planAccess(root, profile) {
      const vault = planVault(root, profile);
      return serialize(vault, () => access(api, vault, root, profile));
    },
  };
}

export const { planAction, planAccess } = createPlanStore(oauth);
