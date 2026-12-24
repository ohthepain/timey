import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { git } from './common.mjs';
import { investigationSnapshot, removeInvestigationSnapshot } from './investigation-snapshot.mjs';

const link = z.object({
  localVerified: z.boolean(),
  googleVerified: z.boolean(),
  googleAccepted: z.boolean(),
  profileOwnedByOriginal: z.boolean(),
  linkedToOriginal: z.boolean(),
  verifiedAfter: z.boolean(),
  priorPasswordAccepted: z.boolean(),
  priorSessionAccepted: z.boolean(),
  repeatGoogleAccepted: z.boolean(),
});
const expiry = z.int().min(-1).nullable();
const observation = z.object({
  beforeCookieExpiry: expiry,
  afterCookieExpiry: expiry,
  beforeDatabaseExpiry: expiry,
  afterDatabaseExpiry: expiry,
  status: z.int(),
  replayStatus: z.int(),
});
const mode = z.object({
  application: observation,
  direct: observation,
  logout: observation,
  independent: observation,
  resetFirst: observation,
  resetSecond: observation,
  deletionFailure: observation,
});
const sessions = z.object({ remembered: mode, temporary: mode });

function environment(cwd) {
  return {
    PATH: process.env.PATH,
    HOME: cwd,
    TMPDIR: cwd,
    LANG: 'en_US.UTF-8',
    COREPACK_HOME: process.env.COREPACK_HOME || join(homedir(), '.cache/node/corepack'),
    PWCLI: join(cwd, 'node_modules/.bin/playwright-cli'),
    PWTEST_SOCKETS_DIR: '.pw-sockets',
    CI: 'true',
  };
}

function stop(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function runtimeCommand(cwd, signal, command, args) {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env: environment(cwd), detached: true, stdio: 'ignore' });
  let timer;
  const cancel = () => {
    stop(child.pid, 'SIGTERM');
    timer = setTimeout(() => stop(child.pid, 'SIGKILL'), 30000);
  };
  const timeout = setTimeout(cancel, 15 * 60_000);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    signal.throwIfAborted();
    if (exit !== 0) throw Object.assign(Error('Process failed'), { exit });
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
    clearTimeout(timeout);
    if (child.pid) stop(child.pid, 'SIGKILL');
  }
}

function readProbe(out, name, schema) {
  return schema.parse(JSON.parse(readFileSync(join(out, name + '.json'), 'utf8')));
}

function prerequisites(cwd) {
  for (const tool of ['python3', 'pnpm', 'npm', 'initdb', 'psql', 'pg_ctl', 'pg_dump']) {
    try {
      execFileSync(tool, ['--version'], { cwd, env: environment(cwd), stdio: 'ignore' });
    } catch {
      return tool + ' missing or unable to run --version';
    }
  }
}

function fixtureOutput(cwd) {
  const dir = join(cwd, '.issues/evidence');
  return join(
    dir,
    readdirSync(dir).find((name) => name.startsWith('timey-auth-foundation-'))
  );
}

async function runFixture(cwd, signal, result) {
  result.stage = 'auth fixture and Chrome browser checks';
  try {
    await runtimeCommand(cwd, signal, 'python3', ['scripts/auth-fixture.py', '--browser', '--investigation']);
  } catch (error) {
    const stage = readFileSync(join(fixtureOutput(cwd), 'stage'), 'utf8');
    if (
      [
        'browser',
        'linking',
        'sessions',
        'initdb',
        'pg-start',
        'fixture-roles',
        'auth-migrate-foundation',
        'domain-migrate-foundation',
      ].includes(stage)
    )
      result.stage = stage;
    throw error;
  }
  result.browserFixturePassed = true;
  const out = fixtureOutput(cwd);
  if (!existsSync(join(cwd, 'scripts/investigation-linking.mjs'))) {
    result.stage = 'linking and session probes unavailable on this revision';
    return;
  }
  result.stage = 'validate simulated Google linking observations';
  result.linking = readProbe(out, 'linking', z.array(link).length(4));
  result.stage = 'validate session observations';
  result.sessions = readProbe(out, 'sessions', sessions);
  result.status = 'passed';
  result.stage = 'complete';
}

async function prepare(cwd, signal, result) {
  const missing = prerequisites(cwd);
  if (missing) {
    result.stage = missing;
    return;
  }
  result.stage = 'pnpm install --frozen-lockfile';
  const store = execFileSync('pnpm', ['store', 'path'], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: cwd },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  await runtimeCommand(cwd, signal, 'pnpm', [
    'install',
    '--frozen-lockfile',
    '--ignore-scripts',
    '--package-import-method=copy',
    '--store-dir',
    dirname(store),
  ]);
  result.stage = 'nested auth runtime missing better-auth';
  accessSync(join(cwd, 'src/server/auth-runtime/node_modules/better-auth/package.json'));
  result.frozenWorkspaceInstalled = true;
  result.stage = 'Playwright CLI missing or unusable';
  accessSync(environment(cwd).PWCLI, constants.X_OK);
  await runtimeCommand(cwd, signal, environment(cwd).PWCLI, ['--version']);
  result.stage = 'Chrome unavailable to Playwright';
  await runtimeCommand(cwd, signal, process.execPath, [
    '-e',
    `require('module').createRequire(require.resolve('@playwright/cli/package.json'))('playwright').chromium.launch({channel:'chrome'}).then(browser=>browser.close())`,
  ]);
  result.chromeAvailable = true;
  await runFixture(cwd, signal, result);
}

function matchesRevision(cwd, { commit, tree }) {
  return (
    git(cwd, 'rev-parse', 'HEAD') === commit &&
    git(cwd, 'rev-parse', 'HEAD^{tree}') === tree &&
    !git(cwd, 'status', '--porcelain')
  );
}

export async function authRuntimeEvidence({ snapshot, issue, attempt, signal }) {
  const result = {
    issueId: issue.id,
    attemptId: attempt.id,
    commit: snapshot.base,
    status: 'unverified',
    stage: 'verify inspected revision',
    google: 'simulated, live Google unverified',
  };
  let runtime;
  try {
    signal.throwIfAborted();
    result.tree = git(snapshot.checkout, 'rev-parse', 'HEAD^{tree}');
    result.stage = 'revision outside the running Factory history';
    git(import.meta.dirname, 'merge-base', '--is-ancestor', result.commit, 'HEAD');
    result.stage = 'create matching disposable checkout';
    runtime = investigationSnapshot(snapshot.checkout, result.commit);
    const cwd = runtime.checkout;
    if (!matchesRevision(cwd, result)) return result;
    result.cleanCheckout = true;
    await prepare(cwd, signal, result);
  } catch (error) {
    signal.throwIfAborted();
    if (Number.isInteger(error.exit)) result.exit = error.exit;
  } finally {
    removeInvestigationSnapshot(runtime);
  }
  return result;
}
