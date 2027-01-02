import { claimWaitReason } from './boss-run-queue.mjs';
import { singleRunMaster } from './issue-group.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { sameOwner } from './stores/coordination.mjs';

const labels = {
  investigation: 'Investigating',
  review: 'Reviewing request',
  planning: 'Planning',
  workspace: 'Preparing workspace',
  implementation: 'Implementing',
  repair: 'Repairing',
  conflict: 'Resolving conflicts',
  verification: 'Verifying',
  browser: 'Running browser tests',
  update: 'Updating branch',
  publication: 'Publishing',
  ci: 'Waiting for CI',
  approval: 'Waiting for approval',
  github: 'Waiting for GitHub readiness',
  dependency: 'Waiting for dependencies',
  'run-capacity': 'Waiting for Run capacity',
  'merge-capacity': 'Waiting for Merge capacity',
  restart: 'Waiting for restart',
  'waiting-repair': 'Waiting for repair',
  'branch-update': 'Branch update required',
  'retry-work': 'Retry Work',
  merging: 'Merging',
  confirmation: 'Confirming merge',
  running: 'Running',
  waiting: 'Waiting',
  paused: 'Paused',
  pausing: 'Pausing',
  input: 'Needs input',
  retrying: 'Retrying',
  failed: 'Failed',
  interrupted: 'Interrupted',
  unavailable: 'Activity unavailable',
  unconfirmed: 'Activity unconfirmed',
  implemented: 'Implemented',
  integrated: 'Integrated',
  delivered: 'Delivered',
  closed: 'Closed',
  stopped: 'Stopped',
  blocked: 'Blocked',
};

export function currentBlock(flow, row, recovery) {
  if (recovery?.block) return recovery.block;
  if (row.activeBlock) return flow.blocks.find((b) => b.id === row.activeBlock.id);
  return flow.blocks.filter(latestCurrentAttempt).reduce((last, block) => {
    if (!last || latestCurrentAttempt(block).startedAt >= latestCurrentAttempt(last).startedAt) return block;
    return last;
  }, undefined);
}

function currentPhase({ attempt, claim, active = {} }) {
  const phase = active.attemptId === attempt.id ? (active.phase ?? attempt.phase) : attempt.phase;
  return validPhase(phase, attempt, claim);
}
function validPhase(phase, attempt, claim) {
  if (phase?.attemptId === attempt.id && phaseOwner(phase, claim)) return phase;
}

function phaseOwner(phase, claim = {}) {
  return Object.hasOwn(labels, phase.code) && phase.owner === claim.runnerId && phase.acquiredAt === claim.acquiredAt;
}
function coordination({ issue, queues, merge, attempt, claim }) {
  const ticket = queues.runRequests.get(issue.id);
  const run = !ticket?.owner || sameOwner(ticket.owner, claim) ? ticket : undefined;
  const matches = (entry) => entry.issue === issue.id && entry.attempt === attempt?.id;
  const slot = merge?.deliveries?.find(matches);
  const entry = merge?.queue?.find(matches);
  return { run, slot, entry, resources: heldResources(run, slot, entry, merge) };
}
function exclusive(entry, merge) {
  return entry.state === 'active' && entry.attempt === merge.holder;
}
function heldResources(run = {}, slot = {}, entry = {}, merge) {
  const resources = [];
  if (run.state === 'granted') resources.push('Run slot');
  if (slot.state === 'held') resources.push('Merge slot');
  if (exclusive(entry, merge)) resources.push('Exclusive delivery');
  return resources;
}

function wait(code, detail, id, queues, position, startedAt) {
  const number = queues.numbers?.get(id);
  const blocker = number ? { id, number } : undefined;
  return { code, detail, blocker, position, startedAt };
}

function dependencyId(value) {
  return value?.id ?? value;
}
export function dependencyPhase({ dependencies, reason }, queues = {}) {
  if (/restart or deployment required|restart factory|waiting for factory update/i.test(reason))
    return { code: 'restart', detail: reason };
  if (!dependencies) return;
  const blockers = Array.from(new Set(dependencies.map(dependencyId)), (id) => ({
    id,
    number: queues.numbers?.get(id),
  })).filter(({ number }) => number);
  if (blockers.length <= 1) return { code: 'dependency', detail: reason, blocker: blockers[0] };
  const numbers = blockers.map(({ number }) => '#' + number);
  return {
    code: 'dependency',
    detail: reason,
    blockers,
    label: 'Waiting for ' + new Intl.ListFormat('en').format(numbers),
  };
}
function runWait({ run, queues }) {
  const { dependencies, reason, waitStartedAt } = run;
  if (reason === claimWaitReason) return { code: 'waiting', detail: reason };
  if (dependencies === null) return { code: 'unconfirmed', detail: reason };
  return (
    dependencyPhase(run, queues) ??
    wait('run-capacity', reason, null, queues, queues.positions.get(run.issueId), waitStartedAt)
  );
}

function mergeWait({ merge, slot = {}, entry, queues, issue }) {
  const reservation = slot.state === 'waiting';
  const waiting = reservation ? slot : entry;
  const list = reservation ? merge.deliveries : merge.queue;
  const position = list.filter((item) => item.state === 'waiting').indexOf(waiting) + 1;
  const id = reservation ? undefined : exclusiveBlocker(merge, issue);
  return wait('merge-capacity', undefined, id, queues, position, waiting.queuedAt);
}
function exclusiveBlocker(merge, issue) {
  const holder = merge.queue.find((item) => exclusive(item, merge));
  if ([holder, holder?.issue !== issue.id, !merge.hold, !merge.incident].every(Boolean)) return holder.issue;
}

function checkpointWait(ctx, { code } = {}) {
  const { slot = {}, entry = {}, run = {} } = ctx;
  if (slot.state === 'waiting') return mergeWait(ctx);
  if (
    entry.state === 'waiting' &&
    !['browser', 'verification', 'repair', 'conflict', 'ci', 'approval', 'github'].includes(code)
  )
    return mergeWait(ctx);
  return checkpointReason(run, code);
}
function checkpointReason(run, code) {
  if (run.state === 'waiting' && !['ci', 'github', 'approval', 'merge-capacity'].includes(code))
    return { code: 'waiting', detail: run.reason };
}

function differentAttempt(claim, attempt) {
  return claim && claim.attemptId !== attempt.id;
}
function stopRequested(queues, claim, attempt) {
  return [queues.stops.get(claim?.token) === attempt.id, attempt.status === 'stopping', attempt.pauseRequestedAt].some(
    Boolean
  );
}

function liveActivity(ctx) {
  const { run = {}, attempt, claim, queues } = ctx;
  if (differentAttempt(claim, attempt)) return { code: 'unconfirmed' };
  if (stopRequested(queues, claim, attempt)) return { code: 'pausing' };
  if (run.state === 'queued') return runWait(ctx);
  return runningPhase(ctx);
}
function runningPhase(ctx) {
  const { claim, active, attempt } = ctx;
  const phase = currentPhase(ctx);
  const wait = checkpointWait(ctx, phase);
  if (wait) return wait;
  return observedPhase(phase, claim, active, attempt);
}
function fallback(attempt) {
  if (attempt.retryingBlocker) return { code: 'retrying' };
  if (attempt.inputRequestedAt) return { code: 'input' };
  return { code: 'running', freshness: 'unconfirmed' };
}
function observedPhase(phase, claim, active = {}, attempt) {
  if (!claim && active.attemptId !== attempt.id) return { code: 'unconfirmed' };
  if (!phase) return fallback(attempt);
  const { code, startedAt, detail, pendingChecks, pr, trackingIssueId } = phase;
  return { code, startedAt, detail, pendingChecks, pr, trackingIssueId };
}

function idleActivity(ctx, retrying) {
  const { run = {} } = ctx;
  if (run.state === 'queued') return runWait(ctx);
  if (retrying) return { code: 'retrying' };
  return admissionWait(run, ctx.handoff) ?? terminalActivity(ctx);
}
function admissionWait(run, handoff) {
  if ([run.state === 'granted', !run.owner].every(Boolean))
    return { code: 'waiting', detail: 'Run slot granted. Waiting for the block to start.' };
  if (handoff) return { code: 'waiting', detail: handoff.reason || 'Waiting for the next route step.' };
}
function factoryWait(attempt, recovery) {
  return recovery?.phase ?? { code: 'restart', detail: attempt.factoryBlocker.reason };
}
function terminalActivity({ attempt = {}, row, integrated, implemented, claim, recovery }) {
  if (attempt.factoryBlocker) return factoryWait(attempt, recovery);
  const code = terminalCode(attempt);
  if (code) return { code };
  if (integrated) return { code: 'integrated' };
  return completion(row, implemented, claim);
}
function terminalCode(attempt) {
  if (attempt.terminalStatus === 'failed') return 'failed';
  if (attempt.status === 'stopped' && attempt.pauseRequestedAt) return 'paused';
  return { failed: 'failed', blocked: 'blocked', stopped: 'stopped', uncertain: 'unconfirmed' }[attempt.status];
}
function completion(row, implemented, claim) {
  if (claim) return { code: 'unconfirmed', detail: 'Review issue ownership before resuming.' };
  if (row.status === 'running') return { code: 'running', freshness: 'unconfirmed' };
  if (implemented) return { code: 'implemented' };
}

function operation(ctx) {
  const { issue, delivered } = ctx;
  if (issue.closed) return { code: 'closed' };
  if (delivered) return { code: 'delivered' };
  return availability(ctx);
}
function availability(ctx) {
  const { queues, row } = ctx;
  const { remote = new Map() } = queues;
  if (queues.unavailable) return { code: 'unavailable' };
  if (remote.get(ctx.issue.id) === null) return { code: 'unconfirmed' };
  if (row.disconnected) return { code: 'interrupted', freshness: 'interrupted' };
  return controlledActivity(ctx);
}
function controlledActivity(ctx) {
  const { issue, row, retrying } = ctx;
  if ([issue.state === 'needs-approval', row.waitingForApproval].some(Boolean)) return { code: 'approval' };
  if (row.paused) return pauseState(row);
  if (row.humanInput) return { code: 'input', detail: row.humanInput.message };
  return plannedActivity(ctx, retrying);
}
function pauseState(row) {
  return { code: row.activeBlock ? 'pausing' : 'paused' };
}
function plannedActivity(ctx, retrying) {
  if (ctx.row.activeBlock && ctx.attempt) return liveActivity(ctx);
  return idleActivity(ctx, retrying);
}

function activityOwner(queues, issue, active) {
  return queues.claims.get(issue.id) ?? active?.storeOwner;
}
export function issueActivity(ctx) {
  const { row, flow, queues, issue, recovery } = ctx;
  const block = currentBlock(flow, row, recovery);
  const attempt = block && latestCurrentAttempt(block);
  const claim = activityOwner(queues, issue, ctx.active);
  const state = { ...ctx, claim, attempt };
  const capacity = coordination(state);
  const phase = operation({ ...state, ...capacity });
  if (!phase) return;
  return describe(phase, block, attempt, capacity);
}
function describe(phase, block, attempt, capacity) {
  const { code, blocker } = phase;
  return {
    label: blocker ? 'Waiting for #' + blocker.number : labels[code],
    freshness: ['unavailable', 'unconfirmed'].includes(code) ? code : 'current',
    ...identity(block, attempt),
    resources: capacity.resources,
    ...phase,
  };
}

function identity(block, attempt) {
  return { blockId: block?.id, attemptId: attempt?.id, pr: resultPR(attempt) };
}
function resultPR(attempt) {
  return attempt?.result?.pr;
}
const statuses = {
  implementation: 'working',
  integrated: 'implemented',
  interrupted: 'disconnected',
  dependency: 'waiting-dependency',
  'run-capacity': 'waiting-run',
};
export function executionStatus({ code } = {}, implemented) {
  if (code === 'merge-capacity') return implemented ? 'implemented-waiting-merge' : 'waiting-merge';
  return statuses[code] ?? code;
}

function activityNumbers(issues, snapshot) {
  const numbers = new Map(snapshot?.issues?.map(({ id, number }) => [id, number]));
  const visible = issues.map(({ id, github_issue, issueNumber }) => [id, github_issue?.number ?? issueNumber]);
  for (const [id, number] of visible) if (number) numbers.set(id, number);
  return numbers;
}

export function activityContext(queues, issues, snapshot) {
  const claims = new Map(snapshot?.claims?.map((owner) => [owner.issueId, owner]));
  for (const [id, claim] of queues.remoteClaims ?? []) {
    if (claim) claims.set(id, claim);
    else claims.delete(id);
  }
  const stops = new Map(
    snapshot?.commands?.filter((c) => c.status === 'requested').map((c) => [c.ownerToken, c.attemptId])
  );
  const numbers = activityNumbers(issues, snapshot);
  const queued = [...queues.runRequests.values()].filter((ticket) => ticket.state === 'queued');
  const positions = new Map(queued.map(({ issueId }, i) => [issueId, i + 1]));
  return Object.assign(queues, { claims, stops, numbers, positions });
}

function trackedActivity(master, selected, all, row) {
  if (!master) return selectedChild(selected, row);
  const activeBlock = master.activeBlock;
  if ([all.has(row.masterId), activeBlock?.sequentialChildId === row.id].some(Boolean)) return master.activity;
}
function selectedChild(selected, row) {
  if (selected?.masterId === row.masterId) return selected.activity;
}
export function trackChildren(rows, issues, selected) {
  const masters = new Map(rows.filter((row) => row.isMaster).map((row) => [row.id, row]));
  const all = new Set(issues.filter(singleRunMaster).map((issue) => issue.id));
  for (const row of rows.filter((row) => row.masterId && row.activity?.code !== 'closed')) {
    const master = masters.get(row.masterId);
    const activity = trackedActivity(master, selected, all, row);
    if (!activity) continue;
    row.activity = { ...activity, trackingIssueId: row.masterId };
    row.executionStatus = executionStatus(row.activity);
  }
}

export async function readActivityQueue(service, queue, claims = []) {
  const stores = service.projectStores;
  if (!stores?.pinnedRead) return { run: await queue.read() };
  return stores.pinnedRead(async ({ coordination }) => {
    const run = await queue.read(coordination);
    const routes = await coordination.list('route-handoffs/');
    const remoteIds = remoteOwners(run, claims, stores.runnerId);
    const activity = await readRemote(coordination, run, remoteIds);
    return {
      ...activity,
      routes: routes.map((row) => row.value).filter((route) => route.projectId === stores.projectId),
    };
  });
}
function remoteOwners(run, claims, runnerId) {
  const remoteIds = new Set();
  for (const owner of [...claims, ...run.entries.map((entry) => entry.owner)].filter(Boolean)) {
    if (owner.runnerId && owner.runnerId !== runnerId) remoteIds.add(owner.issueId);
  }
  return remoteIds;
}
async function readRemote(coordination, run, remoteIds) {
  if (!remoteIds.size) return { run };
  const ids = [...remoteIds];
  const records = await coordination.records.activityRecords(ids.flatMap((id) => ['flows/' + id, 'claims/' + id]));
  const remote = new Map(ids.map((id, i) => [id, records[2 * i]?.value ?? null]));
  const remoteClaims = new Map(ids.map((id, i) => [id, records[2 * i + 1]?.value]));
  return { run, remote, remoteClaims };
}
