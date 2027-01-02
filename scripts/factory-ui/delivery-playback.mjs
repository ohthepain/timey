import { assertStoreState } from './stores/coordination.mjs';

export class DeliveryRestart extends Error {}

function playable(entry, decision) {
  if (!decision) return !entry.playbackGeneration;
  return [
    decision.issueId === entry.issue,
    decision.generation === entry.playbackGeneration,
    ['play', 'manual'].includes(decision.action),
  ].every(Boolean);
}

export async function checkRegistration(store, request, waiting, expected) {
  const requester = { issue: request.issueId, playbackGeneration: request.playbackGeneration };
  const entries = [requester, ...waiting.filter((entry) => entry.issue !== request.issueId)];
  const keys = entries.map((entry) => 'route-playback/' + entry.issue);
  const records = await store.getMany(keys);
  const held = entries
    .filter((entry, index) => {
      const { revision = null, value } = records[index] ?? {};
      expected.push({ key: keys[index], revision });
      return !playable(entry, value);
    })
    .map((entry) => entry.issue);
  assertStoreState(!held.includes(request.issueId), 'BOSS_NOT_OWNER', 'Delivery playback changed. Start again.');
  return held;
}

function withdraw(entry, issueId, group = {}) {
  delete entry.groupId;
  if (group.leader === entry.issue) entry.regroup = { id: group.id, assembly: group.assembly };
  if (entry.issue !== issueId) {
    entry.state = 'waiting';
    return !entry.ticketId;
  }
  entry.retired = [...new Set([...(entry.retired ?? []), entry.attempt])];
  entry.state = 'paused';
  delete entry.ticketId;
  return true;
}

export function pauseGroup(group, entry) {
  if ([!['held', 'waiting'].includes(entry.state), [!group.pr, group.draft === 'pending'].every(Boolean)].some(Boolean))
    return;
  if ([group.pr, group.members.length > 1].every(Boolean))
    group.slotReview = 'Check the original PR, draft, auto-merge and merge queue before releasing admission.';
  (entry.retired ??= []).push(entry.attempt);
  entry.state = 'paused';
}

function pausePublished(target, group, issue) {
  if ([!group.members.includes(issue), target.owner].some(Boolean)) return;
  const lead = target.deliveries.find((row) => row.issue === group.leader);
  if (lead?.blockId === 'publish') pauseGroup(group, lead);
}

export function holdMember(target, issueId) {
  const { deliveries = [], deliveryGroups = {} } = target;
  const entry = deliveries.find((row) => row.issue === issueId);
  if (!entry) return clearRestart(target, issueId);
  const group = deliveryGroups[entry.groupId];
  clearRestart(target, issueId, group);
  if (!entry.groupId) {
    withdraw(entry, issueId);
    return;
  }
  return holdSelection(target, group, issueId);
}

function holdSelection(target, group, issueId) {
  if (group.pr) return pausePublished(target, group, issueId);
  if ([group.publicationPending, group.receipt, !group.members.includes(issueId)].some(Boolean)) return;
  target.deliveries = target.deliveries.filter((row) => row.groupId !== group.id || withdraw(row, issueId, group));
  delete target.deliveryGroups[group.id];
}

function clearRestart({ deliveries = [], queue = [] }, issueId, { leader = issueId } = {}) {
  for (const row of [...deliveries, ...queue]) if (row.issue === leader) delete row.restart;
}
