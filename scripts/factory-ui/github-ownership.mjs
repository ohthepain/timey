import { connectedIssue, githubIssueClosed } from './github-workflow-fields.mjs';

export const heartbeatMs = 120_000;
const missedCheckIns = 5;

export function expired(claim) {
  return Boolean(claim?.activity && Date.now() - Date.parse(claim.observedAt) >= heartbeatMs * missedCheckIns);
}

export function ownerState(flows, issue, scope) {
  const worker = flows.active.get(issue.id)?.blockId;
  if (scope === 'closure') return { activity: 'closing', worker };
  if (worker) return { activity: 'running', worker };
  return { activity: playbackActivity(flows.autoplay.get(issue.id)) };
}

function playbackActivity({ mode } = {}) {
  return ['paused', 'waiting'].includes(mode) ? mode : 'running';
}

function localBlocker(flows, issue, entering) {
  const active = flows.active.get(issue.id);
  if (active && active.attemptId !== entering) return 'Stop the local worker before recovering ownership.';
  if (entering) return '';
  return operationBlocker(flows, issue.id);
}

function operationBlocker(flows, id) {
  if (flows.closureTasks.has(id) || flows.overnight.owns(id))
    return 'Stop the local operation before recovering ownership.';
  return '';
}

export async function recoveryBlocker(service, issue, entering) {
  const local = localBlocker(service.flows, issue, entering);
  if (local) return local;
  const saved = await service.projectStores?.coordination.get('claims/' + issue.id);
  if (saved) return 'Recover the saved attempt in Issue settings before recovering ownership.';
  return '';
}

function recoveryAdvice(claim) {
  if (!claim.activity)
    return 'This older claim has no heartbeat. Its creation date cannot confirm that the remote worker stopped.';
  if (claim.protectedWrite)
    return 'The runner stopped checking in during delivery or closure. Check the PR and GitHub outcome before releasing ownership.';
  if (claim.repositoryClaim) return 'Review and release this older GitHub branch before starting a new run.';
  return 'The runner missed five check-ins. The next run can replace this claim automatically.';
}

export async function ownershipPanel(service, issue, result) {
  const { claim, ownedHere } = result;
  if (!claim) return { ...result, status: 'Available' };
  const github = await githubStatus(service, issue);
  if (ownedHere) return localPanel(service.flows, issue, result, github);
  if (checkingIn(claim))
    return {
      ...result,
      github,
      activity: claim.activity,
      worker: claim.worker,
      advice: 'Use the owning Factory instance to stop or resume this run.',
    };
  return recoveryPanel(service, issue, result, github);
}

function localPanel(flows, issue, result, github) {
  const held = flows.githubClaims.local(issue);
  if (!held) return { status: 'Ownership changed. Refresh to see the current runner.' };
  const state = ownerState(flows, issue, held.scope);
  const active = flows.active.get(issue.id);
  const advice = flows.autoplay.get(issue.id)?.reason;
  return {
    ...result,
    github,
    ...state,
    advice,
    stopWorker: stoppableWorker(active, held.scope),
  };
}

function stoppableWorker(active, scope) {
  if (scope === 'closure' || active?.controller.signal.aborted) return;
  return active?.attemptId;
}

function checkingIn(claim) {
  return claim.activity && !expired(claim);
}

async function githubStatus(service, issue) {
  const { remote } = await connectedIssue(service, issue.github_issue);
  if (!githubIssueClosed(remote)) return 'Open on GitHub';
  return ['Closed on GitHub', remote.state_reason || remote.status?.name].filter(Boolean).join(' · ');
}

async function recoveryPanel(service, issue, result, github) {
  const { claim } = result;
  const blocker = await recoveryBlocker(service, issue);
  return {
    ...result,
    github,
    status: claim.activity ? 'Unreachable' : 'Legacy claim',
    advice: blocker || recoveryAdvice(claim),
    canRecover: !blocker,
    review: !claim.activity || claim.protectedWrite,
  };
}
