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

function queueEntry(target, issue, attempt, queuedAt, publishedAt) {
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

function admitManaged(target, issue, attempt, now, publishedAt) {
  const entry = queueEntry(target, issue, attempt, now, publishedAt);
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

const readRevision = (read) => read?.revision ?? null;

function changeTarget(read, scope, change) {
  const target = read?.value ?? emptyTarget(scope);
  const basis = inputDigest(target);
  const result = change(target);
  return { target, result, changed: inputDigest(target) !== basis, revision: readRevision(read) };
}

export async function waitForBoss(boss, issue, attempt, signal, progress, publishedAt) {
  let announced = false;
  for (;;) {
    signal.throwIfAborted();
    if (await boss.admission(issue, attempt, publishedAt)) return;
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

  admission(issue, attempt, publishedAt) {
    return this.update((target) => {
      if (target.active.includes(attempt)) return true;
      if (!target.managed) {
        target.active.push(attempt);
        return true;
      }
      return admitManaged(target, issue, attempt, this.store.now(), publishedAt);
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
      if (!uncertain) delete target.writes[attempt];
      target.active = target.active.filter((owner) => owner !== attempt);
      if (target.holder === attempt) target.holder = null;
      releaseQueueEntry(target, attempt, paused);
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
