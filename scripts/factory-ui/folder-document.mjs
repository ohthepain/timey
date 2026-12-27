import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseDocument } from 'yaml';

const settingsName = 'folder.md';
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
function isSettingsMap(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeFolderStorageSettings(data) {
  if (!isSettingsMap(data)) return data;
  if (!Object.hasOwn(data, 'issue_store')) return data;
  const { issue_store: legacy, ...settings } = data;
  return { storage_profile: legacy, ...settings };
}
function normalizedStorageDocument(doc) {
  const data = doc.toJS({ maxAliasCount: 0 });
  if (!isSettingsMap(data)) return data;
  if (!Object.hasOwn(data, 'issue_store')) return data;
  if (!Object.hasOwn(data, 'storage_profile')) doc.set('storage_profile', doc.get('issue_store', true));
  doc.delete('issue_store');
  return normalizeFolderStorageSettings(data);
}

export function readDocument(directory) {
  const path = join(directory, settingsName);
  const file = stat(path);
  if (!file) return { exists: false, source: '', errors: [], path };
  if (!file.isFile() || file.size > 128000)
    return {
      exists: true,
      source: '',
      path,
      errors: [{ key: 'file', message: 'Use an ordinary folder.md file under 128 KB.' }],
    };
  return readFrontmatter(path);
}
function readFrontmatter(path) {
  const source = readFileSync(path, 'utf8');
  const header = source.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!header)
    return { exists: true, source, path, errors: [{ key: 'file', message: 'folder.md needs YAML frontmatter.' }] };
  return parseSettings(header, source, path);
}

function parseSettings(header, source, path) {
  const doc = parseDocument(header[2], { maxAliasCount: 0, uniqueKeys: true });
  const errors = doc.errors.map((error) => ({ key: 'file', message: error.message }));
  let data;
  try {
    data = normalizedStorageDocument(doc);
  } catch (error) {
    errors.push({ key: 'file', message: error.message });
  }
  if (!isSettingsMap(data)) errors.push({ key: 'file', message: 'Folder settings must be a YAML map.' });
  return { exists: true, source, path, header, doc, data: isSettingsMap(data) ? data : {}, errors };
}

const branchValidation = new Map();
function usableBranch(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value !== 'default';
}
function validTarget(value) {
  return branchError(value) ? null : value;
}
export function branchError(value) {
  if (!usableBranch(value)) return 'Set a target branch in Project Settings.';
  if (!branchValidation.has(value)) {
    const valid = validGitBranch(value);
    branchValidation.set(value, valid ? null : 'Choose a valid target branch.');
  }
  return branchValidation.get(value);
}

export function projectTargetBranch(root, fallback) {
  const record = readDocument(root);
  if (record.errors.length) return null;
  const branch = record.data?.branch;
  const target = importTarget(root, fallback);
  const value = [undefined, 'default'].includes(branch) ? target : branch;
  return validTarget(value);
}

function validGitBranch(value) {
  try {
    return (
      execFileSync('git', ['check-ref-format', '--branch', value], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      }).trim() === value
    );
  } catch {
    return false;
  }
}

function importTarget(root, fallback) {
  return (root === process.env.FACTORY_IMPORT_ROOT && process.env.FACTORY_IMPORT_TARGET) || fallback;
}
