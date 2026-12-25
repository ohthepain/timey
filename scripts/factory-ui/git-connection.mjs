import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, requireThat } from './common.mjs';

export const settingsPath = (root) => join(root, '.issues/git-settings.json');

export function savedGitConnection(root) {
  const path = settingsPath(root);
  if (!existsSync(path)) return null;
  const settings = readJson(path);
  requireThat(settings && typeof settings === 'object' && !Array.isArray(settings), 'Use an object for Git settings.');
  return settings;
}
