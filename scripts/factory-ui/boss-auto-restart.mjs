import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { redactValue } from './activity.mjs';
import { recordAutoRestartAnnouncement } from './boss-chat.mjs';
import { cleanEnvironment, git, readJson, requireThat, writeJson } from './common.mjs';
import { applyFactoryUpdate, containsFactoryRevision, fetchFactoryUpdate } from './factory-source-update.mjs';
import { readAutoRestartSetting, readUpdateSetting } from './project-settings.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';

const exec = promisify(execFile);

function checkoutHead({ checkout }) {
  return git(checkout, 'rev-parse', 'HEAD');
}

function pulledRevision(identity, request) {
  const { checkout } = identity;
  if (git(checkout, 'branch', '--show-current') !== request.branch) return;
  const head = checkoutHead(identity);
  if (containsFactoryRevision(checkout, request.revision, head)) return head;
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

function restoreRequest(request, revision) {
  if (request.source) return request;
  const completed = [request.phase === 'restarting', request.revision === revision].every(Boolean);
  return { ...request, source: 'issue', trigger: request.id, phase: completed ? 'completed' : 'pending' };
}

function recoverDelivery(directory, { id, revision, source, trigger }) {
  const issues = source === 'issue' ? [{ id: trigger }] : [];
  const { revision: savedRevision, pr, bossContributions } = readRestartResult(directory, id);
  if (savedRevision !== revision) return { issues };
  const contributions = Array.isArray(bossContributions) ? bossContributions : [];
  return { pr, issues: [...issues, ...contributions.map(({ id, title }) => ({ id, title }))] };
}

function readRestartResult(directory, id) {
  if (!/^[\w-]+$/.test(id)) return {};
  try {
    return readJson(join(directory, 'flow-evidence', id, 'result.json')) ?? {};
  } catch {
    return {};
  }
}

export function createBossAutoRestart(service, speak = speakOnHost) {
  const path = join(service.store.directory, 'boss-auto-restart.json');
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  const identity = service.runtimeIdentity;
  let queue = saved.map((request) => restoreRequest(request, identity.revision));
  const recoveredDeliveries = new Map();
  let preparing = false;
  let restoring = false;
  let checking = false;
  let nextCheck = 0;
  let updateError = null;
  let resumePlaybacks;
  const enabled = () => readAutoRestartSetting(service.root);
  const updateEnabled = () => !service.hosted && readUpdateSetting(service.root);
  const active = () =>
    queue.find(
      ({ phase, previousPid }) => ['draining', 'restarting'].includes(phase) || (phase === 'blocked' && previousPid)
    );
  const pending = () => queue.find(({ phase }) => ['pending', 'blocked'].includes(phase));

  function save(next) {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, next);
    queue = next;
    service.flowChanges?.notify('actions');
  }

  function update(request, changes) {
    const next = { ...request, ...changes };
    save(queue.map((entry) => (entry.id === request.id ? next : entry)));
    return next;
  }

  function enqueue(merge) {
    if (!enabled() || queue.some(({ id }) => id === merge.id)) return;
    requireThat(/^[a-f0-9]{40}$/.test(merge.revision), 'A restart needs the confirmed target merge revision.');
    save([...queue, { ...merge, phase: 'pending' }]);
  }

  function drainState() {
    return {
      phase: 'draining',
      previousPid: process.pid,
      replacementRevision: checkoutHead(identity),
      reason: null,
      playbacks: service.flows?.restartPlaybacks?.() ?? [],
    };
  }

  function admit(request) {
    service.ownServer();
    return update(request, drainState());
  }

  function requestUser() {
    const current = active() ?? {};
    if (current.phase === 'restarting') return;
    if (current.source === 'user') return retryUser(current);
    const request = {
      id: randomUUID(),
      source: 'user',
      branch: identity.branch,
      pull: updateEnabled(),
      ...drainState(),
    };
    save([...queue.map((entry) => yieldToManualRestart(entry, current)), request]);
  }

  function setUpdateError(reason) {
    if (updateError === reason) return;
    updateError = reason;
    service.flowChanges?.notify('actions');
  }

  function canCheck(canAdmit) {
    return !restoring && !active() && updateEnabled() && canAdmit();
  }

  async function checkForUpdate(canAdmit) {
    if ([checking, Date.now() < nextCheck, !canCheck(canAdmit)].some(Boolean)) return;
    checking = true;
    nextCheck = Date.now() + 15_000;
    try {
      service.ownServer();
      const candidate = await fetchFactoryUpdate(identity);
      setUpdateError(null);
      if ([!candidate, !canCheck(canAdmit), updateCancelled(candidate)].some(Boolean)) return;
      save([...queue, { id: randomUUID(), source: 'update', candidate, ...drainState() }]);
    } catch (error) {
      setUpdateError('Update could not check the installed branch. ' + failureReason(error));
    } finally {
      checking = false;
    }
  }

  function updateCancelled(candidate) {
    return (
      candidate &&
      queue.some((entry) => entry.candidate?.revision === candidate.revision && entry.phase === 'cancelled')
    );
  }

  function retryUser(request) {
    if (request.phase === 'blocked') return admit(request);
  }

  function yieldToManualRestart(entry, current) {
    if (entry !== current) return entry;
    return { ...entry, phase: 'pending', previousPid: null, reason: null };
  }

  function poll() {
    if ([active(), restoring, service.deploymentDraining, !enabled()].some(Boolean)) return;
    const request = queue.find((entry) => entry.phase === 'pending' && pulledRevision(identity, entry));
    if (request) admit(request);
  }

  function retry() {
    const request = active() ?? pending();
    requireThat(request?.phase === 'blocked', 'There is no blocked restart to retry.');
    if (request.previousPid === process.pid) return admit(request);
    requireThat(!request.previousPid, 'Restore the expected checkout and restart Factory from that revision.');
    return update(request, { phase: 'pending', reason: null });
  }

  function cancel() {
    const request = active();
    if (!request) return;
    update(request, { phase: 'cancelled' });
    return request.playbacks;
  }

  async function announce(request, phase, message) {
    if (['user', 'update'].includes(request.source)) return;
    try {
      const { coordination } = await ensureProjectStores(service, { display: true });
      await recordAutoRestartAnnouncement(coordination, request.id, phase, message);
      await speak(message);
    } catch (error) {
      console.warn('Boss restart announcement: ' + failureReason(error));
    }
  }

  function revisionForRestart(request) {
    if (['user', 'update'].includes(request.source)) return checkoutHead(identity);
    const revision = pulledRevision(identity, request);
    requireThat(revision, 'Pull the confirmed merge into the Factory checkout before retrying.');
    requireThat(
      !git(identity.checkout, 'status', '--porcelain', '--untracked-files=all'),
      'Preserve local changes in the Factory checkout before retrying.'
    );
    return revision;
  }

  async function prepareDependencies(request, revision) {
    if (request.source === 'user' && !request.pull) return;
    const { checkout } = identity;
    if (!git(checkout, 'diff', '--name-only', identity.revision, revision, '--', 'pnpm-lock.yaml')) return;
    await exec('pnpm', ['install', '--frozen-lockfile'], {
      cwd: checkout,
      env: { ...cleanEnvironment(), CI: 'true' },
      timeout: 180_000,
    });
  }

  async function prepareRevision(request, readyToRestart) {
    const candidate = request.pull ? await fetchFactoryUpdate(identity) : request.candidate;
    if (![isActive(request), readyToRestart()].every(Boolean)) return;
    const revision = candidate ? applyFactoryUpdate(identity.checkout, candidate) : revisionForRestart(request);
    await prepareDependencies(request, revision);
    return revision;
  }

  async function handoff(request, restart, readyToRestart) {
    const revision = await prepareRevision(request, readyToRestart);
    if (![revision, isActive(request), readyToRestart()].every(Boolean)) return;
    await announce(request, 'shutdown', 'The Boss here. Factory is restarting now.');
    if (![isActive(request), readyToRestart()].every(Boolean)) return;
    requireThat(revisionForRestart(request) === revision, 'The Factory checkout moved during restart preparation.');
    update(request, {
      phase: 'restarting',
      replacementRevision: revision,
      playbacks: currentPlaybacks(request),
    });
    await restart();
  }

  function currentPlaybacks(request) {
    return service.flows?.restartPlaybacks?.() ?? request.playbacks;
  }

  function isActive(request) {
    return active()?.id === request.id;
  }

  async function fail(request, error) {
    if (!isActive(request)) return;
    const reason = failureReason(error);
    if (request.source !== 'update') {
      update(request, { phase: 'blocked', reason });
      return;
    }
    update(request, { phase: 'failed', reason });
    setUpdateError('Factory could not finish updating. ' + reason);
    await resumePlaybacks(currentPlaybacks(request));
    service.wakeBossRunQueue?.();
  }

  function canHandoff(request) {
    if (request?.phase !== 'draining') return false;
    return request.previousPid === process.pid;
  }

  async function start(restart, readyToRestart) {
    const request = active();
    if ([checking, preparing, !canHandoff(request)].some(Boolean)) return;
    preparing = true;
    try {
      await handoff(request, restart, readyToRestart);
    } catch (error) {
      await fail(request, error);
    } finally {
      preparing = false;
    }
  }

  function replacementMatches(request) {
    const head = ['user', 'update'].includes(request.source)
      ? checkoutHead(identity)
      : pulledRevision(identity, request);
    const { replacementRevision } = request;
    return [
      replacementRevision === identity.revision,
      replacementRevision === head,
      request.previousPid !== process.pid,
    ].every(Boolean);
  }

  function verifyReplacement() {
    const request = active();
    if (!request || request.previousPid === process.pid) return;
    try {
      requireThat(replacementMatches(request), 'The replacement is not running the expected Factory revision.');
    } catch (error) {
      update(request, { phase: 'blocked', reason: failureReason(error) });
      return;
    }
    completeReplacement(request);
    void announce(request, 'healthy', 'The Boss here. Factory is back online and healthy.');
    return true;
  }

  function completeReplacement(request) {
    const completedAt = new Date().toISOString();
    save(
      queue.map((entry) => {
        if (entry === request) return { ...entry, phase: 'completed', completedAt };
        if (entry.phase !== 'pending' || pulledRevision(identity, entry) !== identity.revision) return entry;
        return { ...entry, phase: 'completed', replacementRevision: identity.revision, completedAt, playbacks: [] };
      })
    );
  }

  function savedPlaybacks({ phase, playbacks }) {
    return phase === 'completed' && playbacks?.length;
  }

  async function restoreRequestPlaybacks(request, paused) {
    const deferred = paused ? request.playbacks.filter(([, state]) => state.mode === 'playing') : [];
    const ready = request.playbacks.filter((playback) => !deferred.includes(playback));
    if (!ready.length) return;
    await resumePlaybacks(ready);
    const saved = update(request, { playbacks: deferred });
    if (![deferred.length, service.serverControl.phase() === 'idle'].every(Boolean)) return;
    await resumePlaybacks(deferred);
    update(saved, { playbacks: [] });
  }

  async function resume() {
    if ([restoring, !resumePlaybacks, active()].some(Boolean)) return;
    restoring = true;
    try {
      for (const request of queue.filter(savedPlaybacks)) {
        await restoreRequestPlaybacks(request, service.serverControl.phase() !== 'idle');
      }
    } finally {
      restoring = false;
    }
  }

  async function ready(restorePlaybacks) {
    resumePlaybacks = restorePlaybacks;
    const replaced = verifyReplacement();
    try {
      await resume();
    } finally {
      if (replaced) service.wakeBossRunQueue?.();
    }
  }

  function status() {
    const request = active() ?? pending();
    if (!request || ['user', 'update'].includes(request.source)) return null;
    const { branch, phase, reason } = request;
    const deliveries = queue
      .filter(({ source, phase }) => ['issue', 'batch'].includes(source) && !['completed', 'cancelled'].includes(phase))
      .map(restartDelivery);
    return { branch, phase, reason, deliveries };
  }

  function restartDelivery(request) {
    const { id, repository, branch, delivery, trigger } = request;
    if (!delivery && !recoveredDeliveries.has(id))
      recoveredDeliveries.set(id, recoverDelivery(service.store.directory, request));
    return { ...(delivery ?? recoveredDeliveries.get(id)), repository, branch, trigger };
  }

  return {
    enqueue,
    poll,
    requestUser,
    active,
    ready,
    resume,
    retry,
    start,
    status,
    cancel,
    checkForUpdate,
    updateProblem: () => (updateError && updateEnabled() ? updateError : null),
  };
}
