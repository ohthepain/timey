import { startLocalLogin, localLoginStatus } from './codex-local-login.mjs';
import { checkProviderKey } from './provider-key-check.mjs';
import { providerCredentials } from './project-env.mjs';
import {
  installationRecipe,
  missingInstallation,
  providerCommand,
  openProviderTerminal,
} from './provider-installation.mjs';
import { CodexAccountConnection } from './codex-account.mjs';
import { checkCodexProjectConnection } from './codex-connection-check.mjs';
import { AgentProcess } from './agent-process.mjs';
import { antigravityModelPrefix } from './agent-models.mjs';
import { cleanEnvironment, digest, requireThat } from './common.mjs';
import { providerNames } from './provider-config.mjs';
import { observeProvider, providerSettings, refreshProviderQuota } from './provider-runtime.mjs';

const providerGuides = {
  codex: 'https://developers.openai.com/codex/cli/',
  anthropic: 'https://code.claude.com/docs/en/setup',
  google: 'https://geminicli.com/docs/get-started/installation/',
  antigravity: 'https://antigravity.google/docs/getting-started/?tab=cli',
};
const safeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,170}$/.test(id);
function model(prefix, entry, labelSuffix = '') {
  const raw = [entry.modelId, entry.value, entry.model, entry.id].find(Boolean);
  if (!safeId(raw)) return null;
  const name = [entry.displayName, entry.name, entry.display_name, raw].find(Boolean);
  return {
    id: prefix + raw,
    name: name + labelSuffix,
    description: entry.description || '',
    supportsEffort: prefix === '',
  };
}
async function discoverCodex(root) {
  const connection = new CodexAccountConnection(root);
  try {
    await connection.ready();
    const { account } = await connection.call('account/read', { refreshToken: false });
    requireThat(account, 'Sign in with Codex, then Refresh.');
    const models = [];
    let cursor = null;
    do {
      const result = await connection.call('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      models.push(...result.data.map((entry) => model('', entry)).filter(Boolean));
      cursor = result.nextCursor;
      requireThat(models.length < 2000, 'The model catalog is too large. Update the native agent.');
    } while (cursor);
    return { models, accountKey: digest(JSON.stringify([account.type, account.id, account.email])) };
  } finally {
    connection.close();
  }
}
async function discoverClaude(root) {
  const auth = JSON.parse(await providerCommand(root, 'claude', ['auth', 'status'], 'anthropic'));
  if (auth.loggedIn !== true)
    throw Object.assign(Error('Sign in with Claude Code, then check again.'), { code: 'AGENT_SIGN_IN_REQUIRED' });
  const process = new AgentProcess({
    command: 'claude',
    args: [
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-prompt-tool',
      'stdio',
    ],
    cwd: root,
    env: { ...cleanEnvironment(), ...providerCredentials(root, 'anthropic') },
    protocol: 'claude',
    event() {},
    request() {
      throw Error('Setup cannot approve tools.');
    },
  });
  try {
    const result = await process.call('initialize');
    return {
      models: (result.models || []).map((entry) => model('anthropic:', entry)).filter(Boolean),
      accountKey: digest(JSON.stringify([auth.authMethod, auth.apiProvider, auth.email, auth.orgId])),
    };
  } finally {
    process.close();
  }
}
async function discoverGoogleAgent(root, command, args, prefix, labelSuffix) {
  const process = new AgentProcess({
    command,
    args,
    cwd: root,
    env: { ...cleanEnvironment(), ...providerCredentials(root, 'google'), NO_BROWSER: 'true' },
    protocol: 'gemini',
    event() {},
    request() {
      throw Error('Setup cannot approve tools.');
    },
  });
  try {
    const initialized = await process.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'timey', version: '1' },
    });
    requireThat(initialized.agentCapabilities?.loadSession, 'Update the Google CLI to a version with session loading.');
    // No authenticate or prompt request: an unauthenticated session must fail.
    const session = await process.call('session/new', { cwd: root, mcpServers: [] });
    const models = (session.models?.availableModels || [])
      .map((entry) => model(prefix, entry, labelSuffix))
      .filter(Boolean);
    requireThat(models.length, 'The Google CLI did not advertise any models.');
    return models;
  } finally {
    process.close();
  }
}
async function discoverGoogle(root) {
  const [gemini, antigravity] = await Promise.allSettled([
    discoverGoogleAgent(root, 'gemini', ['--acp'], 'google:'),
    discoverGoogleAgent(root, 'agy', ['acp', '--sandbox'], antigravityModelPrefix, ' · Antigravity'),
  ]);
  if (gemini.status === 'rejected' && antigravity.status === 'rejected') throw gemini.reason;
  const models = [gemini, antigravity].flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  return { models, message: antigravityDiscoveryMessage(antigravity) };
}
function antigravityDiscoveryMessage(result) {
  if (result.status === 'fulfilled') return 'Antigravity CLI models available.';
  if (result.reason.code === 'AGENT_NOT_INSTALLED') return '';
  return 'Could not list Antigravity CLI models. Check that agy is up to date and authenticated, then refresh.';
}
export async function refreshProvider(root, id) {
  requireThat(Object.hasOwn(providerNames, id), 'Choose a supported provider.');
  try {
    const discovery = await { codex: discoverCodex, anthropic: discoverClaude, google: discoverGoogle }[id](root);
    const { models, accountKey, message } = discovery;
    requireThat(
      models.length,
      'No supported models were advertised. Update the native agent and sign in, then Refresh.'
    );
    observeProvider(root, id, {
      ...(accountKey ? { accountKey } : {}),
      ready: true,
      message: ['Signed in · native models advertised', message].filter(Boolean).join('. '),
      models,
      setup: { ...installationRecipe(id), step: 'ready' },
      checkedAt: Date.now(),
    });
    await refreshProviderQuota(root, id);
  } catch (error) {
    const missing = error.code === 'ENOENT' || error.code === 'AGENT_NOT_INSTALLED';
    const recipe = installationRecipe(id);
    const setup = missing
      ? await missingInstallation(root, id)
      : { ...recipe, step: error.code === 'AGENT_SIGN_IN_REQUIRED' ? 'signin' : 'error' };
    observeProvider(root, id, {
      ready: false,
      setup,
      message: missing
        ? `${recipe.agent} is not installed or is not on Factory’s PATH.`
        : `Could not confirm ${recipe.agent} sign-in and models. Sign in, then check again.`,
      checkedAt: Date.now(),
    });
  }
  return providerSettings(root);
}
function recordSetup(root, id, setup, message) {
  if (id === 'antigravity') observeProvider(root, 'google', { antigravitySetup: { ...setup, message } });
  else observeProvider(root, id, { ready: false, setup, message, checkedAt: Date.now() });
  return { setup, guide: providerGuides[id], message };
}
export async function setupProvider(root, id) {
  requireThat(Object.hasOwn(providerNames, id), 'Choose a supported provider.');
  const recipe = installationRecipe(id);
  if (id === 'google') return setupGoogleProvider(root, recipe);
  const problem = await checkProviderInstallation(root, id, recipe);
  if (problem) return problem;
  const checked = await refreshProvider(root, id);
  return providerReady(checked, id) ? setupConfirmed(id) : signInSetup(root, id, recipe);
}
async function setupGoogleProvider(root, recipe) {
  const checked = await refreshProvider(root, 'google');
  if (providerReady(checked, 'google')) return setupConfirmed('google');
  return (await checkProviderInstallation(root, 'google', recipe)) || signInSetup(root, 'google', recipe);
}
function providerReady(settings, id) {
  return settings.providers.find((provider) => provider.id === id)?.ready;
}
function setupConfirmed(id) {
  return {
    ready: true,
    guide: providerGuides[id],
    message: 'Provider authentication confirmed. Choose which models to enable, then Save.',
  };
}
async function checkProviderInstallation(root, id, recipe) {
  try {
    await providerCommand(root, recipe.executable, ['--version']);
  } catch (error) {
    if (error.code === 'ENOENT')
      return recordSetup(
        root,
        id,
        await missingInstallation(root, id),
        `${recipe.agent} is not installed or is not on Factory’s PATH.`
      );
    return recordSetup(
      root,
      id,
      { ...recipe, step: 'error' },
      `${recipe.agent} was found but could not start. Run ${recipe.checkCommand} in Terminal to inspect or repair the installation, then check again.`
    );
  }
  return null;
}
function signInSetup(root, id, recipe) {
  return recordSetup(
    root,
    id,
    { ...recipe, step: 'signin' },
    `Run ${recipe.loginCommand} in your terminal, finish sign-in, then check again.`
  );
}
async function testAntigravity(root) {
  const id = 'antigravity';
  const recipe = installationRecipe(id);
  const problem = await checkProviderInstallation(root, id, recipe);
  return problem || recordSetup(root, id, { ...recipe, step: 'ready' }, 'Antigravity CLI passed its version check.');
}
async function probeCli(root, id) {
  const recipe = installationRecipe(id);
  try {
    await providerCommand(root, recipe.executable, ['--version']);
    return { installed: true, message: recipe.agent + ' is installed and responded to the version check.' };
  } catch (error) {
    if (error.code !== 'ENOENT')
      throw Error(recipe.agent + ' could not start. Run ' + recipe.checkCommand + ' to check the installation.');
    const setup = await missingInstallation(root, id);
    return { installed: false, setup, message: recipe.agent + ' was not found on Factory’s PATH.' };
  }
}

async function launchLogin(root, id, openTerminal) {
  const check = await probeCli(root, id);
  if (!check.installed) return check;
  if (id === 'codex') return startLocalLogin(root);
  const recipe = installationRecipe(id);
  try {
    await openTerminal(recipe.loginCommand);
  } catch {
    throw Error('Could not open Terminal. Run ' + recipe.loginCommand + ' on the Factory host.');
  }
  return { installed: true, message: 'Finish signing in through ' + recipe.agent + ', then choose Check sign-in.' };
}

function requireLocalTerminal(hosted, action) {
  if (hosted && ['login', 'login-status', 'cancel-login', 'install', 'install-antigravity'].includes(action))
    throw Error('Use the execution machine to install or sign in to the CLI.');
}
export function runProviderAction(
  root,
  { provider, action, loginId },
  { hosted = false, openTerminal = openProviderTerminal } = {}
) {
  requireThat(Object.hasOwn(providerNames, provider), 'Choose a supported provider.');
  requireLocalTerminal(hosted, action);
  const providerActions = {
    install: installProvider,
    setup: setupProvider,
    refresh: refreshProvider,
    'check-cli': probeCli,
    'test-key': checkProviderKey,
    login: (root, id) => launchLogin(root, id, openTerminal),
  };
  const googleActions = {
    'test-antigravity': testAntigravity,
    'install-antigravity': (root) => installProvider(root, 'antigravity'),
  };
  const actions = {
    ...providerActions,
    ...(provider === 'google' ? googleActions : {}),
    ...(provider === 'codex'
      ? {
          'check-project-connection': (root) => checkCodexProjectConnection(root),
          'login-status': (root) => localLoginStatus(root, loginId),
          'cancel-login': (root) => localLoginStatus(root, loginId, true),
        }
      : {}),
  };
  requireThat(Object.hasOwn(actions, action), 'Choose a supported provider action.');
  return actions[action](root, provider);
}

function alreadyInstalled(root, id, recipe) {
  if (id === 'antigravity')
    return recordSetup(root, id, { ...recipe, step: 'ready' }, 'Antigravity CLI is already installed.');
  return { ready: false, message: `${recipe.agent} is already installed. Choose Sign in or Check again.` };
}

function openedInstallation(root, id, setup) {
  const message =
    id === 'antigravity'
      ? 'Installation opened in Terminal. When it finishes, choose Test Antigravity CLI.'
      : 'Installation opened in Terminal. When it finishes, choose Check again, then Sign in. If installation fails, the terminal shows the error; the commands below remain available.';
  return recordSetup(root, id, { ...setup, step: 'installing', canInstall: false }, message);
}

export async function installProvider(root, id, { openTerminal = openProviderTerminal } = {}) {
  const recipe = installationRecipe(id);
  try {
    await providerCommand(root, recipe.executable, ['--version']);
    return alreadyInstalled(root, id, recipe);
  } catch (error) {
    if (error.code !== 'ENOENT')
      return recordSetup(
        root,
        id,
        { ...recipe, step: 'error' },
        `${recipe.agent} was found but could not start. Run ${recipe.checkCommand} in Terminal before reinstalling.`
      );
  }
  const setup = await missingInstallation(root, id);
  if (!setup.canInstall)
    return recordSetup(
      root,
      id,
      setup,
      setup.prerequisite || 'Run the install command below in your terminal, then check again.'
    );
  try {
    await openTerminal(recipe.command);
  } catch {
    return recordSetup(
      root,
      id,
      setup,
      'Could not open Terminal. Copy the install command below into your terminal, then check again.'
    );
  }
  return openedInstallation(root, id, setup);
}
