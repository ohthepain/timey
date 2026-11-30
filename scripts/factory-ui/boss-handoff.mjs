import { requireThat } from './common.mjs';

const minute = 60_000;
const day = 24 * 60 * minute;
const handoffLeaseMs = 2 * minute;

function localMinute(utc, format) {
  const fields = Object.fromEntries(format.formatToParts(utc).map(({ type, value }) => [type, value]));
  return Date.UTC(fields.year, Number(fields.month) - 1, fields.day, fields.hour, fields.minute);
}

function morningInstant(local, timeZone) {
  requireThat(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local), 'Choose a date and time for the project morning handoff.');
  const wall = Date.parse(local + 'Z');
  requireThat(new Date(wall).toISOString().slice(0, 16) === local, 'Choose a valid project morning date and time.');
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const offsets = new Set([wall - day, wall, wall + day].map((sample) => localMinute(sample, format) - sample));
  const possible = [...offsets].map((offset) => wall - offset).filter((utc) => localMinute(utc, format) === wall);
  requireThat(possible.length === 1, 'Choose an unambiguous project time outside the daylight-saving transition.');
  return possible[0];
}

function longestRecent(values, fallback) {
  return values?.length ? Math.max(...values) : fallback;
}

const suiteReserve = (target, fullSuite) => (fullSuite ? longestRecent(target.suiteTimes, 30 * minute) : 0);

export function scheduleMorning(boss, { id, local, timeZone, fullSuite }) {
  requireThat(/^[a-f0-9-]{36}$/.test(id), 'Use a stable morning goal identity.');
  requireThat(typeof timeZone === 'string' && timeZone.length > 0, 'Enter the project time zone.');
  requireThat(typeof fullSuite === 'boolean', 'Choose whether to run the full suite.');
  const deadline = morningInstant(local, timeZone);
  const now = Date.parse(boss.store.now());
  requireThat(deadline > now, 'Choose a future morning handoff time.');
  return boss.update((target) => {
    requireThat(target.managed, 'Enable Boss coordination for this target first.');
    if (target.handoff?.id === id) return;
    requireThat(
      !target.handoff || target.handoff.outcome,
      'Finish the approved morning handoff before scheduling another.'
    );
    const reserve = suiteReserve(target, fullSuite);
    const cutoff = new Date(Math.max(now, deadline - reserve)).toISOString();
    const recentDeliveryMs = longestRecent(target.deliveryTimes, 0);
    target.handoff = {
      id,
      issuer: 'Project operator',
      recipient: 'The Boss',
      reason: 'Approved morning goal',
      scope: boss.scope,
      local,
      timeZone,
      fullSuite,
      cutoff,
      recentDeliveryMs,
      deadline: new Date(deadline).toISOString(),
    };
  });
}

export function atMorningCutoff(target, now) {
  const goal = target.handoff;
  return Boolean(goal && !goal.outcome && goal.cutoff <= now);
}

export function tooLateForDelivery(target, now) {
  const goal = target.handoff;
  if (!goal?.recentDeliveryMs) return false;
  if (goal.outcome) return false;
  return Date.parse(now) + goal.recentDeliveryMs > Date.parse(goal.cutoff);
}

function startHandoff(boss, runner) {
  const now = boss.store.now();
  return boss.update((target) => {
    if (!atMorningCutoff(target, now)) return;
    target.cutoff = true;
    if (target.handoff.startedAt) return reconcileHandoff(target, now);
    if ([target.active.length > 0, Object.keys(target.writes).length > 0].some(Boolean)) return;
    Object.assign(target.handoff, { runner, startedAt: now, expiresAt: handoffExpiry(now) });
    return target.handoff;
  });
}

const handoffExpiry = (now) => new Date(Date.parse(now) + handoffLeaseMs).toISOString();

function reconcileHandoff(target, now) {
  if (target.handoff.expiresAt > now) return;
  finishHandoff(
    target,
    target.handoff,
    {
      status: 'interrupted',
      error: 'The suite runner stopped renewing its claim. The exact target is unverified.',
    },
    now
  );
}

function refreshHandoff(boss, goal) {
  return boss.update((target) => {
    if (!ownsHandoff(target.handoff, goal)) return;
    target.handoff.expiresAt = handoffExpiry(boss.store.now());
  });
}

function ownsHandoff(current, goal) {
  return [current.id === goal.id, current.runner === goal.runner, !current.outcome].every(Boolean);
}

function suiteStatus({ checked, current, passed }) {
  if (checked !== current) return 'target-moved';
  return passed ? 'verified' : 'suite-failed';
}

async function morningResult(goal, observe, verify) {
  const checked = await observe(goal.scope);
  if (!goal.fullSuite) return { status: 'checkpoint', current: checked };
  const proof = await verify(goal.scope, checked, goal.id);
  const current = await observe(goal.scope);
  return { checked, current, ...proof, status: suiteStatus({ checked, current, passed: proof.passed }) };
}

export async function runMorningHandoff(boss, { runner, observe, verify }) {
  const goal = await startHandoff(boss, runner);
  if (!goal) return;
  const heartbeat = setInterval(() => void refreshHandoff(boss, goal).catch(() => {}), handoffLeaseMs / 4);
  heartbeat.unref();
  try {
    const result = await morningResult(goal, observe, verify).catch((error) => ({
      status: 'blocked',
      error: error.message,
    }));
    return await boss.update((target) => finishHandoff(target, goal, result, boss.store.now()));
  } finally {
    clearInterval(heartbeat);
  }
}

function finishHandoff(target, goal, result, completedAt) {
  if (!ownsHandoff(target.handoff, goal)) return;
  const unfinished = unfinishedIssues(target);
  const outcome = { ...result, completedAt, unfinished, missedWindow: completedAt > goal.deadline };
  target.handoff.outcome = outcome;
  if (result.passed) {
    target.suiteTimes = [...(target.suiteTimes ?? []), Date.parse(completedAt) - Date.parse(goal.startedAt)].slice(-8);
  }
  return outcome;
}

function unfinishedIssues(target) {
  const unfinished = [
    ...new Map([
      ...target.queue.map(({ issue, state }) => [issue, { issue, state }]),
      ...(target.handoff.unfinished ?? []).map((entry) => [entry.issue, entry]),
    ]).values(),
  ];
  return unfinished;
}
