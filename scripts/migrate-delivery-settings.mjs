import { existsSync, lstatSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, requireThat, writeJson } from './factory-ui/common.mjs';
import { savedGitConnection, settingsPath } from './factory-ui/git-connection.mjs';
import { githubProjectConnection } from './factory-ui/project-git-settings.mjs';
import { projectTargetBranch } from './factory-ui/folder-document.mjs';

function migratedSettings(root, legacy, current) {
  const { provider, repository, remote, target } = legacy;
  const connection = githubProjectConnection.parse({ provider, repository, remote, ...current });
  const result = { ...connection, ...current };
  if (target && !current && !projectTargetBranch(root)) {
    requireThat(projectTargetBranch(root, target) === target, 'Choose a valid project target before migrating.');
    result.target = target;
    result.decision = legacy.decision;
  }
  return result;
}

export function migrateDeliverySettings(root) {
  const path = join(root, '.issues/issue-delivery-config.json');
  if (!existsSync(path)) return;
  const original = lstatSync(path);
  requireThat(original.isFile(), 'Expected an ordinary delivery settings file.');
  const current = savedGitConnection(root);
  const settings = migratedSettings(root, readJson(path), current);
  preserveOriginal(path, original);
  if (!current || Object.keys(settings).some((key) => settings[key] !== current[key]))
    writeJson(settingsPath(root), settings);
  unlinkSync(path);
}

function preserveOriginal(path, original) {
  const backup = path + '.retired';
  if (!existsSync(backup)) linkSync(path, backup);
  const saved = lstatSync(backup);
  requireThat(
    saved.ino === original.ino && saved.dev === original.dev,
    'A different retired configuration already exists. Preserve both files and review them.'
  );
}

if (import.meta.main) migrateDeliverySettings(process.cwd());
