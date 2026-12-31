import { randomUUID } from 'node:crypto';
import { redactValue } from './activity.mjs';
import { mergeRunnerRevision } from './flow-merge-timing.mjs';
import { assertStoreState, inputDigest } from './stores/coordination.mjs';

function disabled(store) {
  return !store || store.disabled || store.enabled === false;
}

export function coordinationFailure(store) {
  if (disabled(store)) return 'disabled';
  if (['disabled', 'unavailable', 'indeterminate'].includes(store.status)) return store.status;

  if (
    ![
      store.runnerId,
      ['list', 'get', 'getMany', 'commit', 'now'].every((method) => typeof store[method] === 'function'),
    ].every(Boolean)
  )
    return 'indeterminate';
}

export function validateTarget(target, scope) {
  const valid = [
    target.repository === scope.repository,
    target.branch === scope.branch,
    Array.isArray(target.active),
    Array.isArray(target.queue),
    typeof target.managed === 'boolean',
    target.holder === null || typeof target.holder === 'string',
    target.writes && Object.getPrototypeOf(target.writes) === Object.prototype,
  ];
  assertStoreState(
    valid.every(Boolean),
    'BOSS_INDETERMINATE',
    'Merge coordination indeterminate. Check the saved target.'
  );
}

function owners(target) {
  return target.queue.filter((entry) => entry.state === 'active').map((entry) => entry.attempt);
}

export function originalOwner(target, attempt) {
  const { owner, holder, active, queue } = target;
  const entry = queue.find((entry) => entry.attempt === attempt);
  if (!owner || !entry) return false;
  return [
    attempt,
    owner.attempt === attempt,
    holder === attempt,
    active.includes(attempt),
    entry.state === 'active',
    entry.issue === owner.issue,
  ].every(Boolean);
}

export function publicationConflict({ deliveries = [], deliveryGroups = {}, owner }) {
  const held = deliveries.filter((entry) => entry.state === 'held');
  if (!held.some((entry) => entry.groupId)) return false;
  const [entry] = held;
  const group = deliveryGroups[entry.groupId];
  return [held.length !== 1, group?.leader !== entry.issue, owner && owner.issue !== entry.issue].some(Boolean);
}

function conflict(target) {
  if (publicationConflict(target)) return true;
  const observed = owners(target);
  if (![target.owner, target.holder, observed.length, target.active.length].some(Boolean)) return false;
  return [!originalOwner(target, target.holder), observed.length !== 1, target.active.length !== 1].some(Boolean);
}

function affected(target) {
  return [
    ...new Set([
      ...owners(target),
      ...(target.deliveries ?? []).filter((entry) => entry.state === 'held').map((entry) => entry.attempt),
      ...target.active,
      target.holder,
      target.owner?.attempt,
      ...Object.keys(target.writes),
    ]),
  ]
    .filter(Boolean)
    .join(', ');
}

function updateWarnings(owner) {
  return owner?.updates > 1 ? ['Repeated PR updates during one uninterrupted Merge. ' + owner.attempt] : [];
}

function unexpectedWrite(target, id) {
  if (!originalOwner(target, id)) return true;
  return [target.incident, conflict(target), target.owner.write !== inputDigest(target.writes[id])].some(Boolean);
}

export function mergeWarnings(target) {
  validateTarget(target, target);
  const warnings = updateWarnings(target.owner);
  if (conflict(target))
    warnings.push(
      'Conflicting or missing Merge ownership. Admissions and competing writes suspended. ' + affected(target)
    );
  if (target.incident)
    warnings.push(target.incident.reason + ' · ' + target.incident.attempt + ' · Competing delivery suspended.');
  if (Object.keys(target.writes).some((id) => unexpectedWrite(target, id)))
    warnings.push('Outstanding GitHub write. Delivery suspended pending reconciliation. ' + affected(target));
  return warnings;
}

export function suspendAdmission(target) {
  const reserved = Object.values(target.deliveryGroups ?? {}).some(
    (group) => group.slotReview || group.mergeIntent || (group.publicationPending && !group.pr)
  );
  return [reserved, target.owner, target.incident, conflict(target), Object.keys(target.writes).length].some(Boolean);
}

export function checkOwner(target, attempt, runner) {
  assertStoreState(
    originalOwner(target, attempt) && target.owner.runner === runner && !publicationConflict(target),
    'BOSS_NOT_OWNER',
    'Merge lacks exclusive ownership.'
  );
  assertStoreState(
    !Object.keys(target.writes).length,
    'BOSS_UNCERTAIN_MERGE',
    'Reconcile the outstanding GitHub write first.'
  );
}

export function snapshot(target) {
  return {
    holder: target.holder,
    owner: target.owner?.attempt ?? null,
    active: [...target.active],
    observed: owners(target),
    writes: Object.keys(target.writes),
    pending: Object.values(target.writes).map(identity),
    waiting: target.queue.filter((entry) => entry.state === 'waiting').map((entry) => entry.attempt),
    warnings: mergeWarnings(target),
  };
}

function identity(details = {}) {
  const { pr, head, target, branch, revision, operation, before, runs, directMaster, issueId } = details;
  return { pr, head, target, branch, revision, operation, before, runs, directMaster, issueId };
}

function storeName(store) {
  return store.records?.id ?? 'coordination';
}

export function history(boss, target, before, event) {
  const { store, key } = boss;
  const { attempt, path, details, reason, capacity, issue } = event;
  const entry = target.queue.find((item) => item.attempt === attempt);
  const value = redactValue({
    ...boss.scope,
    key,
    at: store.now(),
    runner: store.runnerId,
    software: mergeRunnerRevision,
    store: storeName(store),
    managed: target.managed,
    batching: target.batching === true,
    capacity,
    issue: issue ?? entry?.issue,
    attempt,
    path,
    reason,
    identity: identity(details),
    before,
    after: snapshot(target),
  });
  return { key: 'boss/history/' + randomUUID(), value: JSON.parse(JSON.stringify(value)) };
}

export function requireGrant(target, attempt, identity) {
  const entry = target.queue.find((item) => item.attempt === attempt);
  assertStoreState(
    entry.grant && inputDigest(entry.grant) === inputDigest({ attempt, ...identity }),
    'BOSS_STALE_GRANT',
    'The Boss grant does not cover this PR head and target.'
  );
}
