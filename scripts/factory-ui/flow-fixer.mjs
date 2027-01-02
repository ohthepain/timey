import { inspectPairedWork, confirmPairedWork } from './paired-work-recovery.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest } from './common.mjs';
import { restoredBossMergeRoute } from './boss-batch-route-recovery.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { inspectEffect } from './flow-effect-recovery.mjs';
import { confirmAttemptFinish, readAttemptFinish, savedAttemptFinish } from './flow-merge-recovery.mjs';
import { retireRecoveredPending } from './flow-store.mjs';
import { executionStarted } from './issue-execution-settings.mjs';
import { interruptedTurn } from './interrupted-work.mjs';
import { ownsPublishedPlayback, readPlayback } from './route-playback.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { infrastructureFailure, permissionFailure } from './strategy-repair.mjs';
import { storeUnavailable, transientDatabase } from './stores/availability.mjs';
import { sameOwner } from './stores/coordination.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';
import { readSnapshot, snapshotIssueIndex } from './stores/snapshots.mjs';

const actionsUnavailable = 'GITHUB_ACTIONS_UNAVAILABLE';
const explicitOperationalCodes = new Set([
  'STORE_UNAVAILABLE',
  'CONNECTIVITY_FAILURE',
  'FLOW_STALLED',
  'FACTORY_BUG',
  actionsUnavailable,
]);
const operationalFailures = [
  { code: 'STORE_UNAVAILABLE', matches: transientDatabase },
  { code: 'CONNECTIVITY_FAILURE', matches: (error) => error.deliveryRecovery || infrastructureFailure(error) },
  { code: 'FACTORY_BUG', matches: (error) => error instanceof ReferenceError || error instanceof TypeError },
];

function transientProvider(error) {
  return ['failed', 'interrupted'].includes(error.terminalStatus) && infrastructureFailure(error);
}

function flowOwnerFailure(error) {
  if (error.humanInput || permissionFailure(error)) return true;
  return [error.terminalStatus === 'failed', !transientProvider(error), !transientDatabase(error)].every(Boolean);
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
  if (issue?.closed) return reportClosureConfirmation(flows, issue, flow, block, attempt, error, code);
  return reportOpenFlowBlocker(flows, issue, flow, block, attempt, error, code);
}

export function reportDatabaseAdmission(flows, issue, flow, block, error, attempt = {}) {
  if (
    ![
      transientDatabase(error),
      !error.databaseReported,
      flows.service.fixer,
      issue.state !== 'needs-approval',
      block,
    ].every(Boolean)
  )
    return;
  const runId =
    flows.autoplay.get(issue.id)?.runId ?? digest(JSON.stringify([issue.id, flow.revision, block.id, attempt.id]));
  flows.service.fixer.report({
    runId,
    issueId: issue.id,
    issueTitle: issue.title,
    issueNumber: issue.issueNumber,
    ...blockAnchor(block, attempt),
    database: true,
    code: 'STORE_UNAVAILABLE',
    message: error.message,
    admission: { revision: flow.revision },
  });
  error.databaseReported = true;
}

function databaseAnchor(flows, issue, error) {
  if (!transientDatabase(error)) return {};
  const owner = flows.active.get(issue.id)?.storeOwner;
  return { database: true, ...(owner && { ownerDigest: digest(owner.token) }) };
}

function providerAnchor(flows, issue, block = {}, attempt = {}, error) {
  if (
    ![transientProvider(error), ['work', 'publish', 'merge'].includes(block.kind), attempt.status === 'blocked'].every(
      Boolean
    )
  )
    return {};
  const owner = flows.active.get(issue.id)?.storeOwner;
  return { providerOutage: true, ...(owner && { ownerDigest: digest(owner.token) }) };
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
    ...providerAnchor(flows, issue, block, attempt, error),
    ...databaseAnchor(flows, issue, error),
  });
  return true;
}

function detachedClosure(flow, block = {}, attempt, code) {
  return (
    code === 'FLOW_STALLED' &&
    ownsClosure(flow, attempt) &&
    [!flow.closing.complete, ['retro', 'cleanup'].includes(block.kind)].every(Boolean) &&
    runningAttempt(flow, blockAnchor(block, attempt))
  );
}

function reportClosureConfirmation(flows, issue, flow, block, attempt, error, code) {
  const detached = detachedClosure(flow, block, attempt, code);
  if (!['STORE_UNAVAILABLE', 'FLOW_STALLED'].includes(code) || !(detached || closureConfirmation(flow, block, attempt)))
    return;
  return Boolean(
    flows.service.fixer?.report({
      runId: attempt.id,
      ...databaseAnchor(flows, issue, error),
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
  const { claims = [], commands = [] } = snapshot ?? {};
  return {
    claims: claims.filter(({ attemptId }) => attemptId),
    saved: snapshotIssueIndex(snapshot),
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
    if (claim.runnerId !== runnerId) continue;
    reportDetachedAttempt(flows, claim, saved.get(claim.issueId), commands);
  }
}

function requestedStop(commands, token) {
  return commands.some((command) => command.ownerToken === token && command.status === 'requested');
}

function reportDetachedAttempt(flows, claim, issue = {}, commands) {
  if (flows.active.has(claim.issueId)) return;
  const { flow } = issue;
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
  if (stores) return stores.coordination.get('claims/' + issueId);
}

async function recoveryFlow(flows, stores, issue) {
  if (!stores) return flows.read(issue);
  return (await stores.readIssue(issue.id)).flow ?? flows.read(issue);
}

function confirmationBasis(flow, attemptId, receipt = {}, record) {
  return {
    revision: flow.revision,
    ...(record && { claimRevision: record.revision, ownerDigest: ownerTokenDigest(record.value) }),
    attemptId,
    ...(receipt.status === 'confirmed' && { confirmation: receipt.id }),
  };
}

async function recoveryContext(flows, { issueId, blocker }) {
  const stores = await recoveryStore(flows.service, issueId);
  const record = await issueClaim(stores, issueId);
  const { value: claim } = record ?? {};
  const { attemptId = blocker.attemptId } = claim ?? {};
  const receipt = claim ? await readAttemptFinish(stores, claim) : await finishReceipt(stores, issueId, attemptId);
  const issue = flows.selected(issueId);
  const flow = await recoveryFlow(flows, stores, issue);
  const basis = confirmationBasis(flow, attemptId, receipt, record);
  return { issue, flow, stores, claim, receipt, basis };
}

function runGuard(flows, assignment) {
  if (held(flows, assignment)) return operatorPaused();
  if (flows.closureBusy(assignment.issueId))
    return { state: state('running', 'The owning Factory attempt is still active.') };
}

async function observeRecovery(flows, assignment) {
  const guarded = runGuard(flows, assignment);
  if (guarded) return guarded;
  const observed = await recoveryContext(flows, assignment);
  if (held(flows, assignment)) return operatorPaused(observed.basis);
  const guard = databaseGuard(assignment.blocker, observed);
  if (guard) return { state: guard };
  return observeOwnership(flows, assignment, observed);
}

async function observeOwnership(flows, assignment, observed) {
  const { blocker } = assignment;
  if (blocker.close) return { ...observed, state: closeRecovery(blocker.close, observed) };
  if (observed.claim) return observeClaimedAttempt(flows, blocker, observed);
  const recovery = await observeUnclaimedRoute(flows, blocker, observed);
  if (![blocker.blockKind === 'work', recovery.state.status === 'retryable'].every(Boolean)) return recovery;
  return checkPublishedRoute(assignment, recovery);
}

async function checkPublishedRoute(assignment, recovery) {
  const { flow, stores, state: current, receipt, basis } = recovery;
  const merge = flow.blocks.some((block) => block.id === current.blockId && block.kind === 'merge');
  if (!merge) return recovery;
  const { runId, playbackGeneration } = confirmedWorkRoute(assignment, flow, receipt);
  const decision = await readPlayback(stores, flow.issueId);
  const owned = ownsPublishedPlayback(flow, decision?.value, runId, playbackGeneration);
  if ([current.nextAttemptId, !owned].some(Boolean))
    return { state: state('superseded', 'Playback ownership could not be confirmed after Work.', basis) };
  const { status, reason, fingerprint: _fingerprint, ...context } = current;
  const playback = { runId, publishedGeneration: playbackGeneration };
  return { ...recovery, state: state(status, reason, { ...context, playback }) };
}

function confirmedWorkRoute({ blocker, runId }, flow, receipt = {}) {
  if (receipt.status !== 'confirmed') return {};
  const work = currentRecoveryAttempt(flow, blocker.blockId);
  if (!work) return {};
  const { route = {}, result } = receipt.input;
  const matches = [
    result.status === 'completed',
    route.mode === 'playing',
    route.blockId === blocker.blockId,
    [route.runId, blocker.attemptId].includes(runId),
    work.status === 'completed',
    work.id === blocker.attemptId,
    work.playbackGeneration === route.playbackGeneration,
    [undefined, route.runId].includes(work.fixerRunId),
  ].every(Boolean);
  return matches ? route : {};
}

function closeRecovery(close, { issue, flow, claim, basis }) {
  if (claim) return state('waiting', 'An attempt owns this issue.', basis);
  const { closing = {} } = flow;
  if (closing.complete) return state('finished', 'Close already finished.', basis);
  if (closing.id !== close.closureId) return state('superseded', 'Another Close replaced this decision.', basis);
  return closeDecisionState(close, issue, flow, basis);
}

function closeDecisionState(close, issue, flow, basis) {
  if (issue.closed)
    return state('retryable', 'Continue the confirmed closure.', { ...basis, operation: 'continue-closure' });
  if (flow.revision !== close.revision) return state('superseded', 'The saved Close revision changed.', basis);
  if (
    [
      close.reviewRequired,
      issue.state === 'needs-approval',
      flow.closing,
      ![close.input, close.automatic].some(Boolean),
    ].some(Boolean)
  )
    return state('waiting', 'Review the saved Close decision before continuing.', basis);
  return state('retryable', 'Recheck the original Close decision.', basis);
}

function databaseGuard(blocker, { flow, claim, receipt, basis }) {
  if (![blocker.database, blocker.providerOutage].some(Boolean)) return;
  if (blocker.admission) return admissionGuard(blocker, flow, claim, receipt, basis);
  if (changedOwner(blocker, claim, receipt))
    return state('superseded', 'Recovery stopped because ownership changed.', basis);
  return databaseAttemptGuard(blocker, flow, claim, basis);
}

function databaseAttemptGuard(blocker, flow, claim, basis) {
  const current = currentRecoveryAttempt(flow, blocker.blockId);
  if ([blocker.attemptId, current?.id !== blocker.attemptId].every(Boolean))
    return state('superseded', 'The interrupted attempt was superseded.', basis);
  return databaseAttemptHold(current, claim ?? {}, basis);
}

function changedOwner({ ownerDigest }, claim, receipt) {
  if (!ownerDigest) return false;
  const owner = claim ?? receipt?.input.owner;
  return ownerDigest !== ownerTokenDigest(owner);
}
function ownerTokenDigest(owner) {
  return owner && digest(owner.token);
}

function admissionGuard(blocker, flow, claim, receipt, basis) {
  if (claim || receipt) return admittedAttemptGuard(blocker, flow, claim, basis);
  if (flow.revision !== blocker.admission.revision)
    return state('superseded', 'The flow changed before admission.', basis);
}

function admittedAttemptGuard(blocker, flow, claim, basis) {
  if (!blocker.attemptId) return state('superseded', 'A later attempt owns this issue.', basis);
  return databaseAttemptGuard(blocker, flow, claim, basis);
}

function databaseAttemptHold(current = {}, claim = {}, basis) {
  if ([claim.stopRequested, current.stopRequested, current.pauseRequestedAt].some(Boolean))
    return operatorPaused(basis).state;
  if (current.status === 'uncertain' || current.inputRequestedAt)
    return state('waiting', 'Reconcile the original operation before continuing.', basis);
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
    interruptedClosure(blocker, observed) ??
    confirmedClosureState(blocker, observed) ??
    flows.fixerRouteState(observed.issue, observed.flow, blocker, observed.basis, state)
  );
}

function interruptedClosure(blocker, { issue, flow, basis }) {
  if (
    ![
      blocker.database,
      issue.closed,
      flow.closing,
      !flow.closing?.complete,
      ['retro', 'cleanup'].includes(blocker.blockKind),
    ].every(Boolean)
  )
    return;
  const { attempt } = flowAttempt(flow, blocker.attemptId);
  if ([!attempt, blocker.admission].every(Boolean))
    return state('retryable', 'Continue the saved closure.', { ...basis, operation: 'continue-closure' });
  return retryClosureBlock(flow, attempt, basis);
}

function retryClosureBlock(flow, attempt = {}, basis) {
  if (
    [
      ownsClosure(flow, attempt),
      attempt.status === 'blocked',
      attempt.operationalBlocker === 'STORE_UNAVAILABLE',
      !flow.closing.error,
      !attempt.factoryBlocker,
      !attempt.result?.humanInput,
    ].every(Boolean)
  )
    return state('retryable', 'Retry the interrupted closure block.', { ...basis, operation: 'retry-closure' });
}

function confirmedClosureState(blocker, observed) {
  const { flow, basis, receipt } = observed;
  const { block, attempt } = flowAttempt(flow, blocker.attemptId);
  if ([receipt?.status === 'confirmed', closureConfirmation(flow, block, attempt)].every(Boolean)) {
    if ([flow.closing.complete, attempt.status !== 'completed', cleanupStartedAfterRetro(flow, block)].some(Boolean))
      return state('finished', 'The saved closure block was confirmed.', basis);
    return closureContinuationState(flow, attempt, basis);
  }
}

function closureContinuationState(flow, attempt, basis) {
  if (attempt.stopRequested) return operatorPaused(basis).state;
  if (flow.closing.error) return state('blocked', flow.closing.error, basis);
  return state('retryable', 'The confirmed closure block can continue.', { ...basis, operation: 'continue-closure' });
}

function cleanupStartedAfterRetro(flow, block) {
  if (block.kind !== 'retro') return false;
  const cleanup = flow.blocks.find(({ kind }) => kind === 'cleanup');
  return cleanup?.attempts.some(
    (attempt) => ownsClosure(flow, attempt) && attempt.cleanupGeneration === flow.closing.cleanupGeneration
  );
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
  if (staleWork(block, attempt)) return;
  const result = terminalOutcome(attempt, receipt);
  if (result) return { block, result, localFlow };
}

function terminalOutcome(attempt, receipt) {
  if (receipt) return receipt.input.result;
  if (completedExecution(attempt)) return attempt;
}

function runningAttempt(flow, blocker) {
  const block = flow.blocks.find((entry) => entry.id === blocker.blockId);
  if (!block) return;
  const attempt = latestCurrentAttempt(block);
  if (!attempt) return;
  if (
    [
      block.kind === blocker.blockKind,
      attempt.id === blocker.attemptId,
      attempt.status === 'running',
      !attempt.stopRequested,
      !attempt.pauseRequestedAt,
      !attempt.inputRequestedAt,
      !attempt.endedAt,
      !attempt.reconciledAt,
      !attempt.terminalStatus,
    ].every(Boolean)
  )
    return { block, attempt };
}

function canReconcile(blocker, issue) {
  if (blocker.blockKind === 'work') return true;
  return [blocker.blockKind === 'merge', blocker.code === 'FLOW_STALLED', issue.state !== 'needs-approval'].every(
    Boolean
  );
}

function pendingAttempt(localFlow, blocker, { claim, flow, issue }) {
  if (
    ![
      localFlow,
      claim.issueId === issue.id,
      canReconcile(blocker, issue),
      blocker.attemptId,
      !claim.stopRequested,
      !issue.closed,
      !mergedDelivery(flow),
    ].every(Boolean)
  )
    return;
  const current = blocker.blockKind === 'merge' ? runningMerge : runningAttempt;
  if (![ownsCheckout(localFlow, claim), current(flow, blocker)].every(Boolean)) return;
  return current(localFlow, blocker);
}

function detachedWorkFlow(store, { claim, flow }, blocker) {
  if (store.pendingFlow(claim.issueId)) return localClaimedFlow(store, claim);
  const saved = runningAttempt(flow, blocker);
  if (saved && pairedWork(saved.block, saved.attempt)) return flow;
}

async function interruptedAttempt(flows, blocker, observed) {
  const localFlow = detachedWorkFlow(flows.store, observed, blocker);
  const saved = pendingAttempt(localFlow, blocker, observed);
  if (!saved) return;
  const { block, attempt } = saved;
  if (pairedWork(block, attempt)) return inspectPairedWork(flows.service, saved, localFlow);
  return interruptedProvider(flows, observed, saved, localFlow);
}
async function interruptedProvider(flows, observed, saved, localFlow) {
  const { attempt, block } = saved;
  const { claim, stores, issue } = observed;
  const turn = await interruptedTurn(
    flows.service,
    attempt,
    localFlow,
    block,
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
  const repair = block.kind === 'merge';
  const result = {
    ...attempt,
    status: journal && !repair ? 'failed' : 'blocked',
    operationalBlocker: 'FLOW_STALLED',
    summary: repair
      ? 'The repair provider confirmed interruption and all commands ended. Retry Merge.'
      : 'The original Work turn was interrupted before Factory saved its result.',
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
    return foreignClaim(observed, blocker, basis);
  }
  if ((await stores.commands(claim)).length) return operatorPaused(basis);
  return guardedResult(flows, blocker, observed);
}
function guardedResult(flows, blocker, observed) {
  const guard = blocker.blockKind === 'work' ? claimedWorkGuard(observed, blocker) : undefined;
  return guard ?? observeDetachedResult(flows, blocker, observed);
}

function claimedWorkGuard({ claim, basis, flow, issue }, blocker) {
  const current = currentRecoveryAttempt(flow, blocker.blockId);
  if (current?.id !== claim.attemptId)
    return { state: state('owned', 'The claimed Work attempt is no longer current.', basis) };
  if (
    [
      claim.stopRequested,
      current.pauseRequestedAt,
      current.stopRequested,
      current.inputRequestedAt,
      issue.state === 'needs-approval',
    ].some(Boolean)
  )
    return operatorPaused(basis);
}

function runningMerge(flow, blocker) {
  const saved = runningAttempt(flow, blocker);
  if (!saved) return;
  const { factoryBlocker, result = {} } = saved.attempt;
  if ([mergedDelivery(flow), factoryBlocker, result.humanInput, result.mergeConfirmation].some(Boolean)) return;
  return saved;
}

async function retainedReportEvidence(stores, issue, result) {
  const manifest = await stores.coordination.get('evidence/' + issue.id);
  const response = result.evidence?.find((item) => item.label === 'Block response');
  if (!response) return false;
  const file = manifest?.value.files.find(
    (file) => file.attemptIds?.includes(result.id) && file.path === response.path && file.sha256 === response.sha256
  );
  if (!file) return false;
  const artifacts = await stores.issueArtifacts(issue.id);
  return digest(await artifacts.get(file.ref)) === response.sha256;
}

function savedReportResult(store, localFlow, blocker, claim) {
  const saved = currentRecoveryAttempt(localFlow, blocker.blockId);
  if (saved?.status !== 'uncertain') return saved;
  const { confirmationFailure = {} } = saved;
  if (
    ![
      saved.id === claim.attemptId,
      confirmationFailure.status === 'completed',
      !saved.stopRequested,
      !saved.pauseRequestedAt,
    ].every(Boolean)
  )
    return;
  return publishedReportResult(store, claim, blocker.blockId);
}

function publishedReportResult(store, claim, blockId) {
  if (!existsSync(store.publicationPath(claim.issueId))) return;
  const publication = store.flowPublication(claim.issueId);
  if (sameOwner(publication.owner, claim)) return currentRecoveryAttempt(publication.flow, blockId);
}

function completedReportResult(result, attemptId) {
  if (!result) return false;
  return [
    result.id === attemptId,
    result.status === 'completed',
    result.endedAt,
    result.artifacts?.values?.reportId,
    !result.evidenceGaps?.length,
    !result.stopRequested,
    !result.pauseRequestedAt,
  ].every(Boolean);
}

async function reportConfirmation(flows, blocker, observed) {
  const { flow, claim, stores, issue } = observed;
  const localFlow = localClaimedFlow(flows.store, claim);
  if ([!localFlow, claim.issueId !== issue.id, claim.stopRequested, issue.closed, mergedDelivery(flow)].some(Boolean))
    return;
  const current = runningAttempt(flow, blocker);
  const result = savedReportResult(flows.store, localFlow, blocker, claim);
  if (![current, !current?.attempt.pauseRequestedAt, completedReportResult(result, blocker.attemptId)].every(Boolean))
    return;
  if (await retainedReportEvidence(stores, issue, result))
    return { block: current.block, result, recoveryRevision: flow.revision };
}

async function detachedResult(flows, blocker, observed) {
  if ([blocker.blockKind === 'generate-report', !observed.receipt].every(Boolean))
    return reportConfirmation(flows, blocker, observed);
  const terminal = exactTerminalAttempt(flows.store, observed) ?? (await interruptedAttempt(flows, blocker, observed));
  return terminal ?? externalResult(flows, blocker, observed);
}
function externalResult(flows, blocker, observed) {
  if ([blocker.admission, flows.store.pendingFlow(observed.issue.id)].some(Boolean)) return;
  const current = runningAttempt(observed.flow, blocker);
  if (current) return inspectEffect(flows, observed, current);
}

async function reconcileAdmission(blocker, observed) {
  const { claim, stores, flow, basis } = observed;
  const receipt = await stores.coordination.get('operations/attempt-' + claim.attemptId);
  const saved = runningAttempt(flow, blocker);
  if (![saved, receipt?.value.status === 'confirmed', sameOwner(receipt?.value.owner, claim)].every(Boolean))
    return { state: state('waiting', 'Check the original admission before retrying.', basis) };
  const result = {
    ...saved.attempt,
    status: 'blocked',
    operationalBlocker: 'STORE_UNAVAILABLE',
    endedAt: new Date().toISOString(),
    summary: 'Database unavailable before execution.',
  };
  return {
    ...observed,
    block: saved.block,
    result,
    state: state('retryable', 'The admitted block did not start.', { ...basis, operation: finishId(claim.attemptId) }),
  };
}

async function observeDetachedResult(flows, blocker, observed) {
  const terminal = await detachedResult(flows, blocker, observed);
  const { claim, basis, receipt } = observed;

  if (!terminal) return missingTerminal(blocker, observed, basis);
  if (terminal.waiting) return { state: state('waiting', terminal.waiting, basis) };
  if ([!receipt, terminal.result.status === 'stopped'].every(Boolean)) return operatorPaused(basis);
  return readyResult(terminal, observed, claim, basis);
}
function missingTerminal(blocker, observed, basis) {
  if (blocker.admission) return reconcileAdmission(blocker, observed);
  return {
    state: state(
      'owned',
      'The original attempt has no confirmed terminal result. Reconcile its provider or command before retrying.',
      basis
    ),
  };
}
function readyResult(terminal, observed, claim, basis) {
  return {
    ...observed,
    ...terminal,
    state: state('retryable', 'The original attempt result is available for confirmation.', {
      ...basis,
      operation: finishId(claim.attemptId),
      interruption: terminal.interruption,
      effect: terminal.effect,
      paired: terminal.paired,
    }),
  };
}

async function recoveryState(flows, assignment) {
  const current = (await observeRecovery(flows, assignment)).state;
  if (current.rejectionId && (await flows.runCapacity.queue()?.find(assignment.issueId)))
    return state('waiting', 'Waiting for the previous Boss Run reservation to clear.');
  return current;
}

export async function inspectFlowRecovery(flows, assignment) {
  try {
    return await recoveryState(flows, assignment);
  } catch (error) {
    const status = storeUnavailable(error) ? 'waiting' : 'blocked';
    return state(status, redactValue(error.message), { database: transientDatabase(error) });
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
  return continueRoute(flows, assignment, observed);
}
function continueRoute(flows, assignment, { issue, flow, state: current }) {
  if (assignment.blocker.close) return flows.recoverClose(issue, flow, assignment.blocker.close);
  if (issue.closed) return resumeConfirmedClosure(flows, issue, current.operation);
  return flows.fixerPlay(current.playback ? { ...assignment, ...current.playback } : assignment, flow);
}

function resumeConfirmedClosure(flows, issue, operation) {
  flows.resumeClosure(issue.id, operation === 'retry-closure');
  return { status: 'pending' };
}

async function confirmDetachedAttempt(
  flows,
  assignment,
  { issue, claim, stores, block, receipt, result, localFlow, flow, recoveryRevision, recoveryChecks }
) {
  const operationId = finishId(claim.attemptId);
  flows.service.ownServer();
  flows.service.serverControl.allow('/api/flow-action', { action: 'play', issueId: issue.id });
  if (receipt) await confirmAttemptFinish(stores, flows.store, claim, receipt);
  else if (!localFlow) {
    await stores.finishAttempt(claim, { operationId, result, recoveryRevision, recoveryChecks });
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
  if (observed.paired) return resumePaired(flows, assignment, observed);
  if (observed.claim) return confirmDetachedAttempt(flows, assignment, observed);
  return resumeApprovedRoute(flows, assignment, observed);
}
async function resumePaired(flows, assignment, observed) {
  observed.result = await confirmPairedWork(flows.service, observed);
  if (held(flows, assignment)) return operatorPaused().state;
  return confirmDetachedAttempt(flows, assignment, observed);
}

function pairedWork(block, attempt) {
  return block.kind === 'work' && attempt.executionConnection?.machine === 'local';
}

function staleWork(block, attempt) {
  return !block || (block.kind === 'work' && latestCurrentAttempt(block) !== attempt);
}

function foreignClaim(observed, blocker, basis) {
  const status = [observed.issue.closed, isBossMergeOutage(observed.issue, observed.flow, blocker)].some(Boolean)
    ? 'waiting'
    : 'owned';
  return { state: state(status, 'A different attempt or runner owns this issue.', basis) };
}
