import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './common.mjs';
import { savedGitConnection } from './git-connection.mjs';
import { readIssueFolderSettings } from './issue-folder-settings.mjs';
import {
  githubAppEnvironmentKeys,
  owningProjectRoot,
  projectEnvironment,
  providerCredentialKeys,
} from './project-env.mjs';
import { providerNames } from './provider-config.mjs';
import { postgresCredentialWarnings } from './stores/config.mjs';

const previousAppNames = [
  'FACTORY_GITHUB_INSTALL_ID',
  'FACTORY_GITHUB_PRIVATE_KEY',
  'TIMEY_SOFTWARE_FACTORY_GITHUB_APP_ID',
  'TIMEY_SOFTWARE_FACTORY_GITHUB_INSTALL_ID',
  'TIMEY_SOFTWARE_FACTORY_GITHUB_PRIVATE_KEY',
];

function missingAppKey(env, key) {
  if (key.endsWith('_PRIVATE_KEY')) return !env[key]?.trim();
  const id = Number(env[key]);
  return !Number.isSafeInteger(id) || id <= 0;
}

function legacyAppSources(root, env) {
  const sources = previousAppNames.filter((key) => Object.hasOwn(env, key));
  if (existsSync(join(owningProjectRoot(root), '.issues/github-app.json'))) sources.push('.issues/github-app.json');
  return sources;
}

function appConfigured(root, env) {
  if (githubAppEnvironmentKeys.some((key) => Object.hasOwn(env, key))) return true;
  return savedGitConnection(root)?.provider === 'github';
}

function appWarnings(root, env) {
  const legacy = legacyAppSources(root, env);
  if (!legacy.length && !appConfigured(root, env)) return [];
  const missing = githubAppEnvironmentKeys.filter((key) => missingAppKey(env, key));
  if (!missing.length) return [];
  return [`GitHub App: set ${missing.join(', ')}.`, ...legacy.map((name) => `GitHub App ignores ${name}.`)];
}

function queueWarnings(root, env) {
  if (env.FACTORY_GITHUB_QUEUE_PR_TOKEN?.trim()) return [];
  return queueNeedsToken(root)
    ? ['Shared queue PRs: set FACTORY_GITHUB_QUEUE_PR_TOKEN. TIMEY_QUEUE_GITHUB_TOKEN is ignored.']
    : [];
}

function queueNeedsToken(root) {
  const path = join(root, 'factory.config.json');
  const config = existsSync(path) ? readJson(path) : {};
  return config.sharedIssueQueue === true && config.sharedIssueQueueDirect !== true;
}

function issueWarnings(root, env) {
  if (env.FACTORY_GITHUB_ISSUES_TOKEN?.trim()) return [];
  return readIssueFolderSettings(root).some((folder) => folder.githubRepository)
    ? ['GitHub Issues: set FACTORY_GITHUB_ISSUES_TOKEN. GH_TOKEN is ignored.']
    : [];
}

const genericKeys = {
  codex: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY and GOOGLE_API_KEY',
};
function usesApiKeys(policy) {
  return policy.active && policy.enabled.length && policy.useProjectApiKey !== false;
}

function providerWarnings(providers, env) {
  return Object.entries(providers).flatMap(([id, policy]) => {
    if (!usesApiKeys(policy)) return [];
    const [key] = providerCredentialKeys[id];
    if (env[key]?.trim()) return [];
    return [
      `${providerNames[id]}: for API key access, set ${key}. Factory ignores ${genericKeys[id]}. For native sign-in, check AI providers in Settings.`,
    ];
  });
}

export function warnCredentialUpgrades(root, providers) {
  let env;
  try {
    env = projectEnvironment(root, { boundOverridesOnly: true });
  } catch {
    console.warn('Factory credentials: check the owning project .env and FACTORY_CREDENTIAL_PROJECT_ROOT.');
    return;
  }
  reportWarnings({
    'GitHub App': () => appWarnings(root, env),
    'Shared queue': () => queueWarnings(root, env),
    'GitHub Issues': () => issueWarnings(root, env),
    'AI providers': () => providerWarnings(providers, env),
    Postgres: () => postgresCredentialWarnings(root, env),
  });
}

function reportWarnings(checks) {
  for (const [name, check] of Object.entries(checks)) {
    try {
      for (const warning of check())
        console.warn(`Factory credentials (owning project .env or bound deployment secrets): ${warning}`);
    } catch {
      console.warn(`Factory credentials: check ${name} settings for this project.`);
    }
  }
}
