import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

export const githubAppEnvironmentKeys = [
  'FACTORY_GITHUB_APP_ID',
  'FACTORY_GITHUB_APP_INSTALL_ID',
  'FACTORY_GITHUB_APP_PRIVATE_KEY',
];

export const providerCredentialKeys = {
  codex: ['FACTORY_OPENAI_API_KEY'],
  anthropic: ['FACTORY_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
  google: ['FACTORY_GEMINI_API_KEY', 'GEMINI_API_KEY'],
};

export function isFactoryCredentialName(name) {
  return (
    name === 'FACTORY_DEVELOPER_ACCOUNTS' ||
    githubAppEnvironmentKeys.includes(name) ||
    /^FACTORY_[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|_URL|_USER)$/.test(name) ||
    /^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|TIMEY_QUEUE_GITHUB_TOKEN|TIMEY_SOFTWARE_FACTORY_GITHUB_[A-Z_]+)$/.test(
      name
    )
  );
}

export function readProjectEnv(root) {
  const path = join(root, '.env');
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
}

function canonicalPath(path) {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

export function owningProjectRoot(root) {
  const path = canonicalPath(root);
  if (!lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile()) return path;
  const worktree = execFileSync('git', ['-C', path, 'worktree', 'list', '--porcelain', '-z'], {
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
  }).split('\0')[0];
  return worktree.startsWith('worktree ') ? canonicalPath(worktree.slice(9)) : path;
}

export function projectEnvironment(root, { boundOverridesOnly = false } = {}) {
  const owner = owningProjectRoot(root);
  const local = readProjectEnv(owner);
  const bound = process.env.FACTORY_CREDENTIAL_PROJECT_ROOT || process.env.FACTORY_WORKSPACE;
  const injected = bound && owningProjectRoot(bound) === owner;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => injected || (!boundOverridesOnly && !isFactoryCredentialName(name)))
  );
  return { ...local, ...env };
}

export function factoryCredential(root, name) {
  return projectEnvironment(root)[name]?.trim();
}

export function githubAppEnvironment(root) {
  const env = projectEnvironment(root);
  return Object.fromEntries(githubAppEnvironmentKeys.map((key) => [key, env[key]]));
}

export function providerCredentials(root, provider) {
  if (!root) return {};
  const [name, nativeName] = providerCredentialKeys[provider];
  const value = nativeName && factoryCredential(root, name);
  return value ? { [nativeName]: value } : {};
}
