import { lstatSync, linkSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readJson, requireThat, writeJson } from './factory-ui/common.mjs';
import { savedGitConnection, settingsPath } from './factory-ui/git-connection.mjs';
import { githubProjectConnection } from './factory-ui/project-git-settings.mjs';
import { projectTargetBranch } from './factory-ui/folder-document.mjs';
import { acquireProjectWriter } from './factory-ui/project-writer.mjs';

const legacyName = 'issue-delivery-config.json';

function step(action, correction, run) {
  try {
    return run();
  } catch {
    throw Error(`Could not ${action}. ${correction} Then retry.`);
  }
}

function stat(path) {
  return step(`inspect ${basename(path)}`, 'Check access to .issues.', () =>
    lstatSync(path, { throwIfNoEntry: false, bigint: true })
  );
}

function mergedConnection(legacy, current) {
  requireThat(
    legacy && typeof legacy === 'object' && !Array.isArray(legacy),
    `Could not validate ${legacyName}. Correct the JSON to use an object and retry.`
  );
  const { provider, repository, remote } = legacy;
  const connection = githubProjectConnection.safeParse({ provider, repository, remote, ...current });
  if (!connection.success) {
    const fields = connection.error.issues.map(
      ({ path: [field] }) => `${field} in ${Object.hasOwn(current ?? {}, field) ? 'git-settings.json' : legacyName}`
    );
    throw Error(`Could not validate the GitHub connection. Correct ${fields.join(', ')} and retry.`);
  }
  return { ...connection.data, ...current };
}

function migratedSettings(root, legacy, current) {
  const result = mergedConnection(legacy, current);
  const { target } = legacy;
  if (target !== undefined && !current) {
    const branch = (fallback) =>
      step('read folder.md', 'Check file permissions and YAML frontmatter.', () => projectTargetBranch(root, fallback));
    if (branch()) return result;
    requireThat(
      branch(target),
      `Could not validate the target in ${legacyName}. Correct the branch name and check folder.md before retrying.`
    );
    result.target = target;
    result.decision = legacy.decision;
  }
  return result;
}

function readSettings(path, existing, read) {
  requireThat(!existing || existing.isFile(), `Could not read ${basename(path)}. Use an ordinary file and retry.`);
  return step(`read ${basename(path)}`, 'Correct invalid JSON, use an object and check read permissions.', read);
}

export function migrateDeliverySettings(root) {
  const path = join(root, '.issues', legacyName);
  const original = stat(path);
  if (!original) return;
  const destination = settingsPath(root);
  const legacy = readSettings(path, original, () => readJson(path));
  const current = readSettings(destination, stat(destination), () => savedGitConnection(root));
  const settings = migratedSettings(root, legacy, current);
  preserveOriginal(path, original);
  if (!current || Object.keys(settings).some((key) => settings[key] !== current[key]))
    step('write git-settings.json', 'Check free space and write permissions in .issues.', () =>
      writeJson(destination, settings)
    );
  step(`retire ${legacyName}`, 'Keep the backup and check write permissions in .issues.', () => unlinkSync(path));
}

function preserveOriginal(path, original) {
  const backup = path + '.retired';
  const saved = stat(backup);
  const action = `back up ${legacyName} to ${basename(backup)}`;
  if (!saved)
    return step(action, 'Check write permissions and hard link support in .issues.', () => linkSync(path, backup));
  requireThat(
    saved.ino === original.ino && saved.dev === original.dev,
    `Could not ${action}. Preserve both files and move the unrelated backup to a safe name before retrying.`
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
