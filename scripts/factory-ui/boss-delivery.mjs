import {
  assignBatch,
  assignedBatch,
  batchForIssue,
  recordBatchLanding,
  sealBatch,
  usesBossBatches,
} from './boss-batches.mjs';
import { atMorningCutoff, tooLateForDelivery } from './boss-handoff.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { assertStoreState, inputDigest } from './stores/coordination.mjs';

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
  ].every(Boolean);
}

function admitManaged(target, issue, attempt, now, publishedAt, batchFinal) {
  const batching = usesBossBatches(target);
  if (batching) sealBatch(target, now);
  else updateCutoff(target, now);
  const entry = queueEntry(target, issue, attempt, now, publishedAt, batchFinal);
  if (!isNext(target, entry, attempt, now)) return false;
  assignAdmissionBatch(target, entry, now, batching);
  entry.state = 'active';
  target.active.push(attempt);
  target.holder = attempt;
  return true;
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

const readRevision = (read) => read?.revision ?? null;

function changeTarget(read, scope, change) {
  const target = read?.value ?? emptyTarget(scope);
  const basis = inputDigest(target);
  const result = change(target);
  return { target, result, changed: inputDigest(target) !== basis, revision: readRevision(read) };
}

export async function waitForBoss(boss, issue, attempt, signal, progress, publishedAt, batchFinal) {
  let announced = false;
  for (;;) {
    signal.throwIfAborted();
    if (await boss.admission(issue, attempt, publishedAt, batchFinal)) return;
    await waitForAdmission(boss, announced, progress);
    announced = true;
    await delay(1000, undefined, { signal });
  }
}

async function waitForAdmission(boss, announced, progress) {
  const { value } = await boss.store.get(boss.key);
  assertStoreState(
    usesBossBatches(value) || !value.cutoff,
    'BOSS_CUTOFF',
    'Morning cutoff paused Merge before it acquired the delivery slot.'
  );
  if (!announced) progress('Waiting for the Boss delivery slot.\n', true);
}

export async function assignmentFor(boss, attempt) {
  const { value: target } = await boss.store.get(boss.key);
  const entry = target.queue.find((item) => item.attempt === attempt);
  const batch = assignedBatch(target, entry);
  if (batch) return { batch, previousBranches: entry.previousBranches ?? [] };
}

export function deliverBatch(boss, issue, delivery) {
  return boss.update((target) => {
    const batch = target.batches?.find((entry) => entry.issue === issue);
    assertStoreState(batch?.sealedAt, 'BOSS_BATCH_OPEN', 'This Boss batch is not sealed.');
    if (batch.delivery) {
      assertStoreState(
        inputDigest(batch.delivery) === inputDigest(delivery),
        'BOSS_BATCH_DELIVERED',
        'The batch already has a different delivery receipt.'
      );
    } else batch.delivery = delivery;
  });
}

function contributionStatus(target, issue) {
  const integrated = batchForIssue(target, issue);
  const entry = target.queue.find((item) => item.issue === issue);
  const batch = integrated ?? assignedBatch(target, entry);
  if (!batch) return;
  return {
    issue: batch.issue,
    branch: batch.branch,
    branches: contributionBranches(batch, entry),
    status: integrationStatus(batch, integrated),
    issueReady: Boolean(batch.issueReady),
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
  const next = batches.find(awaitsFinalMerge);
  if (next?.issue === issue) return next;
  return batches.find((batch) => batch.issue === issue && batch.delivery);
}

function savedBatches(target) {
  return target?.batches ?? [];
}

function awaitsFinalMerge(batch) {
  return [batch.sealedAt, !batch.delivery, Object.keys(batch.included).length].every(Boolean);
}

export class BossDelivery {
  constructor(coordination, repository, branch) {
    this.store = coordination;
    this.scope = { repository: repository.toLowerCase(), branch };
    this.key = 'boss/targets/' + inputDigest(this.scope);
  }

  async update(change) {
    const read = await this.store.get(this.key);
    const { target, result, changed, revision } = changeTarget(read, this.scope, change);
    if (!changed) return result;
    if (await this.save(revision, target)) return result;
    return this.update(change);
  }

  async save(revision, target) {
    try {
      await this.store.commit(randomUUID(), [{ key: this.key, revision }], [{ key: this.key, value: target }]);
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

  admission(issue, attempt, publishedAt, batchFinal) {
    return this.update((target) => {
      if (target.active.includes(attempt)) return true;
      if (!target.managed) {
        target.active.push(attempt);
        return true;
      }
      return admitManaged(target, issue, attempt, this.store.now(), publishedAt, batchFinal);
    });
  }

  async contribution(issue) {
    const target = (await this.store.get(this.key))?.value;
    if (target && usesBossBatches(target)) return contributionStatus(target, issue);
  }

  async batch(issue, { final = false } = {}) {
    const target = (await this.store.get(this.key))?.value;
    if (final) return nextBatchForDelivery(target, issue);
    return target?.batches?.find((batch) => batch.issue === issue);
  }

  noteBatchIssue(issue, closed = false) {
    return this.update((target) => {
      const batch = target.batches?.find((entry) => entry.issue === issue);
      assertStoreState(batch?.sealedAt, 'BOSS_BATCH_OPEN', 'This Boss batch is not sealed.');
      batch.issueReady = true;
      if (closed) batch.closed = true;
    });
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
      recordBatchLanding(target, attempt, result);
      if (!uncertain) delete target.writes[attempt];
      target.active = target.active.filter((owner) => owner !== attempt);
      if (target.holder === attempt) target.holder = null;
      releaseQueueEntry(target, attempt, paused);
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

function recoveryStatus(observed) {
  return observed?.revision ? 'merged' : observed;
}
