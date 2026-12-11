import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { git, readJson, requireThat, writeJson } from './common.mjs';

const settingsPath = (root) => join(root, '.issues/git-settings.json');
const legacyPath = (root) => join(root, '.issues/issue-delivery-config.json');
export const githubProjectConnection = z.object({
  provider: z.literal('github'),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  remote: z
    .string()
    .regex(/^[a-zA-Z0-9][\w.-]*$/)
    .default('origin'),
  target: z.string().optional(),
});

export function projectGitSettingsSource(root) {
  const path = settingsPath(root);
  if (existsSync(path)) return path;
  const previous = legacyPath(root);
  return existsSync(previous) ? previous : null;
}

export function readProjectGitSettings(root) {
  const path = projectGitSettingsSource(root);
  if (!path) return null;
  const settings = readJson(path);
  requireThat(settings && typeof settings === 'object' && !Array.isArray(settings), 'Use an object for Git settings.');
  return settings;
}

export function writeProjectGitSettings(root, settings) {
  const path = settingsPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, settings);
  rmSync(legacyPath(root), { force: true });
}

export function githubRemoteRepository(root, remote = 'origin') {
  let url;
  try {
    url = git(root, 'remote', 'get-url', '--', remote);
  } catch {
    return null;
  }
  return /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1] ?? null;
}
