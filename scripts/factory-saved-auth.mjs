import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, globSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function savedGit(checkout, revision) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('Usage: factory verify-auth CHECKOUT FULL_COMMIT');
  const source = realpathSync(checkout);
  const git = (...args) =>
    execFileSync('git', ['--no-optional-locks', '-C', source, ...args], { encoding: 'utf8' }).trim();
  if (git('rev-parse', 'HEAD') !== revision || git('status', '--porcelain'))
    throw Error('Expected a clean saved checkout at ' + revision);
  return { git, source };
}

export function verifySavedAuth(checkout, revision) {
  const { git, source } = savedGit(checkout, revision);
  const parent = realpathSync(tmpdir());
  if (parent === source || parent.startsWith(source + sep)) throw Error('Set TMPDIR outside the saved checkout.');
  const cwd = mkdtempSync(join(parent, 'factory-auth-'));
  try {
    const archive = join(cwd, 'source.tar');
    git('archive', '--output=' + archive, revision);
    execFileSync('tar', ['-xf', archive], { cwd });
    return runFixture(cwd, revision);
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

function fixtureEnvironment(cwd) {
  const { PATH, HOME } = process.env;
  const env = { PATH, HOME, TMPDIR: cwd, CI: 'true', TZ: 'UTC', PSQLRC: '/dev/null' };
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (cache)
    env.PLAYWRIGHT_BROWSERS_PATH = cache === '0' ? cache : resolve(process.env.INIT_CWD || process.cwd(), cache);
  return env;
}

function runFixture(cwd, revision) {
  const env = fixtureEnvironment(cwd);
  const run = (command, ...args) => execFileSync(command, args, { cwd, env, stdio: ['ignore', 2, 2] });
  run('pnpm', 'install', '--frozen-lockfile');
  const require = createRequire(join(cwd, 'package.json'));
  const playwright = createRequire(require.resolve('@playwright/cli/package.json'));
  const manifest = playwright.resolve('playwright/package.json');
  if (!existsSync(playwright('playwright').chromium.executablePath())) {
    env.PLAYWRIGHT_BROWSERS_PATH = join(cwd, 'browsers');
    run(process.execPath, join(dirname(manifest), 'cli.js'), 'install', 'chromium', '--no-shell');
  }
  for (const file of ['auth-fixture.py', 'saved-auth-browser.mjs']) {
    copyFileSync(new URL(file, import.meta.url), join(cwd, 'scripts', file));
  }
  run('python3', 'scripts/auth-fixture.py', '--saved-auth');
  const [result] = globSync('.issues/evidence/timey-auth-foundation-*/saved-auth.json', { cwd });
  const versions = Object.fromEntries(
    ['better-auth', '@better-auth/drizzle-adapter'].map((name) => [
      name,
      readJson(join(cwd, 'src/server/auth-runtime/node_modules', name, 'package.json')).version,
    ])
  );
  return { revision, versions, playwright: readJson(manifest).version, integration: readJson(join(cwd, result)) };
}
