import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest } from './common.mjs';
import { restoredBossMergeRoute } from './boss-batch-route-recovery.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { confirmAttemptFinish, readAttemptFinish, savedAttemptFinish } from './flow-merge-recovery.mjs';
import { interruptedMergeRepair } from './flow-reconciliation.mjs';
import { retireRecoveredPending } from './flow-store.mjs';
import { executionStarted } from './issue-execution-settings.mjs';
import { interruptedWorkTurn } from './interrupted-work.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { infrastructureFailure, permissionFailure } from './strategy-repair.mjs';
import { storeUnavailable } from './stores/availability.mjs';
import { sameOwner } from './stores/coordination.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';
import { readSnapshot } from './stores/snapshots.mjs';

const actionsUnavailable = 'GITHUB_ACTIONS_UNAVAILABLE';
const explicitOperationalCodes = new Set([
  'STORE_UNAVAILABLE',
  'CONNECTIVITY_FAILURE',
  'FLOW_STALLED',
  'FACTORY_BUG',
  actionsUnavailable,
]);
const operationalFailures = [
  { code: 'CONNECTIVITY_FAILURE', matches: (error) => error.deliveryRecovery || infrastructureFailure(error) },
  { code: 'FACTORY_BUG', matches: (error) => error instanceof ReferenceError || error instanceof TypeError },
];

function flowOwnerFailure(error) {
  return error.humanInput || error.terminalStatus === 'failed' || permissionFailure(error);
}

export function operationalFlowFailure(error) {
  if (flowOwnerFailure(error)) return;
  if (explicitOperationalCodes.has(error.code)) return error.code;
  return operationalFailures.find(({ matches }) => matches(error))?.code;
}

export function operationalFlowResult({ operationalBlocker, result }) {
  if (explicitOperationalCodes.has(operationalBlocker)) return operationalBlocker;
  if (result?.deliveryRecovery) return 'CONNECTIVITY_FAILURE';
}

function flowAttempt({ blocks = [], retiredBlocks = [] } = {}, attemptId) {
  return (
    [...blocks, ...retiredBlocks]
      .flatMap((block) => block.attempts.map((attempt) => ({ block, attempt })))
      .find(({ attempt }) => attempt.id === attemptId) ?? {}
  );
}

function previouslyStarted(service, flow) {
  return !mergedDelivery(flow) && executionStarted(service, flow);
}

function ownsClosure({ closing }, attempt) {
  return Boolean(closing && attempt && attempt.closureId === closing.id);
}

function closureConfirmation(flow, block, attempt) {
  return ['retro', 'cleanup'].includes(block?.kind) && ownsClosure(flow, attempt) && completedExecution(attempt);
}

function eligibleIssue(service, issue, flow, attempt) {
  if (!issue) return false;
  return [!issue.closed, issue.state !== 'needs-approval', attempt || previouslyStarted(service, flow)].every(Boolean);
}

function lastExecution(flow) {
  return flow.blocks
    .filter(({ kind }) => kind !== 'request')
    .map(latestCurrentAttempt)
    .filter(Boolean)
    .toSorted((a, b) => a.startedAt.localeCompare(b.startedAt))
    .at(-1);
}

function acceptsBlocker(playback = {}, attempt = {}, code) {
  const canRecord = !playback.userPaused || code === 'STORE_UNAVAILABLE';
  return [canRecord, attempt.status !== 'stopped', !attempt.stopRequested, !attempt.invalidatedAt].every(Boolean);
}

function attemptRun({ fixerRunId, id } = {}) {
  return fixerRunId ?? id;
}

function currentRun(flow, { runId } = {}, attempt) {
  return runId ?? attemptRun(attempt ?? lastExecution(flow));
}

function runForBlocker(flows, flow, attempt, code) {
  const playback = flows.autoplay.get(flow.issueId);
  if (!acceptsBlocker(playback, attempt, code)) return;
  return currentRun(flow, playback, attempt);
}

function blockAnchor({ id: blockId, kind: blockKind } = {}, { id: attemptId } = {}) {
  return { blockId, blockKind, attemptId };
}

export function reportFlowBlocker(flows, issue, flow, block, attempt, error, code = operationalFlowFailure(error)) {
  if (issue?.closed) return reportClosureConfirmation(flows.service, issue, flow, block, attempt, error, code);
  return reportOpenFlowBlocker(flows, issue, flow, block, attempt, error, code);
}

function reportOpenFlowBlocker(flows, issue, flow, block, attempt, error, code) {
  const { service } = flows;
  if (![service.fixer, code, eligibleIssue(service, issue, flow, attempt)].every(Boolean)) return;
  const details = code === actionsUnavailable ? actionsBlockerDetails(issue, block, attempt) : {};
  const runId = runForBlocker(flows, flow, attempt, code);
  if (![runId, details].every(Boolean)) return;
  service.fixer.report({
    runId,
    issueId: issue.id,
    issueTitle: issue.title,
    issueNumber: issue.issueNumber,
    ...blockAnchor(block, attempt),
    code,
    message: redactValue(error.message),
    ...details,
  });
  return true;
}

function reportClosureConfirmation(service, issue, flow, block, attempt, error, code) {
  if (!['STORE_UNAVAILABLE', 'FLOW_STALLED'].includes(code) || !closureConfirmation(flow, block, attempt)) return;
  return Boolean(
    service.fixer?.report({
      runId: attempt.id,
      issueId: issue.id,
      issueTitle: issue.title,
      issueNumber: issue.issueNumber,
      ...blockAnchor(block, attempt),
      code,
      message: redactValue(error.message),
    })
  );
}

function validActionsRecovery({ requests, deadline, retryAt } = {}) {
  return [Array.isArray(requests), Number.isFinite(deadline), Number.isFinite(retryAt)].every(Boolean);
}

function actionsBlockerDetails(issue, { kind } = {}, { status, result = {} } = {}) {
  const { githubActionsRecovery } = result;
  const eligible = [issue.location !== 'archive', kind === 'investigate', status === 'blocked'];
  if (eligible.every(Boolean) && validActionsRecovery(githubActionsRecovery)) return { githubActionsRecovery };
}

function cachedStore(service) {
  return service.projectStores ?? ensureProjectStores(service, { display: true, allowCached: true });
}

function detachedClaims(snapshot) {
  const { claims = [], issues = [], commands = [] } = snapshot ?? {};
  return {
    claims: claims.filter(({ attemptId }) => attemptId),
    saved: new Map(issues.map(({ id, flow }) => [id, flow])),
    commands,
  };
}

export async function reportDetachedFlowBlockers(flows) {
  const { service } = flows;
  if (!service.fixer) return;
  const { claims, saved, commands } = detachedClaims(readSnapshot(service.root));
  if (!claims.length) return;
  const stores = await cachedStore(service);
  if (stores) reportRunnerClaims(flows, stores.runnerId, claims, saved, commands);
}

function reportRunnerClaims(flows, runnerId, claims, saved, commands) {
  for (const claim of claims) {
    if (claim.runnerId === runnerId) reportDetachedAttempt(flows, claim, saved.get(claim.issueId), commands);
  }
}

function requestedStop(commands, token) {
  return commands.some((command) => command.ownerToken === token && command.status === 'requested');
}

function reportDetachedAttempt(flows, claim, flow, commands) {
  if (flows.active.has(claim.issueId)) return;
  const { block, attempt } = detachedAttempt(flows.store, claim, flow);
  if (![attempt, !attempt?.inputRequestedAt, !requestedStop(commands, claim.token)].every(Boolean)) return;
  reportFlowBlocker(
    flows,
    flows.issues(claim.issueId)[0],
    flow,
    block,
    attempt,
    Error('The saved attempt is still claimed by this Factory installation after its local execution ended.'),
    'FLOW_STALLED'
  );
}

function detachedAttempt(store, claim, flow) {
  return flowAttempt(localClaimedFlow(store, claim) ?? flow, claim.attemptId);
}

function state(status, reason, basis = {}) {
  return { status, reason, ...basis, fingerprint: digest(JSON.stringify([status, basis])) };
}

function held(flows, assignment) {
  return flows.autoplay.get(assignment.issueId)?.userPaused || flows.service.fixer?.isHeld(assignment.id);
}

function operatorPaused(basis) {
  return { state: state('paused', 'The operator paused or stopped this run.', basis) };
}

function finishId(attemptId) {
  return 'finish-' + attemptId;
}

async function finishReceipt(stores, issueId, attemptId) {
  const receipt = await savedAttemptFinish(stores, attemptId);
  if (!receipt) return;
  const { owner = {} } = receipt.input ?? {};
  if ([receipt.kind === 'finish-attempt', owner.issueId === issueId, owner.attemptId === attemptId].every(Boolean))
    return receipt;
}

function completedExecution(attempt) {
  return attempt?.endedAt && ['completed', 'blocked', 'failed', 'stopped'].includes(attempt.status);
}

function requiresStorageRefresh({ projectStores, storeStatus = {}, root }) {
  return storeStatus.unavailable || (!projectStores && existsSync(join(root, '.issues/stores.json')));
}

function recoveryStore(service, issueId) {
  if (!requiresStorageRefresh(service)) return service.projectStores;
  return ensureProjectStores(service, { fresh: true, issueIds: [issueId] });
}

async function issueClaim(stores, issueId) {
  if (stores) return (await stores.coordination.get('claims/' + issueId))?.value;
}

async function recoveryFlow(flows, stores, issue) {
  if (!stores) return flows.read(issue);
  return (await stores.readIssue(issue.id)).flow ?? flows.read(issue);
}

function confirmationBasis(flow, attemptId, receipt = {}) {
  return {
    revision: flow.revision,
    attemptId,
    ...(receipt.status === 'confirmed' && { confirmation: receipt.id }),
  };
}

async function recoveryContext(flows, { issueId, blocker }) {
  const stores = await recoveryStore(flows.service, issueId);
  const claim = await issueClaim(stores, issueId);
  const attemptId = claim?.attemptId ?? blocker.attemptId;
  const receipt = claim ? await readAttemptFinish(stores, claim) : await finishReceipt(stores, issueId, attemptId);
  const issue = flows.selected(issueId);
  const flow = await recoveryFlow(flows, stores, issue);
  return { issue, flow, stores, claim, receipt, basis: confirmationBasis(flow, attemptId, receipt) };
}

function runGuard(flows, assignment) {
  if (held(flows, assignment)) return operatorPaused();
  if (flows.active.has(assignment.issueId))
    return { state: state('running', 'The owning Factory attempt is still active.') };
}

async function observeRecovery(flows, assignment) {
  const guarded = runGuard(flows, assignment);
  if (guarded) return guarded;
  const observed = await recoveryContext(flows, assignment);
  if (held(flows, assignment)) return operatorPaused(observed.basis);
  if (observed.claim) return observeClaimedAttempt(flows, assignment.blocker, observed);
  return observeUnclaimedRoute(flows, assignment.blocker, observed);
}

async function observeUnclaimedRoute(flows, blocker, observed) {
  const { issue, flow, basis } = observed;
  const route = () => ({ ...observed, state: routeRecoveryState(flows, blocker, observed) });
  if (!isBossMergeOutage(issue, flow, blocker)) return route();
  const recovery = await bossMergeRecovery(blocker, observed);
  if (recovery) return { ...observed, ...recovery };
  const current = route();
  if ([current.state.status === 'retryable', current.state.nextAttemptId !== blocker.attemptId].every(Boolean))
    return { state: state('waiting', 'The original Boss Merge attempt is no longer next in the route.', basis) };
  return current;
}

function isBossMergeOutage(issue, flow, blocker) {
  return [
    flow.bossBatch,
    !issue.closed,
    !mergedDelivery(flow),
    blocker.attemptId,
    blocker.blockKind === 'merge',
    blocker.code === 'STORE_UNAVAILABLE',
  ].every(Boolean);
}

function bossMergeHold(flow, block = {}, attempt = {}, blocker, receipt = {}) {
  if ([flow.discarding, flow.closing, flow.bossBatchKilled].some(Boolean))
    return ['waiting', 'The Boss batch is discarding work, closing, or has been killed.'];
  if (![block.id === blocker.blockId, block.kind === 'merge', receipt.status === 'confirmed'].every(Boolean))
    return ['waiting', 'Reconcile the original Boss Merge finish receipt before resuming.'];
  if (block.attempts.at(-1) !== attempt) return ['waiting', 'A later attempt continued the saved Boss Merge block.'];
}

function unresolvedBatchAttempt(flow) {
  return flow.blocks.some(({ attempts }) =>
    attempts.some((entry) => !entry.reconciledAt && ['running', 'stopping', 'uncertain'].includes(entry.status))
  );
}

async function bossMergeRecovery(blocker, { flow, receipt, stores, basis }) {
  const { block, attempt } = flowAttempt(flow, blocker.attemptId);
  const guard = bossMergeHold(flow, block, attempt, blocker, receipt);
  if (guard) return { state: state(...guard, basis) };
  if (stoppedBossMerge(attempt)) return operatorPaused(basis);
  if (unresolvedBatchAttempt(flow))
    return { state: state('waiting', 'Reconcile the previous attempt before restoring the Boss Merge route.', basis) };
  return restoreBossMergeRoute(stores, flow, block, attempt, receipt, basis);
}

function stoppedBossMerge(attempt) {
  return [attempt.status === 'stopped', attempt.stopRequested].some(Boolean);
}

async function restoreBossMergeRoute(stores, flow, block, attempt, receipt, basis) {
  const recovery = await restoredBossMergeRoute(stores, flow, block, attempt, receipt);
  if (recovery.reason) return { state: state('waiting', recovery.reason, basis) };
  if (recovery.flow) {
    return {
      bossRoute: recovery.flow,
      state: state('retryable', 'The original Boss Merge route is available for restoration.', {
        ...basis,
        blockId: block.id,
        operation: 'restore-boss-merge-route',
      }),
    };
  }
}

function routeRecoveryState(flows, blocker, observed) {
  if (blocker.githubActionsRecovery)
    return githubActionsRouteState(flows, observed.issue, observed.flow, blocker, observed.basis);
  return (
    confirmedClosureState(blocker, observed) ??
    flows.fixerRouteState(observed.issue, observed.flow, blocker, observed.basis, state)
  );
}

function confirmedClosureState(blocker, observed) {
  const { flow, basis, receipt } = observed;
  const { block, attempt } = flowAttempt(flow, blocker.attemptId);
  if ([receipt?.status === 'confirmed', closureConfirmation(flow, block, attempt)].every(Boolean)) {
    if ([flow.closing.complete, attempt.status !== 'completed'].some(Boolean))
      return state('finished', 'The saved closure block was confirmed.', basis);
    return state('retryable', 'The confirmed closure block can continue.', { ...basis, operation: receipt.id });
  }
}

function githubActionsRouteState(flows, issue, flow, blocker, basis) {
  const changed = changedActionsAttempt(flow, blocker, basis);
  if (changed) return changed;
  const current = flows.fixerRouteState(issue, flow, blocker, basis, state);
  if (current.status === 'retryable' && current.nextAttemptId !== blocker.attemptId)
    return state('exhausted', 'The saved Investigate attempt is no longer next in the route.', basis);
  return current;
}

function currentRecoveryAttempt(flow, blockId) {
  const block = flow.blocks.find(({ id }) => id === blockId);
  return block && latestCurrentAttempt(block);
}

function changedActionsAttempt(flow, blocker, basis) {
  const { id, status } = currentRecoveryAttempt(flow, blocker.blockId) ?? {};
  if (id === blocker.attemptId) return;
  return status === 'completed'
    ? state('finished', 'The saved Investigate block finished.', basis)
    : state('exhausted', 'The saved Investigate attempt was replaced. Review its latest result.', basis);
}

function matchesClaim({ claim, stores, flow, receipt }, { attemptId = claim.attemptId }) {
  if (claim.attemptId !== attemptId) return false;
  if (claim.runnerId === stores.runnerId) return true;
  const { block = {} } = flowAttempt(flow, claim.attemptId);
  return [receipt, block.kind === 'merge'].every(Boolean);
}

function localClaimedFlow(store, claim) {
  const pending = store.pendingFlow(claim.issueId);
  if (pending?.owner?.issueId === claim.issueId && sameOwner(pending.owner, claim)) return pending.flow;
}

function exactTerminalAttempt(store, { flow, claim, receipt }) {
  const localFlow = localClaimedFlow(store, claim);
  const { block, attempt } = flowAttempt(localFlow ?? flow, claim.attemptId);
  const result = terminalOutcome(attempt, receipt);
  if ([block, result].every(Boolean)) return { block, result, localFlow };
}

function terminalOutcome(attempt, receipt) {
  if (receipt) return receipt.input.result;
  if (completedExecution(attempt)) return attempt;
}

function runningWork(flow, blocker) {
  const block = flow.blocks.find((entry) => entry.id === blocker.blockId);
  if (!block) return;
  const attempt = latestCurrentAttempt(block);
  if (!attempt) return;
  if (
    [
      block.kind === 'work',
      attempt.id === blocker.attemptId,
      attempt.status === 'running',
      !attempt.stopRequested,
      !attempt.inputRequestedAt,
      !attempt.endedAt,
      !attempt.reconciledAt,
      !attempt.terminalStatus,
    ].every(Boolean)
  )
    return { block, attempt };
}

function workToReconcile(localFlow, blocker, { claim, flow, issue }) {
  if (
    ![
      localFlow,
      claim.issueId === issue.id,
      blocker.blockKind === 'work',
      blocker.attemptId,
      !claim.stopRequested,
      !issue.closed,
      !mergedDelivery(flow),
    ].every(Boolean)
  )
    return;
  if (![ownsCheckout(localFlow, claim), runningWork(flow, blocker)].every(Boolean)) return;
  return runningWork(localFlow, blocker);
}

async function interruptedWork(flows, blocker, observed) {
  const { claim, stores, issue } = observed;
  const localFlow = localClaimedFlow(flows.store, claim);
  const saved = workToReconcile(localFlow, blocker, observed);
  if (!saved) return;
  const { block, attempt } = saved;
  const turn = await interruptedWorkTurn(
    flows.service,
    attempt,
    localFlow,
    block.id,
    observed,
    flows.deliveryOptions.createConnection
  );
  if (!turn) return;
  if (
    [
      (await stores.commands(claim)).length,
      flows.active.has(issue.id),
      localClaimedFlow(flows.store, claim) !== localFlow,
    ].some(Boolean)
  )
    return;
  return interruptedResult(saved, localFlow, turn, claim);
}

function interruptedResult({ block, attempt }, localFlow, turn, claim) {
  const { journal, threadId, turnId } = turn;
  const result = {
    ...attempt,
    status: journal ? 'failed' : 'blocked',
    operationalBlocker: 'FLOW_STALLED',
    summary: 'The original Work turn was interrupted before Factory saved its result.',
    result: { ...attempt.result, threadId, turnId },
  };
  return { block, result, localFlow, interruption: { ...turn, owner: digest(claim.token) } };
}

function ownsCheckout(flow, claim) {
  const { workspace, workspaceRunnerId = claim.runnerId } = flow;
  if (!workspace?.checkout) return false;
  return workspaceRunnerId === claim.runnerId && existsSync(workspace.checkout);
}

async function observeClaimedAttempt(flows, blocker, observed) {
  const { stores, claim, basis } = observed;
  if (!matchesClaim(observed, blocker)) {
    const status = isBossMergeOutage(observed.issue, observed.flow, blocker) ? 'waiting' : 'owned';
    return { state: state(status, 'A different attempt or runner owns this issue.', basis) };
  }
  if ((await stores.commands(claim)).length) return operatorPaused(basis);
  const terminal = await detachedResult(flows, blocker, observed);
  return observeDetachedResult(observed, terminal);
}

function detachedResult(flows, blocker, observed) {
  const terminal = exactTerminalAttempt(flows.store, observed);
  if (terminal) return terminal;
  if (blocker.blockKind === 'work') return interruptedWork(flows, blocker, observed);
  return detachedRepair(flows, blocker, observed);
}

function runningMerge(flow, blocker) {
  const block = flow.blocks.find((entry) => entry.id === blocker.blockId && entry.kind === 'merge');
  if ([!block, mergedDelivery(flow)].some(Boolean)) return;
  const attempt = latestCurrentAttempt(block) ?? {};
  const { result = {} } = attempt;
  if (
    [
      attempt.id !== blocker.attemptId,
      attempt.status !== 'running',
      attempt.stopRequested,
      attempt.endedAt,
      attempt.reconciledAt,
      attempt.inputRequestedAt,
      attempt.factoryBlocker,
      attempt.terminalStatus,
      result.humanInput,
      result.mergeConfirmation,
    ].some(Boolean)
  )
    return;
  return { block, attempt };
}

function pendingRepair(store, blocker, { claim, flow, issue }) {
  if (
    [
      !blocker.attemptId,
      blocker.code !== 'FLOW_STALLED',
      issue.closed,
      issue.state === 'needs-approval',
      claim.stopRequested,
    ].some(Boolean)
  )
    return;
  const localFlow = localClaimedFlow(store, claim);
  if (![localFlow, runningMerge(flow, blocker)].every(Boolean)) return;
  return { localFlow, ...runningMerge(localFlow, blocker) };
}

async function detachedRepair(flows, blocker, observed) {
  const { claim, issue, stores } = observed;
  const { localFlow, block, attempt } = pendingRepair(flows.store, blocker, observed) ?? {};
  if (!attempt) return;
  const repair = await interruptedMergeRepair(
    flows.service,
    localFlow,
    block,
    attempt,
    flows.deliveryOptions.createConnection
  ).catch(() => undefined);
  if ([!repair, (await stores.commands(claim)).length, flows.active.has(issue.id)].some(Boolean)) return;
  return {
    block,
    localFlow,
    identity: digest(JSON.stringify([claim.token, repair])),
    result: {
      ...attempt,
      status: 'blocked',
      operationalBlocker: 'FLOW_STALLED',
      summary: 'The repair provider confirmed interruption and all commands ended. Retry Merge.',
    },
  };
}

function observeDetachedResult(observed, terminal) {
  const { claim, basis, receipt } = observed;

  if (!terminal) {
    return {
      state: state(
        'owned',
        'The original attempt has no confirmed terminal result. Reconcile its provider or command before retrying.',
        basis
      ),
    };
  }
  if ([!receipt, terminal.result.status === 'stopped'].every(Boolean)) return operatorPaused(basis);
  return {
    ...observed,
    ...terminal,
    state: state('retryable', 'The exact local attempt result is available for confirmation.', {
      ...basis,
      operation: finishId(claim.attemptId),
      repair: terminal.identity,
      interruption: terminal.interruption,
    }),
  };
}

export async function inspectFlowRecovery(flows, assignment) {
  try {
    return (await observeRecovery(flows, assignment)).state;
  } catch (error) {
    const status = storeUnavailable(error) ? 'waiting' : 'blocked';
    return state(status, redactValue(error.message));
  }
}

function canResume(flows, assignment, previous, current) {
  return current.status === 'retryable' && current.fingerprint === previous.fingerprint && !held(flows, assignment);
}

async function refreshRecoveredFlow(flows, { issue, receipt, stores }) {
  if (receipt?.status === 'confirmed')
    retireRecoveredPending(flows.store, receipt.input.owner, { operationId: receipt.id });
  await stores?.refresh({ issueIds: [issue.id] });
}

async function resumeApprovedRoute(flows, assignment, observed) {
  await refreshRecoveredFlow(flows, observed);
  const guarded = runGuard(flows, assignment);
  if (guarded) return guarded.state;
  const { issue, flow, receipt } = observed;
  if (observed.bossRoute) {
    flows.service.ownServer();
    const saved = await flows.store.save(observed.bossRoute, flow.revision);
    return { status: 'restored', attemptId: receipt.input.owner.attemptId, revision: saved.revision };
  }
  return issue.closed ? resumeConfirmedClosure(flows, issue, receipt) : flows.fixerPlay(assignment, flow);
}

function resumeConfirmedClosure(flows, issue, receipt) {
  flows.resumeClosure(issue.id);
  return { status: 'confirmed', operationId: receipt.id, attemptId: receipt.input.owner.attemptId };
}

async function confirmDetachedAttempt(
  flows,
  assignment,
  { issue, claim, stores, block, receipt, result, localFlow, flow }
) {
  const operationId = finishId(claim.attemptId);
  flows.service.ownServer();
  flows.service.serverControl.allow('/api/flow-action', { action: 'play', issueId: issue.id });
  if (receipt) await confirmAttemptFinish(stores, flows.store, claim, receipt);
  else if (!localFlow) {
    await stores.finishAttempt(claim, { operationId, result });
    retireRecoveredPending(flows.store, claim, { operationId });
    await stores.refresh({ issueIds: [issue.id] });
  } else {
    await flows.fixerConfirm(issue, block, claim, result, assignment);
  }
  resumeConfirmedClosureAttempt(flows, issue, localFlow ?? flow, block, result);
  return { status: 'confirmed', operationId, attemptId: claim.attemptId };
}

function resumeConfirmedClosureAttempt(flows, issue, flow, block, attempt) {
  if (attempt.status === 'completed' && closureConfirmation(flow, block, attempt)) flows.resumeClosure(issue.id);
}

export async function resumeFlowRecovery(flows, assignment, previous) {
  const observed = await observeRecovery(flows, assignment);
  const current = observed.state;
  if (!canResume(flows, assignment, previous, current)) return { status: current.status, reason: current.reason };
  if (observed.claim) return confirmDetachedAttempt(flows, assignment, observed);
  return resumeApprovedRoute(flows, assignment, observed);
}
