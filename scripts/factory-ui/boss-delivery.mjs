import { mergeStoreContext } from './merge-store-failures.mjs';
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
import { assertStoreState, inputDigest } from './stores/coordination.mjs';
import { batchIssueNumber, batchMergeWrite, bossReplyWrites, slotRequestId, slotRequestMessage } from './boss-chat.mjs';

const emptyTarget = (scope) => ({ ...scope, managed: false, active: [], queue: [], holder: null, writes: {} });
const requireHolder = (target, attempt) =>
  assertStoreState(
    target.active.includes(attempt),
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
  if (entry.state === 'paused') Object.assign(entry, { attempt, state: 'waiting' });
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

function isNext(target, entry, now, runs) {
  return [
    !target.active.length,
    usesBossBatches(target) || !target.cutoff,
    !target.hold,
    usesBossBatches(target) || !tooLateForDelivery(target, now),
    Object.keys(target.writes).length === 0,
    target.queue.find((item) => eligibleWaiting(target, item, runs)) === entry,
  ].every(Boolean);
}

function eligibleWaiting(target, entry, runs) {
  if (entry.state !== 'waiting') return false;
  return !entry.batchFinal || waitsForFinalSlot(target, entry, runs);
}

function waitsForFinalSlot(target, { issue, batchFinal }, runs) {
  const batch = namedFinalBatch(target, issue);
  if (!batch || ![true, batch.id].includes(batchFinal)) return false;
  return Boolean(batch.delivery || readyForFinalMerge(target, batch, runs));
}

function admitManaged(target, request, now, requestId, runs) {
  const { attempt } = request;
  const batching = usesBossBatches(target);
  if (batching) noteBatchCutoff(target, now);
  else updateCutoff(target, now);
  const entry = queueEntry(target, request, now);
  if (entry.attempt !== attempt) return false;
  entry.requestId = requestId;
  routeMaster(target, entry, request);
  if (!isNext(target, entry, now, runs)) return false;
  assignAdmissionBatch(target, entry, now, batching);
  startDelivery(target, entry, attempt, now);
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
  entry.state = 'active';
  target.active.push(attempt);
  target.holder = attempt;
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
  const target = read?.value ?? emptyTarget(scope);
  const basis = inputDigest(target);
  const result = change(target, runs);
  noteCarryoverWork(target, runs);
  refreshBossWaits(target, store.now(), runs);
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
  function grantAdmission() {
    finishQueue?.({ status: 'granted' });
    finishAdmission?.({ status: 'granted' });
    timing?.mark('boss-slot-granted');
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
  const wait = async () => {
    do {
      await delay(1000, undefined, { signal });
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
  const next = target?.queue.find((entry) => eligibleWaiting(target, entry));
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

function deliveryBlocker(target, now) {
  const writeAttempt = Object.keys(target.writes)[0];
  const ownerAttempt = [target.holder, target.active[0], writeAttempt].find(Boolean) ?? null;
  const ownerIssue = target.queue.find(({ attempt }) => attempt === ownerAttempt)?.issue ?? null;
  const operation = blockingOperation(target, now, ownerAttempt, writeAttempt);
  return { ownerAttempt, ownerIssue, operation };
}

function blockingOperation(target, now, ownerAttempt, writeAttempt) {
  if (writeAttempt) return 'GitHub write or reconciliation';
  if (ownerAttempt) return 'another Merge';
  if (target.hold) return 'delivery hold';
  return handoffBlocker(target, now);
}

function handoffBlocker(target, now) {
  if (usesBossBatches(target)) return;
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
  return queueBlocker(
    deliveryBlocker(target, now),
    target.queue.find((item) => eligibleWaiting(target, item)),
    entry
  );
}

const isWaiting = ({ state }) => state === 'waiting';

function refreshBossWaits(target, now, runs) {
  const firstWaiting = target.queue.find((item) => eligibleWaiting(target, item, runs));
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

export class BossDelivery {
  constructor(coordination, repository, branch) {
    this.store = coordination;
    this.scope = { repository: repository.toLowerCase(), branch };
    this.key = 'boss/targets/' + inputDigest(this.scope);
  }

  async update(change, effect = () => undefined, checkRuns = false) {
    const { read, runs, expected } = await this.updateBasis(checkRuns);
    const { target, result, changed, revision } = changeTarget(read, this.scope, change, this.store, runs);
    if (!changed) return result;
    const { checks, effects } = await newMessages(this.store, [effect(target, result)].flat());
    if (await this.save(revision, target, [...expected, ...checks], effects)) return result;
    return this.update(change, effect, checkRuns);
  }

  async updateBasis(checkRuns) {
    if (!checkRuns || this.scope.branch !== bossBatchTarget)
      return { read: await this.store.get(this.key), expected: [] };
    const [read, run] = await this.store.getMany([this.key, bossRunKey]);
    return {
      read,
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
        [{ key: this.key, revision }, ...checks],
        [{ key: this.key, value: target }, ...effects]
      );
      return true;
    } catch (error) {
      if (error.code !== 'STORE_CONFLICT') throw error;
      return false;
    }
  }

  enable() {
    return this.update((target) => {
      target.managed = true;
      return target;
    });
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

  requestSlot(request) {
    const id = slotRequestId(this.scope, request.attempt);
    const now = this.store.now();
    return mergeStoreContext({ phase: 'boss-slot-request', receiptId: 'boss/messages/' + id }, () =>
      this.update(
        (target, runs) => admit(target, request, this.store.now(), id, runs),
        (target, admitted) => acceptedRequestMessage(target, request, id, now, admitted),
        true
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

  grant(attempt, identity) {
    return this.update((target) => {
      requireHolder(target, attempt);
      if (target.holder !== attempt) return;
      const entry = target.queue.find((item) => item.attempt === attempt);
      const grant = { attempt, ...identity };
      entry.grant = grant;
      return grant;
    });
  }

  markWrite(attempt, identity) {
    return this.update((target) => {
      requireHolder(target, attempt);
      if (target.holder === attempt) {
        const entry = target.queue.find((item) => item.attempt === attempt);
        assertStoreState(
          inputDigest(entry.grant) === inputDigest({ attempt, ...identity }),
          'BOSS_STALE_GRANT',
          'The Boss grant does not cover this PR head and target.'
        );
      }
      target.writes[attempt] = identity;
    });
  }

  finish(attempt, { paused = false, uncertain = false, elapsedMs, result } = {}) {
    return this.update((target) => {
      if (target.removedWaiting) target.removedWaiting = target.removedWaiting.filter((id) => id !== attempt);
      recordBatchLanding(target, attempt, result);
      if (!uncertain) delete target.writes[attempt];
      releaseAttempt(target, attempt, paused);
      retainDeliveryTime(target, elapsedMs);
      if (usesBossBatches(target)) noteBatchCutoff(target, this.store.now());
    });
  }

  async recover(attempt, observe) {
    const target = (await this.store.get(this.key))?.value;
    const write = target?.writes[attempt];
    if (!write) {
      await this.finish(attempt, { paused: true });
      return;
    }
    const observed = await observe(write);
    const outcome = recoveryStatus(observed);
    assertStoreState(
      ['merged', 'rejected'].includes(outcome),
      'BOSS_UNCERTAIN_MERGE',
      'Reconcile the original GitHub merge before retrying this target.'
    );
    await this.finish(attempt, { paused: outcome === 'rejected', result: observed });
  }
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

function admit(target, request, now, id, runs) {
  const { attempt } = request;
  requireBatchAdmission(target, request);
  assertStoreState(!target.removedWaiting?.includes(attempt), 'BOSS_QUEUE_REMOVED', 'Removed from the Boss queue.');
  if (target.active.includes(attempt)) return true;
  if (!target.managed) {
    target.active.push(attempt);
    return true;
  }
  return admitManaged(target, request, now, id, runs);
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
  releaseAttempt(target, entry.attempt, true);
  refreshBossWaits(target, boss.store.now());
  await boss.save(read.revision, target, [{ key: claim.key, revision: claim.revision }]);
}

export async function reconcileBossEntry(boss, entry, write, message) {
  const read = await boss.store.get(boss.key);
  if (!read) return;
  const target = read.value;
  const current = target.queue.find(({ attempt }) => attempt === entry.attempt);
  if (inputDigest([current, target.writes[entry.attempt]]) !== inputDigest([entry, write])) return;
  delete target.writes[entry.attempt];
  releaseAttempt(target, entry.attempt, false);
  refreshBossWaits(target, boss.store.now());
  const { checks, effects } = await newMessage(boss.store, message);
  await boss.save(read.revision, target, [{ key: 'claims/' + entry.issue, revision: null }, ...checks], effects);
}
