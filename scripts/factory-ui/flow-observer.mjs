import { deliveryConnection } from './delivery-connection.mjs';
import { githubFailureDetails, githubFailure, missingSharedReceipt, requirePR } from './github-failure.mjs';
import { publicationBranch } from './shared-delivery.mjs';
import { savedGitConnection } from './git-connection.mjs';
import { observePRReview } from './flow-human-input.mjs';
import { pendingIssueMerge } from './flow-merge-state.mjs';
import { deliveryTarget, flowPullRequestNumber } from './flow-block-data.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnvironment, digest, readJson, requireThat, writeJson } from './common.mjs';
import { StrategyProvider } from './strategy-provider.mjs';
import { flowPRLink, lookupFlowPR } from './flow-delivery.mjs';
import { startingBranchUpstream } from './flow-update-branch.mjs';
import { mergedDelivery, predatesIssueCapture } from './merged-issue.mjs';
import { projectTargetBranch } from './folder-document.mjs';
import { readProjectGitSettings } from './project-git-settings.mjs';

const execute = promisify(execFile);
export async function flowGit(root, ...args) {
  const { stdout } = await execute('git', ['-C', root, ...args], {
    env: { ...cleanEnvironment(), GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}
export function flowTarget(root, snapshot) {
  const { remote = 'origin', target } = savedGitConnection(root) ?? {};
  const branch = snapshot ? snapshot.resolve(root, null).values.branch : projectTargetBranch(root, target);
  return { remote, branch: branch || null, base: null };
}
export function flowWorkspace(service, flow) {
  return flow.workspace ?? legacyWorkspace(legacyLifecycle(service, flow));
}
function replacedLifecycle(flow) {
  return flow.reopen || flow.discarded || flow.discardedWork;
}
function legacyLifecycle(service, flow) {
  if (replacedLifecycle(flow)) return;
  return service.lifecycleRuns?.[flow.issueId];
}
function legacyWorkspace(record = {}) {
  return record.work || record.chatCheckout || null;
}
async function observeDivergence(root, result) {
  if (!result.targetRevision || !result.worktreeExists) return;
  try {
    const counts = await flowGit(root, 'rev-list', '--left-right', '--count', `${result.targetRevision}...HEAD`);
    const [behind, ahead] = counts.split(/\s+/).map(Number);
    Object.assign(result, { behind, ahead });
  } catch (error) {
    result.error = [result.error, error.message].filter(Boolean).join('\n');
  }
}

async function observeChanges(root, worktreeExists) {
  if (worktreeExists === false) return { dirty: null };
  try {
    return { dirty: Boolean(await flowGit(root, 'status', '--porcelain', '--untracked-files=normal')) };
  } catch (error) {
    return { dirty: null, error: error.message };
  }
}

async function finishStatus(result, status) {
  const { dirty, error } = await status;
  result.dirty = dirty;
  if (error) result.error = [result.error, error].filter(Boolean).join('\n');
}

function recordQueryErrors(result, queries) {
  const failures = queries.filter((entry) => entry.status === 'rejected');
  if (failures.length)
    result.error = [result.error, ...failures.map((entry) => entry.reason.message)].filter(Boolean).join('\n');
}

function checkoutDisplays(service, observe) {
  const entries = new Map();

  function invalidateDisplay(id) {
    if (id) entries.delete(id);
    else entries.clear();
  }

  async function collect(flow, entry) {
    const id = flow.issueId;
    if (entries.get(id) !== entry) return;
    try {
      entry.value = await observe(flow, { backgroundRemote: true });
    } catch (error) {
      entry.value = { ...entry.value, checkoutPending: false, error: error.message };
    }
    if (entries.get(id) !== entry) return;
    entry.expires = performance.now() + 10000;
    service.flowChanges?.notify('flow', id, id);
  }

  function schedule(flow, entry) {
    entries.delete(flow.issueId);
    if (entries.size >= 8) entries.delete(entries.keys().next().value);
    entries.set(flow.issueId, entry);
    setImmediate(collect, structuredClone(flow), entry);
  }

  function display(flow) {
    const id = flow.issueId;
    const target = deliveryTarget(flow);
    const key = JSON.stringify([flow.revision, flowWorkspace(service, flow), target, flow.startingPoint]);
    const prior = entries.get(id);
    if (prior?.key === key && prior.expires > performance.now()) return structuredClone(prior.value);
    const value = { checkoutPending: true, dirty: null, worktreeExists: null, targetBranch: target.branch, pr: null };
    schedule(flow, { key, value, expires: Infinity });
    return { ...value };
  }
  function needsCheckout(id) {
    const entry = entries.get(id);
    return !entry || entry.expires <= performance.now() || entry.value.checkoutPending;
  }
  return { display, invalidateDisplay, needsCheckout };
}

function quotaRefreshes(retry) {
  const scheduled = new Map();

  function cancel(id) {
    clearTimeout(scheduled.get(id));
    scheduled.delete(id);
  }
  function schedule(id, retryAt) {
    if (!retry || scheduled.has(id)) return;
    if (!Number.isFinite(retryAt)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, retryAt - Date.now()));
    const timer = setTimeout(() => {
      scheduled.delete(id);
      if (Date.now() < retryAt) return schedule(id, retryAt);
      retry(id).catch((error) => console.warn('GitHub PR recovery failed', id, error.message));
    }, delay);
    timer.unref();
    scheduled.set(id, timer);
  }
  function close() {
    retry = null;
    for (const id of scheduled.keys()) cancel(id);
  }
  return { schedule, cancel, close };
}

export function publishedCandidate({ bossBatch, bossContribution, reopen = {}, retiredBlocks = [], blocks }, number) {
  if ([!Number.isSafeInteger(number), bossBatch, bossContribution].some(Boolean)) return;
  return [...retiredBlocks, ...blocks]
    .filter(({ kind }) => kind === 'publish')
    .flatMap(({ attempts }) => attempts)
    .findLast(
      ({ status, result, reopenId }) => status === 'completed' && reopenId === reopen.id && result?.pr === number
    )?.result;
}

async function requireContains(provider, ancestor, descendant, message) {
  if (ancestor === descendant) return;
  const comparison = encodeURIComponent(ancestor) + '...' + encodeURIComponent(descendant);
  const result = JSON.parse(await provider.gh(['api', `repos/${provider.config.repository}/compare/${comparison}`]));
  requirePR(result.behind_by === 0 && ['ahead', 'identical'].includes(result.status), message);
}

function requirePublishedLink(flow, candidate, url) {
  requirePR(
    candidate.url === url && (!flow.destination?.url || flow.destination.url === url),
    'Publish and the linked PR must belong to the configured GitHub repository.'
  );
  requirePR(
    candidate.target === deliveryTarget(flow).branch,
    'The published PR target differs from the intended target.'
  );
  requirePR(/^[0-9a-f]{40}$/.test(candidate.head), 'Missing the published candidate revision.');
}

function isOpenPR(pr) {
  return pr.state === 'open' && !pr.merged_at && !pr.merged;
}

async function verifyPublishedPR(provider, flow, candidate, branch) {
  const url = `https://github.com/${provider.config.repository}/pull/${candidate.pr}`;
  requirePublishedLink(flow, candidate, url);
  branch = publicationBranch(candidate, branch);
  requirePR(branch, 'Missing the published source branch.');
  const pr = await lookupFlowPR(provider, branch, candidate.pr);
  requirePR(pr, 'GitHub did not return the linked PR.', 'missing');
  requirePR(pr.html_url === url, 'GitHub did not confirm the linked PR URL.');
  requirePR(pr.base.ref === candidate.target, 'The linked PR target changed.');
  if (isOpenPR(pr)) return pr;
  requireSharedReceipt(flow, candidate);
  requirePR(
    pr.state === 'closed' && pr.merged === true && Number.isFinite(Date.parse(pr.merged_at)),
    'GitHub did not confirm a merge of the linked PR.'
  );
  requirePR(
    [pr.head.sha, pr.merge_commit_sha].every((sha) => /^[0-9a-f]{40}$/.test(sha)),
    'Missing the final PR head or merge revision.'
  );
  await requireContains(
    provider,
    candidate.head,
    pr.head.sha,
    'The final PR head does not contain the published candidate.'
  );
  await requireContains(
    provider,
    pr.merge_commit_sha,
    candidate.target,
    'The intended target does not contain the PR merge.'
  );
  return pr;
}

function observationIdentity(repository, flow, number, branch, candidate) {
  if (!candidate) return JSON.stringify([repository, number || branch]);
  return JSON.stringify([
    repository,
    number,
    branch,
    candidate.head,
    candidate.url,
    candidate.target,
    deliveryTarget(flow).branch,
    flow.destination?.url,
  ]);
}

function sameLegacyLink(cached, repository, number) {
  return [Number.isSafeInteger(number), cached?.repository === repository, cached?.value?.pr?.number === number].every(
    Boolean
  );
}

function unchangedObservation(discovery, previous, value) {
  if (![discovery, previous].every(Boolean)) return false;
  const { pr, remoteError, remoteRetryAt } = previous.value;
  return (
    remoteError === value.remoteError &&
    remoteRetryAt === value.remoteRetryAt &&
    JSON.stringify(pr) === JSON.stringify(value.pr)
  );
}

function saveObservation(service, displays, issueId, path, { identity, repository, value }) {
  value.remoteAttemptedAt = new Date().toISOString();
  try {
    mkdirSync(join(service.root, '.issues/store-runtime/github-observations'), { recursive: true });
    writeJson(path, { identity, repository, value });
  } catch {
    value.remoteError ||= 'Factory could not save the GitHub observation.';
  }
  displays.invalidateDisplay(issueId);
  service.flowChanges?.notify('flow', issueId);
}

export function createFlowObserver(service, options = {}) {
  const retries = quotaRefreshes(options.retryObservation);
  const displays = checkoutDisplays(service, observe);
  const remote = new Map();
  const recovering = new Map();
  function beginCheckout(flow) {
    const workspace = flowWorkspace(service, flow);
    const checkout = workspace?.checkout;
    const worktreeExists = checkout ? existsSync(checkout) : null;
    const root = worktreeExists ? checkout : service.root;
    const status = observeChanges(root, worktreeExists);
    return { workspace, checkout, worktreeExists, root, finish: (result) => finishStatus(result, status) };
  }

  async function observeForAction(flow, options = {}) {
    if (!options.recovery) return observe(flow, options);
    displays.invalidateDisplay(flow.issueId);
    const workspace = flowWorkspace(service, flow);
    const number = flowPullRequestNumber(flow, workspace);
    const cache = await recoverPR(flow, number, workspace?.branch, options.recovery);
    return currentIssueObservation(flow.issueId, number, cache);
  }
  async function observe(flow, { refresh = false, backgroundRemote = false, pendingCheckout } = {}) {
    if (refresh) displays.invalidateDisplay(flow.issueId);
    const observation = pendingCheckout ?? beginCheckout(flow);
    const { workspace, checkout, worktreeExists, root } = observation;
    const result = {
      observedAt: new Date().toISOString(),
      worktreeExists,
      dirty: null,
      targetBranch: deliveryTarget(flow).branch,
      pr: null,
    };
    const queries = await Promise.allSettled([
      flowGit(root, 'branch', '--show-current'),
      flowGit(root, 'rev-parse', 'HEAD'),
      deliveryTarget(flow).branch ? resolveTarget(service.root, deliveryTarget(flow)) : null,
    ]);
    const [branch, head, targetState] = queries.map((entry) => (entry.status === 'fulfilled' ? entry.value : null));
    const target = targetState?.revision;
    Object.assign(result, {
      branch: result.worktreeExists ? branch : workspace?.branch || null,
      sourceBranch: checkout ? null : branch,
      head: checkout && !result.worktreeExists ? null : head,
      targetRevision: target,
      localTargetRevision: targetState?.localRevision,
    });
    observePendingMerge(checkout, result);
    recordQueryErrors(result, queries);
    await Promise.all([observeStartingBranch(root, flow, result).catch(() => {}), observeDivergence(root, result)]);
    const record = legacyLifecycle(service, flow);
    const number = flowPullRequestNumber(flow, workspace) ?? record?.work?.pr;
    const merged = mergedDelivery(flow);
    if (merged && !refresh) {
      result.pr = { ...merged, number: merged.pr };
    } else if (Number.isSafeInteger(number) || workspace?.branch) {
      await observeRemote(flow, number, workspace?.branch, { refresh, backgroundRemote });
      Object.assign(result, currentIssueObservation(flow.issueId, number, remote.get(flow.issueId)));
    }
    if (!pendingCheckout) await observation.finish(result);
    return result;
  }
  function requireSamePRSource(id, cache, repository) {
    requireThat(cache && remote.get(id) === cache, 'The GitHub observation changed. Resume again.');
    requireThat(
      cache.repository === repository && readProjectGitSettings(service.root)?.repository === repository,
      'The GitHub repository changed. Check the linked PR before resuming.'
    );
  }
  async function recoverPR(flow, number, branch, { signal, wait, validate }) {
    const id = flow.issueId;
    const connection = deliveryConnection({ signal }, wait);
    const config = readProjectGitSettings(service.root);
    requireThat(config, 'Check the GitHub project connection.');
    recovering.set(id, signal);
    retries.cancel(id);
    try {
      const operation = number ? 'Merge Resume PR lookup' : 'Publish Resume branch lookup';
      return await connection.read(operation, async () => {
        validate();
        const cache = await observePR(flow, number, branch, true);
        signal.throwIfAborted();
        requireSamePRSource(id, cache, config.repository);
        if (cache.failure) throw cache.failure;
        return cache;
      });
    } catch (error) {
      return failedRecovery(remote.get(id), error);
    } finally {
      if (recovering.get(id) === signal) recovering.delete(id);
    }
  }
  function observeRemote(flow, number, branch, { refresh, backgroundRemote }) {
    const observation = observePR(flow, number, branch, refresh);
    if (!backgroundRemote || refresh) return observation;
  }
  function scheduleQuotaRefresh(id, value) {
    if (!recovering.has(id)) retries.schedule(id, value.remoteRetryAt);
  }
  async function discover(flow) {
    const workspace = flowWorkspace(service, flow);
    const number = flowPullRequestNumber(flow, workspace);
    if (!publishedCandidate(flow, number))
      return { remoteError: 'Missing a linked PR with a completed Publish. Check the saved delivery.' };
    const cache = await observePR(flow, number, workspace?.branch, true, true);
    if (!cache) return { remoteError: 'Check the GitHub project connection.' };
    return cache.value;
  }
  function observePR(flow, number, branch, refresh, discovery = false) {
    const config = readProjectGitSettings(service.root);
    if (!config) return;
    const path = join(service.root, '.issues/store-runtime/github-observations', digest(flow.issueId) + '.json');
    let cached = remote.get(flow.issueId);
    if (!cached) {
      try {
        cached = readJson(path);
      } catch {
        /* Missing observations are fetched once. */
      }
    }
    const candidate = publishedCandidate(flow, number);
    const identity = observationIdentity(config.repository, flow, number, branch, candidate);
    if (cached?.identity !== identity && (candidate || !sameLegacyLink(cached, config.repository, number)))
      cached = null;
    if (cached) remote.set(flow.issueId, cached);
    else remote.delete(flow.issueId);
    if (cached?.pending) return cached.promise;
    if (refresh || !cached)
      return refreshPR(flow, number, branch, cached, { config, path, identity, candidate, discovery });
    scheduleQuotaRefresh(flow.issueId, cached.value);
  }
  function refreshPR(flow, number, branch, previous, { config, path, identity, candidate, discovery }) {
    retries.cancel(flow.issueId);
    const cache = { identity, repository: config.repository, pending: true, value: previous?.value || {} };
    remote.set(flow.issueId, cache);
    cache.promise = Promise.resolve()
      .then(async () => {
        const provider = options.provider || new StrategyProvider(service.root, { ...config, issueId: flow.issueId });
        const pr = candidate
          ? await verifyPublishedPR(provider, flow, candidate, branch)
          : await lookupFlowPR(provider, branch, number, { metadataOnly: true });
        cache.value = observedPRValue(service.root, config.repository, pr, number);
        if (!Number.isSafeInteger(number)) cache.value.remoteBranch = branch;
      })
      .catch((error) => {
        cache.failure = error;
        const remoteFailure = error[githubFailure] ?? githubFailureDetails(error);
        cache.value = {
          ...cache.value,
          remoteFailure,
          remoteError: remoteFailure.diagnostic,
          remoteRetryAt: remoteFailure.retryAt,
        };
        if (candidate) cache.value.pr = null;
      })
      .finally(() => {
        if (remote.get(flow.issueId) !== cache) return;
        cache.pending = false;
        if (!discovery) scheduleQuotaRefresh(flow.issueId, cache.value);
        if (unchangedObservation(discovery, previous, cache.value)) return;
        saveObservation(service, displays, flow.issueId, path, cache);
      })
      .then(() => cache);
    return cache.promise;
  }
  return { observe: observeForAction, discover, beginCheckout, close: retries.close, ...displays };
}
function failedRecovery(cache, error) {
  if (!cache || cache.failure !== error) throw error;
  if (!error.deliveryRecovery) return cache;
  const failure = cache.value.remoteFailure;
  const guidance = 'Connection recovery paused. ' + failure.guidance + ' Resume again when connected.';
  return { value: { ...cache.value, remoteFailure: { ...failure, guidance } } };
}

function currentIssueObservation(issueId, number, { value, pending = false } = {}) {
  const observation = { ...value, remotePending: pending };
  if (!Number.isSafeInteger(number) && predatesIssueCapture(issueId, observationDate(observation.pr)))
    observation.pr = null;
  return observation;
}

function observationDate(pr) {
  const { createdAt, mergedAt } = pr ?? {};
  return createdAt ?? mergedAt;
}

function observedPRValue(root, repository, pr, number) {
  if (!pr) {
    requirePR(!Number.isSafeInteger(number), 'GitHub did not return the linked PR.', 'missing');
    return { pr: null, remoteObservedAt: new Date().toISOString() };
  }
  const head = pr.head?.sha;
  observePRReview(root, repository, pr.number, pr.reviewDecision, head);
  return {
    pr: { ...flowPRLink(pr), title: pr.title, head, revision: pr.merge_commit_sha, createdAt: pr.created_at },
    remoteObservedAt: new Date().toISOString(),
  };
}

async function observeStartingBranch(root, flow, result) {
  if (!result.worktreeExists || flow.bossContribution) return;
  const readGit = (...args) => flowGit(root, ...args);
  const upstream = await startingBranchUpstream(flow, readGit);
  const revision = await readGit('rev-parse', '--verify', upstream.tracking + '^{commit}');
  const behind = await readGit('rev-list', '--count', `${result.head}..${revision}`);
  Object.assign(result, { startingBranchRevision: revision, startingBranchBehind: Number(behind) });
}
async function resolveTarget(root, target) {
  const [local, remote] = await Promise.all([
    flowGit(root, 'rev-parse', '--verify', `refs/heads/${target.branch}`).catch(() => null),
    flowGit(root, 'rev-parse', '--verify', `refs/remotes/${target.remote}/${target.branch}`).catch(() => null),
  ]);
  if (!local && !remote)
    throw Error(
      `Target ${target.branch} is unavailable. Fetch it with Git or edit the project delivery configuration.`
    );
  return { revision: remote || local, localRevision: local };
}

function observePendingMerge(checkout, result) {
  try {
    result.merge = pendingIssueMerge(checkout);
  } catch (error) {
    result.error = error.message;
  }
}

function requireSharedReceipt(flow, candidate) {
  if (candidate.sharedDelivery?.members.length > 1) requirePR(mergedDelivery(flow), missingSharedReceipt);
}
