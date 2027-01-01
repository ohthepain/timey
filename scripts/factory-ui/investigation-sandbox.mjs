import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { digest } from './common.mjs';
import { frozenInstall, runtimeCommand } from './investigation-runtime.mjs';

const developer = '/Library/Developer/CommandLineTools/usr';
const pnpm = join(process.env.COREPACK_HOME || join(homedir(), '.cache/node/corepack'), 'v1/pnpm/12.15.0');

function environment(home, database, { CI = 'true', NODE_OPTIONS = '' } = {}) {
  return {
    CI,
    ...(database && { BENCH_PORT: String(database.port), BENCH_PASSWORD: database.password }),
    NODE_OPTIONS,
    HOME: home,
    TMPDIR: home,
    XDG_CACHE_HOME: home,
    LANG: 'en_US.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: [developer + '/bin', pnpm, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  };
}

function databasePermissions(database) {
  return database ? `(allow network-outbound (remote tcp "127.0.0.1:${database.port}"))` : '';
}

export function isolatedCommand(cwd, signal, home, command, args, options = {}) {
  const profile = `(version 1)
    (deny default)
    (deny file-read* (with errno ENOENT))
    (import "system.sb")
    (deny file-read* (subpath "/System/Volumes/Data"))
    (allow process-exec process-fork sysctl-read)
    (allow file-read-metadata (path-ancestors (param "cwd") (param "home") (param "node") (param "pnpm")))
    (allow file-read* (literal "/private/var/select/sh") (subpath "/usr/bin") (subpath "/bin")
      (subpath "${developer}") (literal (param "node")) (subpath (param "pnpm")))
    (allow file-read* file-write* (subpath (param "cwd")) (subpath (param "home")) (literal "/dev/null"))
    ${databasePermissions(options.database)}
    ${options.installStore ? installPermissions(options.installStore) : ''}`;
  const params = { cwd, home, node: process.execPath, pnpm };
  const flags = Object.entries(params).map(([key, value]) => '-D' + key + '=' + value);
  return runtimeCommand(cwd, signal, '/usr/bin/sandbox-exec', [...flags, '-p', profile, command, ...args], {
    timeoutMs: options.timeoutMs,
    onData: options.onData,
    ...(options.onData && { output: 'pipe', stderr: 'pipe' }),
    env: environment(home, options.database, options.environment),
  });
}

async function seedStore(home, signal) {
  const store = join(home, 'store/v11');
  mkdirSync(store, { recursive: true });
  mkdirSync(join(home, 'pnpm'));
  const source = join(homedir(), 'Library/pnpm/store/v11');
  await runtimeCommand(home, signal, '/bin/cp', ['-cR', join(source, 'files'), join(source, 'index.db'), store]);
  await runtimeCommand(home, signal, '/bin/cp', [
    join(homedir(), 'Library/Caches/pnpm/lockfile-verified.jsonl'),
    join(home, 'pnpm'),
  ]);
  return store;
}

function storeLock(store) {
  return join('/private/tmp/pnpm-store-operation-locks-' + process.getuid(), digest(store) + '.lock');
}

function installPermissions(store) {
  const locks = '/private/tmp/pnpm-store-operation-locks-' + process.getuid();
  return `(allow file-read* file-write*
    (literal "${locks}") (literal "${locks}/all-stores.lock") (literal "${storeLock(store)}")
    (literal "/private/tmp/pnpm-dir-locks-${process.getuid()}")
    (literal "/private/tmp/pnpm-modules-swaps-${process.getuid()}"))`;
}

async function install(cwd, home, signal, store) {
  let log = '';
  try {
    await isolatedCommand(
      cwd,
      signal,
      home,
      join(pnpm, 'pnpm-native'),
      [...frozenInstall, '--offline', '--store-dir', dirname(store)],
      {
        installStore: store,
        onData: (chunk) => {
          log = (log + chunk).slice(-4096);
        },
      }
    );
  } catch (error) {
    const reason = log.match(/ERR_PNPM_[A-Z_]+/)?.[0] || 'check sandbox-exec and pnpm';
    error.stage = 'Frozen offline install failed, refresh the local pnpm store (' + reason + ')';
    throw error;
  } finally {
    rmSync(storeLock(store), { force: true });
  }
}

function checkRunner() {
  if (process.platform !== 'darwin' || !existsSync(join(pnpm, 'pnpm-native')))
    throw Object.assign(Error('Missing sandbox prerequisites'), {
      stage: 'Use a macOS runner with Command Line Tools and Corepack pnpm 12.15.0',
    });
}

export async function installIsolated(cwd, signal, privateDir) {
  checkRunner();
  const home = mkdtempSync(join(privateDir, 'install-'));
  let stage = 'Populate the local pnpm store with a frozen workspace install';
  try {
    const store = await seedStore(home, signal);
    await install(cwd, home, signal, store);
    stage = 'Verify zod and writable Git fixtures with Command Line Tools';
    await isolatedCommand(cwd, signal, home, process.execPath, [
      '-e',
      "require('zod');require('node:child_process').execFileSync('git',['init',process.env.TMPDIR])",
    ]);
  } catch (error) {
    error.stage ??= stage;
    throw error;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
