import { deliveryTargetKey } from './boss-ready-delivery.mjs';

const minutes = { Publish: 5, CI: 15, Repair: 15, Verification: 15, Merge: 5 };
const reasons = {
  Publish: 'Awaiting publication',
  CI: 'No change in checks',
  Repair: 'No repair progress',
  Verification: 'No new verification results',
  Merge: 'Checks green, awaiting merge',
  paused: 'Delivery paused',
  review: 'Waiting for review',
  cooldown: 'Scheduled cooldown',
  unavailable: 'Evidence unavailable',
};

function elapsed(start, now) {
  return Math.max(0, Date.parse(now) - Date.parse(start));
}

function duration(ms) {
  return Number.isFinite(ms) ? Math.floor(ms / 60000) + 'm' : 'age unknown';
}

function waitingTicket(ticket, target) {
  return (
    [ticket.state === 'queued', ticket.delivery, !ticket.dependencies, !ticket.owner].every(Boolean) &&
    deliveryTargetKey(ticket.delivery) === deliveryTargetKey(target)
  );
}

function waitingIssues(target, group, now, tickets) {
  const entries = [...target.queue, ...target.deliveries].filter((row) => row.state === 'waiting');
  for (const ticket of tickets.filter((item) => waitingTicket(item, target)))
    entries.push({ issue: ticket.issueId, queuedAt: ticket.requestedAt });
  const queue = new Map();
  for (const { issue, queuedAt } of entries) {
    if (!group.members.includes(issue)) queue.set(issue, { issue, queuedAt, ageMs: elapsed(queuedAt, now) });
  }
  return [...queue.values()];
}

function hold(target, group, entry) {
  if ([group.mergeIntent, target.incident].some(Boolean)) return 'unavailable';
  if (target.hold) return 'paused';
  if (entry.state !== 'held') {
    const { wait = 'paused' } = group.progress;
    return wait;
  }
}

function changeWait(clock, wait, now) {
  if (clock.wait === wait) return;
  if (clock.wait) clock.activeSince = now;
  clock.wait = wait;
}

function advance(clock, { phase, marker }, now) {
  if ([clock.phase === phase, clock.marker === marker].every(Boolean)) return;
  if (clock.open) {
    clock.open.recoveredAt = now;
    clock.open.durationMs = elapsed(clock.open.startedAt, now);
    clock.incidents.push(clock.open);
    delete clock.open;
  }
  if (clock.phase !== phase) clock.phaseStartedAt = now;
  Object.assign(clock, { phase, marker, lastChange: now, activeSince: now });
}

function expectedWait(clock, { wait, until }, now) {
  if (wait !== 'cooldown' || Date.parse(until) > Date.parse(now)) return wait;
  if (clock.wait === 'cooldown') changeWait(clock, undefined, until);
}

function publicationSignal(group, patch) {
  const { progress = {} } = group;
  if ([patch.assembly, !group.pr].every(Boolean)) return { phase: 'Publish', marker: patch.assembly.commit };
  if (patch.pr && progress.phase === 'Publish') return { phase: 'CI', marker: patch.pr.head };
  return group.progress;
}

function signal(group, patch) {
  if (group.receipt) return { phase: 'Delivered' };
  return patch.progress ?? publicationSignal(group, patch) ?? initialSignal(group);
}

function initialSignal(group) {
  return { phase: group.pr ? 'CI' : 'Publish' };
}

export function updateProgress(target, group, patch, now) {
  group.progress = signal(group, patch);
  const entry = target.deliveries.find((row) => row.issue === group.leader) ?? {};
  const { measurement: clock = { incidents: [] } } = group;
  group.measurement = clock;
  advance(clock, group.progress, now);
  clock.attempt = entry.attempt;
  const wait = hold(target, group, entry) ?? expectedWait(clock, group.progress, now);
  changeWait(clock, wait, now);
  const { wait: reason = clock.phase } = clock;
  clock.reason = reasons[reason];
}

export function refreshProgress(target, now) {
  for (const group of Object.values(target.deliveryGroups ?? {})) updateProgress(target, group, {}, now);
}

function stallThresholdReached(clock, now) {
  return !clock.wait && elapsed(clock.activeSince, now) >= minutes[clock.phase] * 60000;
}

function detect(target, group, now, tickets) {
  const clock = group.measurement;
  if (clock.open || !stallThresholdReached(clock, now)) return;
  clock.open = {
    phase: clock.phase,
    attempt: clock.attempt,
    phaseStartedAt: clock.phaseStartedAt,
    startedAt: clock.activeSince,
    lastChange: clock.lastChange,
    detectedAt: now,
    reason: clock.reason,
    members: group.members,
    pr: group.pr?.pr,
    waiting: waitingIssues(target, group, now, tickets),
  };
}

export async function observeDeliveryProgress(boss) {
  const [read, runs] = await boss.store.getMany([boss.key, 'boss/run']);
  if (!read?.value.deliveryGroups) return;
  const { value: target, revision } = read;
  const groups = Object.values(target.deliveryGroups);
  const snapshot = () => JSON.stringify(groups.map((group) => group.measurement));
  const before = snapshot();
  const now = boss.store.now();
  refreshProgress(target, now);
  groups.forEach((group) => detect(target, group, now, runs?.value.entries ?? []));
  if (before !== snapshot()) await boss.save(revision, target);
}

function impact(waiting) {
  const ages = waiting.map((row) => row.issue + ' (' + duration(row.ageMs) + ')');
  return [waiting.length + ' waiting', ...ages].join(' · ');
}

export function deliveryAttention(target, now, tickets) {
  const messages = [];
  const activeStall = ({ measurement }) => measurement?.open && stallThresholdReached(measurement, now);
  for (const group of Object.values(target.deliveryGroups ?? {}).filter(activeStall)) {
    const clock = group.measurement;
    messages.push(
      [
        target.repository + ' → ' + target.branch,
        group.pr ? 'PR #' + group.pr.pr : 'Before PR',
        clock.phase + ' stalled for ' + duration(elapsed(clock.open.startedAt, now)),
        clock.reason,
        'Members ' + group.members.join(', '),
        impact(waitingIssues(target, group, now, tickets)),
        'Inspect PR and runner logs before retrying.',
      ].join(' · ')
    );
  }
  return messages;
}

export function progressHistory({ measurement }, now) {
  if (!measurement) return [];
  const lines = measurement.incidents.map((row) =>
    [
      row.phase + ' stalled for ' + duration(row.durationMs),
      'Recovered ' + row.recoveredAt,
      row.reason,
      'Last change ' + row.lastChange,
      impact(row.waiting),
    ].join(' · ')
  );
  if (now)
    lines.push(
      [
        measurement.phase + ' since ' + measurement.phaseStartedAt,
        measurement.reason,
        'Last change ' + duration(elapsed(measurement.lastChange, now)) + ' ago',
      ].join(' · ')
    );
  return lines;
}
