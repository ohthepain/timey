import { mergeStoreContext } from './merge-store-failures.mjs';
import {
  assignBatch,
  assignedBatch,
  batchForIssue,
  deferredContribution,
  recordBatchLanding,
  reserveBatchWork,
  sealBatch,
  usesBossBatches,
} from './boss-batches.mjs';
import { atMorningCutoff, tooLateForDelivery } from './boss-handoff.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertStoreState, inputDigest } from './stores/coordination.mjs';
import { batchMergeWrite, bossReplyWrites, slotRequestId, slotRequestMessage } from './boss-chat.mjs';

const emptyTarget = (scope) => ({ ...scope, managed: false, active: [], queue: [], holder: null, writes: {} });
const requireHolder = (target, attempt) =>
  assertStoreState(
    target.active.includes(attempt),
    'BOSS_NOT_OWNER',
    'This Merge attempt no longer owns its admission.'
  );

function queueEntry(target, issue, attempt, queuedAt, publishedAt, batchFinal) {
  const entry = target.queue.find((item) => item.issue === issue);
  if (entry) return updateQueueEntry(target, entry, attempt, publishedAt);
  const created = { issue, attempt, state: 'waiting', queuedAt };
  if (publishedAt) created.publishedAt = publishedAt;
  if (batchFinal) created.batchFinal = true;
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

function isNext(target, entry, attempt, now) {
  return [
    !target.active.length,
    usesBossBatches(target) || !target.cutoff,
    !target.hold,
    usesBossBatches(target) || !tooLateForDelivery(target, now),
    Object.keys(target.writes).length === 0,
    entry.attempt === attempt,
    target.queue.find((item) => item.state === 'waiting') === entry,
    !entry.batchFinal || Boolean(nextBatchForDelivery(target, entry.issue)),
  ].every(Boolean);
}

function admitManaged(target, request, now, requestId) {
  const { issueId: issue, attempt, publishedAt, batchFinal } = request;
  const batching = usesBossBatches(target);
  if (batching) sealBatch(target, now);
  else updateCutoff(target, now);
  const entry = queueEntry(target, issue, attempt, now, publishedAt, batchFinal);
  if (entry.attempt === attempt) entry.requestId = requestId;
  if (!isNext(target, entry, attempt, now)) return false;
  assignAdmissionBatch(target, entry, now, batching);
  startDelivery(target, entry, attempt);
  return true;
}

function startDelivery(target, entry, attempt) {
  const batch = entry.batchFinal && savedBatches(target).find(({ issue }) => issue === entry.issue);
  if (batch) delete batch.stoppedAttempt;
  entry.state = 'active';
  target.active.push(attempt);
  target.holder = attempt;
}

function updateCutoff(target, now) {
  if (atMorningCutoff(target, now)) target.cutoff = true;
}

function assignAdmissionBatch(target, entry, now, batching) {
  if (batching && !entry.batchFinal) assignBatch(target, entry, now);
}

function retainDeliveryTime(target, elapsedMs) {
  if (!elapsedMs) return;
  target.deliveryTimes = [...(target.deliveryTimes ?? []), elapsedMs].slice(-8);
}

function releaseQueueEntry(target, attempt, paused) {
  const entry = target.queue.find((item) => item.attempt === attempt);
  if (!entry) return;
  if (!paused) {
    target.queue = target.queue.filter((item) => item !== entry);
    return;
  }
  entry.state = 'paused';
  delete entry.grant;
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

function changeTarget(read, scope, change, store) {
  const target = read?.value ?? emptyTarget(scope);
  const basis = inputDigest(target);
  const result = change(target);
  refreshBossWaits(target, store.now());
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

export async function waitForBoss(boss, request, signal, progress, checkpoint, timing) {
  let previous;
  const requestSlot = () => boss.requestSlot(request);
  const observeAdmission = async () => {
    signal.throwIfAborted();
    if (await requestBossSlot()) return true;
    noteBossWait(await readBossTarget());
    return false;
  };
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
    const signature = JSON.stringify(wait);
    if (signature === previous) return;
    previous = signature;
    reportBossWait(wait);
  }
  function reportBossWait(wait) {
    const changedAt = wait.changedAt ?? boss.store.now();
    timing?.mark('boss-slot-state', { ...wait, changedAt, status: 'queued' });
    progress(bossWaitMessage(wait, changedAt) + '\n', true);
  }
  if (await observeAdmission()) return;
  const wait = async () => {
    do {
      await delay(1000, undefined, { signal });
    } while (!(await observeAdmission()));
  };
  if (checkpoint) await checkpoint('Waiting for the Boss Merge slot.', wait);
  else await wait();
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
  return queueBlocker(deliveryBlocker(target, now), target.queue.find(isWaiting), entry);
}

const isWaiting = ({ state }) => state === 'waiting';

function refreshBossWaits(target, now) {
  const firstWaiting = target.queue.find(isWaiting);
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
  await boss.update(
    (target) => {
      const batch = target.batches?.find((entry) => entry.issue === issue);
      assertStoreState(batch?.sealedAt, 'BOSS_BATCH_OPEN', 'This Boss batch is not sealed.');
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
      batchMergeWrite(boss, batch, delivery.pr, 'started'),
      batchMergeWrite(boss, batch, delivery.pr, 'finished'),
    ]
  );
}

export function bossContributionForIssue(target, issue) {
  if (target && usesBossBatches(target)) return contributionStatus(target, issue);
}

function contributionStatus(target, issue) {
  const integrated = batchForIssue(target, issue);
  const deferred = deferredContribution(target, issue);
  if (deferred) return deferredStatus(deferred);
  const entry = target.queue.find((item) => item.issue === issue);
  const batch = integrated ?? assignedBatch(target, entry);
  if (!batch) return;
  return {
    issue: batch.issue,
    branch: batch.branch,
    branches: contributionBranches(batch, entry),
    status: integrationStatus(batch, integrated),
    delivery: contributionDelivery(batch.delivery, target.branch),
    issueReady: Boolean(batch.issueReady),
  };
}

function contributionDelivery(delivery, branch) {
  if (delivery) return { branch, ...delivery };
}

function deferredStatus({ batch, deferralId, reason }) {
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

function nextBatchForDelivery(target, issue) {
  const batches = savedBatches(target);
  const requested = batches.find((batch) => batch.issue === issue);
  if (requested && finalBatchEligible(target, requested)) return requested;
}

function finalBatchEligible(target, batch) {
  if (batch.delivery) return true;
  if (!readyForFinalMerge(savedBatches(target), batch)) return false;
  return [
    batch.stoppedAttempt,
    target.queue.some((entry) => entry.issue === batch.issue && entry.state === 'active'),
    nextAutomaticBossBatch(target) === batch,
  ].some(Boolean);
}

export function nextAutomaticBossBatch(target) {
  const batches = savedBatches(target);
  return batches.find((batch) => !batch.stoppedAttempt && readyForFinalMerge(batches, batch));
}

function readyForFinalMerge(batches, batch) {
  return awaitsFinalMerge(batch) && !inheritsUndeliveredTip(batches, batch);
}

export function canScheduleFinalBatch(target) {
  return [target, !target?.hold, target?.active.length === 0, !Object.keys(target?.writes ?? {}).length].every(Boolean);
}

function inheritsUndeliveredTip(batches, batch) {
  return (
    batch.base &&
    batches.some((earlier) => earlier.tip === batch.base && awaitsFinalMerge(earlier) && earlier !== batch)
  );
}

function savedBatches(target) {
  return target?.batches ?? [];
}

function awaitsFinalMerge(batch) {
  return [batch.sealedAt, !batch.closed, !batch.delivery, Object.keys(batch.included).length].every(Boolean);
}

export class BossDelivery {
  constructor(coordination, repository, branch) {
    this.store = coordination;
    this.scope = { repository: repository.toLowerCase(), branch };
    this.key = 'boss/targets/' + inputDigest(this.scope);
  }

  async update(change, effect = () => undefined) {
    const read = await this.store.get(this.key);
    const { target, result, changed, revision } = changeTarget(read, this.scope, change, this.store);
    if (!changed) return result;
    const { checks, effects } = await newMessages(this.store, [effect(target, result)].flat());
    if (await this.save(revision, target, checks, effects)) return result;
    return this.update(change, effect);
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
    const { id, sealedAt, workReservations = {} } = batches.at(-1) ?? {};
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
        (target) => admit(target, request, this.store.now(), id),
        (target, admitted) => acceptedRequestMessage(target, request, id, now, admitted)
      )
    );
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

  async batch(issue, { final = false } = {}) {
    const target = (await this.store.get(this.key))?.value;
    if (final) return nextBatchForDelivery(target, issue);
    return target?.batches?.find((batch) => batch.issue === issue);
  }

  noteBatchIssue(issue, closed = false) {
    return this.update((target) => {
      const batch = target.batches?.find((entry) => entry.issue === issue);
      assertStoreState(
        batch && (!closed || batch.delivery),
        'BOSS_BATCH_UNAVAILABLE',
        'This Boss batch cannot be marked ready or closed.'
      );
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
    return this.update((target) => {
      if (usesBossBatches(target)) sealBatch(target, this.store.now());
    });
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
      if (usesBossBatches(target)) sealBatch(target, this.store.now());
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

function stoppedCandidate(target, issue) {
  const batch = nextAutomaticBossBatch(target);
  if ([canScheduleFinalBatch(target), batch?.issue === issue].every(Boolean)) return batch;
}

export async function priorUndeliveredDeferrals(boss, issue) {
  const target = (await boss.store.get(boss.key))?.value;
  const batches = savedBatches(target);
  const current = batches.findIndex((batch) => batch.issue === issue);
  return batches
    .slice(0, current)
    .filter((batch) => !batch.delivery)
    .flatMap(batchDeferrals);
}

function batchDeferrals(batch) {
  return Object.entries(batch.deferrals ?? {});
}

function admit(target, request, now, id) {
  const { attempt } = request;
  assertStoreState(!target.removedWaiting?.includes(attempt), 'BOSS_QUEUE_REMOVED', 'Removed from the Boss queue.');
  if (target.active.includes(attempt)) return true;
  if (!target.managed) {
    target.active.push(attempt);
    return true;
  }
  return admitManaged(target, request, now, id);
}

function acceptedRequestMessage(target, request, id, now, admitted) {
  if (target.queue.some((entry) => entry.requestId === id))
    return slotRequestMessage(id, target, request, now, admitted);
}

function recoveryStatus(observed) {
  return observed?.revision ? 'merged' : observed;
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
