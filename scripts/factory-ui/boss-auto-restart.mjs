import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { redactValue } from './activity.mjs';
import { recordAutoRestartAnnouncement } from './boss-chat.mjs';
import { cleanEnvironment, git, readJson, requireThat, writeJson } from './common.mjs';
import {
  applyFactoryUpdate,
  containsFactoryRevision,
  fetchFactoryUpdate,
  pullBlockedByLocalChanges,
} from './factory-source-update.mjs';
import { readAutoRestartSetting, readUpdateSetting } from './project-settings.mjs';
import { preparePull } from './factory-pull.mjs';
import { installation, restartCheckouts } from './restart-checkout.mjs';
import { awaitRestartReceipt, publishResolution } from './restart-supervisor.mjs';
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
  const runtime = service.runtimeIdentity;
  const identity = installation(runtime);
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
    const next = { ...queue.find((entry) => entry.id === request.id), ...changes };
    save(queue.map((entry) => (entry.id === request.id ? next : entry)));
    return next;
  }

  function enqueue(merge) {
    if (!enabled() || queue.some(({ id }) => id === merge.id)) return;
    requireThat(/^[a-f0-9]{40}$/.test(merge.revision), 'A restart needs the confirmed target merge revision.');
    save([...queue, { ...merge, phase: 'pending' }]);
  }

  const installedRevision = () => (service.hosted ? runtime.revision : checkoutHead(identity));

  function drainState() {
    return {
      phase: 'draining',
      previousPid: process.pid,
      replacementRevision: installedRevision(),
      reason: null,
      playbacks: service.flows?.restartPlaybacks?.() ?? [],
    };
  }

  function admit(request) {
    service.ownServer();
    return update(request, drainState());
  }

  function deliveryRequested(revision, excluded) {
    return queue.some((entry) => !excluded.includes(entry.phase) && entry.requiredRevisions?.includes(revision));
  }

  function waitingForDelivery(revision) {
    return deliveryRequested(revision, ['completed', 'cancelled']);
  }

  function requireDelivery(revision) {
    if (service.hosted || deliveryRequested(revision, ['completed'])) return;
    requireThat(/^[a-f0-9]{40}$/.test(revision), 'A dependency restart needs a verified delivery commit.');
    const existing = queue.find(
      (entry) =>
        entry.source === 'dependency' && (entry.phase === 'pending' || (entry.phase === 'draining' && !preparing))
    );
    if (existing) return update(existing, { requiredRevisions: [...existing.requiredRevisions, revision] });
    save([
      ...queue,
      {
        id: randomUUID(),
        source: 'dependency',
        branch: identity.branch,
        pull: true,
        requiredRevisions: [revision],
        phase: 'pending',
      },
    ]);
    poll();
  }

  function requestUser(pull = updateEnabled(), fast = false) {
    const current = active() ?? {};
    if (current.phase === 'restarting') return;
    if (current.source === 'user') return retryUser(current);
    const request = {
      id: randomUUID(),
      source: 'user',
      branch: identity.branch,
      pull,
      fast,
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
    if ([active(), restoring, service.deploymentDraining].some(Boolean)) return;
    const dependency = queue.find((entry) => entry.phase === 'pending' && entry.source === 'dependency');
    if (dependency) return admit(dependency);
    if (enabled()) pollMerged();
  }
  function pollMerged() {
    const request = queue.find((entry) => entry.phase === 'pending' && pulledRevision(identity, entry));
    if (request) admit(request);
  }

  function retry(approvedRevision) {
    const request = active() ?? pending();
    requireThat(request?.phase === 'blocked', 'There is no blocked restart to retry.');
    const push = approvedPush(request.push, approvedRevision);
    return retryRequest(request, push);
  }

  function approvedPush(push, approvedRevision) {
    if (push?.approvalRequired && !push.approved) {
      requireThat(approvedRevision === push.revision, 'Review and approve the exact local commits before publishing.');
      push = { ...push, approved: true };
    }
    return push;
  }

  function retryRequest(request, push) {
    if ([request.verifiedPid === process.pid, push?.status === 'failed'].every(Boolean)) {
      const pushing = update(request, {
        phase: 'restarting',
        stage: 'pushing',
        reason: null,
        push: { ...push, status: 'running' },
      });
      void retryPublication(pushing).catch((error) => fail(pushing, error));
      return;
    }
    service.ownServer();
    update(request, { ...drainState(), stage: null, push, playbacks: request.playbacks ?? currentPlaybacks(request) });
  }

  async function retryPublication(request) {
    const push = await publishResolution(identity.checkout, request.push);
    const saved = update(request, { push });
    requireThat(push.status === 'completed', push.reason);
    verifyCleanRuntime(saved);
    completeReplacement(saved);
    await resume();
    service.wakeBossRunQueue?.();
  }

  function cancel() {
    const request = active() ?? pending();
    if (!request) return;
    requireThat(request.phase !== 'restarting', 'Restart has already started.');
    update(request, { phase: 'cancelled', stage: null });
    return mergePlaybacks(request, currentPlaybacks(request) ?? []);
  }

  async function announce(request, phase, message) {
    if (['user', 'update', 'dependency'].includes(request.source)) return;
    try {
      const { coordination } = await ensureProjectStores(service, { display: true });
      await recordAutoRestartAnnouncement(coordination, request.id, phase, message);
      await speak(message);
    } catch (error) {
      console.warn('Boss restart announcement: ' + failureReason(error));
    }
  }

  function revisionForRestart(request) {
    if (['user', 'update'].includes(request.source)) return installedRevision();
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
    const candidate = request.candidate;
    if (![isActive(request), readyToRestart()].every(Boolean)) return;
    const revision = candidate ? applyFactoryUpdate(identity.checkout, candidate) : revisionForRestart(request);
    await prepareDependencies(request, revision);
    return revision;
  }

  async function pullAndRestart(request, restart, readyToRestart) {
    const report = (changes) => {
      requireThat(isActive(request), 'Restart is no longer active.');
      update(request, changes);
    };
    const { revision, push } = await preparePull(identity, request, report);
    const paths = await restartCheckouts(identity, runtime, revision);
    requireThat(!push?.approvalRequired || push.approved, 'Approve publication of the local commits to continue.');
    requireThat(
      readyToRestart() && checkoutHead(identity) === revision,
      'Factory activity or checkout changed. Retry when idle.'
    );
    report({
      ...paths,
      phase: 'restarting',
      stage: 'restarting',
      replacementRevision: revision,
      push: startPush(push),
      receipt: join(service.store.directory, 'restart-' + randomUUID() + '.json'),
      playbacks: mergePlaybacks(request, currentPlaybacks(request)),
    });
    await restart();
  }

  function startPush(push) {
    if (!push || push.status === 'completed') return push;
    return { ...push, status: 'running' };
  }

  function mergePlaybacks(request, current) {
    return [...new Map([...(request.playbacks ?? []), ...current])];
  }

  async function handoff(request, restart, readyToRestart) {
    if (request.pull) return pullAndRestart(request, restart, readyToRestart);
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
      update(request, { phase: 'blocked', stage: null, reason });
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
    const head = ['user', 'update'].includes(request.source) ? installedRevision() : pulledRevision(identity, request);
    const { replacementRevision } = request;
    return [
      replacementRevision === identity.revision,
      replacementRevision === head,
      request.previousPid !== process.pid,
    ].every(Boolean);
  }

  function verifyCleanRuntime(request) {
    requireThat(
      runtime.revision === request.replacementRevision && checkoutHead(runtime) === runtime.revision,
      'The replacement is not running the expected Factory revision.'
    );
    requireThat(
      !git(runtime.checkout, 'status', '--porcelain', '--untracked-files=all'),
      'The running Factory checkout has edits. Retry from a clean revision.'
    );
    for (const revision of request.requiredRevisions ?? []) {
      requireThat(
        containsFactoryRevision(runtime.checkout, revision, runtime.revision),
        'Replacement missing delivery ' + revision + '. Retry after updating upstream.'
      );
    }
  }

  function validateListener({ pid, reason }) {
    if (pid === null && reason) return;
    requireThat(pid === process.pid, 'Unexpected replacement listener. Retry restart.');
  }

  async function confirmPull(request) {
    update(request, { stage: 'verifying' });
    const receipt = await awaitRestartReceipt(request.receipt);
    validateListener(receipt);
    if (!receipt.reason) {
      verifyCleanRuntime(request);
      update(request, { verifiedPid: process.pid });
    }
    const saved = await confirmPublication(request);
    requireThat(!receipt.reason, receipt.reason);
    requireThat(!saved.push || saved.push.status === 'completed', saved.push?.reason);
    return saved;
  }

  async function confirmPublication(request) {
    if (!request.push) return request;
    update(request, { stage: 'pushing' });
    const push = await awaitRestartReceipt(request.receipt + '.push');
    requireThat(push.revision === request.push.revision, 'Unexpected push receipt. Check the remote and retry.');
    return update(request, { push });
  }

  function needsVerification(request) {
    return request && request.previousPid !== process.pid && request.phase !== 'blocked';
  }
  async function verifyReplacement() {
    let request = active();
    if (!needsVerification(request)) return;
    try {
      requireThat(request.phase === 'restarting', 'Restart interrupted. Inspect local changes and retry.');
      if (request.receipt) request = await confirmPull(request);
      else requireThat(replacementMatches(request), 'The replacement is not running the expected Factory revision.');
    } catch (error) {
      update(request, { phase: 'blocked', stage: null, reason: failureReason(error) });
      return;
    }
    completeReplacement(request);
    void announce(request, 'healthy', 'The Boss here. Factory is back online and healthy.');
    return true;
  }

  function coveredByReplacement(entry) {
    if (entry.phase !== 'pending') return false;
    if (entry.source === 'dependency')
      return (
        !runtime.sourceChanged &&
        entry.requiredRevisions.every((revision) =>
          containsFactoryRevision(runtime.checkout, revision, runtime.revision)
        )
      );
    return pulledRevision(identity, entry) === runtime.revision;
  }
  function completeReplacement(request) {
    const completedAt = new Date().toISOString();
    save(
      queue.map((entry) => {
        if (entry.id === request.id) return { ...entry, phase: 'completed', stage: null, completedAt };
        if (!coveredByReplacement(entry)) return entry;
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
    const replaced = await verifyReplacement();
    try {
      await resume();
    } finally {
      if (replaced) service.wakeBossRunQueue?.();
    }
  }

  function status() {
    const request = active() ?? pending();
    if (!request) return null;
    const { branch, phase, reason } = request;
    const deliveries = queue
      .filter(({ source, phase }) => ['issue', 'batch'].includes(source) && !['completed', 'cancelled'].includes(phase))
      .map(restartDelivery);
    return {
      branch,
      phase,
      reason,
      deliveries,
      stage: request.stage,
      push: request.push,
      requiredRevisions: request.requiredRevisions,
    };
  }

  function restartDelivery(request) {
    const { id, repository, branch, delivery, trigger } = request;
    if (!delivery && !recoveredDeliveries.has(id))
      recoveredDeliveries.set(id, recoverDelivery(service.store.directory, request));
    return { ...(delivery ?? recoveredDeliveries.get(id)), repository, branch, trigger };
  }

  return {
    requireDelivery,
    waitingForDelivery,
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
    pullBlockedByLocalChanges: () => pullBlockedByLocalChanges(identity.checkout),
    updateProblem: () => (updateError && updateEnabled() ? updateError : null),
  };
}
