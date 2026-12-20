import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { digest, requireThat, writeJson } from './common.mjs';
import { projectHumanInputPolicy } from './guard.mjs';

const require = createRequire(import.meta.url);
const lifecycleFile = '.issues/triage-labels.md';
const autoRestartFile = '.issues/factory-ui/auto-restart-settings.json';

export function readAutoRestartSetting(root) {
  return readRestartSettings(root).autoRestart === true;
}

export function readUpdateSetting(root) {
  return readRestartSettings(root).update === true;
}

function readRestartSettings(root) {
  const file = join(root, autoRestartFile);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
}

export function saveAutoRestartSetting(root, autoRestart, update = readUpdateSetting(root)) {
  requireThat(typeof autoRestart === 'boolean', 'Auto-restart must be on or off.');
  requireThat(typeof update === 'boolean', 'Update must be on or off.');
  const file = join(root, autoRestartFile);
  mkdirSync(dirname(file), { recursive: true });
  writeJson(file, { autoRestart, update });
  return { autoRestart, update };
}

const projectNameFile = '.issues/factory-ui/project-name.json';

export function projectNames(root) {
  const file = join(root, projectNameFile);
  const projectName = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).projectName : '';
  const folderName = basename(root);
  return { projectName, folderName, project: projectName || folderName };
}

export function bossProjectName(root) {
  const { projectName, folderName } = projectNames(root);
  return projectName || folderName.charAt(0).toUpperCase() + folderName.slice(1);
}

export function saveProjectName(root, name) {
  requireThat(
    typeof name === 'string' && name.length <= 100 && !/[\r\n]/.test(name),
    'Enter a single-line project name of up to 100 characters.'
  );
  const file = join(root, projectNameFile);
  mkdirSync(dirname(file), { recursive: true });
  writeJson(file, { projectName: name.trim() });
  return projectNames(root);
}

export function readProjectSettings(root) {
  const present = existsSync(join(root, lifecycleFile));
  const content = present
    ? readFileSync(join(root, lifecycleFile), 'utf8')
    : readFileSync(join(dirname(require.resolve('@timey/local-issues/package.json')), 'triage-labels.md'), 'utf8');
  return {
    ...projectNames(root),
    humanInputPolicy: projectHumanInputPolicy(),
    lifecycle: { path: lifecycleFile, present, content, digest: digest(content) },
  };
}

export function initializeProjectLifecycle(service, input) {
  service.ownServer();
  const settings = readProjectSettings(service.root);
  if (settings.lifecycle.present) return settings;
  requireThat(
    input.digest === settings.lifecycle.digest,
    'The configuration preview changed. Reopen Project settings.'
  );
  mkdirSync(join(service.root, '.issues'), { recursive: true });
  try {
    writeFileSync(join(service.root, lifecycleFile), settings.lifecycle.content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return readProjectSettings(service.root);
}
