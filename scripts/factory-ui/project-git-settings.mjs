import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { git, writeJson } from './common.mjs';

import { savedGitConnection, settingsPath } from './git-connection.mjs';
import { projectTargetBranch } from './folder-document.mjs';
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
  return existsSync(path) ? path : null;
}

export function readProjectGitSettings(root) {
  const saved = savedGitConnection(root);
  if (!saved) return null;
  const target = projectTargetBranch(root, saved.target);
  const settings = { remote: 'origin', ...saved, target: target ?? undefined };
  if (saved.target !== target) delete settings.decision;
  return settings;
}

export function writeProjectGitSettings(root, settings) {
  const path = settingsPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeJson(path, settings);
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
