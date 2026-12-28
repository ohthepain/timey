import { isPlanProfile, planAction, planStatus } from './chatgpt-plan-store.mjs';
import { readCodexQuota } from './codex-quota.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { codexCredentialRef } from './codex-authentication.mjs';
import { isolatedHostedCodex } from './codex-host-isolation.mjs';
import { cachedRunnerChat, codexRunnerSettings } from './codex-runner-settings.mjs';
import { checkCodexRunnerVersion, checkCodexRunnerVersionSync } from './codex-runner-capabilities.mjs';
import { readProviderConfig } from './provider-config.mjs';
import { readStoreConfig } from './stores/config.mjs';

export const openAiOperator = new AsyncLocalStorage();
const isolation =
  'ChatGPT sign-in requires a server with a private filesystem and process environment for this operator.';
const remoteUpgrades = new WeakMap();
const methods = ['chatgpt', 'apiKey'];

function preferences(service, operator) {
  const projectId = readStoreConfig(service.root).projectId;
  const path = join(
    service.root,
    '.issues/openai-operators',
    digest(JSON.stringify([projectId, operator.operatorId, operator.browserId])) + '.json'
  );
  const saved = { creditRefs: {}, ...(existsSync(path) ? readJson(path) : {}) };
  const defaults = readProviderConfig(service.root)?.providers.codex.useProjectApiKey === false ? 'chatgpt' : 'apiKey';
  return {
    projectId,
    path,
    machine: saved.machine ?? 'remote',
    methods: { local: 'chatgpt', remote: defaults, ...saved.methods },
    creditRefs: saved.creditRefs,
    runnerId: saved.runnerId,
  };
}

function hostedChat(root, profile) {
  if (isPlanProfile(root, profile)) {
    const status = planStatus(root, profile);
    return status.available ? { ...status, credentialRef: codexCredentialRef(root, profile) } : status;
  }
  if (!isolatedHostedCodex(root, profile)) return { available: false, message: isolation };
  const chat = cachedRunnerChat(root, profile);
  const available = chat.status === 'signed-in';
  return {
    available,
    canSignIn: true,
    maskedIdentity: chat.identity,
    credentialVersion: chat.credentialVersion,
    expired: chat.status === 'expired',
    pendingVerification: chat.status === 'unverified',
    credentialRef: codexCredentialRef(root, profile),
  };
}

function target(service, operator, pref, machine) {
  if (machine === 'local') {
    const device = service.codexDevices?.local(operator.operatorId, operator.browserId);
    if (!device) return { name: 'Local computer', online: false, paired: false, credentials: {} };
    return {
      runnerId: device.runnerId,
      name: device.label,
      online: device.online,
      paired: true,
      generation: device.generation,
      credentials: device.credentials,
    };
  }
  const runnerId = 'remote';
  const credentialRef = codexCredentialRef(service.root, {
    runnerId,
    projectId: pref.projectId,
    operatorId: operator.operatorId,
    method: 'apiKey',
  });
  return {
    runnerId,
    name: 'Remote Factory server',
    online: true,
    paired: true,
    credentials: {
      apiKey: { available: Boolean(credentialRef), credentialRef },
      chatgpt: hostedChat(service.root, {
        runnerId,
        projectId: pref.projectId,
        operatorId: operator.operatorId,
        machine,
        method: 'chatgpt',
      }),
    },
  };
}

const setupMessages = {
  apiKey: 'Configure FACTORY_OPENAI_API_KEY on the selected machine.',
  chatgpt: 'Verify your ChatGPT login on the selected machine.',
};
function ready(connection, method) {
  requireThat(connection.paired, 'Connect this machine before starting local work.');
  requireThat(connection.online, 'The selected computer is offline. Reconnect it to continue.');
  requireThat(!connection.credentials.upgrade, connection.credentials.upgrade);
  const credential = connection.credentials[method] ?? {};
  requireThat(credential.available && credential.credentialRef, credential.message || setupMessages[method]);
  return credential.credentialRef;
}

function readConnection(service, machine) {
  const operator = openAiOperator.getStore();
  requireThat(operator?.browserId, 'Open the hosted Factory page to identify this browser.');
  const pref = preferences(service, operator);
  machine ??= pref.machine;
  requireThat(['local', 'remote'].includes(machine), 'Choose Local or Remote.');
  const connection = target(service, operator, pref, machine);
  return { operator, pref, machine, connection };
}

export function requireConnectionOwner(connection) {
  const operator = openAiOperator.getStore();
  if (operator && connection)
    requireThat(
      connection.operatorId === operator.operatorId,
      'Only the operator who started this work can continue it.'
    );
}

function launchCredential(connection, method) {
  const credential = connection.credentials[method];
  if (credential?.pendingVerification && !connection.credentials.upgrade) return credential.credentialRef;
  return ready(connection, method);
}
function creditConsent(pref, machine, method, credentialRef) {
  return method === 'chatgpt' && credentialRef && pref.creditRefs[machine] === credentialRef
    ? { allowCredits: true }
    : {};
}
function launchConnection(service, machine) {
  const state = readConnection(service, machine);
  if (state.machine === 'remote') checkCodexRunnerVersionSync();
  return state;
}

export function currentOperatorConnection(service) {
  const request = openAiOperator.getStore();
  if (!request) return null;
  service ??= request.service;
  const { operator, pref, machine, connection } = launchConnection(service);
  requireThat(
    machine !== 'local' || pref.runnerId === connection.runnerId,
    'Confirm this paired computer in OpenAI settings.'
  );
  const method = pref.methods[machine];
  const credentialRef = launchCredential(connection, method);
  return {
    operatorId: operator.operatorId,
    projectId: pref.projectId,
    machine,
    runnerId: connection.runnerId,
    method,
    ...creditConsent(pref, machine, method, credentialRef),
    credentialRef,
  };
}

export function requireSavedOperatorConnection(service, connection) {
  if (!connection) return connection;
  requireConnectionOwner(connection);
  requireThat(
    connection.projectId === readStoreConfig(service.root).projectId,
    'The saved connection belongs to another project.'
  );
  if (connection.machine === 'local') requireSavedDevice(service, connection);
  else requireSavedRemote(service, connection);
  return connection;
}

function requireSavedRemote(service, connection) {
  const allowed =
    connection.method === 'apiKey' ||
    isPlanProfile(service.root, connection) ||
    isolatedHostedCodex(service.root, connection);
  requireThat(allowed, isolation);
  requireThat(
    connection.runnerId === 'remote' && codexCredentialRef(service.root, connection) === connection.credentialRef,
    'The saved remote credential is unavailable. Reconnect it to continue.'
  );
}

function requireSavedDevice(service, connection) {
  const device = service.codexDevices.byRunner(connection.operatorId, connection.runnerId);
  requireThat(
    device?.online && device.credentials[connection.method]?.credentialRef === connection.credentialRef,
    'Reconnect the original computer and credential to continue.'
  );
}

export function legacyRemoteConnection(service, binding) {
  if (!openAiOperator.getStore()) return null;
  requireThat(
    binding?.accountType === 'apiKey',
    'The original server thread has no verified billing method or login owner. Reconnect its original account before continuing.'
  );
  const { operator, pref, connection } = launchConnection(service, 'remote');
  return {
    machine: 'remote',
    method: 'apiKey',
    legacyThreadHome: true,
    operatorId: operator.operatorId,
    projectId: pref.projectId,
    runnerId: 'remote',
    credentialRef: ready(connection, 'apiKey'),
  };
}

function visibleCredentials(connection) {
  return Object.fromEntries(
    methods.map((key) => {
      const credential = connection.credentials[key] ?? {};
      return [
        key,
        {
          available: Boolean(credential.available && credential.credentialRef),
          maskedIdentity: credential.maskedIdentity,
          expired: credential.expired,
          plan: credential.plan,
          accounts: credential.plan ? credential.accounts : undefined,
          canSignIn: credential.canSignIn,
          message: credential.message,
        },
      ];
    })
  );
}

export function openAiView(service, machine) {
  const state = readConnection(service, machine);
  const { pref, connection } = state;
  if (state.machine === 'remote') connection.credentials.upgrade = remoteUpgrades.get(service);
  const method = pref.methods[state.machine];
  return {
    machine: state.machine,
    allowCredits: Boolean(
      pref.creditRefs[state.machine] && pref.creditRefs[state.machine] === connection.credentials.chatgpt?.credentialRef
    ),
    selected: pref.machine,
    method,
    selectedMethod: pref.methods[pref.machine],
    name: connection.name,
    online: connection.online,
    paired: connection.paired,
    upgrade: connection.credentials.upgrade,
    credentials: visibleCredentials(connection),
    version: digest(
      JSON.stringify([method, connection.runnerId, connection.online, connection.credentials, connection.generation])
    ),
  };
}

async function refreshRemote(service) {
  try {
    await checkCodexRunnerVersion();
    remoteUpgrades.delete(service);
  } catch (error) {
    remoteUpgrades.set(service, error.message);
  }
}

export async function checkedOpenAiView(service, machine) {
  machine ??= preferences(service, openAiOperator.getStore()).machine;
  if (machine === 'remote') await refreshRemote(service);
  return openAiView(service, machine);
}

async function inspectRunner(service, state, profile) {
  const { machine, connection } = state;
  if (machine === 'remote') {
    await refreshRemote(service);
    if (!remoteUpgrades.has(service) && !connection.credentials.chatgpt.plan)
      await codexRunnerSettings(service.root, profile, 'status');
  }
  return openAiView(service, machine);
}

async function testMethod(service, input, profile, invoke) {
  const { machine, method, credentialRef } = profile;
  const version = openAiView(service, machine).version;
  requireThat(input.version === version, 'The credential changed. Reopen settings before testing.');
  if (machine === 'local') await invoke('test', { method, credentialRef });
  else {
    const result = await codexRunnerSettings(service.root, profile, 'test');
    requireThat(result.ready, result.message);
  }
  requireThat(
    version === openAiView(service, machine).version,
    'The connection changed during the test. Test the current credential again.'
  );
  return { checkedAt: new Date().toISOString(), version };
}

function runnerLoginAction(service, input, state, profile, invoke) {
  if (state.machine === 'remote') {
    requireThat(!state.connection.credentials.chatgpt.plan && isolatedHostedCodex(service.root, profile), isolation);
    return codexRunnerSettings(service.root, profile, input.action, input.loginId);
  }
  requireThat(state.connection.online, 'Reconnect this computer to sign in.');
  return invoke(input.action, input.action === 'login' ? {} : { loginId: input.loginId });
}

export async function openAiAction(service, input) {
  const state = readConnection(service, input.machine);
  const { operator, pref, machine, connection } = state;
  const profile = {
    runnerId: connection.runnerId,
    machine,
    method: 'chatgpt',
    operatorId: operator.operatorId,
    projectId: pref.projectId,
  };
  const invoke = (action, payload) =>
    service.codexDevices.invoke(operator.operatorId, operator.browserId, action, payload);
  if (
    ['plan-start', 'plan-add', 'plan-switch', 'plan-cancel', 'plan-finish', 'plan-disconnect'].includes(input.action)
  ) {
    requireThat(isPlanProfile(service.root, profile), isolation);
    return planAction(service.root, profile, operator.browserId, input);
  }
  if (input.action === 'inspect') return inspectRunner(service, state, profile);
  if (['login', 'cancel-login', 'login-status'].includes(input.action))
    return runnerLoginAction(service, input, state, profile, invoke);
  return applyMethod(service, input, state, profile, invoke);
}

async function applyMethod(service, input, state, profile, invoke) {
  const { pref, machine, connection } = state;
  const selection = { select: pref.methods[machine], save: input.method, test: input.method };
  const method = selection[input.action];
  requireThat(methods.includes(method), 'Choose an OpenAI authentication method.');
  if (machine === 'remote' && connection.credentials[method].available) {
    await refreshRemote(service);
    connection.credentials.upgrade = remoteUpgrades.get(service);
  }
  const credentialRef = ready(connection, method);
  if (input.action === 'test') return testMethod(service, input, { ...profile, method, credentialRef }, invoke);
  return saveSelection(service, state, input, method);
}

function savedCreditRefs(service, state, input, method, current) {
  if (input.action !== 'save') return current.creditRefs;
  const { machine, connection } = state;
  const { chatgpt = {} } = connection.credentials;
  const consent = [method === 'chatgpt', input.allowCredits === true, !chatgpt.plan].every(Boolean);
  if (consent)
    requireThat(
      input.version === openAiView(service, machine).version,
      'Reopen settings to confirm the current account before allowing credits.'
    );
  return {
    ...current.creditRefs,
    [machine]: consent ? connection.credentials.chatgpt.credentialRef : null,
  };
}

async function saveSelection(service, state, input, method) {
  const { action } = input;
  const { operator, machine, connection } = state;
  requireThat(['select', 'save'].includes(action), 'Unknown OpenAI settings action.');
  if (machine === 'remote') await checkCodexRunnerVersion();
  const current = preferences(service, operator);
  mkdirSync(dirname(current.path), { recursive: true, mode: 0o700 });
  writeJson(current.path, {
    machine: action === 'select' ? machine : current.machine,
    creditRefs: savedCreditRefs(service, state, input, method, current),
    methods: { ...current.methods, [machine]: method },
    runnerId: machine === 'local' ? connection.runnerId : current.runnerId,
  });
  return openAiView(service);
}

export async function operatorQuota(service, force) {
  const view = openAiView(service);
  if (view.method === 'apiKey') return { status: 'api-key' };
  const { plan, available } = view.credentials.chatgpt;
  if (![available, !plan].every(Boolean)) return { status: 'unavailable' };
  const profile = currentOperatorConnection(service);
  if (profile.machine === 'remote') return readCodexQuota({ root: service.root, profile, force });
  return service.codexDevices.invoke(profile.operatorId, openAiOperator.getStore().browserId, 'quota', {
    credentialRef: profile.credentialRef,
    force,
  });
}
