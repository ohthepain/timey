import { isDeepStrictEqual } from 'node:util';
import { mergedDelivery } from './merged-issue.mjs';
import { eligibleTickets, deliveryTargetKey } from './boss-ready-delivery.mjs';
import { orderDeliveryEntries, readyMembers } from './boss-delivery.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { sharedResume } from './shared-delivery-resume.mjs';
import { sharedPause, sharedPublication } from './shared-delivery-recovery.mjs';

function waitingSelection(ctx, target, slots) {
  const { runRequests = new Map() } = ctx;
  const tickets = [...runRequests.values()];
  if (!tickets.some((ticket) => ticket.delivery)) return slots;
  const boss = { store: ctx.flows.service.projectStores.coordination, key: deliveryTargetKey(target) };
  const waiting = slots.map((slot) => ({ ...slot }));
  for (const ticket of eligibleTickets(boss, target, tickets)) {
    waiting.push({
      issue: ticket.issueId,
      ticketId: ticket.id,
      queuedAt: ticket.requestedAt,
      state: 'waiting',
      candidate: ticket.delivery.candidate,
    });
  }
  orderDeliveryEntries(waiting, tickets);
  return waiting;
}

function provisional({ maxIssuesPerPr = 5, fillDeadline }, slots) {
  const waiting = slots.filter((entry) => entry.state === 'waiting');
  const [first = {}] = waiting;
  if ([!first.candidate, first.solo, first.groupId].some(Boolean)) return;
  const members = readyMembers(waiting, maxIssuesPerPr, fillDeadline).map((entry) => entry.issue);
  if (members.length > 1)
    return {
      id: 'waiting-' + first.issue,
      leader: first.issue,
      members,
      status: 'Provisional · Waiting for selection',
    };
}

function latest(flow, kind) {
  const block = flow.blocks.findLast((item) => item.kind === kind);
  return block && latestCurrentAttempt(block);
}

function archivedGroups({ mergeTargets, headerFlows }) {
  const groups = new Map();
  for (const [issue, flow] of headerFlows) {
    const publication = sharedPublication(flow);
    const group = manifestOf(publication);
    if (!included(group, groups)) continue;
    if (archived(mergeTargets.get(group.branch), group, issue))
      groups.set(group.id, { ...group, pr: publication, state: 'delivered' });
  }
  return groups;
}

function manifestOf(publication = {}) {
  return publication.sharedDelivery;
}

function included(group, groups) {
  return group?.members.length > 1 && !groups.has(group.id);
}

function archived(target, group, issue) {
  const selected = group.selected.find((row) => row.issue === issue);
  return target?.deliveryArchive?.[inputDigest([issue, selected?.candidate.commit])] === group.id;
}

function interruption({ sharedRecoveryActive = () => false, sharedRecoveryScheduled }, group) {
  const { recovery = {} } = group;
  const detail = { affected: group.leader, label: 'Details', reason: recovery.reason };
  if (sharedRecoveryActive(group.id)) return { ...detail, status: 'Checking GitHub merge status' };
  if (recovery.status === 'mismatch') return { ...detail, status: 'Merge evidence differs · Inspect PR and parents' };
  if (recovery.status === 'unreachable') {
    const next = offlineAction({ sharedRecoveryScheduled });
    return { ...detail, status: 'GitHub unreachable · ' + next };
  }
  return { ...detail, status: 'Merge unconfirmed · Check PR status' };
}

function offlineAction(service) {
  return service.sharedRecoveryScheduled?.() ? 'Retry scheduled' : 'Check connectivity';
}

function confirmedGroupDelivery(flow, group) {
  if (group.state !== 'delivered') return false;
  const delivery = mergedDelivery(flow);
  if (!delivery) return false;
  return [
    delivery.revision,
    delivery.mergedAt,
    delivery.pr === group.pr.pr,
    delivery.url === group.pr.url,
    isDeepStrictEqual(delivery.sharedDelivery, group.pr.sharedDelivery),
  ].every(Boolean);
}

function memberState(ctx, id, group) {
  const row = ctx.rows.get(id) ?? {};
  const flow = ctx.headerFlows.get(id) ?? { blocks: [] };
  if (confirmedGroupDelivery(flow, group)) return { row, id, done: true };
  return attemptState(ctx, id, group, row, latest(flow, 'merge'));
}

function attemptState(ctx, id, group, row, attempt) {
  if (!attempt) return { row, id };
  const done = completed(attempt, group.pr);
  const recovering = recoveringMember(ctx.flows.active.get(id), attempt, group);
  return { row, id, attempt, done, recovering };
}

function completed(attempt, pr) {
  return attempt.status === 'completed' && attempt.result?.pr === pr?.pr;
}

function recoveringMember(active, attempt, group) {
  return [
    attempt.recoveringDelivery === group.id,
    attempt.status === 'running',
    active?.attemptId === attempt.id,
  ].every(Boolean);
}

function approvalAction(kind) {
  return kind === 'pr-review' ? 'Review PR' : 'Respond';
}

function intervention({ id, row, attempt = {} }) {
  const input = row.humanInput;
  if (input)
    return {
      affected: id,
      label: approvalAction(input.kind),
      block: input.blockId,
      reason: input.message,
      status: 'Approval or input needed',
    };
  if ([row.paused, attempt.stopRequested, attempt.status === 'stopped'].some(Boolean))
    return { affected: id, label: 'Inspect stop', status: 'Stopped' };
  if ([['blocked', 'failed', 'uncertain'].includes(attempt.status), attempt.summary !== sharedPause].every(Boolean))
    return { affected: id, label: 'Inspect Merge', status: 'Merge ' + attempt.status, reason: attempt.summary };
}

function progress(members, attention) {
  const pending = members.filter((member) => !member.done);
  if (!pending.length) return;
  const active = pending.find((member) => member.recovering);
  const progress = 'Merged · ' + (members.length - pending.length) + '/' + members.length + ' confirmed';
  if (attention) return { ...attention, status: progress + ' · ' + attention.status };
  if (active) return { status: progress, affected: active.id, label: 'Recovering' };
  return { status: progress, affected: pending[0].id, label: 'Check progress' };
}

async function guidance(ctx, group) {
  if (group.mergeIntent) return interruption(ctx.flows.service, group);
  const members = group.members.map((id) => memberState(ctx, id, group));
  const attention = members
    .filter((member) => !member.done)
    .map(intervention)
    .find(Boolean);
  if (group.state === 'delivered') return progress(members, attention);
  if (group.state === 'paused') return pausedGuidance(ctx, group, attention, members);
  return selectionStatus(group, attention);
}

function selectionStatus(group, attention) {
  return attention ?? { status: group.activity || (group.pr ? 'Waiting to merge' : 'Selected · Preparing PR') };
}

async function pausedGuidance(ctx, group, attention, members) {
  if (group.slotReview)
    return { affected: group.leader, label: 'Details', status: 'Admission held', reason: group.slotReview };

  const blocked = members.some(({ row }) => [row.humanInput, row.paused, row.waitingForApproval].some(Boolean));

  const resume = [ctx.unavailable, blocked].some(Boolean) ? undefined : await sharedResume(ctx.flows, group);
  const detail = attention ?? pausedDetails(group, ctx.headerFlows.get(group.leader));
  return { ...detail, resume };
}

function lookupFailure({ blockingErrors = [] } = {}) {
  const last = blockingErrors.at(-1);
  if (last?.github?.branch && ![last.resolution, last.resolvedAt].some(Boolean)) return last.message;
}

function checkpointFailure({ pendingAssembly, leadAttempt }) {
  if (pendingAssembly && pendingAssembly.attempt === leadAttempt) return pendingAssembly.message;
  return 'Review the failed Publish attempt on the lead issue.';
}

function pausedDetails(group, flow) {
  if (group.pr) return { affected: group.leader, label: 'Details', status: 'Shared PR paused' };
  return {
    affected: group.leader,
    label: 'Open lead',
    status: 'Publish paused · Resume the lead',
    reason: lookupFailure(flow) ?? checkpointFailure(group),
  };
}

function openMember(rows, id) {
  return rows.has(id) && rows.get(id).status !== 'closed';
}

function queueMembers(rows, { leader, members, state }) {
  const ordered = [leader, ...members.filter((issue) => issue !== leader)];
  return state === 'delivered' ? ordered.filter((id) => openMember(rows, id)) : ordered;
}

async function projectGroup(ctx, group) {
  const { id, leader, pr, conflicts } = group;
  const members = queueMembers(ctx.rows, group);
  const detail = await guidance(ctx, { ...group, members });
  if (!detail) return;
  return {
    id,
    leader,
    members,
    excluded: Object.keys(conflicts ?? {}),
    pr: pr && { pr: pr.pr, url: pr.url },
    ...detail,
  };
}

export async function sharedQueue(flows, queues, index, partial) {
  if (partial) return;
  const rows = new Map(index.map((row) => [row.id, row]));
  const ctx = { ...queues, flows, rows };
  const groups = archivedGroups(queues);
  const waiting = [];
  for (const target of queues.mergeTargets.values()) {
    const { deliveries: slots = [] } = target;
    const next = provisional(target, waitingSelection(ctx, target, slots));
    if (next) waiting.push(next);
    addSelected(groups, target, slots);
  }
  const visible = [...groups.values()].filter((group) => group.members.some((id) => openMember(rows, id)));
  const selected = await Promise.all(visible.map((group) => projectGroup(ctx, group)));
  return [...selected.filter(Boolean), ...waiting];
}

function addSelected(groups, { deliveryGroups = {} }, slots) {
  for (const group of Object.values(deliveryGroups)) {
    if (group.selected.length < 2) continue;
    const lead = slots.find((item) => item.issue === group.leader) ?? {};
    groups.set(group.id, { ...group, state: lead.state, leadAttempt: lead.attempt });
  }
}
