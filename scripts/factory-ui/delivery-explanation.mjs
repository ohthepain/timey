import { progressHistory } from './delivery-progress.mjs';
const reasons = new Map(
  Object.entries({
    registration: 'Awaiting delivery registration',
    run: 'Awaiting Run admission',
    dependency: 'Waiting for a dependency',
    approval: 'Approval required',
    paused: 'Paused',
    existing: 'Existing PR',
    solo: 'Solo required',
    ownership: 'Ownership uncertain',
    queue: 'Queue order behind an earlier barrier',
    deadline: 'Arrived after the fill deadline',
    limit: 'Queue order beyond the configured limit',
    capacity: 'Queue order beyond the transaction limit',
    reserved: 'Already selected for another group',
    registered: 'Registered after selection',
    completed: 'Work completed after selection',
    unseen: 'First visible before Publish, earlier eligibility unknown',
    unknown: 'Evidence unknown',
  })
);

function reasonLabel(code) {
  return reasons.get(code) ?? reasons.get('unknown');
}

function queueReason(entry, barrier, fillDeadline) {
  const reasons = [
    [entry.state === 'paused', 'paused'],
    [entry.groupId, 'reserved'],
    [!entry.candidate, 'unknown'],
    [entry.solo, entry.soloReason ?? 'solo'],
    [barrier !== 'queue', barrier],
    [Date.parse(entry.queuedAt) > fillDeadline, 'deadline'],
  ];
  return reasons.find(([matches]) => matches)?.[1] ?? barrier;
}

function queueExclusions({ staleDeliveries = [], deliveries, fillDeadline }, selected, barrier) {
  const included = new Set(selected.map((item) => item.issue));
  const excluded = new Map(
    staleDeliveries.filter((issue) => !included.has(issue)).map((issue) => [issue, 'ownership'])
  );
  for (const entry of deliveries) {
    if (!included.has(entry.issue)) excluded.set(entry.issue, queueReason(entry, barrier, fillDeadline));
  }
  return Array.from(excluded, ([issue, reason]) => ({ issue, reason }));
}
function selectionTrigger(first) {
  if (!first.solo) return 'automatic';
  return first.soloReason ?? 'solo';
}
export function selectionRecord(target, first, selected, claimLimit) {
  const limit = target.maxIssuesPerPr ?? 5;
  const barrier = selected.length >= limit ? 'limit' : selected.length >= claimLimit ? 'capacity' : 'queue';
  const exclusions = queueExclusions(target, selected, barrier);
  delete target.staleDeliveries;
  return { limit, fillDeadline: target.fillDeadline, trigger: selectionTrigger(first), exclusions, arrivals: [] };
}

function knownIssues(group) {
  const { exclusions, arrivals } = group.selection;
  return new Set([...group.selected, ...exclusions, ...arrivals].map((item) => item.issue));
}

export function noteRegistration({ deliveryGroups = {} }, entry, soloReason) {
  if (soloReason) entry.soloReason = soloReason;
  recordArrivals(deliveryGroups, entry.issue);
}
function recordArrivals(deliveryGroups, issue) {
  for (const group of Object.values(deliveryGroups)) {
    if ([!group.selection, group.pr].some(Boolean)) continue;
    if (knownIssues(group).has(issue)) continue;
    group.selection.arrivals.push({ issue, reason: 'registered' });
  }
}

async function observations(boss) {
  try {
    return await boss.observeCandidates?.(boss.scope);
  } catch {
    return null;
  }
}

export async function observeSelection(boss, { deliveryGroups = {} }, request, result) {
  if ([!request, result !== true].some(Boolean)) return;
  const group = Object.values(deliveryGroups).find((item) => item.selection && item.leader === request.issueId);
  if (!group) return;
  if (group.selection.observed !== undefined) return;
  const rows = await observations(boss);
  addObservations(group, rows, false);
}
function addObservations(group, rows, publication) {
  const decision = group.selection;
  decision[publication ? 'publishObserved' : 'observed'] = Array.isArray(rows);
  const seen = knownIssues(group);
  for (const row of rows ?? []) addCandidate(group, row, publication, seen);
}
function addCandidate({ selection: decision, admittedAt }, { issue, reason, completedAt }, publication, seen) {
  if (seen.has(issue)) return;
  if (Date.parse(completedAt) > Date.parse(admittedAt)) decision.arrivals.push({ issue, reason: 'completed' });
  else if (publication) decision.arrivals.push({ issue, reason: 'unseen' });
  else decision.exclusions.push({ issue, reason });
}

export async function beforePublish(boss, group) {
  if (!group.selection || group.pr) return;
  return observations(boss);
}

export function recordPublication(group, rows) {
  if (!group.selection || group.pr) return;
  addObservations(group, rows, true);
}

function summary(group) {
  const decision = group.selection;
  if (!decision) return 'Selection evidence unknown';
  if (decision.trigger !== 'automatic') return 'Deliberately solo';
  if (group.members.length < group.selected.length) return 'Membership changed during assembly';
  return fillReason(group.members.length, decision);
}
function fillReason(size, decision) {
  if (size >= decision.limit) return 'Configured limit reached';
  if (decision.exclusions.length) return 'Other candidates excluded at selection';
  return decision.observed ? 'No other ready work at selection' : 'No other registered work · completed work unknown';
}

function omissionRows(rows = [], phase) {
  return rows.map(({ issue, reason }) => ({ issue, phase, reason: reasonLabel(reason) }));
}
function omissions({ selection, members, conflicts }, selected) {
  const deferred = selected
    .filter((issue) => !members.includes(issue))
    .map((issue) => ({
      issue,
      phase: 'Assembly',
      reason: conflicts?.[issue] ? 'Selected then deferred by conflict' : 'Selected then deferred, reason unknown',
    }));
  return [
    ...omissionRows(selection?.exclusions, 'Selection'),
    ...deferred,
    ...omissionRows(selection?.arrivals, 'After selection'),
  ];
}
function pullRequest(group) {
  const { pr = {}, receipt = {} } = group;
  return validPR(Number(pr.pr ?? receipt.pr));
}
function validPR(pr) {
  return Number.isSafeInteger(pr) && pr > 0 ? pr : null;
}
function coverage(group) {
  const { selection } = group;
  const notes = [summary(group)];
  if (!selection) return notes[0];
  if (!selection.observed) notes.push('Completed candidate coverage unknown');
  if (!selection.publishObserved) notes.push('Pre-publication coverage unknown');
  return notes.join(' · ');
}
function decisionFields(selection = {}) {
  if (!selection.trigger) return { limit: null, trigger: null };
  return {
    limit: selection.limit ?? null,
    fillDeadline: selection.fillDeadline,
    trigger: selection.trigger === 'automatic' ? 'Automatic Publish' : reasonLabel(selection.trigger),
  };
}
export function deliveryExplanation(group, now) {
  const { repository, branch, admittedAt, metrics } = group;
  const record = {
    repository,
    branch,
    admittedAt,
    metrics,
    pr: pullRequest(group),
    progress: progressHistory(group, now),
    ...decisionFields(group.selection),
  };
  const selected = Array.isArray(group.selected) ? group.selected.map((item) => item.issue) : [];
  if (!Array.isArray(group.members) || !Array.isArray(group.selected))
    return { ...record, selected, members: [], omissions: [], summary: 'Membership evidence unknown' };
  return {
    ...record,
    selected,
    members: group.members,
    omissions: omissions(group, selected),
    summary: coverage(group),
  };
}
