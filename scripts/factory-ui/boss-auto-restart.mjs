import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { redactValue } from './activity.mjs';
import { recordAutoRestartAnnouncement } from './boss-chat.mjs';
import { cleanEnvironment, git, requireThat, writeJson } from './common.mjs';
import { assertFlowRemote } from './flow-delivery.mjs';
import { readAutoRestartSetting } from './project-settings.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';
import { factoryEntry } from './ui-source.mjs';

const exec = promisify(execFile);

function requireClean(checkout, branch) {
  requireThat(
    !git(checkout, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'),
    'The Factory checkout has local changes. Preserve them before retrying.'
  );
  for (const operation of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'BISECT_START',
  ]) {
    const path = git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', operation);
    requireThat(
      !existsSync(path),
      'An unfinished Git operation needs attention in the Factory checkout (' + operation + ').'
    );
  }
  requireThat(
    git(checkout, 'branch', '--show-current') === branch,
    'The Factory checkout must be on the merged target branch (' + branch + ').'
  );
}

function includesCommit(checkout, tip, revision) {
  try {
    git(checkout, 'merge-base', '--is-ancestor', revision, tip);
    return true;
  } catch (error) {
    if (error.status !== 1) throw error;
    return false;
  }
}

function runningRevisionIncludes(runtime = {}, request) {
  if (![runtime.branch === request.branch, /^[a-f0-9]{40}$/.test(request.revision)].every(Boolean)) return false;
  try {
    return includesCommit(runtime.checkout, runtime.revision, request.revision);
  } catch {
    return false;
  }
}

async function updateCheckout({ checkout, revision: runningRevision }, { repository, remote, branch, revision }) {
  requireClean(checkout, branch);
  assertFlowRemote({ checkout }, remote, repository, 'fetch');
  git(checkout, 'check-ref-format', 'refs/heads/' + branch);
  await exec('git', ['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, 'refs/heads/' + branch], {
    cwd: checkout,
    env: { ...cleanEnvironment(), GIT_TERMINAL_PROMPT: '0' },
    timeout: 60_000,
  });
  const fetched = git(checkout, 'rev-parse', 'FETCH_HEAD');
  requireThat(
    /^[a-f0-9]{40}$/.test(revision) && includesCommit(checkout, fetched, revision),
    'The merged Boss revision is missing from the fetched target branch.'
  );
  requireClean(checkout, branch);
  const head = git(checkout, 'rev-parse', 'HEAD');
  requireThat(
    includesCommit(checkout, revision, head),
    'The Factory checkout is ahead of or has diverged from the Boss merge. Reconcile its history before retrying.'
  );
  if (head !== revision) git(checkout, 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', revision);
  requireThat(existsSync(factoryEntry()), 'The updated checkout is missing the Factory launcher.');
  if (git(checkout, 'diff', '--name-only', runningRevision, revision, '--', 'pnpm-lock.yaml')) {
    await exec('pnpm', ['install', '--frozen-lockfile'], {
      cwd: checkout,
      env: { ...cleanEnvironment(), CI: 'true' },
      timeout: 180_000,
    });
  }
  requireUpdatedCheckout(checkout, branch, revision);
}

function requireUpdatedCheckout(checkout, branch, revision) {
  requireClean(checkout, branch);
  requireThat(git(checkout, 'rev-parse', 'HEAD') === revision, 'The Factory checkout moved during the update.');
}

async function speakOnHost(message) {
  const command = process.platform === 'darwin' ? '/usr/bin/say' : 'espeak';
  try {
    await exec(command, [message], { timeout: 20_000 });
  } catch (error) {
    throw Error('The Boss could not speak on the Factory host (' + (error.code ?? 'speech failed') + ').');
  }
}

function failureReason(error) {
  // Git can print the shell command or a remote URL in its error message.
  const reason = error.stderr ? String(error.stderr).trim().replace(/\s+/g, ' ') : error.message;
  return redactValue(reason.replace(/https?:\/\/[^\s]+/g, '[remote]')).slice(0, 1000);
}

export function createBossAutoRestart(service, generation, speak = speakOnHost) {
  const path = join(service.store.directory, 'boss-auto-restart.json');
  let queue = service.reviewMode !== 'preview' && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  const save = (next) => {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, next);
    queue = next;
    service.flowChanges?.notify('actions');
  };
  const set = (request, changes) => save([{ ...request, ...changes }, ...queue.slice(1)]);
  const enabled = () => readAutoRestartSetting(service.root);
  const status = () => {
    const [request] = queue;
    if (!request) return null;
    const { branch, phase, reason } = request;
    return { branch, phase, reason };
  };

  function enqueue(merge) {
    if (!enabled()) return;
    if (queue.some(({ id }) => id === merge.id)) return;
    save([...queue, { ...merge, phase: 'pending' }]);
  }

  function retry() {
    const [request] = queue;
    requireThat(request?.phase === 'blocked' && enabled(), 'There is no blocked Boss restart to retry.');
    service.ownServer();
    set(request, { phase: 'pending', reason: null });
  }

  async function announce(request, phase, message) {
    const { coordination } = await ensureProjectStores(service, { display: true });
    await recordAutoRestartAnnouncement(coordination, request.id, phase, message);
    await speak(message);
  }

  async function start(restart) {
    const [request] = queue;
    try {
      service.ownServer();
      set(request, { phase: 'updating' });
      await updateCheckout(service.runtimeIdentity, request);
      await announce(request, 'shutdown', 'The Boss here. The batch merged. Factory is restarting now.');
      requireUpdatedCheckout(service.runtimeIdentity.checkout, request.branch, request.revision);
      set(request, { phase: 'restarting', generation });
      await restart();
    } catch (error) {
      set(request, { phase: 'blocked', reason: failureReason(error) });
      return false;
    }
    return true;
  }

  function resumeInterrupted(request = {}) {
    if (request.phase === 'updating') {
      set(request, {
        phase: 'blocked',
        reason: 'Factory stopped during the checkout update. Inspect it before retrying.',
      });
    }
    if (request.phase === 'restarting') return finish(request);
  }

  async function ready() {
    const [request = {}] = queue;
    const runtime = service.runtimeIdentity;
    if ([request.phase === 'restarting', runtime?.revision === request.revision].every(Boolean)) return finish(request);
    const outstanding = queue.filter((entry) => !runningRevisionIncludes(runtime, entry));
    if (outstanding.length !== queue.length) save(outstanding);
    return resumeInterrupted(queue[0]);
  }

  async function finish(request) {
    if (request.generation === generation) return;
    if (service.runtimeIdentity.revision !== request.revision) {
      set(request, { phase: 'blocked', reason: 'The replacement Factory did not start at the merged Boss revision.' });
      return;
    }
    try {
      await announce(request, 'healthy', 'The Boss here. Factory is back online and healthy.');
    } finally {
      save(queue.slice(1));
    }
  }

  function pending() {
    if (!queue.length || ['updating', 'restarting'].includes(queue[0].phase)) return false;
    if (!enabled()) {
      save([]);
      return false;
    }
    return queue[0].phase === 'pending';
  }

  return { enqueue, pending, ready, retry, start, status };
}
