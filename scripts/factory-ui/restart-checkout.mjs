import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cleanEnvironment, git, requireThat } from './common.mjs';

export function installation(runtime) {
  const checkout = process.env.FACTORY_RESTART_INSTALLATION;
  if (!checkout || checkout === runtime.checkout) return runtime;
  const common = (path) => git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (common(checkout) !== common(runtime.checkout)) return runtime;
  return { ...runtime, checkout, branch: git(checkout, 'branch', '--show-current') };
}

function clean(checkout, revision) {
  return (
    git(checkout, 'rev-parse', 'HEAD') === revision && !git(checkout, 'status', '--porcelain', '--untracked-files=all')
  );
}

async function snapshot(identity, runtime, revision, install) {
  const directory = join(identity.checkout, '.issues', 'factory-restarts');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, revision);
  if (!existsSync(path)) git(identity.checkout, 'worktree', 'add', '--detach', path, revision);
  requireThat(clean(path, revision), 'Preserve edits in the Factory restart snapshot before retrying. ' + path);
  if (install) {
    await promisify(execFile)('pnpm', ['install', '--frozen-lockfile'], {
      cwd: path,
      env: { ...cleanEnvironment(), CI: 'true' },
      timeout: 180000,
    });
  } else if (!existsSync(join(path, 'node_modules'))) {
    symlinkSync(join(runtime.checkout, 'node_modules'), join(path, 'node_modules'), 'dir');
  }
  requireThat(clean(path, revision), 'Factory snapshot changed during dependency setup.');
  return path;
}

export async function restartCheckouts(identity, runtime, revision) {
  const fallback = await snapshot(identity, runtime, runtime.revision, false);
  const install = Boolean(
    git(identity.checkout, 'diff', '--name-only', runtime.revision, revision, '--', 'pnpm-lock.yaml')
  );
  const target =
    !install && clean(identity.checkout, revision)
      ? identity.checkout
      : await snapshot(identity, runtime, revision, install);
  return { target, fallback, installed: identity.checkout, previousRevision: runtime.revision };
}
