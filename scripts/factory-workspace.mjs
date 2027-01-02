import { isFactoryCredentialName } from './factory-ui/project-env.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const webOnlyEnvironment = [
  'AUTH_DATABASE_URL',
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
];

const pythonLock = [
  'import fcntl, os, sys',
  'path, command = sys.argv[1], sys.argv[2]',
  'fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)',
  'try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except BlockingIOError:',
  '    print("Factory runner lock held. Stop the other task before retrying.", file=sys.stderr)',
  '    sys.exit(2)',
  'os.set_inheritable(fd, True)',
  'os.environ["FACTORY_RUNNER_FD"] = str(fd)',
  'os.execvp(command, [command, *sys.argv[3:]])',
].join('\n');

export function webEnvironment(env) {
  const next = { ...env };
  for (const key of Object.keys(next))
    if (isFactoryCredentialName(key) || key === 'GH_TOKEN' || key === 'GITHUB_TOKEN') delete next[key];
  delete next.CODEX_HOME;
  return next;
}

export function factoryEnvironment(env) {
  const next = { ...env };
  for (const key of webOnlyEnvironment) delete next[key];
  next.CODEX_HOME = env.CODEX_HOME || '/var/factory/workspace/codex-home';
  next.FACTORY_BIND_HOST = env.FACTORY_BIND_HOST || '0.0.0.0';
  if (next.FACTORY_OPENAI_API_KEY === 'replace-me') delete next.FACTORY_OPENAI_API_KEY;
  next.FACTORY_HOSTED = '1';
  next.FACTORY_LOCK_PATH = env.FACTORY_LOCK_PATH || '/var/factory/workspace/.factory-runner.lock';
  next.FACTORY_WORKSPACE = env.FACTORY_WORKSPACE || '/var/factory/workspace/project';
  next.HOME = env.FACTORY_HOME || '/home/factory';
  return next;
}

const linuxLock = [
  'exec 9>>"$1" || exit 2',
  'flock -n 9 || { echo "Cannot acquire Factory runner lock. Check for another task before retrying." >&2; exit 2; }',
  'export FACTORY_RUNNER_FD=9',
  'shift',
  'exec "$@"',
].join('\n');

export function requireRunnerLock(root) {
  try {
    const fd = Number(process.env.FACTORY_RUNNER_FD);
    if (!Number.isSafeInteger(fd) || fd < 3) throw Error('Missing inherited descriptor.');
    if (realpathSync(root) !== realpathSync(process.env.FACTORY_WORKSPACE)) throw Error('Workspace mismatch.');
    const file = lstatSync(process.env.FACTORY_LOCK_PATH, { bigint: true });
    const held = fstatSync(fd, { bigint: true });
    if (!file.isFile() || held.dev !== file.dev || held.ino !== file.ino) throw Error('Lock file mismatch.');
    const options = { stdio: ['ignore', 'ignore', 'ignore', fd] };
    const result =
      process.platform === 'linux'
        ? spawnSync('flock', ['-n', '3'], options)
        : spawnSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'], options);
    if (result.status !== 0) throw Error('Exclusive lock unavailable.');
  } catch (error) {
    throw Error(
      'Cannot verify Factory runner lock. Check the workspace and restart through the supervisor. ' + error.message
    );
  }
}

export function lockCommand(platform = process.platform) {
  if (platform === 'linux') {
    return {
      command: 'sh',
      prefix: (lockPath, command, args) => ['-c', linuxLock, 'factory-lock', lockPath, command, ...args],
    };
  }
  return {
    command: 'python3',
    prefix: (lockPath, command, args) => ['-c', pythonLock, lockPath, command, ...args],
  };
}

export function noteShutdown(root, env = process.env) {
  const taskArn = env.ECS_TASK_ARN || null;
  const drainedPath = join(root, '.issues/factory-ui/drained.json');
  if (taskArn && existsSync(drainedPath)) {
    try {
      const drained = JSON.parse(readFileSync(drainedPath, 'utf8'));
      if (drained.taskArn === taskArn) return { unclean: false };
    } catch {
      /* A damaged marker still records an unclean stop. */
    }
  }
  writeMarker(join(root, '.issues/factory-ui/unclean-shutdown.json'), { at: new Date().toISOString(), taskArn });
  return { unclean: true };
}

export function clearPreviousDrain(root, taskArn = process.env.ECS_TASK_ARN || null) {
  const drainedPath = join(root, '.issues/factory-ui/drained.json');
  if (!existsSync(drainedPath)) return;
  try {
    const drained = JSON.parse(readFileSync(drainedPath, 'utf8'));
    if (drained.taskArn !== taskArn) rmSync(drainedPath);
  } catch {
    rmSync(drainedPath);
  }
}

export function markDrained(root, taskArn) {
  writeMarker(join(root, '.issues/factory-ui/drained.json'), { taskArn, at: new Date().toISOString() });
}

export function reconcileReplacement(root) {
  const unclean = join(root, '.issues/factory-ui/unclean-shutdown.json');
  if (!existsSync(unclean)) return { checked: false, admit: true };
  const runnerPath = join(root, '.issues/store-runtime/runner.json');
  let runner = null;
  if (existsSync(runnerPath)) {
    try {
      runner = readFileSync(runnerPath, 'utf8');
    } catch {
      return { checked: false, admit: false };
    }
  }
  writeMarker(join(root, '.issues/factory-ui/replacement-reconciliation.json'), {
    checkedAt: new Date().toISOString(),
    runner,
    claimsReleased: false,
  });
  rmSync(unclean);
  return { checked: true, admit: true, runner };
}

export async function applyHostedRunLimit(queue, raw) {
  if (raw === undefined || raw === '') return null;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('FACTORY_RUN_LIMIT must be a positive whole number.');
  const current = await queue.snapshot();
  if (current.value.limit !== null) return current.value.limit;
  await queue.configure(limit);
  return limit;
}

export async function bootstrapWorkspace({
  workspace,
  url,
  revision,
  run = gitQuiet,
  credentials = defaultCredentials,
}) {
  if (!workspace || !url || !/^[a-f0-9]{40}$/.test(revision || ''))
    throw Error('Set the Factory workspace path, clone URL, and full revision.');
  mkdirSync(dirname(workspace), { recursive: true });
  if (!existsSync(join(workspace, '.git'))) {
    const header = await authorizationHeader(url, workspace, credentials);
    run('git', [...headerArgs(header), 'clone', '--', url, workspace]);
  }
  const head = run('git', ['-C', workspace, 'rev-parse', 'HEAD']);
  if (head === revision) return { revision: head, preserved: true, dirty: false };
  const dirty = run('git', ['-C', workspace, 'status', '--porcelain']);
  if (dirty) return { revision: head, preserved: true, dirty: true };
  const header = await authorizationHeader(url, workspace, credentials);
  run('git', [...headerArgs(header), '-C', workspace, 'fetch', 'origin', revision]);
  run('git', ['-C', workspace, 'checkout', '--detach', revision]);
  return { revision, preserved: false, dirty: false };
}

function headerArgs(header) {
  return header ? ['-c', 'http.extraheader=' + header] : [];
}

async function authorizationHeader(url, workspace, credentials) {
  const repository = url.match(/^https:\/\/github\.com\/([^/]+\/[^/#?]+?)(?:\.git)?$/)?.[1];
  if (!repository) return null;
  const session = await credentials(workspace, repository);
  if (!session?.token) return null;
  return 'AUTHORIZATION: basic ' + Buffer.from(`x-access-token:${session.token}`).toString('base64');
}

async function defaultCredentials(workspace, repository) {
  const { githubAppCredentials } = await import('./factory-ui/github-app.mjs');
  const app = githubAppCredentials(workspace, repository);
  return app ? app.session() : null;
}

function gitQuiet(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    throw Error('Factory workspace git command failed.');
  }
}

function writeMarker(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600 });
}
