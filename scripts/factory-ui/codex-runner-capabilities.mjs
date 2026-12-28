import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cleanEnvironment, readJson, requireThat } from './common.mjs';
import { nativeAgentCommand } from './native-agent-command.mjs';

const execute = promisify(execFile);
const entries = new Map();

const upgrade =
  'Install or upgrade Codex CLI on this machine. Factory requires app-server account, login, model, quota, thread and interruption support.';

function installation(command) {
  const { mtimeMs, ctimeMs, size, ino } = statSync(command);
  const revision = JSON.stringify([mtimeMs, ctimeMs, size, ino]);
  if (entries.get(command)?.revision !== revision) entries.set(command, { revision });
  return entries.get(command);
}

function probe() {
  const env = cleanEnvironment();
  const directory = mkdtempSync(join(tmpdir(), 'factory-codex-protocol-'));
  const options = {
    cwd: directory,
    env: { ...env, CODEX_HOME: directory },
    timeout: 15000,
    encoding: 'utf8',
    stdio: 'pipe',
  };
  const args = ['app-server', 'generate-json-schema', '--experimental', '--out', directory];
  return { directory, options, args };
}

function parseVersion(stdout) {
  const version = /^codex(?:-cli)?\s+(\d+\.\d+\.\d+[^\s]*)/m.exec(stdout)?.[1];
  requireThat(version, 'Codex CLI did not report its version.');
  return version;
}

function capabilities(directory, version) {
  const schema = readJson(join(directory, 'ClientRequest.json'));
  const methods = new Set(schema.oneOf.flatMap((entry) => entry.properties?.method?.enum || []));
  for (const method of [
    'account/read',
    'account/login/start',
    'account/login/cancel',
    'model/list',
    'account/rateLimits/read',
    'thread/start',
    'thread/resume',
    'turn/start',
    'turn/interrupt',
  ])
    requireThat(methods.has(method), 'Missing Codex protocol capability.');
  const login = readJson(join(directory, 'v2', 'LoginAccountParams.json'));
  const types = login.oneOf.flatMap((entry) => entry.properties?.type?.enum || []);
  requireThat(types.includes('apiKey') && types.includes('chatgpt'), 'Missing Codex login capability.');
  const thread = readJson(join(directory, 'v2', 'ThreadStartParams.json'));
  requireThat(
    ['environments', 'runtimeWorkspaceRoots', 'selectedCapabilityRoots', 'dynamicTools'].every((name) =>
      Object.hasOwn(thread.properties, name)
    ),
    'Codex cannot isolate a credential test turn.'
  );
  return { version, deviceCode: types.includes('chatgptDeviceCode') };
}

async function inspect(command) {
  const { directory, options, args } = probe();
  try {
    const { stdout } = await execute(command, ['--version'], options);
    const version = parseVersion(stdout);
    await execute(command, args, options);
    return capabilities(directory, version);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

function inspectSync(command) {
  const { directory, options, args } = probe();
  try {
    const version = parseVersion(execFileSync(command, ['--version'], options));
    execFileSync(command, args, options);
    return capabilities(directory, version);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

export function checkCodexRunnerVersionSync() {
  const command = nativeAgentCommand('codex');
  try {
    const entry = installation(command);
    entry.result ??= inspectSync(command);
    return entry.result.version;
  } catch {
    throw Error(upgrade);
  }
}

async function installedCapabilities(command) {
  const entry = installation(command);
  entry.result ??= await (entry.check ??= inspect(command));
  return entry.result;
}

export async function checkCodexRunnerVersion(deviceCode = false) {
  const command = nativeAgentCommand('codex');
  try {
    const result = await installedCapabilities(command);
    requireThat(!deviceCode || result.deviceCode, 'Device-code sign-in requires a Codex CLI upgrade.');
    return result.version;
  } catch {
    entries.delete(command);
    throw Error(upgrade);
  }
}
