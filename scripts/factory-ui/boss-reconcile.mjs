import { completionCurrent } from './route-playback.mjs';
import { bossBranchRevision } from './boss-batch-github.mjs';
import { reviewPausedSlot } from './delivery-draft.mjs';
import { retireDeletedDeliveries } from './boss-deletion.mjs';
import { legacyIntent, reconcileSharedMerge } from './shared-merge-observation.mjs';
import { publishedCandidate } from './flow-observer.mjs';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { deliveryOutcomeWrite, recordDeliveryMessage, recordQueueMessage } from './boss-chat.mjs';
import {
  releaseDisconnected,
  confirmRepairPush,
  pauseDisconnectedBossEntry,
  reconcileBossEntry,
} from './boss-delivery.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { reconcileStoppedBossWrite } from './flow-merge.mjs';

function messageInput(entry, flow) {
  const { blocks = [] } = flow ?? {};
  const { id = 'merge', attempts = [] } = blocks.find(({ kind }) => kind === 'merge') ?? {};
  const { nightRunId = null } = attempts.find(({ id }) => id === entry.attempt) ?? {};
  const params = new URLSearchParams({ issue: entry.issue, block: id });
  return {
    attempt: entry.attempt,
    scope: { conversation: 'project-discussion', issueId: entry.issue, runId: nightRunId },
    operation: '/?' + params,
  };
}

function matchesMerge(receipt, branch, scope, write) {
  const { revision, url = '', pr, head } = receipt;
  return [
    revision,
    branch === scope.branch,
    url.toLowerCase() === 'https://github.com/' + scope.repository + '/pull/' + pr,
    matchesWrite(write, pr, head),
  ].every(Boolean);
}

function matchesWrite(write, pr, head) {
  if (!write) return true;
  return write.pr === pr && write.head === head;
}

const observations = new WeakMap();

function prepareObservations(store) {
  if (!observations.has(store)) observations.set(store, new Map());
  const saved = observations.get(store);
  const now = Date.parse(store.now());
  for (const [key, { next }] of saved) if (next + 60_000 < now) saved.delete(key);
}

function nextObservation(last = {}, head, now) {
  const interval = last.interval && last.head === head ? Math.min(last.interval * 2, 60_000) : 15_000;
  return { head, interval, next: now + interval };
}

function pendingOpenPR(pr) {
  return pr?.state === 'open' && !pr.merged_at;
}

function queuePoll(boss, entry, issue, write, provider) {
  const { destination = {}, workspace } = issue.flow ?? {};
  const branch = workspace?.branch;
  if ([write, issue.location !== 'open'].some(Boolean)) return (number) => lookupFlowPR(provider, branch, number);
  const key = JSON.stringify([boss.scope, entry.attempt, entry.state, destination.pr, branch]);
  const saved = observations.get(boss.store);
  const now = Date.parse(boss.store.now());
  const last = saved.get(key);

  return async (number) => {
    if (last?.next > now) return;
    saved.delete(key);
    const pr = await lookupFlowPR(provider, branch, number).catch((error) => {
      if (error.code === 'GITHUB_QUOTA') saved.set(key, { next: Math.min(now + 60_000, error.retryAt) });
      throw error;
    });
    if (pendingOpenPR(pr)) saved.set(key, nextObservation(last, pr.head.sha, now));
    return pr;
  };
}

async function observeMerge(poll, number) {
  const pr = await poll(number);
  if (!pr?.merged_at) return;
  return {
    pr: number,
    url: pr.html_url,
    branch: pr.base.ref,
    head: pr.head.sha,
    revision: pr.merge_commit_sha,
  };
}

async function confirmedMerge(poll, flow, scope, write) {
  const { destination = {} } = flow;
  const saved = mergedDelivery(flow);
  return acceptedMerge(saved, destination.branch, scope, write) ?? confirmedRemoteMerge(poll, flow, scope, write);
}

function pendingObservation(flow, number, write) {
  if (!Number.isSafeInteger(number)) return false;
  return Boolean(write || !publishedCandidate(flow, number));
}

async function confirmedRemoteMerge(poll, flow, scope, write) {
  const { destination = {} } = flow;
  const number = write?.pr ?? destination.pr;
  if (!pendingObservation(flow, number, write)) return;
  const remote = await observeMerge(poll, number);
  return acceptedMerge(remote, destination.branch, scope, write);
}

function acceptedMerge(merged, branch, scope, write) {
  if (merged && matchesMerge(merged, merged.branch ?? branch, scope, write)) return merged;
}

async function reconcileEntry(boss, entry, write, stores, source) {
  const provider = Object.create(source);
  provider.config = {
    ...source.config,
    issueId: entry.issue,
    operation: 'Boss reconciliation',
  };
  const issue = await stores.readIssue(entry.issue);
  const { flow } = issue;
  if ([entry.batchFinal, write].every(Boolean)) return reconcileFinalWrite(boss, entry, write, provider, flow);
  const input = messageInput(entry, flow);
  const name = issue.number ? 'Issue #' + issue.number : 'Issue ' + entry.issue;
  await recordQueueEntry(boss, entry, input, name);
  const poll = queuePoll(boss, entry, issue, write, provider);
  const outcome = await entryOutcome(issue, poll, boss.scope, write, name);
  if (outcome) await recordEntryOutcome(boss, entry, write, input, outcome);
}

async function recordQueueEntry(boss, entry, input, name) {
  const branch = boss.scope.branch;
  if (!entry.requestId)
    await recordQueueMessage(boss.store, {
      ...input,
      createdAt: entry.queuedAt,
      summary: name + ' joined the merge queue for `' + branch + '`.',
    });
}

async function reconcileFinalWrite(boss, entry, write, provider, flow) {
  if (entry.state === 'paused' && !(await boss.store.get('claims/' + entry.issue)))
    await reconcileStoppedBossWrite(boss, provider, flow, entry, write);
}

async function recordEntryOutcome(boss, entry, write, input, { merged, summary }) {
  const message = { ...input, summary };
  if (await boss.store.get('claims/' + entry.issue)) {
    if (merged) await recordDeliveryMessage(boss.store, message);
    return;
  }
  await reconcileBossEntry(boss, entry, write, deliveryOutcomeWrite(boss.store, message));
}

async function entryOutcome(issue, poll, scope, write, name) {
  const flow = issue.flow ?? { blocks: [] };
  const merged = await confirmedMerge(poll, flow, scope, write);
  const summary = merged
    ? name + ' merged into `' + scope.branch + '` in [PR #' + merged.pr + '](' + merged.url + ').'
    : closedEntrySummary(issue, write, name);
  if (summary) return { merged, summary };
}

function closedEntrySummary(issue, write, name) {
  if (write || !['closed', 'archive'].includes(issue.location)) return;
  return name + ' was closed. I released its merge queue entry.';
}

async function reconcileDisconnectedMerge(boss, entry, write, localAttemptActive) {
  const canPause = [localAttemptActive, !write, ['active', 'waiting'].includes(entry.state)].every(Boolean);
  if (!canPause) return;
  const claim = await boss.store.get('claims/' + entry.issue);
  const localClaim = [claim?.value.runnerId === boss.store.runnerId, claim?.value.attemptId === entry.attempt].every(
    Boolean
  );
  if (!localClaim || localAttemptActive(entry)) return;
  await pauseDisconnectedBossEntry(boss, entry, claim);
  return true;
}

function publishedSlot({ location, flow }, entry, branch) {
  if (!flow || ['closed', 'archive'].includes(location)) return false;
  if (mergedDelivery(flow)) return false;
  return [deliveryTarget(flow).branch === branch, completedPublication(flow, entry)].every(Boolean);
}

function completedPublication(flow, entry) {
  const block = flow.blocks.find((item) => item.id === entry.blockId && item.kind === 'publish');
  const attempt = block && latestCurrentAttempt(block);
  return attempt?.id === entry.attempt && attempt.status === 'completed';
}

async function reconcileDelivery(boss, entry, stores, localAttemptActive) {
  const claim = await boss.store.get('claims/' + entry.issue);
  if (claim) {
    if (!disconnectedClaim(boss, entry, claim.value, localAttemptActive)) return;
    await stores.readIssue(entry.issue);
  } else {
    const issue = await stores.readIssue(entry.issue);
    if (publishedSlot(issue, entry, boss.scope.branch)) return;
  }
  await releaseDisconnected(boss, entry, claim);
}

function disconnectedClaim(boss, entry, claim, active) {
  if (!active || claim.runnerId !== boss.store.runnerId || claim.attemptId !== entry.attempt) return false;
  return !active(entry);
}

async function deliveryChecks(store, deliveries) {
  const inactive = deliveries.filter((entry) => entry.groupId && ['paused', 'member'].includes(entry.state));
  if (!inactive.length) return new Map();
  const rows = await store.getMany(inactive.map((entry) => 'catalog/' + entry.issue));
  return new Map(inactive.map((entry, i) => [entry, rows[i]?.value.state]));
}

async function reconcileDeliveries(boss, { deliveries = [] }, stores, onError, localAttemptActive) {
  const states = await deliveryChecks(boss.store, deliveries);
  const deleted = deliveries.filter((entry) => states.get(entry) === 'deleted');
  for (const entry of deliveries.filter((row) => !['deleted', 'active'].includes(states.get(row)))) {
    try {
      await reconcileDelivery(boss, entry, stores, localAttemptActive);
    } catch (error) {
      if (error.code === 'STORE_DELETED') deleted.push(entry);
      else onError(error);
    }
  }
  await retireDeletedDeliveries(boss, deleted, localAttemptActive, onError);
}

function restartAttempt({ flow }, entry) {
  if (!flow) return {};
  const block = flow.blocks.find(({ attempts }) => attempts.some(({ id }) => id === entry.attempt));
  return (block && latestCurrentAttempt(block)) ?? {};
}

async function restartPending(stores, entry) {
  const claim = await stores.coordination.get('claims/' + entry.issue);
  const issue = await stores.readIssue(entry.issue);
  if (issue.location !== 'open') return false;
  if (claim) return true;
  return pendingWithoutClaim(stores, issue, entry);
}
async function pendingWithoutClaim(stores, issue, entry) {
  const attempt = restartAttempt(issue, entry);
  if (attempt.status === 'running') return Boolean(await stores.coordination.get('claims/' + entry.issue));
  if (![attempt.restartWait, attempt.status === 'stopped'].every(Boolean)) return false;
  return completionCurrent(stores, issue.flow, attempt);
}

function restartEntries({ deliveries = [], queue }) {
  const pending = new Map();
  for (const entry of [...deliveries, ...queue]) {
    if (entry.restart) pending.set(entry.attempt, entry);
  }
  return pending.values();
}

async function handleRestartError(boss, entry, error, onError) {
  if (error.code === 'STORE_DELETED') await cancelRecovery(boss, entry.issue, entry.attempt);
  else onError(error);
}
async function reconcileRestarts(boss, target, stores, onError) {
  for (const entry of restartEntries(target)) {
    try {
      if (!(await restartPending(stores, entry))) await cancelRecovery(boss, entry.issue, entry.attempt);
    } catch (error) {
      await handleRestartError(boss, entry, error, onError);
    }
  }
}

export async function reconcileBossQueue(boss, target, stores, provider, onError, localAttemptActive, recovering) {
  await reconcileRestarts(boss, target, stores, onError);
  await reconcileDeliveries(boss, target, stores, onError, localAttemptActive);
  const pending = await reconcileGroups(boss, target, stores, provider, onError, localAttemptActive, recovering);
  prepareObservations(boss.store);
  for (const entry of target.queue.filter((row) => !pending.has(row.issue))) {
    try {
      const write = target.writes[entry.attempt];
      if (!(await reconcileDisconnectedMerge(boss, entry, write, localAttemptActive)))
        await reconcileEntry(boss, entry, write, stores, provider);
    } catch (error) {
      onError(error);
    }
  }
}

async function observeRepair(boss, group, provider, attempt) {
  const read = await boss.store.get(boss.key);
  const target = read.value;
  const write = target.writes[attempt];
  if ([write?.operation !== 'Git push', await boss.store.get('claims/' + group.leader)].some(Boolean)) return;
  if ((await bossBranchRevision(provider, write.branch)) === write.head) await confirmRepairPush(boss, read, attempt);
}

async function reconcilePaused(boss, target, group, provider) {
  const row = target.queue.find((entry) => entry.issue === group.leader);
  if (row && target.writes[row.attempt]) await observeRepair(boss, group, provider, row.attempt);
  if (group.slotReview) await reviewPausedSlot(boss, group.id, provider);
}

async function reconcileGroups(boss, target, stores, provider, onError, active, recovering) {
  const pending = new Set();
  const { deliveryGroups = {} } = target;
  for (const group of Object.values(deliveryGroups)) {
    await reconcilePaused(boss, target, group, provider).catch(onError);
    if (![group.mergeIntent, legacyIntent(target, group)].some(Boolean)) continue;
    pending.add(group.leader);
    await reconcileSharedMerge(boss, group.id, stores, provider, active, recovering).catch(onError);
  }
  return pending;
}
function cancelRecovery(boss, issueId, attempt) {
  return boss.update(({ deliveries = [], queue }) => {
    for (const entry of [...deliveries, ...queue]) {
      if (entry.issue === issueId && entry.attempt === attempt) delete entry.restart;
    }
  });
}
