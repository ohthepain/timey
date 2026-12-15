import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cleanEnvironment, requireThat } from './common.mjs';
import { nativeAgentCommand } from './native-agent-command.mjs';

const execute = promisify(execFile);
const entries = new Map();

async function inspect(command) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-codex-protocol-'));
  const options = { cwd: directory, env: { ...cleanEnvironment(), CODEX_HOME: directory }, timeout: 15000 };
  try {
    const { stdout } = await execute(command, ['--version'], options);
    const version = /^codex(?:-cli)?\s+(\d+\.\d+\.\d+[^\s]*)/m.exec(stdout)?.[1];
    requireThat(version, 'Codex CLI did not report its version.');
    await execute(command, ['app-server', 'generate-json-schema', '--experimental', '--out', directory], options);
    const schema = JSON.parse(await readFile(join(directory, 'ClientRequest.json'), 'utf8'));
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
    const login = JSON.parse(await readFile(join(directory, 'v2', 'LoginAccountParams.json'), 'utf8'));
    const types = login.oneOf.flatMap((entry) => entry.properties?.type?.enum || []);
    requireThat(types.includes('apiKey') && types.includes('chatgpt'), 'Missing Codex login capability.');
    const thread = JSON.parse(await readFile(join(directory, 'v2', 'ThreadStartParams.json'), 'utf8'));
    requireThat(
      ['environments', 'runtimeWorkspaceRoots', 'selectedCapabilityRoots', 'dynamicTools'].every((name) =>
        Object.hasOwn(thread.properties, name)
      ),
      'Codex cannot isolate a credential test turn.'
    );
    return { version, deviceCode: types.includes('chatgptDeviceCode') };
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

export async function checkCodexRunnerVersion(deviceCode = false) {
  const command = nativeAgentCommand('codex');
  try {
    const { mtimeMs, size, ino } = await stat(command);
    const revision = JSON.stringify([mtimeMs, size, ino]);
    if (entries.get(command)?.revision !== revision) entries.set(command, { revision, check: inspect(command) });
    const result = await entries.get(command).check;
    requireThat([!deviceCode, result.deviceCode].some(Boolean), 'Device-code sign-in requires a Codex CLI upgrade.');
    return result.version;
  } catch {
    entries.delete(command);
    throw Error(
      'Install or upgrade Codex CLI on this machine. Factory requires app-server account, login, model, quota, thread and interruption support.'
    );
  }
}
