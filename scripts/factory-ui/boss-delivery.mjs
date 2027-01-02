import { refreshProgress, updateProgress } from './delivery-progress.mjs';
import { checkRegistration, holdMember, pauseGroup } from './delivery-playback.mjs';
import { selectionRecord, noteRegistration, observeSelection, recordPublication } from './delivery-explanation.mjs';
import {
  checkOwner,
  coordinationFailure,
  history,
  originalOwner,
  publicationConflict,
  requireGrant,
  snapshot,
  suspendAdmission,
  validateTarget,
} from './merge-ownership.mjs';
import { mergeStoreContext } from './merge-store-failures.mjs';
import { deliveryTargetKey, readyEntries, requireQueuedMembers } from './boss-ready-delivery.mjs';
import { bossRunKey } from './boss-run-queue.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import {
  assignBatch,
  assignedBatch,
  armBatchCarryovers,
  batchForIssue,
  bossBatchTarget,
  carryDrainedBatches,
  clearPendingBatchAssignment,
  contributionEntry,
  contributionOrigin,
  deferredContribution,
  existingContributionBatch,
  killBatchMembership,
  manualBatchForIssue,
  noteBatchCutoff,
  readyForFinalMerge,
  recordBatchLanding,
  removedBossContribution,
  reserveBatchWork,
  sealBatch,
  usesBossBatches,
  waitingForBatchCarryover,
} from './boss-batches.mjs';
import { atMorningCutoff, tooLateForDelivery } from './boss-handoff.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertStoreState, inputDigest, storeFailure } from './stores/coordination.mjs';
import { batchIssueNumber, batchMergeWrite, bossReplyWrites, slotRequestId, slotRequestMessage } from './boss-chat.mjs';

const emptyTarget = (scope) => ({
  ...scope,
  managed: true,
  batching: false,
  active: [],
  queue: [],
  holder: null,
  writes: {},
});
const requireHolder = (target, attempt) =>
  assertStoreState(
    originalOwner(target, attempt),
    'BOSS_NOT_OWNER',
    'This Merge attempt no longer owns its admission.'
  );

function queueEntry(target, { issueId: issue, attempt, publishedAt, batchFinal }, queuedAt) {
  const entry = target.queue.find((item) => item.issue === issue);
  if (entry) return updateQueueEntry(target, entry, attempt, publishedAt);
  const created = { issue, attempt, state: 'waiting', queuedAt };
  if (publishedAt) created.publishedAt = publishedAt;
  if (batchFinal) created.batchFinal = batchFinal;
  target.queue.push(created);
  orderQueue(target);
  return created;
}

function updateQueueEntry(target, entry, attempt, publishedAt) {
  if (target.writes[entry.attempt]) return entry;
  if (entry.state === 'paused') {
    assertStoreState(!entry.retired?.includes(attempt), 'BOSS_NOT_OWNER', 'The previous Merge attempt has stopped.');
    Object.assign(entry, { attempt, state: 'waiting' });
  }
  if (earlierPublication(entry, publishedAt)) entry.publishedAt = publishedAt;
  orderQueue(target);
  return entry;
}

function earlierPublication(entry, publishedAt) {
  return publishedAt && (!entry.publishedAt || publishedAt < entry.publishedAt);
}

function orderQueue(target) {
  target.queue.sort((a, b) => (a.publishedAt ?? a.queuedAt).localeCompare(b.publishedAt ?? b.queuedAt));
}

function restartPriority(entry) {
  return Number(entry.restart !== 'holder');
}

function byRestart(a, b) {
  return restartPriority(a) - restartPriority(b);
}

function pendingTurn(entry) {
  return entry.state === 'waiting' || Boolean(entry.restart);
}

function nextMerge(target, runs) {
  return target.queue.filter((row) => eligibleWaiting(target, row, runs)).sort(byRestart)[0];
}

function deliveryState(entry, { mergeIntent, conflicts = {} }) {
  if (entry.state === 'held') return 'held';
  if ([mergeIntent, conflicts[entry.issue], entry.blocked].some(Boolean)) return 'blocked';
  return pendingState(entry);
}

function queueState(target, entry, runs) {
  if (entry.attempt === target.holder) return 'held';
  if (!pendingTurn(entry)) return entry.state;
  if (!batchEligible(target, entry, runs)) return 'blocked';
  return pendingState(entry);
}

function pendingState(entry) {
  return entry.restart && entry.state === 'paused' ? 'recovering' : entry.state;
}

const turnLabels = {
  held: 'Slot holder',
  paused: 'Paused · skipped until resumed',
  blocked: 'Blocked · not eligible for delivery',
  recovering: 'Recovering after Factory restart · place reserved',
};
function turnReason(row, first, target) {
  if (row.state === 'blocked' && row.blocker) return 'Blocked · ' + row.blocker;
  return turnLabels[row.state] ?? waitingReason(row, first, target);
}

function waitingReason(row, first, target) {
  if (target.hold) return 'Waiting for delivery hold to end';
  if (publicationSuspended(target)) return 'Waiting for reconciliation';
  if (row === first) return 'Next for the merge slot';
  return behind(first);
}

function behind({ state, issue, title = issue }) {
  if (state === 'held') return 'Waiting for ' + title + ' to release the slot';
  if (state === 'recovering') return 'Waiting for ' + title + ' to recover';
  return 'Waiting behind ' + title;
}

function deliveryRows({ deliveries = [], deliveryGroups = {} }) {
  const rows = [];
  const known = new Set();
  for (const entry of deliveries) {
    const group = deliveryGroups[entry.groupId] ?? { members: [] };
    if (entry.state === 'member') continue;
    const members = groupMembers(group, entry);
    members.forEach((id) => known.add(id));
    rows.push(deliveryRow(entry, group, members));
  }
  return { rows, known };
}

function groupMembers(group, entry) {
  return group.leader === entry.issue ? group.members : [entry.issue];
}
function deliveryRow(entry, group, members) {
  return {
    issue: entry.issue,
    members,
    title: entry.title,
    state: deliveryState(entry, group),
    restart: entry.restart,
    blocker: group.conflicts?.[entry.issue],
  };
}

export function orderedMergeGroups(target, runs) {
  const { rows, known } = deliveryRows(target);
  for (const entry of target.queue) {
    if (known.has(entry.issue)) continue;
    rows.push({
      issue: entry.issue,
      members: [entry.issue],
      state: queueState(target, entry, runs),
      restart: entry.restart,
      blocker: entry.batchFinal ? 'waiting for batch readiness' : undefined,
    });
  }
  const rank = { held: 0, waiting: 1, recovering: 1, paused: 2, blocked: 2 };
  rows.sort((a, b) => rank[a.state] - rank[b.state] || byRestart(a, b));
  return rows.map((row) => ({
    issue: row.issue,
    members: row.members,
    state: row.state,
    reason: turnReason(row, rows[0], target),
  }));
}

function isNext(target, entry, now, runs) {
  return [
    !suspendAdmission(target),
    usesBossBatches(target) || !target.cutoff,
    !target.hold,
    usesBossBatches(target) || !tooLateForDelivery(target, now),
    Object.keys(target.writes).length === 0,
    nextMerge(target, runs) === entry,
  ].every(Boolean);
}

function eligibleWaiting(target, entry, runs) {
  return pendingTurn(entry) && deliveryTurn(target, entry.issue) && batchEligible(target, entry, runs);
}
function batchEligible(target, entry, runs) {
  return !entry.batchFinal || waitsForFinalSlot(target, entry, runs);
}

function deliveryTurn({ deliveries = [] }, issue) {
  const owner = deliveries.find((item) => item.state === 'held');
  if (owner) return owner.issue === issue;
  return !deliveries.some((item) => item.issue === issue || item.restart === 'holder');
}

function waitsForFinalSlot(target, { issue, batchFinal }, runs) {
  const batch = namedFinalBatch(target, issue);
  if (!batch || ![true, batch.id].includes(batchFinal)) return false;
  return Boolean(batch.delivery || readyForFinalMerge(target, batch, runs));
}

function enqueueDelivery(target, request, now, requestId, runs) {
  const { attempt, claim = null } = request;
  const batching = usesBossBatches(target);
  if (batching) noteBatchCutoff(target, now);
  else updateCutoff(target, now);
  const entry = queueEntry(target, request, now);
  if (entry.attempt !== attempt) return false;
  entry.requestId = requestId;
  entry.runner = request.runner;
  routeMaster(target, entry, request);
  if (!isNext(target, entry, now, runs)) return false;
  assignAdmissionBatch(target, entry, now, batching);
  startDelivery(target, entry, attempt, now);
  target.owner.claim = claim;
  return true;
}

function routeMaster(target, entry, request) {
  delete entry.directMaster;
  if (!request.directMaster) return;
  const manual = manualBatchForIssue(target, entry.issue);
  if (retainsBatchRoute(target, entry, manual)) return;
  if (manual) clearPendingBatchAssignment(manual, entry.issue);
  delete entry.batch;
  entry.directMaster = true;
}

function retainsBatchRoute(target, entry, manual) {
  return batchForIssue(target, entry.issue) || (entry.batch && entry.batch !== manual?.id);
}

function startDelivery(target, entry, attempt, now) {
  const batch = entry.batchFinal && savedBatches(target).find(({ issue }) => issue === entry.issue);
  if (batch) {
    sealBatch(target, batch, now);
    delete batch.stoppedAttempt;
  }
  delete entry.restart;
  entry.state = 'active';
  target.active.push(attempt);
  target.holder = attempt;
  target.owner = { attempt, issue: entry.issue, runner: entry.runner };
}

function updateCutoff(target, now) {
  if (atMorningCutoff(target, now)) target.cutoff = true;
}

function assignAdmissionBatch(target, entry, now, batching) {
  if (batching && contributionEntry(entry)) assignBatch(target, entry, now);
}

function retainDeliveryTime(target, elapsedMs) {
  if (!elapsedMs) return;
  target.deliveryTimes = [...(target.deliveryTimes ?? []), elapsedMs].slice(-8);
}

function releaseQueueEntry(target, attempt, paused) {
  const entry = target.queue.find((item) => item.attempt === attempt);
  if (!entry) return;
  releasePreparationClaim(target, attempt);
  if (!paused) {
    target.queue = target.queue.filter((item) => item !== entry);
    return;
  }
  entry.state = 'paused';
  delete entry.grant;
  delete entry.preparationBasis;
  delete entry.preparationClaim;
}

function releasePreparationClaim(target, attempt) {
  const holder = target.queue.find((item) => item.attempt === target.holder);
  if (holder?.preparationClaim === attempt) delete holder.preparationClaim;
}

export function canRemoveBossEntry(target, entry, closed) {
  return !target.writes[entry.attempt] && (entry.state !== 'active' || closed);
}

function releaseAttempt(target, attempt, paused) {
  target.active = target.active.filter((owner) => owner !== attempt);
  if (target.holder === attempt) target.holder = null;
  if (target.owner?.attempt === attempt) delete target.owner;
  clearIncident(target, attempt);
  releaseQueueEntry(target, attempt, paused);
}

const readRevision = (read) => read?.revision ?? null;

function legacyBatchRun(flow, blockId) {
  if (!flow.target) return;
  const { branch } = deliveryTarget(flow);
  if ([flow.bossBatch, flow.bossRepair, branch !== bossBatchTarget].some(Boolean)) return;
  if (legacyBatchBlock(flow, blockId)) return branch;
}

function legacyBatchBlock(flow, blockId) {
  const kind = flow.blocks?.find(({ id }) => id === blockId)?.kind;
  return kind === 'merge' || (kind === 'work' && legacyBatchWork(flow));
}

function legacyBatchWork(flow) {
  return Boolean(flow.bossContribution || [flow.definition?.id === 'delivery', !flow.workspace].every(Boolean));
}

function changeTarget(read, scope, change, store, runs) {
  const previous = read?.value ?? null;
  const basis = inputDigest(previous);
  const target = previous ?? emptyTarget(scope);
  target.managed = true;
  const result = change(target, runs);
  noteCarryoverWork(target, runs);
  const now = store.now();
  refreshProgress(target, now);
  refreshBossWaits(target, now, runs);
  refreshFillDeadline(target, now);
  return { target, result, changed: inputDigest(target) !== basis, revision: readRevision(read) };
}

async function newMessage(store, message) {
  if (!message || (await store.get(message.key))) return { checks: [], effects: [] };
  return bossReplyWrites(store, message);
}

async function newMessages(store, writes) {
  const messages = await Promise.all(writes.map((write) => newMessage(store, write)));
  return {
    checks: messages.flatMap(({ checks }) => checks),
    effects: messages.flatMap(({ effects }) => effects),
  };
}

export async function waitForBoss(boss, request, signal, progress, checkpoint, timing, prepare) {
  let previous;
  let waited = false;
  let finishQueue;
  const finishAdmission = timing?.begin('boss-slot-wait');
  const requestSlot = () => boss.requestSlot(request);
  const observeAdmission = async () => {
    signal.throwIfAborted();
    if (await requestBossSlot()) return grantAdmission();
    const target = await readBossTarget();
    noteBossWait(target);
    if (prepare && !waited) return preparationOffer(target, request);
  };
  async function grantAdmission() {
    await boss.assertOwner(request.attempt, { operation: 'admission', issueId: request.issueId });
    finishQueue?.({ status: 'granted' });
    finishAdmission?.({ status: 'granted' });
    timing?.mark('boss-slot-granted', { exclusive: true });
    return { admitted: true };
  }
  async function requestBossSlot() {
    if (!timing) return requestSlot();
    return timing.bossSlotRequest(requestSlot, previous === undefined);
  }
  async function readBossTarget() {
    const target = (await boss.store.get(boss.key))?.value;
    assertStoreState(
      openForBossWait(target),
      'BOSS_CUTOFF',
      'Morning cutoff paused Merge before it acquired the delivery slot.'
    );
    return target;
  }
  function noteBossWait(target) {
    const entry = target?.queue.find(({ attempt }) => attempt === request.attempt);
    const wait = { ...bossQueueWait(target, entry, boss.store.now()), queuedAt: entry?.queuedAt };
    finishQueue ??= startQueue(entry);
    const signature = JSON.stringify(wait);
    if (signature === previous) return;
    previous = signature;
    reportBossWait(wait);
  }
  function startQueue(entry) {
    if (!entry || !timing) return;
    const phase = request.batchFinal ? 'batch-admission-queue' : 'contribution-queue';
    return timing.begin(phase, { startedAt: entry.queuedAt });
  }
  function reportBossWait(wait) {
    const changedAt = wait.changedAt ?? boss.store.now();
    timing?.mark('boss-slot-state', { ...wait, changedAt, status: 'queued' });
    progress(bossWaitMessage(wait, changedAt) + '\n', true);
  }
  let decision = await observeAdmission();
  const prepareOffered = async () => {
    if (!decision || waited || !prepare) return;
    signal.throwIfAborted();
    waited = await boss.claimPreparation(request, decision);
    await prepareClaimedOffer(waited, prepare, decision);
  };
  const wait = async (checkRestart) => {
    do {
      checkRestart?.();
      await delay(1000, undefined, { signal });
      checkRestart?.();
      decision = await observeAdmission();
    } while (!decision);
  };
  const waitForAdmission = () => (checkpoint ? checkpoint('Waiting for the Boss Merge slot.', wait) : wait());
  while (!decision?.admitted) {
    await prepareOffered();
    await waitForAdmission();
  }
}

async function prepareClaimedOffer(claimed, prepare, decision) {
  if (claimed) await prepare(decision);
}

function preparationOffer(target, { attempt, batchBranch }) {
  if (!target || target.hold) return;
  return batchPreparationOffer(target, attempt, batchBranch);
}

function batchPreparationOffer(target, attempt, batchBranch) {
  if (!batchBranch) return;
  const next = nextPreparationEntry(target, attempt, batchBranch);
  if (!next) return;
  return availablePreparationBasis(target, batchBranch);
}

function nextPreparationEntry(target, attempt, batchBranch) {
  const next = nextMerge(target);
  if (next?.attempt !== attempt || !preparesInBatch(target, next, batchBranch)) return;
  return next;
}

function availablePreparationBasis(target, batchBranch) {
  const holder = target.queue.find((entry) => entry.attempt === target.holder);
  if (!holder) return;
  return holderPreparationBasis(holder, batchBranch);
}

function holderPreparationBasis(holder, batchBranch) {
  const basis = holder.preparationBasis;
  if (!basis) return;
  if (holder.preparationClaim) return;
  if (basis.batchBranch !== batchBranch) return;
  return basis;
}

function preparesInBatch(target, entry, branch) {
  return contributionEntry(entry) && existingContributionBatch(target, entry.issue)?.branch === branch;
}

function openForBossWait(target) {
  return !target?.cutoff || usesBossBatches(target);
}

function blockingAttempt({ holder, incident, active }, writeAttempt) {
  if (incident) return holder;
  return [holder, active[0], writeAttempt].find(Boolean) ?? null;
}

function deliveryBlocker(target, now) {
  const { incident } = target;
  const writeAttempt = Object.keys(target.writes)[0];
  const ownerAttempt = blockingAttempt(target, writeAttempt);
  const ownerIssue = target.queue.find(({ attempt }) => attempt === ownerAttempt)?.issue ?? null;
  const operation = incident
    ? `Merge suspended by ownership incident ${incident.reason} for attempt ${incident.attempt}. See the diagnostic report (/api/merge-diagnostics?history)`
    : blockingOperation(target, now, ownerAttempt, writeAttempt);
  return { ownerAttempt, ownerIssue, operation };
}

function blockingOperation(target, now, ownerAttempt, writeAttempt) {
  if (writeAttempt) return 'GitHub write or reconciliation';
  if (ownerAttempt) return 'another Merge';
  if (target.hold) return 'delivery hold';
  return handoffBlocker(target, now);
}

function recoveringHolder({ deliveries = [], queue }) {
  return [...deliveries, ...queue].some((entry) => entry.restart === 'holder' && entry.state === 'paused');
}

function handoffBlocker(target, now) {
  if (recoveringHolder(target)) return 'Factory restart recovery';
  if (!usesBossBatches(target)) return morningBlocker(target, now);
}

function morningBlocker(target, now) {
  if (target.cutoff) return 'morning cutoff';
  if (tooLateForDelivery(target, now)) return 'morning handoff deadline';
}

function queueBlocker(blocker, firstWaiting, entry = {}) {
  const operation =
    blocker.operation ?? (firstWaiting && firstWaiting !== entry ? 'earlier queued contribution' : 'unknown');
  return retainWaitChange(entry.wait, { ...blocker, operation });
}

function retainWaitChange(saved = {}, wait) {
  const { changedAt, ...previous } = saved;
  return isDeepStrictEqual(previous, wait) ? saved : wait;
}

export function bossQueueWait(target = emptyTarget({}), entry, now) {
  return queueBlocker(deliveryBlocker(target, now), nextMerge(target), entry);
}

const isWaiting = ({ state }) => state === 'waiting';

function refreshBossWaits(target, now, runs) {
  const firstWaiting = nextMerge(target, runs);
  const blocker = deliveryBlocker(target, now);
  for (const entry of target.queue) {
    if (!isWaiting(entry)) {
      delete entry.wait;
      continue;
    }
    const next = queueBlocker(blocker, firstWaiting, entry);
    if (!next.changedAt) entry.wait = { ...next, changedAt: now };
  }
}

function describeBlocker(operation) {
  if (operation === 'unknown') return 'blocking operation unknown';
  return operation;
}

function describeOwner(ownerIssue, ownerAttempt) {
  const owner = ownerIssue ?? ownerAttempt;
  if (!owner) return '';
  return ' (owner ' + owner + ')';
}

function describeQueue(queuedAt) {
  if (!queuedAt) return 'Queue entry time unknown.';
  return 'Queued since ' + queuedAt + '.';
}

function bossWaitMessage({ ownerIssue, ownerAttempt, operation, queuedAt }, changedAt) {
  const blocker = describeBlocker(operation);
  return [
    'Waiting for the Boss delivery slot: ' + blocker + describeOwner(ownerIssue, ownerAttempt) + '.',
    describeQueue(queuedAt),
    'Last observed change ' + changedAt + '.',
  ].join(' ');
}

export async function assignmentFor(boss, attempt) {
  const { value: target } = await boss.store.get(boss.key);
  const entry = target.queue.find((item) => item.attempt === attempt);
  const batch = assignedBatch(target, entry);
  if (batch)
    return {
      batch,
      deferred: deferredContribution(target, entry.issue),
      previousBranches: entry.previousBranches ?? [],
    };
}

export function deferBatchContributions(boss, attempt, issue, decision) {
  return boss.update((target) => {
    const batch = requireDeferrableBatch(target, attempt, issue);
    assertStoreState(
      inputDigest([batch.tip, batch.included]) === decision.membership,
      'BOSS_BATCH_CHANGED',
      'The batch changed during failure isolation.'
    );
    (batch.rebuilds ??= []).push(decision);
    batch.deferrals ??= {};
    for (const id of decision.excluded) deferContribution(batch, id, decision);
    return batch;
  });
}

function requireDeferrableBatch(target, attempt, issue) {
  requireHolder(target, attempt);
  const batch = target.batches.find((entry) => entry.issue === issue);
  assertStoreState(
    [target.holder === attempt, !target.writes[attempt], batch?.sealedAt, !batch?.delivery].every(Boolean),
    'BOSS_BATCH_CHANGED',
    'Reconcile the Boss batch before deferring a contribution.'
  );
  return batch;
}

function deferContribution(batch, id, { culprit, failure }) {
  const contribution = batch.included[id];
  assertStoreState(contribution, 'BOSS_BATCH_CHANGED', 'The deferred contribution is no longer in the batch.');
  delete batch.included[id];
  const checks = failure.checks.join(', ');
  batch.deferrals[id] = {
    contribution,
    deferralId: batch.issue + ':' + failure.head,
    checks: failure.checks,
    reason:
      id === culprit
        ? 'After repair stopped, removing this contribution cleared ' +
          checks +
          '. A replacement must pass those checks.'
        : 'This contribution requires ' + culprit + ', which Boss deferred after ' + checks + ' failed.',
  };
}

export async function deliverBatch(boss, issue, delivery) {
  const issueNumber = await batchIssueNumber(boss.store, issue);
  await boss.update(
    (target) => {
      const batch = target.batches?.find((entry) => entry.issue === issue);
      assertStoreState(batch?.sealedAt, 'BOSS_BATCH_OPEN', 'This Boss batch is not sealed.');
      assertStoreState(!batch.killed, 'BOSS_BATCH_KILLED', 'This Boss batch was killed.');
      if (batch.delivery) {
        assertStoreState(
          inputDigest(batch.delivery) === inputDigest(delivery),
          'BOSS_BATCH_DELIVERED',
          'The batch already has a different delivery receipt.'
        );
      } else batch.delivery = delivery;
      return batch;
    },
    (_, batch) => [
      batchMergeWrite(boss, batch, delivery.pr, 'started', issueNumber),
      batchMergeWrite(boss, batch, delivery.pr, 'finished', issueNumber),
    ]
  );
}

export function bossContributionForIssue(target, issue) {
  if (target && usesBossBatches(target)) return contributionStatus(target, issue);
}

function contributionStatus(target, issue) {
  const integrated = batchForIssue(target, issue);
  const holding = contributionHoldingStatus(target, issue, integrated);
  if (holding) return holding;
  const entry = target.queue.find((item) => item.issue === issue);
  const batch = integrated ?? nonIntegratedBatch(target, issue, entry);
  if (!batch) return;
  return {
    issue: batch.issue,
    ...sourceIssue(batch, issue),
    branch: batch.branch,
    branches: contributionBranches(batch, entry),
    status: integrationStatus(batch, integrated),
    delivery: contributionDelivery(batch.delivery, target.branch),
    issueReady: Boolean(batch.issueReady),
  };
}

function nonIntegratedBatch(target, issue, entry) {
  return assignedBatch(target, entry) ?? manualBatchForIssue(target, issue);
}

function sourceIssue(batch, issue) {
  const origin = contributionOrigin(batch, batch.included[issue]);
  return origin.issue === batch.issue ? {} : { sourceIssue: origin.issue };
}

function contributionHoldingStatus(target, issue, integrated) {
  if (integrated) return;
  if (waitingForBatchCarryover(target, issue))
    return {
      status: 'Waiting for next batch',
      reason: 'Boss will carry this contribution into a new batch when the delivery queue next drains.',
    };
  if (removedBossContribution(target, issue))
    return {
      status: 'Removed from batch',
      reason: 'This issue’s contribution was retained. Drag the issue onto an open Boss batch to add it back.',
    };
  return deferredStatus(deferredContribution(target, issue));
}

function contributionDelivery(delivery, branch) {
  if (delivery) return { branch, ...delivery };
}

function deferredStatus(deferred) {
  if (!deferred) return;
  const { batch, deferralId, reason } = deferred;
  return {
    issue: batch.issue,
    branch: batch.branch,
    branches: [batch.branch],
    issueReady: Boolean(batch.issueReady),
    status: 'Deferred',
    deferralId,
    reason,
  };
}

function integrationStatus(batch, integrated) {
  if (integrated) return batch.delivery ? 'Delivered' : 'Integrated';
}

function contributionBranches(batch, entry) {
  return [batch.branch, ...(entry?.previousBranches ?? [])];
}

function namedFinalBatch(target, issue) {
  return savedBatches(target).find((batch) => batch.issue === issue && availableForFinalMerge(batch));
}

function availableForFinalMerge({ closed, killed, delivery, included }) {
  return !closed && !killed && (delivery || Object.keys(included).length > 0);
}

export function automaticBossBatches(target, runs) {
  return savedBatches(target).filter((batch) => !batch.stoppedAttempt && readyForFinalMerge(target, batch, runs));
}

export function canScheduleFinalBatch(target) {
  return [target, !target?.hold, target?.active.length === 0, !Object.keys(target?.writes ?? {}).length].every(Boolean);
}

function pendingDeliveryWork(target, runs) {
  return [
    target.active.length,
    target.queue.some((entry) => eligibleWaiting(target, entry, runs)),
    automaticBossBatches(target, runs).length,
  ].some(Boolean);
}

function noteCarryoverWork(target, runs) {
  const waiting = savedBatches(target).filter(({ carryoverDrain }) => carryoverDrain === 'waiting');
  if (waiting.length && pendingDeliveryWork(target, runs)) armBatchCarryovers(waiting);
}

function savedBatches(target) {
  return target?.batches ?? [];
}

function clearIncident(target, attempt) {
  if (target.incident?.attempt === attempt && !target.writes[attempt]) delete target.incident;
}

function auditContext(read, scope, capacity, event) {
  const previous = read?.value ?? emptyTarget(scope);
  validateTarget(previous, scope);
  const issue = previous.queue.find((item) => item.attempt === event?.attempt)?.issue;
  const { deliveryGroups = {} } = previous;
  const priorGroupIds = new Set(Object.keys(deliveryGroups));
  return { previous, priorGroupIds, before: snapshot(previous), audit: { capacity, issue, ...event } };
}

function checkedResult(result) {
  if (result?.denied) throw result.denied;
  return result;
}

function matchesClaim(owner, read) {
  if (!read) return false;
  const claim = read.value;
  return [
    owner.attempt === claim.attemptId,
    owner.runner === claim.runnerId,
    owner.claim === inputDigest(claim.token ?? null),
    !claim.stopRequested,
  ].every(Boolean);
}

function observeAdvance(target, { target: tip }) {
  const previous = target.owner.tip;
  target.owner.tip = tip;
  if (!previous || previous === tip) return;
  return { movement: snapshot(target).warnings.length ? 'unattributed' : 'external target advance' };
}

function decision(result) {
  if (result === false) return 'waiting';
  return outcomeReason(result ?? {});
}

function outcomeReason({ movement, denied } = {}) {
  return movement ?? denied?.code ?? 'accepted';
}

function deliveryOwned(entry, attempt, target) {
  return [
    entry?.attempt === attempt,
    entry?.state === 'held',
    deliveryTurn(target, entry?.issue),
    !publicationSuspended(target),
  ].every(Boolean);
}

function publicationSuspended(target) {
  return target.hold || target.incident || publicationConflict(target) || Object.keys(target.writes).length;
}

function normalizeLegacyHolders(target, entries) {
  delete target.mergeSlots;
  const held = entries.filter((item) => item.state === 'held');
  if (held.some((item) => item.groupId)) return;
  for (const item of held.slice(1)) {
    item.state = 'waiting';
    item.solo = true;
  }
}

function restorePublication({ deliveryGroups = {}, deliveries, owner, hold, incident, writes }, entry, now) {
  const group = deliveryGroups[entry.groupId];
  if (
    [
      group?.publicationPending,
      !group?.pr,
      !owner,
      !hold,
      !incident,
      !Object.keys(writes).length,
      !deliveries.some((row) => row.state === 'held'),
    ].every(Boolean)
  ) {
    entry.state = 'held';
    group.resumedAt = now;
    group.retries++;
  }
}

function reserveDelivery(target, request, now) {
  const entry = deliveryEntry(target, request, now);
  if (entry.state === 'member') return true;

  restorePublication(target, entry, now);
  if (entry.state === 'held') return resumeHolder(target, entry, now);
  return deliveryOpen(target, now) && admitDelivery(target, entry, now);
}

function resumeHolder(target, entry, now) {
  if (!deliveryOwned(entry, entry.attempt, target)) return false;
  if (!entry.groupId && entry.candidate) selectGroup(target, [entry], now);
  return true;
}

function requireClaimRecords(entries) {
  if (!entries.some((entry) => entry.claim)) return;
  const missing = entries.find((entry) => !entry.claim && !entry.ticketId);
  if (missing) throw storeFailure('BOSS_NOT_OWNER', 'Restore the missing Publish claim for ' + missing.issue + '.');
}

function requireRecoveryEntry(target, entry = {}, recovery, attempt, issue) {
  if (!recovery) return;
  const { deliveryGroups = {} } = target;
  const { members = [], pr, receipt } = deliveryGroups[recovery.groupId] ?? {};
  const original = [
    entry.attempt === recovery.attempt,
    entry.claim === recovery.claim,
    entry.runner === recovery.runner,
  ].every(Boolean);
  assertStoreState(
    [
      members.includes(issue),
      !pr,
      !receipt,
      entry.groupId === recovery.groupId,
      original || entry.attempt === attempt,
    ].every(Boolean),
    'BOSS_MEMBERSHIP',
    'Shared Publish changed for ' + issue + '. Review the selected group before retrying.'
  );
}

function deliveryEntry(
  target,
  {
    issueId: issue,
    attempt,
    blockId,
    title = issue,
    candidate,
    solo,
    soloReason,
    runner,
    claim,
    recovery,
    playbackGeneration,
  },
  now
) {
  const entries = (target.deliveries ??= []);
  normalizeLegacyHolders(target, entries);
  let entry = entries.find((item) => item.issue === issue);
  requireRecoveryEntry(target, entry, recovery, attempt, issue);
  if (!entry) {
    entry = { issue, queuedAt: now, state: 'waiting' };
    entries.push(entry);
  }
  requireSettledMerge(target, entry, attempt);
  handoffDelivery(entry, attempt, runner);
  requeuePublished(target, entry, now);
  adoptTicket(target, entry, candidate);
  resumeReservation(entry);
  Object.assign(entry, { attempt, blockId, title, runner, claim, playbackGeneration });
  if (candidate) {
    registerCandidate(entry, candidate, solo);
    noteRegistration(target, entry, soloReason);
  }
  return entry;
}

function requeuePublished({ deliveryGroups = {}, deliveries }, entry, now) {
  const group = deliveryGroups[entry.groupId];
  if (![entry.state === 'paused', group?.pr].every(Boolean)) return;
  assertStoreState(!group.slotReview, 'BOSS_UNCERTAIN_MERGE', group.slotReview);
  if (entry.restart) return;
  entry.queuedAt = now;
  entry.requeuedAt = now;
  deliveries.splice(deliveries.indexOf(entry), 1);
  deliveries.push(entry);
}

function requireSettledMerge({ deliveryGroups = {}, holder }, entry, attempt) {
  assertStoreState(
    ![holder, holder === entry.attempt, holder !== attempt].every(Boolean),
    'BOSS_NOT_OWNER',
    'The current Merge attempt still owns this delivery.'
  );
  const group = deliveryGroups[entry.groupId];
  if (group?.mergeIntent && group.leader === entry.issue)
    throw storeFailure('BOSS_UNCERTAIN_MERGE', 'Wait for confirmation of the original shared merge.');
}

function adoptTicket(target, entry, candidate) {
  if (entry.ticketId) {
    assertStoreState(
      [
        target.deliveryGroups[entry.groupId].pr,
        entry.candidate.commit === candidate?.commit,
        entry.candidate.workAttempt === candidate?.workAttempt,
      ].every(Boolean),
      'BOSS_MEMBERSHIP',
      'The selected Work attempt changed.'
    );
    delete entry.ticketId;
  }
}

function resumeReservation(entry) {
  delete entry.blocked;
  if (entry.restart) entry.state = 'waiting';
}

function handoffDelivery(entry, attempt, runner) {
  assertStoreState(
    ![entry.attempt === attempt, entry.runner, entry.runner !== runner].every(Boolean),
    'BOSS_NOT_OWNER',
    'Delivery runner changed.'
  );
  assertStoreState(!entry.retired?.includes(attempt), 'BOSS_NOT_OWNER', 'The previous delivery attempt has stopped.');
  if ([entry.attempt, entry.attempt !== attempt].every(Boolean)) (entry.retired ??= []).push(entry.attempt);
}

function registerCandidate(entry, candidate, solo) {
  if (entry.state === 'paused') entry.state = 'waiting';
  if (!entry.groupId) Object.assign(entry, { candidate, solo: Boolean(solo || entry.solo) });
  else
    assertStoreState(
      entry.candidate.branch === candidate.branch,
      'BOSS_MEMBERSHIP',
      'Restore the original delivery branch before resuming.'
    );
}

function deliveryCutoff(target, now) {
  return !usesBossBatches(target) && (target.cutoff || atMorningCutoff(target, now));
}

function deliveryOpen(target, now) {
  if ([target.hold, suspendAdmission(target)].some(Boolean)) return false;
  assertStoreState(!deliveryCutoff(target, now), 'BOSS_CUTOFF', 'Morning cutoff paused delivery.');
  return usesBossBatches(target) || !tooLateForDelivery(target, now);
}

function batchable(entry) {
  return entry?.candidate && !entry.solo && !entry.groupId;
}

function waitingDeliveries({ deliveries = [], queue = [] }) {
  if (queue.some((item) => item.restart === 'holder' && !deliveries.some((slot) => slot.issue === item.issue)))
    return [];
  if (deliveries.some((item) => item.state === 'held')) return [];
  const pending = deliveries.filter(pendingTurn).sort(byRestart);
  const recovering = pending.findIndex((item) => item.state === 'paused');
  return recovering < 0 ? pending : pending.slice(0, recovering);
}

function refreshFillDeadline(target, now) {
  if (!batchable(waitingDeliveries(target)[0])) {
    delete target.fillDeadline;
    return;
  }
  if ([target.fillDeadline, deliveryCutoff(target, now)].some(Boolean)) return;
  if (deliveryOpen(target, now)) target.fillDeadline = Date.parse(now) + 30_000;
}

function admitGroup(target, waiting, entry, now) {
  if (waiting[0].ticketId) return false;
  const { maxIssuesPerPr = 5, fillDeadline = Infinity } = target;
  const limit = Math.min(maxIssuesPerPr, claimLimit);
  const { members, capacityReached } = readySelection(waiting, maxIssuesPerPr, fillDeadline);
  if (members.length < limit && Date.parse(now) < fillDeadline) return false;
  members.forEach((member) => delete member.restart);
  waiting[0].state = 'held';
  selectGroup(target, members, now, capacityReached);
  return members.includes(entry);
}

function admitDelivery(target, entry, now) {
  const waiting = waitingDeliveries(target);
  const leader = waiting[0];
  if (batchable(leader)) return admitGroup(target, waiting, entry, now);
  if (leader !== entry) return false;
  delete entry.restart;
  entry.state = 'held';
  if (!entry.groupId) selectGroup(target, [entry], now);
  else {
    const group = target.deliveryGroups[entry.groupId];
    group.resumedAt = now;
    group.retries++;
  }
  return true;
}

// Reserve one playback decision and one claim per member, plus target, history and migration gate.
const claimLimit = 48;

function waitingMembers(target) {
  const { maxIssuesPerPr = 5, fillDeadline } = target;
  const waiting = waitingDeliveries(target);
  if (!batchable(waiting[0])) return [];
  return readyMembers(waiting, maxIssuesPerPr, fillDeadline);
}

function retimeDelivery(entry, order) {
  return entry.state === 'waiting' && !entry.restart && !entry.requeuedAt && order.has(entry.issue);
}

export function orderDeliveryEntries(entries, tickets) {
  const order = new Map(tickets.map(({ issueId, requestedAt }, index) => [issueId, { requestedAt, index }]));
  for (const entry of entries) {
    if (retimeDelivery(entry, order)) entry.queuedAt = order.get(entry.issue).requestedAt;
  }
  const position = (item) => order.get(item.issue)?.index ?? -1;
  entries.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || position(a) - position(b));
}

export function readyMembers(waiting, limit, deadline = Infinity) {
  return readySelection(waiting, limit, deadline).members;
}

function readySelection(waiting, limit, deadline) {
  const members = [waiting[0]];
  // A queued member fences the Run queue plus its claim, flow and catalog entry.
  let remaining = claimLimit * 2 - 2 - Number(waiting.some((item) => item.ticketId));
  for (const entry of waiting.slice(1, limit)) {
    if ([!batchable(entry), Date.parse(entry.queuedAt) > deadline].some(Boolean)) break;
    remaining -= 2 + 2 * Number(Boolean(entry.ticketId));
    if (remaining < 0) return { members, capacityReached: true };
    members.push(entry);
  }
  return { members, capacityReached: false };
}

function selectGroup(target, waiting, now, capacityReached = false) {
  if (!waiting[0].candidate) return;
  const id = randomUUID();
  const first = waiting[0];
  const selected = waiting.map((entry) => {
    const { issue, title, queuedAt, candidate } = entry;
    entry.groupId = id;
    if (entry !== first) entry.state = 'member';
    return { issue, title, queuedAt, candidate };
  });
  (target.deliveryGroups ??= {})[id] = {
    id,
    repository: target.repository,
    branch: target.branch,
    leader: first.issue,
    selected,
    members: selected.map((item) => item.issue),
    admittedAt: now,
    selection: selectionRecord(target, first, selected, capacityReached),
    retries: 0,
    repairs: 0,
  };
}

function groupFor({ deliveries = [], deliveryGroups = {} } = {}, request) {
  const entry = deliveries.find((item) => item.issue === request.issueId && item.attempt === request.attempt);
  const group = deliveryGroups[entry?.groupId];
  if (!group) return;
  const leader = deliveries.find((item) => item.issue === group.leader);
  return { ...group, state: leader.state === 'paused' ? 'paused' : entry.state };
}

export function cancelRestart({ deliveries = [], queue }, issue, attempt) {
  for (const entry of [...deliveries, ...queue]) {
    if (entry.issue === issue && entry.attempt === attempt) delete entry.restart;
  }
}

function reserveRestart(entry) {
  entry.restart ??= ['held', 'active'].includes(entry.state) ? 'holder' : 'waiting';
  entry.state = 'paused';
  entry.retired = [...new Set([...(entry.retired ?? []), entry.attempt])];
}

function releaseReservation(target, attempt, runner, { restart, blocked } = {}) {
  const entry = target.deliveries?.find(
    (item) => item.attempt === attempt && [undefined, item.runner].includes(runner)
  );
  if (!entry) return;
  if (pendingState(entry) === 'recovering') return;
  if ([restart, ['held', 'waiting'].includes(entry.state)].every(Boolean)) return reserveRestart(entry);
  delete entry.restart;
  releaseGroup(target, entry, blocked);
}

function releaseGroup(target, entry, blocked) {
  if (blocked) entry.blocked = true;
  if ([entry.regroup, !entry.groupId].every(Boolean)) return;
  if (!entry.groupId) target.deliveries = target.deliveries.filter((item) => item !== entry);
  else pauseGroup(target.deliveryGroups[entry.groupId], entry);
}

function deliveryMetrics(group, now) {
  return {
    batchSize: group.members.length,
    verificationMs: group.verificationMs ?? 0,
    retries: group.retries,
    repairs: group.repairs,
    issues: group.selected
      .filter((item) => group.members.includes(item.issue))
      .map(({ issue, queuedAt }) => ({
        issue,
        waitMs: Date.parse(group.admittedAt) - Date.parse(queuedAt),
        totalMs: Date.parse(now) - Date.parse(queuedAt),
      })),
  };
}

function ownsGroup(entry, request, target, runner) {
  return [
    deliveryOwned(entry, request.attempt, target),
    entry?.runner === runner,
    [undefined, entry?.groupId].includes(request.groupId),
  ].every(Boolean);
}

function recordDelivery(target, request, patch, now, runner) {
  const entry = target.deliveries?.find((item) => item.issue === request.issueId);
  assertStoreState(ownsGroup(entry, request, target, runner), 'BOSS_NOT_OWNER', 'Delivery group ownership changed.');
  const group = target.deliveryGroups[entry.groupId];
  if (patch.members) requireMembership(group, patch);
  if (patch.pr) {
    confirmPublication(group, patch.pr, now);
    recordPublication(group, patch.beforePublish);
  }
  applyDeliveryUpdate(group, patch);
  updateProgress(target, group, patch, now);
  if ([group.receipt, !group.members.length].some(Boolean)) completeDelivery(target, group, now);
  return group;
}

function requireMembership(group, patch) {
  const expected = group.selected.map((item) => item.issue).filter((issue) => !patch.conflicts?.[issue]);
  const valid = patch.members.length ? isDeepStrictEqual(expected, patch.members) : patch.conflicts?.[group.leader];
  assertStoreState(!group.pr && valid, 'BOSS_MEMBERSHIP', 'Delivery membership changed.');
}

function confirmPublication(group, pr, now) {
  assertStoreState(!group.pr || pr.pr === group.pr.pr, 'BOSS_MEMBERSHIP', 'Resume the original shared pull request.');
  delete group.publicationPending;
  group.publishedAt ??= now;
}

function applyDeliveryUpdate(group, patch) {
  for (const key of [
    'pr',
    'publicationPending',
    'draft',
    'draftIntent',
    'pendingAssembly',
    'assembly',
    'assemblyRepairs',
    'assemblyStep',
    'members',
    'conflicts',
    'activity',
    'failingChecks',
    'verificationMs',
    'retries',
    'repairs',
    'receipt',
  ]) {
    if (Object.hasOwn(patch, key)) group[key] = patch[key];
  }
}

function completeDelivery(target, group, now) {
  group.finishedAt = now;
  group.memberAttempts = {};
  group.metrics = deliveryMetrics(group, now);
  const archive = (target.deliveryArchive ??= {});
  const { conflicts = {} } = group;
  target.deliveries = target.deliveries.filter((entry) => {
    if (entry.groupId !== group.id) return true;
    group.memberAttempts[entry.issue] = entry.attempt;
    const conflict = conflicts[entry.issue];
    if ([group.receipt, conflict].some(Boolean)) {
      const key = inputDigest([entry.issue, conflict ? entry.attempt : entry.candidate.commit]);
      archive[key] = group.id;
      return false;
    }
    delete entry.groupId;
    entry.state = 'waiting';
    return true;
  });
  delete target.deliveryGroups[group.id];
}

function archivedGroup(target, { issueId, candidate, attempt }) {
  const archive = target?.deliveryArchive;
  if ([archive, candidate].every(Boolean))
    return archive[inputDigest([issueId, candidate.commit])] ?? archive[inputDigest([issueId, attempt])];
}

function archiveReceipt(event, result, checks, effects) {
  if (event?.recordDelivery && result.finishedAt) {
    const key = 'boss/deliveries/' + result.id;
    checks.push({ key, revision: null });
    effects.push({ key, value: result });
  }
}

export class BossDelivery {
  constructor(coordination, repository, branch, observeCandidates, checkReady) {
    this.observeCandidates = observeCandidates;
    this.checkReady = checkReady;
    this.store = coordination;
    this.scope = { repository: repository.toLowerCase(), branch };
    this.key = deliveryTargetKey(this.scope);
  }

  async update(change, effect = () => undefined, checkRuns = false, event) {
    const failure = coordinationFailure(this.store);
    assertStoreState(!failure, 'BOSS_COORDINATION', 'Merge coordination ' + failure + '. Delivery suspended.');
    const { read, runs, expected, capacity } = await this.updateBasis(checkRuns);
    const { previous, priorGroupIds, before, audit } = auditContext(read, this.scope, capacity, event);
    const mutation = await this.authorizeClaim(previous, audit, expected, change);
    const { target, result, changed, revision } = changeTarget(read, this.scope, mutation, this.store, runs);
    if (![changed, audit.always].some(Boolean)) return result;
    await observeSelection(this, target, priorGroupIds);
    const { checks, effects } = await newMessages(this.store, [effect(target, result)].flat());
    if ([event, before.warnings.length].some(Boolean))
      effects.push(
        history(this, target, before, {
          ...audit,
          reason: decision(result),
        })
      );
    archiveReceipt(event, result, checks, effects);
    if (!(await this.save(revision, target, [...expected, ...checks], effects)))
      return this.update(change, effect, checkRuns, event);
    return checkedResult(result);
  }

  async authorizeClaim(target, event, expected, change) {
    if (event.path === 'delivery') {
      const key = 'claims/' + event.issue;
      const claim = await this.store.get(key);
      expected.push({ key, revision: readRevision(claim) });
      this.checkDeliveryClaim(claim, event);
      if (event.request) return this.authorizeGroup(target, event.request, expected, change);
      return change;
    }
    return this.authorizeMergeClaim(target?.owner, event, expected, change);
  }

  async authorizeGroup(target, request, expected, change) {
    if (archivedGroup(target, request)) return () => true;
    const selection = await this.prepareSelection(target, request, expected, change);
    const waiting = waitingMembers(selection.target);
    const held = await checkRegistration(this.store, request, waiting, expected);
    if (held.length)
      return (current) => {
        for (const id of held) holdMember(current, id);
        return false;
      };
    return this.selectClaimed(waiting, request, expected, selection.change);
  }

  async selectClaimed(waiting, request, expected, change) {
    const others = waiting.filter((entry) => entry.issue !== request.issueId && entry.claim);
    if ([waiting.length === claimLimit, !waiting.some((entry) => entry.issue === request.issueId)].every(Boolean))
      return (current) => {
        deliveryEntry(current, request, this.store.now());
        return false;
      };
    const stale = await this.staleDeliveryClaims(others, expected);
    if (!stale.length) return change;
    return (current) => {
      current.staleDeliveries = [
        ...new Set([...(current.staleDeliveries ?? []), ...stale.map((entry) => entry.issue)]),
      ];
      current.deliveries = current.deliveries.filter((entry) => !stale.some((item) => item.issue === entry.issue));
      const now = this.store.now();
      refreshFillDeadline(current, now);
      deliveryEntry(current, request, now);
      return false;
    };
  }

  async staleDeliveryClaims(others, expected) {
    if (!others.length) return [];
    const keys = others.map((entry) => 'claims/' + entry.issue);
    const claims = await this.store.getMany(keys);
    return others.filter((entry, i) => {
      expected.push({ key: keys[i], revision: readRevision(claims[i]) });
      return !matchesClaim(entry, claims[i]);
    });
  }

  async readyDeliveries() {
    const [read, run] = await this.store.getMany([this.key, bossRunKey]);
    const ready = await readyEntries(this, read?.value ?? {}, run?.value.entries ?? [], Infinity);
    return ready.map((item) => item.entry);
  }

  async prepareSelection(target, request, expected, change) {
    const { deliveries: entries = [], maxIssuesPerPr = 5 } = target;
    if (
      [!this.checkReady, entries.some((item) => item.state === 'held'), suspendAdmission(target), target.hold].some(
        Boolean
      )
    )
      return { target, change };
    const run = await this.store.get(bossRunKey);
    if (!run) return { target, change };
    const tickets = run.value.entries;
    const ready = await readyEntries(this, target, tickets, Math.min(maxIssuesPerPr, claimLimit));
    if (!ready.length) return { target, change };
    expected.push({ key: bossRunKey, revision: run.revision });
    const combined = { ...target, deliveries: entries.map((item) => ({ ...item })) };
    deliveryEntry(combined, { ...request, runner: this.store.runnerId }, this.store.now());
    const deliveries = combined.deliveries;
    deliveries.push(...ready.map((item) => item.entry));

    orderDeliveryEntries(deliveries, tickets);
    return {
      target: combined,
      change: (current) => {
        current.deliveries = deliveries;
        const result = change(current);
        expected.push(...ready.filter((item) => item.entry.groupId).flatMap((item) => item.checks));
        current.deliveries = deliveries.filter((item) => !item.ticketId || item.groupId);
        return result;
      },
    };
  }

  async authorizeMergeClaim(owner, event, expected, change) {
    if (![owner?.claim, event.always].every(Boolean)) return change;
    const key = 'claims/' + owner.issue;
    const claim = await this.store.get(key);
    expected.push({ key, revision: readRevision(claim) });
    if (matchesClaim(owner, claim)) return change;
    return (target) => {
      target.incident = { attempt: owner.attempt, reason: 'Stale issue claim' };
      return { denied: storeFailure('BOSS_NOT_OWNER', 'The issue claim changed during Merge.') };
    };
  }

  async updateBasis(checkRuns) {
    if (!checkRuns) return { read: await this.store.get(this.key), expected: [] };
    const [read, run] = await this.store.getMany([this.key, bossRunKey]);
    return {
      read,
      capacity: run ? run.value.limit : null,
      runs: await this.batchRuns(run ?? null),
      expected: [{ key: bossRunKey, revision: readRevision(run) }],
    };
  }

  async batchRuns(run) {
    const entries = (run === undefined ? await this.store.get(bossRunKey) : run)?.value.entries ?? [];
    const legacy = entries.filter((entry) => entry.blockId && !Object.hasOwn(entry, 'batchTarget'));
    if (!legacy.length) return entries;
    const flows = await this.store.getMany(legacy.map(({ issueId }) => 'flows/' + issueId));
    const targets = new Map(
      legacy.map(({ id, blockId }, index) => [id, legacyBatchRun(flows[index]?.value ?? {}, blockId)])
    );
    return entries.map((entry) => (targets.has(entry.id) ? { ...entry, batchTarget: targets.get(entry.id) } : entry));
  }

  async save(revision, target, checks = [], effects = []) {
    try {
      await this.store.commit(
        randomUUID(),
        [
          { key: this.key, revision },
          ...checks,
          ...effects.filter(({ key }) => key.startsWith('boss/history/')).map(({ key }) => ({ key, revision: null })),
        ],
        [{ key: this.key, value: target }, ...effects]
      );
      return true;
    } catch (error) {
      if (error.code !== 'STORE_CONFLICT') throw error;
      return false;
    }
  }

  setMaxIssuesPerPr(limit) {
    assertStoreState(
      Number.isSafeInteger(limit) && limit > 0,
      'BOSS_INVALID_LIMIT',
      'Maximum issues per PR must be a positive whole number.'
    );
    return this.update((target) => {
      target.maxIssuesPerPr = limit;
      delete target.mergeSlots;
      return limit;
    });
  }

  async deliveryGroup(request) {
    const target = (await this.store.get(this.key))?.value;
    const id = archivedGroup(target, request);
    if (!id) return groupFor(target, request);
    const { value } = await this.store.get('boss/deliveries/' + id);
    const { conflicts = {} } = value;
    return { ...value, state: conflicts[request.issueId] ? 'conflict' : 'delivered' };
  }

  deliveryEvent({ claim, attempt, issueId: issue }) {
    return { path: 'delivery', claim, attempt, issue };
  }

  async requestDelivery(request) {
    return (await this.pollDelivery(request)).admitted;
  }

  async pollDelivery(request) {
    const owned = { ...request, runner: this.store.runnerId };
    let state;
    const reserve = (target) => {
      state = target;
      return reserveDelivery(target, owned, this.store.now());
    };
    const admitted = await this.update(reserve, undefined, false, {
      ...this.deliveryEvent(request),
      request: owned,
    });
    const remaining = state?.fillDeadline - Date.parse(this.store.now());
    return { admitted, retryMs: remaining > 0 ? Math.min(remaining, 1000) : 1000 };
  }

  updateDelivery(request, patch) {
    return this.update(
      (target) => recordDelivery(target, request, patch, this.store.now(), this.store.runnerId),
      undefined,
      false,
      {
        ...this.deliveryEvent(request),
        recordDelivery: true,
      }
    );
  }

  async regroupEntry(request) {
    const read = await this.store.get(this.key);
    const entry = read?.value.deliveries?.find((row) => row.issue === request.issueId);
    if (entry?.regroup) return entry;
  }

  finishRegroup(issueId, id) {
    return this.update((target) => {
      const entry = target.deliveries?.find((row) => row.issue === issueId);
      assertStoreState(entry?.regroup?.id === id, 'BOSS_MEMBERSHIP', 'The delivery group changed again.');
      delete entry.regroup;
    });
  }

  holdMember(issueId) {
    return this.update((target) => holdMember(target, issueId));
  }

  pauseDelivery(request, options) {
    return this.update(
      (target) => releaseReservation(target, request.attempt, this.store.runnerId, options),
      undefined,
      false,
      this.deliveryEvent(request)
    );
  }

  async staleMembers(group, members) {
    const target = (await this.store.get(this.key)).value;
    const current = target.deliveryGroups[group.id] ?? {};
    assertStoreState(
      [
        current.leader === group.leader,
        isDeepStrictEqual(current.selected, group.selected),
        isDeepStrictEqual(current.members, group.members),
        !current.pr,
      ].every(Boolean),
      'BOSS_MEMBERSHIP',
      'Selected delivery changed for ' + group.leader + '. Review the group.'
    );
    const entries = members.map((id) => {
      const entry = target.deliveries.find((row) => row.issue === id && row.groupId === group.id);
      const selected = group.selected.find((row) => row.issue === id);
      assertStoreState(
        entry && isDeepStrictEqual(entry.candidate, selected?.candidate),
        'BOSS_NOT_OWNER',
        'Selected delivery changed for ' + id + '. Restore the selected candidate.'
      );
      return entry;
    });
    requireClaimRecords(entries);
    return this.staleDeliveryClaims(
      entries.filter((entry) => entry.claim),
      []
    );
  }

  async assertMembers(group, members) {
    const [stale] = await this.staleMembers(group, members);
    if (stale)
      throw storeFailure(
        'BOSS_NOT_OWNER',
        'Selected member ownership changed for ' + stale.issue + '. Check the active runner and retry Publish.'
      );
  }

  async assertDelivery(request) {
    const { issueId } = request;
    const [read, claim] = await this.store.getMany([this.key, 'claims/' + issueId]);
    const { value: target } = read ?? {};
    const entry = target?.deliveries?.find((item) => item.issue === issueId);
    assertStoreState(
      ownsGroup(entry, request, target, this.store.runnerId),
      'BOSS_NOT_OWNER',
      'Publication was suspended or lost its merge slot.'
    );
    this.checkDeliveryClaim(claim, request);
  }

  async checkQueuedMembers(group) {
    if (group.pr || group.receipt) return;
    const target = (await this.store.get(this.key)).value;
    if (!target.deliveries.some((item) => item.ticketId && item.groupId === group.id)) return;
    const run = await this.store.get(bossRunKey);
    await requireQueuedMembers(this, target, group, run.value.entries);
  }

  checkDeliveryClaim(read, { attempt, claim }) {
    if (!read && !claim) return;
    const runner = this.store.runnerId;
    assertStoreState(
      matchesClaim({ attempt, runner, claim }, read),
      'BOSS_NOT_OWNER',
      'Delivery ownership changed. Refresh the issue.'
    );
  }

  releaseDelivery(attempt, options) {
    return this.update((target) => releaseReservation(target, attempt, this.store.runnerId, options));
  }

  enable({ batching = false } = {}) {
    return this.update((target) => {
      target.managed = true;
      target.batching = batching && target.branch === bossBatchTarget;
      return target;
    });
  }

  async hasLegacyAssignment(issueId) {
    const target = (await this.store.get(this.key))?.value;
    return target?.batches?.some((batch) => pendingAssignment(batch, issueId));
  }

  reserveWorkBatch(issueId, generation) {
    return this.update((target) => reserveBatchWork(target, issueId, generation, this.store.now()));
  }

  async requireWorkBatch(issueId, generation, batchId) {
    const { value: { batches = [] } = {} } = (await this.store.get(this.key)) ?? {};
    const { id, sealedAt, workReservations = {} } = batches.find((batch) => batch.id === batchId) ?? {};
    assertStoreState(
      [id === batchId, !sealedAt, workReservations[issueId] === generation].every(Boolean),
      'BOSS_BATCH_CLOSED',
      'The assigned Boss batch changed before Work started. Retry to pick up the current batch.'
    );
  }

  admission(issue, attempt, publishedAt, batchFinal) {
    return this.requestSlot({ issueId: issue, attempt, publishedAt, batchFinal, blockId: 'merge' });
  }

  async requestSlot(request) {
    const failure = coordinationFailure(this.store);
    assertStoreState(!failure, 'BOSS_COORDINATION', 'Merge coordination ' + failure + '. Delivery suspended.');
    const claim = await this.store.get('claims/' + request.issueId);
    if (claim?.value.attemptId === request.attempt && claim.value.token)
      request = { ...request, claim: inputDigest(claim.value.token) };
    const id = slotRequestId(this.scope, request.attempt);
    const now = this.store.now();
    return mergeStoreContext({ phase: 'boss-slot-request', receiptId: 'boss/messages/' + id }, () =>
      this.update(
        (target, runs) => admit(target, request, this.store.now(), id, runs, this.store.runnerId),
        (target, admitted) => acceptedRequestMessage(target, request, id, now, admitted),
        true,
        { path: 'admission', attempt: request.attempt, details: request }
      )
    );
  }

  setPreparationBasis(attempt, basis) {
    return this.update((target) => updatePreparationBasis(target, attempt, basis));
  }

  claimPreparation(request, basis) {
    return this.update((target) => {
      if (!isDeepStrictEqual(preparationOffer(target, request), basis)) return false;
      const holder = target.queue.find((entry) => entry.attempt === target.holder);
      holder.preparationClaim = request.attempt;
      return true;
    });
  }

  remove(issue, attempt, closed) {
    return this.update((target) => {
      const entry = target.queue.find((item) => item.issue === issue && item.attempt === attempt);
      if (!entry) return;
      assertStoreState(
        canRemoveBossEntry(target, entry, closed),
        'BOSS_QUEUE_BUSY',
        'Finish or stop the active merge and reconcile any uncertain GitHub write before removing it.'
      );
      if (entry.state === 'waiting') (target.removedWaiting ??= []).push(attempt);
      cancelRestart(target, issue, attempt);
      releaseAttempt(target, attempt, false);
    });
  }

  async contribution(issue) {
    const target = (await this.store.get(this.key))?.value;
    return bossContributionForIssue(target, issue);
  }

  async contributionBatch(issue, receipt) {
    const target = (await this.store.get(this.key))?.value;
    return (
      savedBatches(target).find((batch) => retainsContribution(batch, issue, receipt)) ??
      removedContributionBatch(target, issue, receipt)
    );
  }

  async batch(issue, { final = false } = {}) {
    const target = (await this.store.get(this.key))?.value;
    if (final) return namedFinalBatch(target, issue);
    return target?.batches?.find((batch) => batch.issue === issue);
  }

  async killBatch({ issueId, batchId, attemptId, operationId, expected, writes }) {
    const { target, revision, batch } = await this.readBatchToKill(issueId, batchId);
    if (batch.killed) return batch.killed;
    const final = target.queue.find(({ issue }) => issue === issueId);
    requireKillableBatch(target, batch, final, attemptId);
    const result = killBatchMembership(target, batch, this.store.now());
    result.attemptId = attemptId;
    if (final) releaseAttempt(target, final.attempt, false);
    noteCarryoverWork(target);
    refreshBossWaits(target, this.store.now());
    return this.commitKilledBatch(issueId, operationId, { target, revision, result, expected, writes });
  }

  async readBatchToKill(issueId, batchId) {
    const read = await this.store.get(this.key);
    const target = read?.value;
    const batch = savedBatches(target).find(({ issue, id }) => issue === issueId && id === batchId);
    assertStoreState(batch, 'BOSS_BATCH_UNAVAILABLE', 'The saved Boss batch changed. Refresh before killing it.');
    return { target, revision: read.revision, batch };
  }

  async commitKilledBatch(issueId, operationId, { target, revision, result, expected, writes }) {
    try {
      await this.store.commit(
        operationId,
        [{ key: this.key, revision }, ...expected],
        [{ key: this.key, value: target }, ...writes(result)]
      );
    } catch (error) {
      if (error.code !== 'STORE_CONFLICT') throw error;
      return this.confirmRacingKill(issueId, error);
    }
    return result;
  }

  async confirmRacingKill(issueId, error) {
    const existing = (await this.batch(issueId))?.killed;
    if (!existing) throw error;
    return existing;
  }

  noteBatchIssue(issue, closed = false) {
    return this.update((target) => {
      const batch = target.batches?.find((entry) => entry.issue === issue);
      assertStoreState(batch, 'BOSS_BATCH_UNAVAILABLE', 'This Boss batch cannot be marked ready or closed.');
      batch.issueReady = true;
      if (closed) batch.closed = true;
    });
  }

  async noteStoppedBatch(issue, attempt) {
    const read = await this.store.get(this.key);
    if (!read) return false;
    const batch = stoppedCandidate(read.value, issue);
    if (!batch) return false;
    batch.stoppedAttempt = attempt;
    return this.save(read.revision, read.value, [{ key: 'claims/' + issue, revision: null }]);
  }

  checkpoint() {
    return this.update(
      (target, runs) => {
        if (!usesBossBatches(target)) return;
        const now = this.store.now();
        noteBatchCutoff(target, now);
        if (canScheduleFinalBatch(target) && !pendingDeliveryWork(target, runs)) carryDrainedBatches(target, now);
      },
      undefined,
      true
    );
  }

  protectedChange(attempt, path, details, apply) {
    return this.update(
      (target) => {
        try {
          checkOwner(target, attempt, this.store.runnerId);
          return apply(target);
        } catch (denied) {
          target.incident = { attempt, reason: denied.code ?? 'Unauthorized activity' };
          return { denied };
        }
      },
      undefined,
      false,
      { attempt, path, details, always: true }
    );
  }

  assertOwner(attempt, details = {}) {
    return this.protectedChange(attempt, 'observe', details, (target) => {
      if (details.operation === 'target-refresh') return observeAdvance(target, details);
      if (details.issueId && details.issueId !== target.owner.issue)
        throw Object.assign(Error('Merge issue mismatch.'), { code: 'BOSS_NOT_OWNER' });
    });
  }

  grant(attempt, identity) {
    return this.protectedChange(attempt, 'grant', identity, (target) => {
      const entry = target.queue.find((item) => item.attempt === attempt);
      entry.grant = { attempt, ...identity };
      return entry.grant;
    });
  }

  markWrite(attempt, identity, selection) {
    return this.protectedChange(attempt, 'merge', identity, (target) => {
      requireGrant(target, attempt, identity);
      if (selection) {
        const group = target.deliveryGroups[selection.sharedDelivery.id] ?? {};
        const { pr = {} } = group;
        assertStoreState(
          [
            group.leader === target.owner.issue,
            pr.pr === identity.pr,
            pr.head === identity.head,
            pr.url === identity.url,
            group.branch === identity.branch,
            isDeepStrictEqual(group.members, selection.sharedDelivery.members),
            !group.mergeIntent,
          ].every(Boolean),
          'BOSS_STALE_GRANT',
          'Shared merge selection changed.'
        );
        group.mergeIntent = { attempt, ...identity, ...selection };
      }
      target.writes[attempt] = identity;
      target.owner.write = inputDigest(identity);
    });
  }

  saveMergeRequest(attempt, identity, data) {
    return this.update(
      (target) => {
        const group = pendingMerge(target, attempt);
        assertStoreState(
          [
            group,
            originalOwner(target, attempt),
            target.owner?.runner === this.store.runnerId,
            isDeepStrictEqual(target.writes[attempt], identity),
          ].every(Boolean),
          'BOSS_NOT_OWNER',
          'Merge request ownership changed.'
        );
        Object.assign(group.mergeIntent, data);
      },
      undefined,
      false,
      { attempt, path: 'merge-request', always: true }
    );
  }

  beginUpdate(attempt, details) {
    return this.protectedChange(attempt, 'update', details, (target) => {
      target.writes[attempt] = JSON.parse(JSON.stringify(details));
      target.owner.write = inputDigest(details);
      if (['Git push', 'push'].includes(details.operation)) target.owner.updates = (target.owner.updates ?? 0) + 1;
    });
  }

  endUpdate(attempt, confirmed = true) {
    return this.update(
      (target) => {
        assertStoreState(
          originalOwner(target, attempt) && target.owner.runner === this.store.runnerId && validUpdate(target, attempt),
          'BOSS_NOT_OWNER',
          'PR update ownership changed.'
        );
        if (confirmed) recordRepairHead(target, attempt);
        delete target.writes[attempt];
      },
      undefined,
      false,
      { attempt, path: 'update-confirmed', always: true }
    );
  }

  rejectWrite(attempt, identity) {
    return this.update(
      (target) => {
        assertStoreState(
          originalOwner(target, attempt) &&
            target.owner.runner === this.store.runnerId &&
            isDeepStrictEqual(target.writes[attempt], identity),
          'BOSS_STALE_GRANT',
          'Merge write changed.'
        );
        const group = pendingMerge(target, attempt);
        if (group) delete group.mergeIntent;
        delete target.writes[attempt];
      },
      undefined,
      false,
      { attempt, path: 'rejected', details: identity, always: true }
    );
  }

  finish(attempt, { restart = false, paused = false, uncertain = false, elapsedMs, result } = {}) {
    return this.update(
      (target) => {
        if (!canFinish(target, attempt, this.store.runnerId)) return;
        const pending = uncertain || unreconciledWrite(target, attempt, result);
        finishAttempt(target, attempt, { restart, paused, uncertain: pending, result, elapsedMs }, this.store.now());
      },
      undefined,
      false,
      { attempt, path: paused ? 'pause' : 'release', details: result, always: true }
    );
  }

  async recover(attempt, observe) {
    const target = (await this.store.get(this.key))?.value;
    if (!target) return;
    assertStoreState(!pendingMerge(target, attempt), 'BOSS_UNCERTAIN_MERGE', 'Wait for shared merge confirmation.');
    const write = target.writes[attempt];
    const result = write ? await observe(write) : undefined;
    const outcome = recoveryStatus(result);
    assertStoreState(
      [!write, ['merged', 'rejected'].includes(outcome)].some(Boolean),
      'BOSS_UNCERTAIN_MERGE',
      'Reconcile the original GitHub merge before retrying this target.'
    );
    await this.update(
      (current) => {
        assertStoreState(
          isDeepStrictEqual(current.writes[attempt], write),
          'BOSS_UNCERTAIN_MERGE',
          'The outstanding write changed during reconciliation.'
        );
        if (write) recordRepairHead(current, attempt);
        finishAttempt(current, attempt, { paused: outcome !== 'merged', result }, this.store.now());
      },
      undefined,
      false,
      { attempt, path: 'recovery', details: write }
    );
  }
}

function pendingMerge(target, attempt) {
  return Object.values(target.deliveryGroups ?? {}).find((group) => group.mergeIntent?.attempt === attempt);
}

export async function saveSharedObservation(boss, read, group, claim, observation) {
  const { value: target, revision } = read;
  if (isDeepStrictEqual(observation, { recovery: group.recovery })) return;
  const before = snapshot(target);
  const { attempt } = group.mergeIntent;
  const { receipt = group.mergeIntent } = observation;
  const checks = [{ key: 'claims/' + group.leader, revision: readRevision(claim) }];
  const effects = [];
  if (observation.receipt) {
    delete group.recovery;
    Object.assign(group, observation, { activity: 'Delivered', failingChecks: [] });
    const now = boss.store.now();
    updateProgress(target, group, {}, now);
    finishAttempt(target, attempt, { result: group.receipt }, now);
    completeDelivery(target, group, now);
    archiveReceipt({ recordDelivery: true }, group, checks, effects);
    refreshBossWaits(target, now);
    refreshFillDeadline(target, now);
  } else retainObservation(target, group, observation, boss.store.now());
  effects.push(
    history(boss, target, before, {
      attempt,
      path: 'shared-recovery',
      issue: group.leader,
      details: receipt,
    })
  );
  return boss.save(revision, target, checks, effects);
}

function retainObservation(target, group, observation, now) {
  const { attempt } = group.mergeIntent;
  if (observation.failed) {
    finishAttempt(target, attempt, { paused: true }, now);
    delete group.mergeIntent;
    delete group.recovery;
    group.activity = 'GitHub merge failed. Review the PR before retrying.';
    releaseReservation(target, attempt);
  } else {
    group.recovery = observation.recovery;
    if (group.recovery.status === 'enqueued') group.mergeIntent.status = 'enqueued';
  }
}
function unreconciledWrite(target, attempt, result) {
  const write = target.writes[attempt];
  if (!write) return false;
  return [write.operation, !result?.revision, target.owner.write !== inputDigest(write)].some(Boolean);
}

function recordRepairHead(target, attempt) {
  const write = target.writes[attempt];
  const { deliveries = [], deliveryGroups = {} } = target;
  const lead = deliveries.find((row) => row.attempt === attempt) ?? {};
  const group = deliveryGroups[lead.groupId];
  if ([!group?.pr, write.operation !== 'Git push'].some(Boolean)) return;
  assertStoreState(
    [
      group.leader === lead.issue,
      group.pr.pr === write.pr,
      lead.candidate.branch === write.branch,
      group.pr.head === write.before,
    ].every(Boolean),
    'BOSS_STALE_GRANT',
    'The shared repair head changed.'
  );
  group.pr.head = write.head;
}

export async function confirmRepairPush(boss, read, attempt) {
  const target = read.value;
  const entry = target.queue.find((row) => row.attempt === attempt);
  recordRepairHead(target, attempt);
  finishAttempt(target, attempt, { paused: true }, boss.store.now());
  releaseReservation(target, attempt);
  await boss.save(read.revision, target, [{ key: 'claims/' + entry.issue, revision: null }]);
}

function validUpdate(target, attempt) {
  const write = target.writes[attempt];
  return write?.operation && target.owner.write === inputDigest(write);
}

function canFinish(target, attempt, runner) {
  if (target.owner?.attempt === attempt) return target.owner.runner === runner;
  const entry = target.queue.find((item) => item.attempt === attempt);
  return [!target.writes[attempt], [undefined, runner].includes(entry?.runner)].every(Boolean);
}

function reserveMergeRestart(target, attempt, restart) {
  if (!restart) return;
  const entry = target.queue.find((item) => item.attempt === attempt);
  if (entry) reserveRestart(entry);
}

function finishAttempt(target, attempt, { restart, paused, uncertain, result, elapsedMs }, now) {
  reserveMergeRestart(target, attempt, restart);
  if (target.removedWaiting) target.removedWaiting = target.removedWaiting.filter((id) => id !== attempt);
  recordBatchLanding(target, attempt, result);
  if (!uncertain) delete target.writes[attempt];
  releaseAttempt(target, attempt, [restart, paused, target.writes[attempt]].some(Boolean));
  retainDeliveryTime(target, elapsedMs);
  if (usesBossBatches(target)) noteBatchCutoff(target, now);
}

function updatePreparationBasis(target, attempt, basis) {
  const holder = target.queue.find((entry) => entry.attempt === target.holder && entry.attempt === attempt);
  if (!holder) return;
  if (matchesPreparationBatch(target, holder, basis)) holder.preparationBasis = basis;
  else delete holder.preparationBasis;
}

function matchesPreparationBatch(target, holder, basis) {
  if (!basis) return false;
  const batch = assignedBatch(target, holder);
  if (!batch) return false;
  return batch.branch === basis.batchBranch;
}

function retainsContribution({ killed, included }, issue, { pr, revision }) {
  const contribution = included[issue] ?? {};
  return [!killed, pr, revision, contribution.pr === pr, contribution.revision === revision].every(Boolean);
}

function removedContributionBatch(target, issue, { pr, revision }) {
  const removed = removedBossContribution(target, issue);
  if (removed && retainedContributionMatches(removed.contribution, pr, revision)) {
    return savedBatches(target).find(({ id }) => id === removed.batchId);
  }
}

function retainedContributionMatches(contribution, pr, revision) {
  return [pr, revision, contribution.pr === pr, contribution.revision === revision].every(Boolean);
}

function requireKillableBatch(target, batch, final, attemptId) {
  assertStoreState(!(batch.delivery || batch.closed), 'BOSS_BATCH_DELIVERED', 'This Boss batch has finished delivery.');
  assertStoreState(
    matchesFinalQueue(final, attemptId, batch.id),
    'BOSS_BATCH_CHANGED',
    'A different Merge owns the Boss batch. Refresh its saved attempt before killing it.'
  );
  requireIdleBatchContributions(target, batch.id, attemptId);
  assertStoreState(
    !Object.keys(batch.included).length || Boolean(batch.tip),
    'BOSS_BATCH_SOURCE_MISSING',
    'The saved batch has no integration commit for its contributions.'
  );
}

function matchesFinalQueue(final, attemptId, batchId) {
  return !final || (final.attempt === attemptId && [true, batchId].includes(final.batchFinal));
}

function requireIdleBatchContributions(target, batchId, finalAttemptId) {
  const contributions = target.queue.filter(({ batch }) => batch === batchId);
  assertStoreState(
    [!target.writes[finalAttemptId], contributions.every((entry) => idleContribution(target, entry))].every(Boolean),
    'BOSS_BATCH_BUSY',
    'Stop active contributions and reconcile the batch’s outstanding GitHub write before killing it.'
  );
}

function idleContribution(target, { state, attempt }) {
  return state !== 'active' && !target.writes[attempt];
}

function stoppedCandidate(target, issue) {
  if (canScheduleFinalBatch(target)) return automaticBossBatches(target).find((batch) => batch.issue === issue);
}

function admit(target, request, now, id, runs, runner) {
  const { attempt } = request;
  requireBatchAdmission(target, request);
  assertStoreState(!target.removedWaiting?.includes(attempt), 'BOSS_QUEUE_REMOVED', 'Removed from the Boss queue.');
  if (target.active.includes(attempt))
    return [
      originalOwner(target, attempt),
      target.owner?.runner === runner,
      target.owner?.issue === request.issueId,
      !Object.keys(target.writes).length,
    ].every(Boolean);
  return enqueueDelivery(target, { ...request, runner }, now, id, runs);
}

function requireBatchAdmission(target, { batchFinal, issueId }) {
  if (!batchFinal) return;
  const batch = savedBatches(target).find(({ issue }) => issue === issueId);
  assertStoreState(!batch?.killed, 'BOSS_BATCH_KILLED', 'This Boss batch was killed.');
}

function acceptedRequestMessage(target, request, id, now, admitted) {
  if (target.queue.some((entry) => entry.requestId === id))
    return slotRequestMessage(id, target, request, now, admitted);
}

function recoveryStatus(observed) {
  return observed?.revision ? 'merged' : observed;
}

export async function pauseDisconnectedBossEntry(boss, entry, claim) {
  const read = await boss.store.get(boss.key);
  if (!read) return;
  const target = read.value;
  const current = target.queue.find(({ attempt, issue, state, batchFinal }) =>
    [attempt === entry.attempt, issue === entry.issue, state === entry.state, batchFinal === entry.batchFinal].every(
      Boolean
    )
  );
  if (![current, !target.writes[entry.attempt]].every(Boolean)) return;
  const before = snapshot(target);
  releaseAttempt(target, entry.attempt, true);
  refreshBossWaits(target, boss.store.now());
  await boss.save(
    read.revision,
    target,
    [{ key: claim.key, revision: claim.revision }],
    [history(boss, target, before, { attempt: entry.attempt, path: 'disconnected' })]
  );
}

export async function reconcileBossEntry(boss, entry, write, message) {
  const read = await boss.store.get(boss.key);
  if (!read) return;
  const target = read.value;
  const current = target.queue.find(({ attempt }) => attempt === entry.attempt);
  if (inputDigest([current, target.writes[entry.attempt]]) !== inputDigest([entry, write])) return;
  const before = snapshot(target);
  delete target.writes[entry.attempt];
  releaseAttempt(target, entry.attempt, false);
  refreshBossWaits(target, boss.store.now());
  const { checks, effects } = await newMessage(boss.store, message);
  await boss.save(
    read.revision,
    target,
    [{ key: 'claims/' + entry.issue, revision: null }, ...checks],
    [
      ...effects,
      history(boss, target, before, { attempt: entry.attempt, path: 'reconcile', issue: entry.issue, details: write }),
    ]
  );
}

function pendingAssignment(batch, issueId) {
  return [
    !batch.killed,
    !batch.delivery,
    !batch.sealedAt,
    batch.workReservations?.[issueId] || batch.manualAssignments?.includes(issueId),
  ].every(Boolean);
}

export async function releaseDisconnected(boss, entry, claim) {
  const read = await boss.store.get(boss.key);
  const current = read.value.deliveries?.find((item) => item.issue === entry.issue);
  if (!isDeepStrictEqual(current, entry)) return;
  releaseReservation(read.value, entry.attempt);
  if ([isDeepStrictEqual(current, entry), current.groupId].every(Boolean)) return;
  return boss.save(read.revision, read.value, [{ key: 'claims/' + entry.issue, revision: readRevision(claim) }]);
}
