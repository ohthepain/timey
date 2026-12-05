import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { redactValue } from './activity.mjs';
import { recordAutoRestartAnnouncement } from './boss-chat.mjs';
import { BossDelivery, bossContributionForIssue } from './boss-delivery.mjs';
import { bossRunQueue } from './boss-run-queue.mjs';
import { cleanEnvironment, git, requireThat, writeJson } from './common.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { assertFlowRemote } from './flow-delivery.mjs';
import { flowTarget } from './flow-observer.mjs';
import { executionStarted, resolveIssueExecutionSettings } from './issue-execution-settings.mjs';
import { readIssueFolderSettings } from './issue-folder-settings.mjs';
import { reportMetadata } from './issue-report-storage.mjs';
import { resolvedDelivery, resolvedStrategyDelivery } from './issue-resolution.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { readAutoRestartSetting } from './project-settings.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';
import { factoryEntry } from './ui-source.mjs';

const exec = promisify(execFile);

function issueFlow(service, { id, report, flow }, folderNames) {
  const saved = flow ?? { issueId: id, target: flowTarget(service.root), blocks: [] };
  if (mergedDelivery(saved)) return saved;
  const folder = issueFolder(report, saved, folderNames);
  const current = { ...saved, folder };
  const settings = resolveIssueExecutionSettings(service.root, { id }, current, {
    started: executionStarted(service, current),
  });
  return { ...current, resolvedBranch: settings.values.branch };
}

function issueFolder(report, flow, folderNames) {
  return folderNames.get(reportMetadata(report)?.folder_id) ?? flow.folder ?? 'Inbox';
}

function hasQueuedIssues(service, scope, target, issues, runEntries) {
  const folders = new Map(readIssueFolderSettings(service.root).map(({ id, name }) => [id, name]));
  const running = new Set(runEntries.map(({ issueId }) => issueId));
  const candidates = issues.filter(({ id, location }) => location === 'open' || running.has(id));
  const rows = new Map(candidates.map((issue) => [issue.id, issueDeliveryState(service, issue, folders, target)]));
  const matches = (branch) => !branch || branch === scope.branch;
  return (
    [...rows.values()].some(({ branch, delivered }) => matches(branch) && !delivered) ||
    runEntries.some(({ issueId }) => matches(rows.get(issueId)?.branch))
  );
}

function issueDeliveryState(service, issue, folders, target) {
  const flow = issueFlow(service, issue, folders);
  const contribution = bossContributionForIssue(target, issue.id);
  const work = service.lifecycleRuns?.[issue.id]?.work;
  return {
    branch: contribution ? target.branch : issueTarget(flow, issue.flow, work),
    delivered: resolvedDelivery(flow, contribution) || legacyDelivery(flow, work),
  };
}

function issueTarget(flow, saved, work) {
  return (!saved && work?.config?.target) || deliveryTarget(flow).branch;
}

function legacyDelivery(flow, work) {
  if (work && ![flow.reopen, flow.discarded, flow.bossContribution].some(Boolean))
    return resolvedStrategyDelivery(work);
}

function deliveryWait(target, batches) {
  if (target && [target.queue.length, target.active.length, Object.keys(target.writes).length].some(Boolean))
    return 'Waiting for the target branch’s merge queue to clear.';
  if (batches.some(({ delivery, included }) => !delivery && Object.keys(included).length > 0))
    return 'Waiting for the target branch’s remaining Boss batches to merge.';
}

function restartCandidate(batches, request) {
  return batches.findLast(({ delivery }) => delivery)?.delivery.revision ?? request.revision;
}

async function targetDelivery(store, { repository, branch }) {
  const boss = new BossDelivery(store, repository, branch);
  return (await store.get(boss.key))?.value ?? { queue: [], active: [], writes: {} };
}

async function restartReadiness(service, request) {
  const stores = await ensureProjectStores(service, { display: true });
  return stores.pinnedRead(async (view) => {
    const target = await targetDelivery(view.coordination, request);
    const batches = target.batches ?? [];
    const reason = deliveryWait(target, batches);
    if (reason) return { reason };
    const [issues, { entries }] = await Promise.all([view.listCatalogIssues(), bossRunQueue(view.coordination).read()]);
    if (hasQueuedIssues(service, request, target, issues, entries))
      return { reason: 'Waiting for outstanding issues and Run requests for the target branch.' };
    return { revision: restartCandidate(batches, request) };
  });
}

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

export function createBossAutoRestart(service, speak = speakOnHost) {
  const path = join(service.store.directory, 'boss-auto-restart.json');
  let queue = service.reviewMode !== 'preview' && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  let checkAfter = 0;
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
    save(restartOrder(queue, { ...merge, phase: 'pending' }, service.runtimeIdentity.branch));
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
    const [pending] = queue;
    return advance(pending, restart).catch((error) => {
      set(queue[0], { phase: 'blocked', reason: failureReason(error) });
      return false;
    });
  }

  async function advance(pending, restart) {
    service.ownServer();
    const newest = queue.findLast((entry) => sameTarget(entry, pending));
    const { revision, reason } = await restartReadiness(service, newest);
    if (reason) return defer(reason);
    const request = { ...pending, revision, phase: 'updating', reason: null };
    set(pending, request);
    await updateCheckout(service.runtimeIdentity, request);
    const updated = await restartReadiness(service, request);
    if (updated.revision !== revision) return defer(updated.reason);
    await announce(request, 'shutdown', 'The Boss here. The batch merged. Factory is restarting now.');
    const current = await restartReadiness(service, request);
    if (current.revision !== revision) return defer(current.reason);
    requireUpdatedCheckout(service.runtimeIdentity.checkout, request.branch, request.revision);
    set(request, { phase: 'restarting' });
    await restart();
    return true;
  }

  function defer(reason = null) {
    checkAfter = Date.now() + 2000;
    const [request] = queue;
    if (request.phase !== 'pending' || request.reason !== reason) set(request, { phase: 'pending', reason });
    return false;
  }

  async function ready() {
    const [request] = queue;
    if (!request) return;
    if (request.phase === 'restarting' && service.runtimeIdentity.revision === request.revision) {
      save(queue.filter((entry) => !sameTarget(entry, request)));
      await announce(request, 'healthy', 'The Boss here. Factory is back online and healthy.');
    } else save([]);
  }

  function pending() {
    if (!queue.length || ['updating', 'restarting'].includes(queue[0].phase)) return false;
    if (enabled()) return [queue[0].phase === 'pending', Date.now() >= checkAfter].every(Boolean);
    save([]);
    return false;
  }

  return { enqueue, pending, ready, retry, start, status };
}

function sameTarget(left, right) {
  return left.repository === right.repository && left.branch === right.branch;
}

function restartOrder(queue, request, branch) {
  const [first] = queue;
  const prefer = [
    request.branch === branch,
    first?.branch !== branch,
    !['updating', 'restarting'].includes(first?.phase),
  ].every(Boolean);
  return prefer ? [request, ...queue] : [...queue, request];
}
