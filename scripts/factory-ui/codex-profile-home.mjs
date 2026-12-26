import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { digest, requireThat } from './common.mjs';
import { owningProjectRoot } from './project-env.mjs';

export function hostedRemoteKey(profile) {
  return process.env.FACTORY_HOSTED === '1' && profile?.machine === 'remote' && profile.method === 'apiKey';
}

export function codexProfileDirectory(root, profile) {
  requireThat(
    [profile.operatorId, profile.runnerId, profile.projectId].every(Boolean),
    'Choose an operator, project and runner before signing in.'
  );
  const id = digest(JSON.stringify([owningProjectRoot(root), profile.projectId, profile.runnerId, profile.operatorId]));
  const base = hostedRemoteKey(profile) ? process.env.CODEX_HOME : null;
  return join(base || join(homedir(), '.factory'), 'codex-connections', id);
}

export function savedCodexLogin(root, profile) {
  try {
    const data = JSON.parse(readFileSync(join(codexProfileDirectory(root, profile), 'login.json'), 'utf8'));
    requireThat(typeof data.email === 'string' && /^[a-f0-9-]{36}$/.test(data.version), 'Invalid saved Codex account.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function chatAccountHome(directory) {
  const home = join(directory, 'chatgpt');
  mkdirSync(home, { mode: 0o700, recursive: true });
  return home;
}

export function codexProfileHome(root, profile) {
  if (profile.method === 'chatgpt') return chatAccountHome(codexProfileDirectory(root, profile));
  const name = profile.credentialRef;
  requireThat(/^(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(name), 'The selected connection needs setup.');
  const path = join(codexProfileDirectory(root, profile), name);
  mkdirSync(path, { mode: 0o700, recursive: true });
  return path;
}

export function credentialReference(root, profile, identity) {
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
