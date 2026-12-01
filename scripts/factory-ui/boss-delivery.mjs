import { atMorningCutoff, tooLateForDelivery } from './boss-handoff.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { assertStoreState, inputDigest } from './stores/coordination.mjs';
import { slotRequestId, slotRequestMessage } from './boss-chat.mjs';

const emptyTarget = (scope) => ({ ...scope, managed: false, active: [], queue: [], holder: null, writes: {} });
const requireHolder = (target, attempt) =>
  assertStoreState(
    target.active.includes(attempt),
    'BOSS_NOT_OWNER',
    'This Merge attempt no longer owns its admission.'
  );

function queueEntry(target, { issueId: issue, attempt, publishedAt }, queuedAt) {
  const entry = target.queue.find((item) => item.issue === issue);
  if (entry) {
    if (entry.state === 'paused') Object.assign(entry, { attempt, state: 'waiting' });
    return entry;
  }
  const created = { issue, attempt, state: 'waiting', queuedAt };
  if (publishedAt) created.publishedAt = publishedAt;
  target.queue.push(created);
  target.queue.sort((a, b) => (a.publishedAt ?? a.queuedAt).localeCompare(b.publishedAt ?? b.queuedAt));
  return created;
}

function isNext(target, entry, attempt, now) {
  return [
    !target.active.length,
    !target.cutoff,
    !target.hold,
    !tooLateForDelivery(target, now),
    Object.keys(target.writes).length === 0,
    entry.attempt === attempt,
    target.queue.find((item) => item.state === 'waiting') === entry,
  ].every(Boolean);
}

function admitManaged(target, request, now, requestId) {
  const { attempt } = request;
  const entry = queueEntry(target, request, now);
  if (entry.attempt === attempt) entry.requestId = requestId;
  if (atMorningCutoff(target, now)) target.cutoff = true;
  if (!isNext(target, entry, attempt, now)) return false;
  entry.state = 'active';
  target.active.push(attempt);
  target.holder = attempt;
  return true;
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

function changeTarget(read, scope, change) {
  const target = read?.value ?? emptyTarget(scope);
  const basis = inputDigest(target);
  const result = change(target);
  return { target, result, changed: inputDigest(target) !== basis, revision: readRevision(read) };
}

async function newMessage(store, message) {
  if (!message || (await store.get(message.key))) return { checks: [], effects: [] };
  return { checks: [{ key: message.key, revision: null }], effects: [message] };
}

export async function waitForBoss(boss, request, signal, progress) {
  let announced = false;
  for (;;) {
    signal.throwIfAborted();
    if (await boss.requestSlot(request)) return;
    await waitForAdmission(boss, announced, progress);
    announced = true;
    await delay(1000, undefined, { signal });
  }
}

async function waitForAdmission(boss, announced, progress) {
  const { value } = await boss.store.get(boss.key);
  assertStoreState(!value.cutoff, 'BOSS_CUTOFF', 'Morning cutoff paused Merge before it acquired the delivery slot.');
  if (!announced) progress('Waiting for the Boss delivery slot.\n', true);
}

export class BossDelivery {
  constructor(coordination, repository, branch) {
    this.store = coordination;
    this.scope = { repository: repository.toLowerCase(), branch };
    this.key = 'boss/targets/' + inputDigest(this.scope);
  }

  async update(change, effect = () => undefined) {
    const read = await this.store.get(this.key);
    const { target, result, changed, revision } = changeTarget(read, this.scope, change);
    if (!changed) return result;
    const { checks, effects } = await newMessage(this.store, effect(target, result));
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

  admission(issue, attempt, publishedAt) {
    return this.requestSlot({ issueId: issue, attempt, publishedAt, blockId: 'merge' });
  }

  requestSlot(request) {
    const id = slotRequestId(this.scope, request.attempt);
    const now = this.store.now();
    return this.update(
      (target) => admit(target, request, this.store.now(), id),
      (target, admitted) => acceptedRequestMessage(target, request, id, now, admitted)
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

  finish(attempt, { paused = false, uncertain = false, elapsedMs } = {}) {
    return this.update((target) => {
      if (target.removedWaiting) target.removedWaiting = target.removedWaiting.filter((id) => id !== attempt);
      if (!uncertain) delete target.writes[attempt];
      releaseAttempt(target, attempt, paused);
      retainDeliveryTime(target, elapsedMs);
    });
  }

  async recover(attempt, observe) {
    const target = (await this.store.get(this.key))?.value;
    const write = target?.writes[attempt];
    if (!write) {
      await this.finish(attempt, { paused: true });
      return;
    }
    const outcome = await observe(write);
    assertStoreState(
      ['merged', 'rejected'].includes(outcome),
      'BOSS_UNCERTAIN_MERGE',
      'Reconcile the original GitHub merge before retrying this target.'
    );
    await this.finish(attempt, { paused: outcome === 'rejected' });
  }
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

export async function reconcileBossEntry(boss, entry, write, message) {
  const read = await boss.store.get(boss.key);
  if (!read) return;
  const target = read.value;
  const current = target.queue.find(({ attempt }) => attempt === entry.attempt);
  if (inputDigest([current, target.writes[entry.attempt]]) !== inputDigest([entry, write])) return;
  delete target.writes[entry.attempt];
  releaseAttempt(target, entry.attempt, false);
  const checks = [{ key: 'claims/' + entry.issue, revision: null }];
  const effects = [];
  if (!(await boss.store.get(message.key))) {
    checks.push({ key: message.key, revision: null });
    effects.push(message);
  }
  await boss.save(read.revision, target, checks, effects);
}
