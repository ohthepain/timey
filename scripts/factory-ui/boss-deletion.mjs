import { coordinationFailure, suspendAdmission, validateTarget } from './merge-ownership.mjs';
import { assertStoreState, inputDigest } from './stores/coordination.mjs';

function groupRetirement(group, deliveries) {
  if ([group.mergeIntent, group.draft === 'pending', group.publicationPending && !group.pr].some(Boolean)) return;
  const rows = deliveries.filter((row) => row.groupId === group.id);
  const issues = new Set([group.leader, ...group.members]);
  for (const row of [...group.selected, ...rows]) issues.add(row.issue);
  return { group, deliveries: rows, issues: [...issues] };
}

function retirement({ deliveries = [], deliveryGroups = {} }, { issue, attempt, groupId }) {
  const current = deliveries.find((row) =>
    [row.issue === issue, row.groupId === groupId, row.attempt === attempt].every(Boolean)
  );
  if (!current) return;
  if (!groupId) return { deliveries: [current], issues: [issue] };
  const group = deliveryGroups[groupId];
  assertStoreState(group?.id === groupId, 'BOSS_INDETERMINATE', 'Check the saved delivery group.');
  return groupRetirement(group, deliveries);
}

async function deletionChecks(store, issues) {
  const keys = issues.flatMap((issue) => ['catalog/' + issue, 'claims/' + issue]);
  const records = await store.getMany(keys);
  const checks = [];
  for (const [index, issue] of issues.entries()) {
    const i = 2 * index;
    const { value = {}, revision } = records[i] ?? {};
    if (![value.state === 'deleted', value.id === issue, !records[i + 1]].every(Boolean)) return;
    checks.push({ key: keys[i], revision }, { key: keys[i + 1], revision: null });
  }
  return checks;
}

async function saveRetirement(boss, { value: target, revision }, retired, id, localAttemptActive) {
  if (retired.deliveries.some((row) => row.state === 'held' || localAttemptActive?.(row))) return;
  const checks = await deletionChecks(boss.store, retired.issues);
  if (!checks) return;
  const key = 'boss/retired-deliveries/' + inputDigest([boss.key, id]);
  const value = { ...boss.scope, ...retired, retiredAt: boss.store.now() };
  target.deliveries = target.deliveries.filter((row) => !retired.deliveries.includes(row));
  if (retired.group) delete target.deliveryGroups[retired.group.id];
  await boss.save(revision, target, [...checks, { key, revision: null }], [{ key, value }]);
}

async function availableTarget(boss) {
  const failure = coordinationFailure(boss.store);
  assertStoreState(!failure, 'BOSS_COORDINATION', 'Merge coordination ' + failure + '. Delivery suspended.');
  const read = await boss.store.get(boss.key);
  if (!read) return;
  validateTarget(read.value, boss.scope);
  if (!suspendAdmission(read.value)) return read;
}

export async function retireDeletedDeliveries(boss, deleted, localAttemptActive, onError) {
  const groups = new Map(deleted.map((entry) => [entry.groupId ?? entry.attempt, entry]));
  for (const [id, entry] of groups) await retireDeletedDelivery(boss, entry, localAttemptActive, id).catch(onError);
}

async function retireDeletedDelivery(boss, entry, localAttemptActive, id) {
  const read = await availableTarget(boss);
  if (!read) return;
  const retired = retirement(read.value, entry);
  if (!retired) return;
  await saveRetirement(boss, read, retired, id, localAttemptActive);
}
