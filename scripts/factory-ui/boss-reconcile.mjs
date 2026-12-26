import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { deliveryOutcomeWrite, recordDeliveryMessage, recordQueueMessage } from './boss-chat.mjs';
import { pauseDisconnectedBossEntry, reconcileBossEntry } from './boss-delivery.mjs';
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

async function observeMerge(provider, flow, number) {
  const pr = await lookupFlowPR(provider, flow.workspace?.branch, number);
  if (!pr?.merged_at) return;
  return {
    pr: number,
    url: pr.html_url,
    branch: pr.base.ref,
    head: pr.head.sha,
    revision: pr.merge_commit_sha,
  };
}

async function confirmedMerge(provider, flow, scope, write) {
  const { destination = {} } = flow;
  const saved = mergedDelivery(flow);
  return acceptedMerge(saved, destination.branch, scope, write) ?? confirmedRemoteMerge(provider, flow, scope, write);
}

async function confirmedRemoteMerge(provider, flow, scope, write) {
  const { destination = {} } = flow;
  const number = write?.pr ?? destination.pr;
  if (!Number.isSafeInteger(number)) return;
  const remote = await observeMerge(provider, flow, number);
  return acceptedMerge(remote, destination.branch, scope, write);
}

function acceptedMerge(merged, branch, scope, write) {
  if (merged && matchesMerge(merged, merged.branch ?? branch, scope, write)) return merged;
}

async function reconcileEntry(boss, entry, write, stores, provider) {
  const issue = await stores.readIssue(entry.issue);
  const { flow } = issue;
  if ([entry.batchFinal, write].every(Boolean)) return reconcileFinalWrite(boss, entry, write, provider, flow);
  const input = messageInput(entry, flow);
  const name = issue.number ? 'Issue #' + issue.number : 'Issue ' + entry.issue;
  await recordQueueEntry(boss, entry, input, name);
  const outcome = await entryOutcome(issue, provider, boss.scope, write, name);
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

async function entryOutcome(issue, provider, scope, write, name) {
  const flow = issue.flow ?? { blocks: [] };
  const merged = await confirmedMerge(provider, flow, scope, write);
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
  } else {
    const issue = await stores.readIssue(entry.issue);
    if (publishedSlot(issue, entry, boss.scope.branch)) return;
  }
  await boss.releaseDelivery(entry.attempt);
}

function disconnectedClaim(boss, entry, claim, active) {
  if (!active || claim.runnerId !== boss.store.runnerId || claim.attemptId !== entry.attempt) return false;
  return !active(entry);
}

async function reconcileDeliveries(boss, { deliveries = [] }, stores, onError, localAttemptActive) {
  for (const entry of deliveries) {
    try {
      await reconcileDelivery(boss, entry, stores, localAttemptActive);
    } catch (error) {
      if (error.code === 'STORE_ISSUE_MISSING') await boss.releaseDelivery(entry.attempt);
      else onError(error);
    }
  }
}

export async function reconcileBossQueue(boss, target, stores, provider, onError, localAttemptActive) {
  await reconcileDeliveries(boss, target, stores, onError, localAttemptActive);
  for (const entry of target.queue) {
    try {
      const write = target.writes[entry.attempt];
      if (!(await reconcileDisconnectedMerge(boss, entry, write, localAttemptActive)))
        await reconcileEntry(boss, entry, write, stores, provider);
    } catch (error) {
      onError(error);
    }
  }
}
