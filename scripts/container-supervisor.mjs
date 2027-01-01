import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { factoryEnvironment, lockCommand, webEnvironment } from './factory-workspace.mjs';

export function supervise({
  web,
  factory,
  spawnProcess = spawn,
  graceMs = 10_000,
  startupMs = 60_000,
  stdout = process.stdout,
  stderr = process.stderr,
  signals = process,
}) {
  const children = [];
  let stopping = false;
  let failure = 0;
  let remaining = 0;
  let finished;
  const done = new Promise((resolveDone) => {
    finished = resolveDone;
  });

  function launch(spec, startup) {
    remaining += 1;
    const isFactory = spec === factory;
    const child = spawnProcess(spec.command, spec.args, {
      env: startup ? { ...spec.env, FACTORY_RESTART_REVISION: startup.revision } : spec.env,
      uid: spec.uid,
      gid: spec.gid,
      stdio: isFactory ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    children[isFactory ? 1 : 0] = child;
    const handoff = isFactory && factoryHandoff(child, startup, { startupMs, stdout, stderr });
    tag(spec.name, child.stdout, stdout);
    tag(spec.name, child.stderr, stderr);
    child.on('exit', (code) => {
      remaining -= 1;
      if (!stopping) {
        const replacement = handoff && handoff(code);
        if (replacement) return launch(factory, replacement);
        failure = code || 1;
        stderr.write(`[supervisor] ${spec.name} exited (${code ?? 'signal'})\n`);
        stop();
      }
      if (remaining === 0) finished(failure);
    });
  }

  function stop() {
    if (stopping) return done;
    stopping = true;
    if (remaining === 0) {
      finished(failure);
      return done;
    }
    for (const child of children) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    }
    const timer = setTimeout(() => {
      for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }, graceMs);
    timer.unref?.();
    return done;
  }

  launch(web);
  if (factory) launch(factory);
  const onSignal = () => {
    void stop();
  };
  signals.on?.('SIGTERM', onSignal);
  signals.on?.('SIGINT', onSignal);
  return { stop, done, children };
}

function factoryHandoff(child, startup, { startupMs, stdout, stderr }) {
  let requested;
  const deadline =
    startup &&
    setTimeout(() => {
      stderr.write(`[supervisor] Factory replacement ${child.pid} timed out\n`);
      child.kill('SIGKILL');
    }, startupMs);
  deadline?.unref();
  child.once('exit', () => clearTimeout(deadline));
  child.on('message', (message) => {
    const revision = message?.revision;
    if (typeof revision !== 'string' || !revision) return;
    if (startup) {
      if (message.type !== 'factory-ready' || revision !== startup.revision) return;
      clearTimeout(deadline);
      stdout.write(`[supervisor] Factory replacement ${child.pid} ready at ${revision}\n`);
      startup = null;
    } else if (message.type === 'factory-restart') {
      requested = revision;
    }
  });
  return (code) => {
    if (startup) {
      stderr.write(`[supervisor] Factory replacement ${child.pid} failed before readiness (${code ?? 'signal'})\n`);
      return startup.retry && { revision: startup.revision, retry: false };
    }
    if (code === 0 && requested) return { revision: requested, retry: true };
  };
}

function tag(name, stream, target) {
  if (!stream) return;
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) target.write(`[${name}] ${line}\n`);
  });
}

export function supervisorProcesses(env = process.env, platform = process.platform) {
  const drop = env.FACTORY_DROP_PRIVILEGES === '1';
  const identity = drop ? { uid: Number(env.FACTORY_WEB_UID || 1000), gid: Number(env.FACTORY_WEB_GID || 1000) } : {};
  const web = fixtureProcess(env, 'WEB') || {
    name: 'web',
    command: process.execPath,
    args: [env.FACTORY_WEB_ENTRY || '.output/server/index.mjs'],
    env: webEnvironment(env),
    ...identity,
  };
  if (env.FACTORY_ENABLED !== '1') return { web, factory: null };
  const factoryIdentity = drop
    ? { uid: Number(env.FACTORY_FACTORY_UID || 2000), gid: Number(env.FACTORY_FACTORY_GID || 2000) }
    : {};
  const lock = env.FACTORY_LOCK_PATH || '/var/factory/workspace/.factory-runner.lock';
  const project = env.FACTORY_WORKSPACE || '/var/factory/workspace/project';
  const port = env.FACTORY_PORT || '4317';
  const inner = fixtureProcess(env, 'FACTORY') || {
    command: process.execPath,
    args: ['scripts/factory-ui.mjs', '--project', project, '--port', port],
  };
  const locked = lockCommand(platform);
  return {
    web,
    factory: {
      name: 'factory',
      command: locked.command,
      args: locked.prefix(lock, inner.command, inner.args),
      env: factoryEnvironment(env),
      ...factoryIdentity,
    },
  };
}

function fixtureProcess(env, name) {
  if (env.FACTORY_SUPERVISOR_FIXTURE !== '1' || !env[`FACTORY_${name}_COMMAND`]) return null;
  return {
    name: name.toLowerCase(),
    command: env[`FACTORY_${name}_COMMAND`],
    args: JSON.parse(env[`FACTORY_${name}_ARGS`] || '[]'),
    env: name === 'WEB' ? webEnvironment(env) : factoryEnvironment(env),
  };
}

function main() {
  const { web, factory } = supervisorProcesses();
  const running = supervise({ web, factory });
  running.done.then((code) => process.exit(code));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
