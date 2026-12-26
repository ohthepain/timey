import { lstatSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, requireThat, writeJson } from './factory-ui/common.mjs';
import { savedGitConnection, settingsPath } from './factory-ui/git-connection.mjs';
import { githubProjectConnection } from './factory-ui/project-git-settings.mjs';
import { projectTargetBranch } from './factory-ui/folder-document.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';

const stat = (path) => lstatSync(path, { throwIfNoEntry: false, bigint: true });

function mergedConnection(legacy, current) {
  requireThat(legacy && typeof legacy === 'object' && !Array.isArray(legacy), 'Use an object for delivery settings.');
  const { provider, repository, remote } = legacy;
  const connection = githubProjectConnection.safeParse({ provider, repository, remote, ...current });
  if (!connection.success) {
    const fields = connection.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw Error(`Correct the GitHub connection fields (${fields}) and retry.`);
  }
  return { ...connection.data, ...current };
}

function migratedSettings(root, legacy, current) {
  const result = mergedConnection(legacy, current);
  const { target } = legacy;
  if (target !== undefined && !current && !projectTargetBranch(root)) {
    requireThat(projectTargetBranch(root, target), 'Choose a valid project target before migrating.');
    result.target = target;
    result.decision = legacy.decision;
  }
  return result;
}

function readSettings(path, read) {
  try {
    return read();
  } catch (error) {
    if (error instanceof SyntaxError) throw Error(`Correct invalid JSON in ${path} and retry.`);
    throw error;
  }
}

function currentSettings(root, destination) {
  const existing = stat(destination);
  requireThat(!existing || existing.isFile(), 'Expected an ordinary git-settings.json file.');
  return readSettings(destination, () => savedGitConnection(root));
}

export function migrateDeliverySettings(root) {
  const path = join(root, '.issues/issue-delivery-config.json');
  const original = stat(path);
  if (!original) return;
  requireThat(original.isFile(), 'Expected an ordinary delivery settings file.');
  const destination = settingsPath(root);
  const current = currentSettings(root, destination);
  const settings = migratedSettings(
    root,
    readSettings(path, () => readJson(path)),
    current
  );
  preserveOriginal(path, original);
  if (!current || Object.keys(settings).some((key) => settings[key] !== current[key])) writeJson(destination, settings);
  unlinkSync(path);
}

function preserveOriginal(path, original) {
  const backup = path + '.retired';
  const saved = stat(backup);
  if (!saved) return linkSync(path, backup);
  requireThat(
    saved.ino === original.ino && saved.dev === original.dev,
    'A different retired configuration already exists. Preserve both files and review them.'
  );
}

if (import.meta.main) {
  const root = process.cwd();
  const writer = acquireProjectWriter(root);
  try {
    migrateDeliverySettings(root);
  } finally {
    writer.close();
  }
}
