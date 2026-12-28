import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { mkdirSync, realpathSync } from 'node:fs';
import { git, requireThat } from './common.mjs';
import { checkout, publicRemote } from './import-audit.mjs';
import { owningProjectRoot } from './project-env.mjs';

const entry = join(import.meta.dirname, '..', 'factory-ui.mjs');
const installation = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));

export function primary(root) {
  const path = realpathSync(root);
  requireThat(
    realpathSync(git(path, 'rev-parse', '--show-toplevel')) === path && owningProjectRoot(path) === path,
    'Choose the primary Git checkout.'
  );
  return path;
}

export function switchBranch(root, branch) {
  const current = checkout(root);
  requireThat(!current.dirty, 'Save or commit uncommitted work before switching branches.');
  requireThat(current.branches.includes(branch), 'Select an existing local branch.');
  git(root, 'switch', '--no-guess', '--no-overwrite-ignore', '--', branch);
}

export function changeRemote(root, name, remote) {
  requireThat(
    /^[a-zA-Z0-9][\w.-]*$/.test(name) && publicRemote(remote),
    'Use an HTTPS or SSH repository URL without embedded credentials.'
  );
  const exists = git(root, 'remote').split('\n').includes(name);
  git(root, 'remote', exists ? 'set-url' : 'add', name, remote);
}

export async function clone(remote, root) {
  requireThat(publicRemote(remote), 'Use HTTPS or SSH without embedded credentials.');
  const child = spawn('git', ['clone', '--', remote, root], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: 'ignore',
  });
  const [code] = await once(child, 'exit');
  requireThat(code === 0, 'Clone failed. Check the repository, access and destination.');
}

export async function startWorkspace({ root, home, settings }, origin, workers) {
  const env = workspaceEnvironment(root, home, settings, origin);
  const child = spawn(process.execPath, [entry, '--project', root, '--port', '0'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const worker = { child };
  workers.set(root, worker);
  child.once('exit', () => workers.delete(root));
  let diagnostic = '';
  child.stderr.on('data', (data) => {
    diagnostic = (diagnostic + data).slice(-1000);
  });
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 30000);
  try {
    for await (const line of lines) {
      const match = /^Factory UI: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(line);
      if (match) {
        worker.url = match[1];
        return;
      }
    }
    throw Error('Factory startup failed. ' + diagnostic);
  } finally {
    clearTimeout(timer);
    child.stdout.resume();
  }
}

function sameRepository(root) {
  try {
    const common = (dir) => realpathSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    return common(root) === common(installation);
  } catch {
    return false;
  }
}

function workspaceEnvironment(root, home, settings, origin) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, FACTORY_PARENT_ORIGIN: origin };
  if (root !== installation && !sameRepository(root)) {
    mkdirSync(join(home, 'codex'), { recursive: true, mode: 0o700 });
    Object.assign(env, {
      FACTORY_IMPORT_ROOT: root,
      FACTORY_IMPORT_HOME: home,
      CODEX_HOME: join(home, 'codex'),
      FACTORY_IMPORT_TARGET: settings.target || '',
    });
  }
  return env;
}
