import { DeliveryRestart } from './delivery-playback.mjs';
import { attributionEvidence } from './delivery-attribution.mjs';
import { importedOperations } from './import-operations.mjs';
import { recoverVerification, failureKind, reserveSourceRepair } from './delivery-recovery.mjs';
import { currentReplay } from './focused-node-reuse.mjs';
import {
  prepareIndependentChecks,
  monitorVerification,
  verificationPlan,
  drainVerification,
  focusedGroups,
} from './verification-plan.mjs';
import { prepareSharedChecks, sharedProof } from './shared-verification.mjs';
import { localCheckSelector, githubTestCoverage } from './github-test-coverage.mjs';
import { deliveryWait, observeSuite, readinessStep, verificationStep } from './delivery-signals.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { timingBranch } from './boss-repair-destination.mjs';
import { deliveryManifest, requireSelectedCommits } from './shared-delivery.mjs';
import { checkImportTarget } from './import-review.mjs';
import { requireImportedReport, confirmProjectMerge } from './import-delivery.mjs';
import { isAncestor } from './project-branch-resources.mjs';
import { requiresReviewTutorial, requireReviewTutorial, verifiedWalkthroughs } from './review-walkthrough.mjs';
import { correctedBrowserParser, refreshRepairChecks } from './flow-same-candidate.mjs';
import { observeMergeStore } from './merge-store-failures.mjs';
import { deliveryProofRevisions, readProofAttachment } from './delivery-proof-revisions.mjs';
import { orderedReplayMessage, unresolvedWorkReplays } from './flow-ordered-replay.mjs';
import { batchFinalBranch, directDelivery } from './boss-batches.mjs';
import { bossContributionProof, bossContributionSnapshot, replayBossContributions } from './boss-batch-proof.mjs';
import { retryFailedHostedJobs } from './boss-hosted-retry.mjs';
import { recoverBossProof } from './boss-recovered-proof.mjs';
import {
  bossCompatibilityInputs,
  bossSuiteInputs,
  affectedProof,
  readBossCompatibility,
  readBossSuite,
  saveBossCompatibility,
  saveBossSuite,
  sharedSuiteInputs,
} from './boss-local-suite.mjs';
import {
  batchProvider,
  batchRepairExpectation,
  bossBranchRevision,
  findBatchRepair,
  mergeBatchRepair,
  prepareBatchPR,
  publishBatchRepair,
  requireBatchRepairMerge,
  retargetBatchPR,
  saveBatchRepairExpectation,
  savedBatchRepairExpectation,
} from './boss-batch-github.mjs';
import {
  isolateBatchFailure,
  passedBatchChecks,
  projectBatchHead,
  projectRolledContribution,
  usedRolledContribution,
} from './boss-batch-isolation.mjs';
import { recordBatchMergeStart, recordDeliveryMessage } from './boss-chat.mjs';
import { assignmentFor, BossDelivery, deferBatchContributions, deliverBatch, waitForBoss } from './boss-delivery.mjs';
import { authorizeBossRepairMerge } from './boss-repair-issue.mjs';
import { stackedMergeBase } from './stacked-master.mjs';
import {
  ensureFinalBatchDependencies,
  ensureWorkDependencies,
  runBossCompatibility,
  runStackVerification,
  verificationTiming,
  workVerificationScript,
} from './flow-verification.mjs';
import { groupProofRows } from './flow-group-proof.mjs';
import {
  browserFailure,
  candidateBrowserCommands,
  runCandidateBrowser,
  runFocusedBrowser,
} from './flow-browser-evidence.mjs';
import { failedTestReplays, pushTestReplays } from './flow-failed-test-replay.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import {
  applicableFocusedCommands,
  authBrowserCommand,
  flowBrowserCommand,
  replayFocusedCommands,
  focusedReplayKey,
  focusedContext,
  replayContext,
  workFocusedCommands,
} from './flow-focused-evidence.mjs';
import { compatibilityChecks, runMergeCompatibility } from './flow-compatibility.mjs';
import { focusedCheckDiagnostic } from './flow-command-error.mjs';
import { mergeGitHubProvider, inspectMergeOutcome } from './flow-merge-github.mjs';
import {
  deliveryConnection,
  executeDeliveryGit,
  recoverDeliveryPush,
  resumeDeliveryWrite,
} from './delivery-connection.mjs';
import {
  createMergeRepairRecorder,
  deliveryFeatureProof,
  localDeliveryIdentity,
  pausedMergeRepair,
  previousRepairBudgets,
  previousRepairRevisions,
  restartRepair,
  priorRepairBrowserProof,
  repairBrowserProof,
  repairInterrupted,
  retainMergeRepairEvidence,
  verificationFailureKey,
  verificationFailureMessage,
} from './flow-repair-evidence.mjs';
import { githubCheckRuns, mergeCICheckpoint } from './flow-ci-evidence.mjs';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deliveryTarget,
  flowPullRequestNumber,
  latestCurrentAttempt,
  missingMergePR,
  publicationTimes,
  upstreamBlocks,
  requestData,
} from './flow-block-data.mjs';
import { cleanEnvironment, digest, git, requireThat, writeJson } from './common.mjs';
import {
  assertPublicationIdle,
  assertFlowRemote,
  deliveryWorkProof,
  flowDeliveryProvider,
  lookupFlowPR,
  publicationCommitAvailable,
  requireOpenDeliveryIssues,
} from './flow-delivery.mjs';
import { blockerKey, permissionFailure, repairableBlocker } from './strategy-repair.mjs';
import { bossTargetRequiresApproval } from './strategy-provider.mjs';
import { mergeIssueTarget, withMergeFetches } from './flow-update-branch.mjs';
import { queueReportPaths } from './shared-issue-config.mjs';
import { observeMergeWait, readinessPoll, startMergeWait } from './flow-merge-wait.mjs';
import { bossDeliveryTiming, mergeTiming } from './flow-merge-timing.mjs';
import { pendingIssueMerge, recordLocalMergeConflict, stagedTargetMergeTree } from './flow-merge-state.mjs';
import { prepareQueuedMerge, promoteQueuedMerge } from './flow-merge-preparation.mjs';
import { mergeConflictJournal, requireConflictResolution } from './flow-merge-conflicts.mjs';
import {
  commitIdentity,
  includesCommit,
  mergedIdentity,
  requireBatchLineage,
  retainObservedBatchDelivery,
} from './flow-merge-identity.mjs';
import { liveProofRequirementKey } from './flow-live-proof.mjs';
const headOf = (workspace) => git(workspace.checkout, 'rev-parse', 'HEAD');
const treeOf = (workspace) => git(workspace.checkout, 'rev-parse', 'HEAD^{tree}');
const timingOf = ({ head: revision, tree, target }) => ({ revision, tree, target });

function repairTimingContext(state, head) {
  const { repairAttemptId } = state.repaired.get(head) ?? {};
  return repairAttemptId ? { repairAttemptId } : {};
}

async function deliveryIdentity(ctx, provider, workspace, result) {
  const { repository } = provider.config;
  const candidate = commitIdentity(workspace, result.head);
  const target = commitIdentity(workspace, result.target);
  const checks = githubCheckRuns(repository, result.checks ?? []);
  if (!result.revision) return { repository, pr: result.pr, candidate, target, checks };
  const merge = await deliveryProofIdentity(ctx, provider, workspace, result.revision);
  return { repository, pr: result.pr, candidate, target, checks, merge };
}

function cleanCheckout(workspace) {
  return !git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all');
}

function repairCheckoutFingerprint(workspace) {
  if (pendingIssueMerge(workspace.checkout)) return;
  const status = git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all');
  if (status.split('\n').some((line) => line.startsWith('?? '))) return;
  const changes = [[], ['--cached']].map((stage) =>
    digest(
      execFileSync(
        'git',
        ['-C', workspace.checkout, 'diff', '--binary', '--no-ext-diff', '--no-textconv', ...stage, '--'],
        { env: cleanEnvironment(), maxBuffer: 32 * 1024 * 1024, stdio: 'pipe' }
      )
    )
  );
  return digest(JSON.stringify([headOf(workspace), status, ...changes]));
}

function requireCleanCandidate(workspace, head) {
  requireThat(
    git(workspace.checkout, 'branch', '--show-current') === workspace.branch &&
      cleanCheckout(workspace) &&
      headOf(workspace) === head,
    'The issue checkout changed. Commit or preserve its changes before retrying Merge.'
  );
}

function pending(message) {
  return Object.assign(Error(message), { code: 'STRATEGY_PENDING' });
}

function mergeConfirmation(ctx, provider, pr, { head, target }) {
  const { repository } = provider.config;
  const branch = pr.base.ref;
  const token = digest(JSON.stringify([ctx.issue.id, ctx.block.id, repository, pr.number, branch, head, target]));
  return { token, repository, pr: pr.number, branch, head, target, url: pr.html_url };
}

function previousApproval(ctx) {
  const previous = ctx.block.attempts?.filter((attempt) => attempt.id !== ctx.attempt.id).at(-1);
  if (previous?.invalidatedAt || previous?.status !== 'blocked' || ctx.input?.confirmed !== true) return undefined;
  const approval = previous.result?.mergeConfirmation;
  if (approval?.token === ctx.input.mergeToken) return { ...approval, attemptId: previous.id };
}

async function fetchTarget(ctx, invoke, state, candidate) {
  const target = await state.timing.measure(
    'target-refresh',
    timingOf(candidate),
    () => state.connection.read('Git fetch', () => ctx.fetchBranch(deliveryTarget(ctx.flow), invoke)),
    (target) => ({ target, previousTarget: candidate.target })
  );
  await state.boss.assertOwner(ctx.attempt.id, {
    operation: 'target-refresh',
    head: candidate.head,
    target,
    pr: state.pr?.number,
  });
  return target;
}

async function requireFreshCandidateTarget(ctx, invoke, state) {
  const { candidate } = state;
  const nextTarget = await fetchTarget(ctx, invoke, state, candidate);
  if (nextTarget === candidate.target) return;
  state.timing.mark('merge-gate', { ...timingOf(candidate), gate: 'target-changed', nextTarget });
  throw pending('The target advanced during local checks. Preparing the candidate again.');
}

async function synchronize(workspace, target, invoke, prepare, state, onPhase) {
  const pendingMerge = pendingIssueMerge(workspace.checkout);
  if (pendingMerge) await resumePendingTargetMerge(workspace, target, pendingMerge, invoke, prepare, state);
  const head = headOf(workspace);
  if (includesCommit(workspace, head, target)) return;
  requireThat(cleanCheckout(workspace), 'Preserve checkout changes in a commit before merging the target branch.');
  onPhase('update');
  await prepare('batch-sync-dependencies');
  if (hasBossTarget(state)) requireTargetMergeStart(workspace, head);
  await mergeTarget(workspace, { branch: workspace.branch, head, target }, invoke, prepare, state);
}

async function requiresRecoveredBranchUpdate(ctx, provider, state, workspace, target) {
  if (![ctx.recoveredMergeConflict?.(), !hasBossTarget(state)].every(Boolean)) return true;
  const head = headOf(workspace);
  if (includesCommit(workspace, head, target)) return false;
  return githubRequiresUpdate(provider, state.pr, workspace.branch, head);
}

async function githubRequiresUpdate(provider, pr, branch, head) {
  try {
    await provider.ready(pr, branch, head, { waitForChecks: true });
    return false;
  } catch (error) {
    return ['target-outdated', 'target-conflict'].includes(error.code);
  }
}

async function resumePendingTargetMerge(workspace, target, pendingMerge, invoke, prepare, state) {
  requireThat(
    includesCommit(workspace, target, pendingMerge.target),
    'The checkout has a different merge in progress. Reconcile it before retrying.'
  );
  if (!pendingMerge.conflicts.length && retryStagedDependencies(state)) {
    const identity = { branch: workspace.branch, ...pendingMerge };
    const expectedTree = cleanTargetMergeTree(workspace.checkout, pendingMerge);
    if (expectedTree) return completeStagedTargetMerge(workspace.checkout, identity, invoke, prepare, { expectedTree });
  }
  return resumeTargetConflict(workspace, pendingMerge, state);
}

function cleanTargetMergeTree(checkout, { head, target }) {
  try {
    return git(checkout, 'merge-tree', '--write-tree', head, target);
  } catch (error) {
    if (error.status !== 1) throw error;
  }
}

async function resumeTargetConflict(workspace, pendingMerge, state) {
  await recordLocalMergeConflict(state.telemetry, workspace.checkout);
  state.comparisonTarget = pendingMerge.target;
  const conflict = state.conflicts.capture(workspace.checkout, pendingMerge, true);
  if (state.batchFinal && !conflict) throw unownedTargetMerge();
  throw targetConflict(conflict);
}

function requireTargetMergeStart(workspace, head) {
  if (pendingIssueMerge(workspace.checkout)) throw unownedTargetMerge();
  requireCleanCandidate(workspace, head);
}

function targetConflict(conflict, error) {
  return Object.assign(
    repairableBlocker('target-conflict', 'Resolve the target merge conflicts in the issue checkout.', error?.evidence),
    { conflict }
  );
}

async function mergeTarget({ checkout }, identity, invoke, prepare, state) {
  const { target } = identity;
  try {
    await mergeIssueTarget(
      checkout,
      target,
      invoke,
      (conflicts, error) => {
        const conflict = state.conflicts.capture(checkout, { head: headOf({ checkout }), target, conflicts });
        if (error.name === 'AbortError') throw error;
        throw targetConflict(conflict, error);
      },
      state.telemetry
    );
  } catch (error) {
    if (hasBossTarget(state) && stagedDependencyMismatch(error.commandOutput))
      return completeStagedTargetMerge(checkout, identity, invoke, prepare, { cause: error });
    throwTargetCommitFailure(error);
  }
}

function stagedDependencyMismatch(output) {
  return /^Execution preflight: installed dependencies do not match the snapshot lockfile\. Run pnpm install --frozen-lockfile\b/m.test(
    output ?? ''
  );
}

function hasBossTarget({ batch, batchFinal }) {
  return Boolean(batch || batchFinal);
}

function retryStagedDependencies(state) {
  return hasBossTarget(state) && state.mergeAttempts?.some(blockedByStagedDependencies);
}

function blockedByStagedDependencies({ status, invalidatedAt, output }) {
  return status === 'blocked' && !invalidatedAt && stagedDependencyMismatch(output);
}

function unownedTargetMerge(cause) {
  return Error(
    'Cannot confirm the staged target merge and index still belong to this attempt. Reconcile the retained checkout before retrying.',
    { cause }
  );
}

async function completeStagedTargetMerge(checkout, identity, invoke, prepare, recovery) {
  const tree = stagedTargetMergeTree(checkout, identity);
  requireStagedTargetTree(tree, recovery);
  try {
    await prepare('batch-merged-lock-dependencies');
  } catch (error) {
    error.message = 'Could not install dependencies for the staged target lockfile. ' + error.message;
    throw error;
  }
  requireStagedTargetTree(stagedTargetMergeTree(checkout, identity), { ...recovery, expectedTree: tree });
  await invoke('git', ['commit', '--no-edit']).catch(throwTargetCommitFailure);
}

function requireStagedTargetTree(tree, { cause, expectedTree = tree }) {
  if (!tree || tree !== expectedTree) throw unownedTargetMerge(cause);
}

function throwTargetCommitFailure(error) {
  if (error.recoveryStopped || !/^FAIL fallow: /m.test(error.commandOutput ?? '')) throw error;
  throw repairableBlocker(
    'target-conflict',
    'Fallow blocked the target merge commit. Fix the findings in the staged merge and commit it.',
    error.evidence
  );
}

function repairKey(error) {
  return (
    error.conflict?.id ??
    blockerKey({ code: error.code, message: error.message, blockerKey: verificationFailureKey(error) })
  );
}

function reserveRepair(error, tree, state) {
  const key = JSON.stringify([state.comparisonTarget, repairKey(error)]);
  const trees = state.blockers.get(key) ?? [];
  const stop = reserveSourceRepair(trees, tree, state.workflow.repairAttempts);
  if (stop) throw repairStopped(stop + ' ' + error.message);
  error.repairKey = key;
  state.blockers.set(key, trees);
  return trees.length;
}

function repairStopped(message) {
  return Object.assign(Error(message), { code: 'MERGE_REPAIR_STOPPED' });
}

async function repairCandidate(service, ctx, workspace, error, options, state) {
  if (error.earlyRepair) return error.earlyRepair;
  if (!canRepairCandidate(ctx, error)) throw error;
  error.message = verificationFailureMessage(error);
  const before = headOf(workspace);
  const tree = treeOf(workspace);
  state.evidence.push(...(error.evidence ?? []));
  return repairCurrentCandidate(service, ctx, workspace, error, options, state, { before, tree }).catch((stop) => {
    if (error.code === 'ci-failure')
      stop.message =
        'Merge check failed on ' + before.slice(0, 12) + '. ' + error.message + '\nRepair stopped: ' + stop.message;
    throw stop;
  });
}

async function repairCurrentCandidate(service, ctx, workspace, error, options, state, { before, tree }) {
  const attempt = reserveRepair(error, tree, state);
  state.repairs += 1;
  if (state.shared)
    await state.shared.update({
      repairs: state.shared.group.repairs + 1,
      activity: 'Repairing checks',
      progress: { phase: 'Repair', marker: inputDigest([tree, state.comparisonTarget]) },
      failingChecks: [error.message.slice(0, 240)],
    });
  ctx.onPhase(error.conflict ? 'conflict' : 'repair');
  ctx.onProgress('Repairing this Merge blocker (' + attempt + '/' + state.workflow.repairAttempts + ').\n', true);
  const record = state.repairHistory.start(
    state.repairs,
    { ...commitIdentity(workspace, before), comparisonTarget: state.comparisonTarget, pullRequest: state.pullRequest },
    error
  );
  await runRecordedRepair(service, ctx, workspace, error, { before, tree, record }, options, state);
}

function canRepairCandidate(ctx, error) {
  return [
    !ctx.signal.aborted,
    !error.recoveryStopped,
    ['target-conflict', 'ci-failure'].includes(error.code),
    !['permission', 'cancelled', 'infrastructure'].includes(failureKind(error)),
  ].every(Boolean);
}

async function runRecordedRepair(service, ctx, workspace, error, { before, tree, record }, options, state) {
  const identity = repairTimingIdentity(ctx, error, before, tree, state);
  let finishRepair;
  const outcome = { status: 'failed' };
  const trackPause = canRecordPausedCheckout(workspace, error);
  try {
    const artifact = await attemptRepair(error, async () => {
      const failure = prepareRepairHandoff(service, ctx, workspace, error, record, state, identity);
      outcome.handoffEventId = failure.handoffEventId;
      outcome.failureEvidence = failure.copies;
      outcome.failedChecks = failure.recordedChecks;
      outcome.failureHandoff = state.timing.failureHandoff(error.ciFailure, identity);
      state.timing.mark('repair-request', { ...identity, sourceEventId: failure.handoffEventId });
      finishRepair = state.timing.begin('repair', { ...identity, sourceEventId: outcome.handoffEventId });
      await state.boss.assertOwner(ctx.attempt.id, { operation: 'repair', head: before, target: identity.target });
      const repair = await options.repair(error, state.repairs, {
        evidence: failure.evidence,
        failedChecks: failure.failedChecks,
        ...record,
        workspace,
      });
      retainRepairWorkerSettings(outcome, repair);
      outcome.liveProofRequirements = repair.result?.liveProofRequirements;
      outcome.evidence = repair.evidence;
      state.evidence.push(...(repair.evidence ?? []));
      outcome.diagnosisOnly = [repair.status === 'blocked', failureKind(error) === 'unknown'].every(Boolean);
      requireThat(repair.status !== 'blocked', repair.summary);
      return repair.artifacts?.files?.result;
    });
    const candidate = await checkedRepairOutcome(
      ctx,
      workspace,
      { before, tree, record },
      error,
      outcome,
      options,
      state
    );
    if (error.conflict) requireConflictResolution(workspace.checkout, candidate, error.conflict);
    const repairedRevision = commitIdentity(workspace, candidate);
    const browserProof = repairBrowserProof(artifact, repairedRevision, {
      attemptId: ctx.attempt.id,
      round: state.repairs,
    });
    Object.assign(outcome, {
      status: outcome.recheck ? 'rechecked' : 'committed',
      candidate,
      repairedRevision,
      browserProof,
    });
  } catch (failure) {
    retainRepairFailure(outcome, failure);
    outcome.message = failure.message;
    outcome.code = failure.code;
    outcome.terminalStatus = failure.terminalStatus;
    outcome.checkoutFingerprint = pausedCheckout(workspace, { trackPause, failure, outcome });
    throw failure;
  } finally {
    recordLiveRequirements(state, outcome.liveProofRequirements);
    record.finish(outcome);
    finishRepairTiming(finishRepair, state, record, identity, outcome, error);
  }
}

function retainRepairWorkerSettings(outcome, repair) {
  if (!repair.modelSettings) return;
  outcome.workerSettings = { skill: repair.result?.skill ?? null, ...repair.modelSettings };
}

function repairTimingIdentity(ctx, error, revision, tree, state) {
  return {
    revision,
    tree,
    target: state.comparisonTarget,
    repairAttemptId: ctx.attempt.id + '-repair-' + state.repairs,
    resumedFrom: error.resumeRepair && { ...error.resumeRepair, handoffEventId: error.handoffEventId },
  };
}

function finishRepairTiming(finish, state, record, repair, outcome, error) {
  if (!finish) return;
  const { turnId = null } = record.conversation;
  const { candidate, repairedRevision = {}, failureEvidence } = outcome;
  const { githubRuns = [] } = error;
  finish({
    turnId,
    status: repairInterrupted(outcome) ? 'interrupted' : outcome.status,
    repairedRevision: candidate,
    repairedTree: repairedRevision.tree,
    runIds: githubRuns.map(({ runId }) => runId),
    evidence: failureEvidence,
  });
  if (candidate) {
    const identity = { repairAttemptId: repair.repairAttemptId, turnId, sourceEventId: finish.id };
    state.repaired.set(candidate, identity);
    state.timing.candidate({ revision: candidate, tree: repairedRevision.tree, target: repair.target, ...identity });
  }
}

function prepareRepairHandoff(service, ctx, workspace, error, record, state, identity) {
  error.failedRevision ??= identity.revision;
  const finish = state.timing.begin('repair-handoff', identity);
  try {
    const evidence = retainMergeRepairEvidence(
      service.root,
      workspace.checkout,
      ctx.attempt.id,
      error,
      state.repairs,
      record.folder
    );
    finish({ status: 'passed', evidence: evidence.copies });
    return { ...evidence, handoffEventId: finish.id };
  } catch (error) {
    finish({ status: 'failed' });
    throw error;
  }
}

async function checkedRepairOutcome(ctx, workspace, original, error, outcome, options, state) {
  const { before: head, tree, record } = original;
  if (headOf(workspace) !== head || !error.recheck)
    return checkedRepair(workspace, head, tree, state.comparisonTarget, error.code);
  const identity = { head, tree, target: state.comparisonTarget };
  const requireCurrent = async () => {
    const target = await state.refreshRepairTarget(identity);
    requireCleanCandidate(workspace, head);
    requireThat(
      target === identity.target && includesCommit(workspace, head, target),
      'The comparison target changed during repair.'
    );
  };
  await requireCurrent();
  outcome.recheck = await error.recheck({ ctx, workspace, identity, record, options, outcome, state });
  await requireCurrent();
  return head;
}

async function recheckBrowserFailure(replay, check, { ctx, workspace, identity, record, options, outcome, state }) {
  requireThat(
    replay.candidate.head === identity.head &&
      replay.candidate.tree === identity.tree &&
      replay.comparisonTarget === identity.target,
    'The failed replay belongs to a different candidate.'
  );
  const { parse, order } = correctedBrowserParser(workspace.checkout, replay);
  const replayOptions = { timing: state.timing, target: identity.target, readPasses: parse };
  const replays = replayFocusedCommands(
    ctx,
    workspace,
    record.folder,
    replay.candidate,
    [[{ ...check, expectedCases: replay.selectedCases }]],
    options.execute,
    replayOptions
  );
  const { value: current } = await replays.next();
  outcome.evidence = [...(outcome.evidence ?? []), current.log, current.record, ...current.files].filter(Boolean);
  state.evidence.push(current.record);
  requireThat(current.exit === 0, 'The corrected verifier replay failed on the unchanged candidate.');
  const cached = state.focused.get(identity.head);
  cached[cached.indexOf(replay)] = current;
  return { identity, command: current.command, order, log: current.log, record: current.record };
}

function checkedRepair(workspace, before, tree, comparisonTarget, code) {
  const candidate = committedRepair(workspace, before);
  requireThat(
    includesCommit(workspace, candidate, comparisonTarget),
    'The repair did not retain the fetched target in the issue branch.'
  );
  if (code !== 'target-conflict' && treeOf(workspace) === tree)
    throw repairStopped('The repair did not change the candidate tree. Review the retained work before retrying.');
  return candidate;
}

function retainRepairFailure(outcome, failure) {
  outcome.liveProofRequirements ??= failure.liveProofRequirements;
  outcome.evidence ??= failure.evidence;
}

function recordLiveRequirements(state, requirements = []) {
  for (const requirement of requirements)
    state.liveProofRequirements.set(liveProofRequirementKey(requirement), requirement);
}

function retainLiveRequirements(result, state) {
  if (state.liveProofRequirements.size) result.liveProofRequirements = [...state.liveProofRequirements.values()];
}

function canRecordPausedCheckout(workspace, error) {
  return error.code === 'ci-failure' && (error.resumeRepair || cleanCheckout(workspace));
}

function pausedCheckout(workspace, { trackPause, failure, outcome }) {
  if (!trackPause || failure.uncertain) return;
  if (!repairInterrupted(outcome)) return;
  return repairCheckoutFingerprint(workspace);
}

async function resumePausedRepair(service, ctx, workspace, provider, lookup, invoke, options, state) {
  if (cleanCheckout(workspace)) return;
  const failure = pausedMergeRepair(service.root, ctx.block.attempts, state.originalHead);
  if (!failure) return;
  const pr = await lookup();
  if (!canResumePausedRepair(ctx, pr, failure.revision)) return;
  requireMergeBranch(workspace);
  const target = await fetchTarget(ctx, invoke, state, {
    head: state.originalHead,
    tree: treeOf(workspace),
  });
  await continuePausedRepair(service, ctx, workspace, provider, pr, { target, failure }, options, state);
}

function canResumePausedRepair(ctx, pr, revision) {
  if (pr) return !pr.merged_at;
  return ctx.flow.bossContribution && !revision.pullRequest;
}

async function continuePausedRepair(service, ctx, workspace, provider, pr, { target, failure }, options, state) {
  const identity = {
    revision: failure.revision.commit,
    tree: failure.revision.tree,
    target,
    pr: pr?.number,
    resumedFrom: failure.resumedFrom,
  };
  await state.timing.measure('repair-resume-validation', identity, async () => {
    const prTarget = await pausedRepairTarget(workspace, provider, pr, { target, failure }, state);
    requirePausedRepairCheckout(workspace, prTarget, target, failure);
  });
  state.comparisonTarget = target;
  const error = repairableBlocker('ci-failure', failure.message, failure.evidence ?? []);
  error.resumeRepair = failure.resumedFrom;
  error.handoffEventId = failure.handoffEventId;
  error.failedRevision = failure.revision.commit;
  error.githubRuns = failure.ciRuns;
  state.failedJobs = repairJobs(state, failure.ciRuns ?? []);
  error.ciFailure = failure.ciFailure;
  error.retainedChecks = failure.checks;
  error.skipFocusedReplay = failure.skipFocusedReplay;
  await repairCandidate(service, ctx, workspace, error, options, state);
}

async function pausedRepairTarget(workspace, provider, pr, { target, failure }, state) {
  if (!pr) return target;
  state.pullRequest = requirePausedRepairPR(provider, pr, failure.revision.pullRequest);
  const sourceBase = authorizedBatchSource(pr, state.sourcePR);
  await requireOpenMergePR(workspace, provider, pr, sourceBase);
  return sourceBase ? target : pr.base.sha;
}

function requirePausedRepairPR(provider, pr, saved) {
  const observed = repairPullRequest(provider, pr);
  requireThat(
    saved?.head === observed.head,
    'The PR head changed since the paused repair. Reconcile it before merging.'
  );
  requireThat(
    saved.number === observed.number && saved.repository === observed.repository && saved.branch === observed.branch,
    'The PR or its target no longer matches the paused repair.'
  );
  return observed;
}

function requirePausedRepairCheckout(workspace, prTarget, target, failure) {
  requireThat(
    target === failure.revision.comparisonTarget && prTarget === target,
    'The target revision changed since the paused repair. Preserve the repair edits before updating.'
  );
  requireMergeBranch(workspace);
  requireThat(
    headOf(workspace) === failure.revision.commit &&
      repairCheckoutFingerprint(workspace) === failure.checkoutFingerprint,
    'The checkout edits changed since the paused repair. Preserve or reconcile them before retrying.'
  );
}

function repairPullRequest(provider, pr) {
  return { repository: provider.config.repository, number: pr.number, head: pr.head.sha, branch: pr.base.ref };
}

function committedRepair(workspace, before) {
  const after = headOf(workspace);
  const clean = cleanCheckout(workspace);
  if ([after === before, clean].every(Boolean))
    throw repairStopped('The repair did not change the committed candidate. Review the retained work before retrying.');
  requireThat(
    [clean, after !== before, includesCommit(workspace, after, before)].every(Boolean),
    'The repair did not produce a changed, committed issue candidate. Review the retained work before retrying.'
  );
  return after;
}

async function attemptRepair(error, operation) {
  try {
    return await operation();
  } catch (failure) {
    if (!error.verificationFailure || failure.name === 'AbortError') throw failure;
    failure.verificationFailure = error.verificationFailure;
    failure.evidence = [error.evidence, failure.evidence].flat().filter(Boolean);
    throw failure;
  }
}

async function mergeWhenReady(service, ctx, workspace, provider, pr, readiness, state, refreshTarget) {
  const { head, target } = readiness;
  const confirmation = mergeConfirmation(ctx, provider, pr, readiness);
  const approval = approvedMerge(ctx, confirmation);
  requireSeparateQueuePR(service, workspace, target, head);
  const identity = { ...timingOf(state.candidate), pr: pr.number };
  state.timing.mark('merge-gate', { ...identity, gate: 'confirmation' });
  if (state.prepareOnly || (state.workflow.policy === 'human-first' && !approval)) {
    await deliveryWait(state.shared, 'review');
    return {
      status: 'blocked',
      summary: 'PR #' + pr.number + ' passed its checks. Approve merging it into ' + pr.base.ref + '.',
      result: { pr: pr.number, head, target, checks: readiness.checks, mergeConfirmation: confirmation },
    };
  }
  const authorize = async () => {
    await authorizeBossRepairMerge(service, ctx, provider);
    requireImportedReport(state.projectChecks, workspace.checkout, target);
    state.repairHistory.validateAttachments();
    service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id], worker_revision: head }, 'merge', target);
  };
  await authorize();
  ctx.signal.throwIfAborted();
  recordApprovalResume(state.timing, identity, approval);
  ctx.onPhase('github', { pr: pr.number });
  ctx.onProgress('Checking the final GitHub merge gates.\n', true);
  return confirmedMergeOutcome(pr, readiness, () =>
    mergeWithGrant(provider, workspace, pr, readiness, state, ctx, refreshTarget, authorize)
  );
}

async function confirmedMergeOutcome(pr, { head, target, checks }, merge) {
  const result = { pr: pr.number, head, target, checks };
  try {
    const delivery = await merge();
    return { result: { ...delivery, ...result }, summary: 'GitHub confirms the protected merge.' };
  } catch (error) {
    if (error.code !== 'boss-approval-policy') throw error;
    return { status: 'blocked', summary: error.message, result: { ...result, bossTargetBlocked: true } };
  }
}

function approvedMerge(ctx, confirmation) {
  const approval = previousApproval(ctx);
  if (approval?.token === confirmation.token) return approval;
}

function recordApprovalResume(timing, identity, approval) {
  if (approval)
    timing.mark('confirmation-resume', { ...identity, fromAttemptId: approval.attemptId, reason: 'approval' });
}

function requireSeparateQueuePR(service, workspace, target, head) {
  requireThat(
    !service.sharedIssues || !git(workspace.checkout, 'diff', '--name-only', target, head, '--', ...queueReportPaths()),
    'Shared issue reports require a separate queue PR.'
  );
}

async function retainMerge(ctx, state, selection, intent) {
  if ([selection, state.batch, state.batchFinal, state.rejoin].some(Boolean)) return;
  await ctx.retainEffect?.(intent);
}

async function mergeWithGrant(provider, workspace, pr, readiness, state, ctx, refreshTarget, authorize) {
  const { head, target } = readiness;
  const identity = mergeWriteIdentity(pr, head, target);
  if (state.batch) identity.slotWait = state.timing.bossSlotWait();
  if (state.batchFinal) identity.tested = verifiedBatchIdentity(workspace, state, head, target);
  if (state.rejoin) identity.rejoin = state.rejoinProof;
  const attempt = ctx.attempt.id;
  let marked = false;
  const markWrite = async () => {
    if (state.batchFinal) await requireApprovalFreeBatchTarget(provider, pr);
    await state.authorizeDelivery();
    ctx.onMergeWrite?.();
    const selection = combinedDelivery(state)
      ? {
          sharedDelivery: deliveryManifest(state.shared.group),
          tree: commitIdentity(workspace, head).tree,
          checks: readiness.checks,
        }
      : undefined;
    await retainMerge(ctx, state, selection, {
      repository: provider.config.repository,
      branch: workspace.branch,
      base: pr.base.ref,
      number: pr.number,
      head,
      target,
      url: pr.html_url,
    });
    await state.boss.markWrite(attempt, identity, selection);
    marked = true;
    ctx.signal.throwIfAborted();
    ctx.onPhase('merging', { pr: pr.number });
  };
  await state.boss.grant(attempt, identity);
  const candidate = { ...timingOf(state.candidate), pr: pr.number };
  const result = await recordMergeConfirmation(state.timing, candidate, () =>
    requestVerifiedMerge(provider, workspace, pr, readiness, {
      refreshTarget,
      signal: ctx.signal,
      authorize,
      markWrite,
      saveRequest: combinedDelivery(state) ? (data) => state.boss.saveMergeRequest(attempt, identity, data) : undefined,
      onConfirming: () => ctx.onPhase('confirmation'),
      rejected: async () => {
        if (marked) await state.boss.rejectWrite(attempt, identity);
        marked = false;
        ctx.onPhase('github');
      },
      onConfirmationResume: () =>
        state.timing.mark('confirmation-resume', { ...candidate, reason: 'observe-merge-outcome' }),
    })
  );
  ctx.onPhase('confirmation');
  return { ...result, slotWait: identity.slotWait };
}

function mergeWriteIdentity(pr, head, target) {
  return { pr: pr.number, head, target, branch: pr.base.ref, url: pr.html_url ?? null };
}

async function requireApprovalFreeBatchTarget(provider, pr) {
  const { repository, target } = provider.config;
  const scope = `${repository}:${target}`;
  let needsApproval;
  try {
    needsApproval = await bossTargetRequiresApproval(provider);
  } catch {
    throw bossApprovalBlocker(
      `Could not confirm GitHub's approval policy for ${scope}. Restore access to the branch settings and retry Merge for PR #${pr.number}.`
    );
  }
  if (needsApproval)
    throw bossApprovalBlocker(
      `GitHub requires approval for ${scope}. Have an eligible reviewer approve PR #${pr.number}, then merge it on GitHub.`
    );
}

function bossApprovalBlocker(message) {
  return Object.assign(Error(message), { code: 'boss-approval-policy' });
}

function recordMergeConfirmation(timing, identity, request) {
  return timing.measure('merge-confirmation', identity, request, ({ revision }) => ({ mergedRevision: revision }));
}

async function requestVerifiedMerge(
  provider,
  workspace,
  pr,
  { head, target },
  { refreshTarget, signal, authorize, markWrite, saveRequest, rejected, onConfirmationResume, onConfirming }
) {
  const observePR = (source = provider) => lookupFlowPR(source, workspace.branch, pr.number, { metadataOnly: true });
  try {
    const merged = await provider.merge(pr.number, head, observePR, {
      signal,
      requireFreshTarget: true,
      onConfirming,
      onConfirmationResume: () => {
        onConfirming();
        onConfirmationResume();
      },
      rejected,
      saveRequest,
      beforeMerge: async () => {
        if ((await refreshTarget()) !== target)
          throw pending('The target advanced before merge. Preparing the PR again.');
        const actual = await lookupFlowPR(provider, workspace.branch, pr.number);
        requireThat(actual, 'The existing PR is no longer available.');
        const current = await provider.ready(actual, workspace.branch, head);
        if (current.target !== target || (await refreshTarget()) !== target)
          throw pending('The target advanced before merge. Preparing the PR again.');
        requireCleanCandidate(workspace, head);
        signal.throwIfAborted();
        await authorize();
        await markWrite();
      },
    });
    return { mergeOrigin: 'factory-confirmed', ...merged };
  } catch (error) {
    signal.throwIfAborted();
    if (!canReconcileMergeError(error)) throw error;
    onConfirming();
    onConfirmationResume();
    return reconcileMergeRequest(provider, observePR, workspace.branch, { head, target, refreshTarget }, error);
  }
}

function canReconcileMergeError(error) {
  return (
    !error.deliveryRecovery &&
    !['STRATEGY_PENDING', 'target-protection', 'boss-approval-policy', 'GITHUB_ISSUE_CLOSED'].includes(error.code) &&
    !permissionFailure(error)
  );
}

async function rejectedOnAdvancedTarget(error, actual, { head, target, refreshTarget }) {
  const { state, head: observed = {} } = actual ?? {};
  if (![error.mergeFailed, state === 'open', observed.sha === head].every(Boolean)) return false;
  return (await refreshTarget()) !== target;
}

async function reconcileMergeRequest(provider, observePR, branch, candidate, error) {
  const actual = await inspectMergeOutcome(observePR, error);
  if (actual?.merged_at) {
    const { merge } = await provider.ready(actual, branch, candidate.head);
    return { ...merge, mergeOrigin: 'observed-merged' };
  }
  if (await rejectedOnAdvancedTarget(error, actual, candidate))
    throw pending('The target advanced during the rejected merge request. Preparing the PR again.');
  throw error;
}

async function readMergeReadiness(ctx, workspace, provider, pr, state) {
  const { head } = state.candidate;
  const identity = {
    ...timingOf(state.candidate),
    pr: pr.number,
    ...repairTimingContext(state, head),
  };
  try {
    ctx.onProgress('Checking GitHub PR readiness.\n', true);
    const readiness = await state.timing.measure('readiness-poll', identity, async () => {
      const actual = await lookupFlowPR(provider, workspace.branch, pr.number);
      requireThat(actual, 'The existing PR is no longer available.');
      return provider.ready(actual, workspace.branch, head, { waitForChecks: true });
    });
    await readinessStep(state, readiness.checks);
    await observeOwnerChecks(ctx, state, identity, readiness.checks);
    observeReadiness(state, identity, readiness.checks);
    return { readiness };
  } catch (readinessError) {
    const checks = readinessError.observedChecks ?? readinessError.githubChecks;
    await readinessStep(state, checks, readinessError);
    if (!['STRATEGY_PENDING', 'target-outdated', 'target-conflict', 'ci-failure'].includes(readinessError.code))
      throw readinessError;
    await observeOwnerChecks(ctx, state, identity, checks);
    observeReadiness(state, identity, checks);
    return { readinessError };
  }
}

function observeOwnerChecks(ctx, state, { pr, revision: head, target }, checks) {
  const runs = githubCheckRuns(state.repository, checks ?? [])
    .map((job) => job.runId)
    .filter(Boolean);
  return state.boss.assertOwner(ctx.attempt.id, { operation: 'ci', pr, head, target, runs });
}

function observeReadiness(state, identity, checks) {
  state.timing.checks(identity, checks, state.repository);
  state.ci.observe(state.candidate, identity.pr, checks);
}

async function requireObservedChecks(ctx, provider, error, pr, state) {
  if (!error) return;
  if (error.code !== 'ci-failure') throw observedMergeBlocker(error);
  if (state.shared)
    await state.shared.update({ activity: 'Rechecking CI', failingChecks: [error.message.slice(0, 240)] });
  await retainHostedFailure(ctx, provider, pr, state, error);
  const retry = await retryFailedHostedJobs({
    provider,
    branch: state.workspaceBranch,
    pr,
    candidate: state.candidate,
    error,
    timing: state.timing,
    attempted: state.hostedReruns,
    authorize: (runId) =>
      state.boss.assertOwner(ctx.attempt.id, {
        operation: 'ci-rerun',
        pr: pr.number,
        head: state.candidate.head,
        runs: [runId],
      }),
  });
  return resolveHostedRetry(ctx, provider, pr, state, error, retry);
}

function repairJobs(state, runs) {
  const jobs = runs.flatMap(({ checks }) => checks);
  return combinedDelivery(state) ? [...(state.failedJobs ?? []), ...jobs] : jobs;
}

async function retainHostedFailure(ctx, provider, pr, state, error, identity = timingOf(state.candidate)) {
  const timing = { ...identity, pr: pr.number };
  ctx.onProgress('Reading the failed GitHub check output before repair.\n', true);
  try {
    await state.timing.measure('failure-evidence-collection', timing, () =>
      state.ci.retain(provider, error, state.candidate, pr.number)
    );
  } catch (collectionError) {
    if (!error.pendingChecks || permissionFailure(collectionError)) throw collectionError;
    throw observedMergeBlocker(error.pendingChecks);
  }
  recordHostedFailureEvidence(state.timing, error.ciFailure);
  state.failedJobs = repairJobs(state, error.githubRuns);
  bindHostedRecheck(provider, pr, state, timing, error);
}

function bindHostedRecheck(provider, pr, state, timing, error) {
  if (error.githubChecks?.length && error.observedChecks?.some((check) => check.isRequired)) {
    const subject = { ...state.candidate, pr: pr.number, branch: pr.base.ref };
    error.recheck = async ({ workspace, identity }) => {
      requireThat(
        subject.head === identity.head && subject.target === identity.target && subject.tree === identity.tree,
        'The hosted failure belongs to a different candidate.'
      );
      const result = await refreshRepairChecks(provider, workspace, subject, error);
      observeReadiness(state, timing, result.current);
      return result;
    };
  }
}

function recordHostedFailureEvidence(timing, failures = []) {
  for (const failure of failures) timing.mark('hosted-failure-evidence', failure);
}

async function resolveHostedRetry(ctx, provider, pr, state, original, retry) {
  if (retry.status === 'candidate-changed')
    throw pending('The PR head changed before the hosted retry. Refreshing the candidate.');
  if (retry.status === 'passed') return recoveredHostedReadiness(ctx, state, retry);
  if (retry.status === 'failed') return retainRetryFailure(ctx, provider, pr, state, retry);
  throw observedMergeBlocker(original);
}

async function retainRetryFailure(ctx, provider, pr, state, retry) {
  const checks = retry.error.observedChecks ?? retry.error.githubChecks;
  await readinessStep(state, checks, retry.error);
  observeReadiness(state, retry.identity, checks);
  await retainHostedFailure(ctx, provider, pr, state, retry.error, retry.identity);
  throw observedMergeBlocker(retry.error);
}

async function recoveredHostedReadiness(ctx, state, retry) {
  await readinessStep(state, retry.readiness.checks);
  observeReadiness(state, retry.identity, retry.readiness.checks);
  ctx.onProgress('GitHub failed-job rerun passed the required check gate.\n', true);
  return retry.readiness;
}

function observedMergeBlocker(error) {
  if (error.code === 'target-outdated') return pending(error.message);
  if (error.code === 'target-conflict')
    return Error(
      'GitHub reports a merge conflict, but the issue branch already contains the fetched target. Check the PR on GitHub and retry Merge when its merge status updates.'
    );
  return error;
}

async function confirmMergePush(ctx, workspace, provider, pr, state) {
  const actual = await lookupFlowPR(provider, workspace.branch, pr.number, { metadataOnly: true });
  requireThat(actual, missingMergePR(workspace.branch));
  await requireOpenMergePR(workspace, provider, actual);
  if (actual.head.sha === pr.head.sha) return requireFreshCandidateTarget(ctx, state.invoke, state);
  requireThat(!state.batchFinal, 'The PR branch changed independently. Reconcile it before merging.');
  state.pr = actual;
  await refreshMergeHead(ctx, workspace, state, provider);
  await requireFreshCandidateTarget(ctx, state.invoke, state);
  const { head, target } = state.candidate;
  await adoptEquivalentMerge(ctx, workspace, state, target, head);
  throw pending('The PR head changed before push. Checking the adopted merge.');
}

async function pushMergeCandidate(ctx, workspace, provider, pr, invoke, state) {
  const { head } = state.candidate;
  const linkedHead = flowPullRequestNumber(ctx.flow, workspace) === pr.number ? pr.head.sha : undefined;
  if ([state.pushed, linkedHead].includes(head)) return;
  ctx.onPhase('publication', { pr: pr.number });
  const { remote } = deliveryTarget(ctx.flow);
  const validateRemote = () => assertFlowRemote(workspace, remote, provider.config.repository);
  const identity = { ...timingOf(state.candidate), pr: pr.number, branch: workspace.branch };
  try {
    await state.timing.measure('push', identity, () =>
      recoverDeliveryPush(state.connection, {
        workspace,
        remote,
        before: pr.head.sha,
        target: state.candidate.target,
        pr: pr.number,
        head,
        invoke,
        validateRemote,
        resume: resumeDeliveryWrite(ctx, 'Git push'),
        revalidate: async () => {
          await confirmMergePush(ctx, workspace, provider, pr, state);
          requireCleanCandidate(workspace, head);
          validateRemote();
          await state.authorizeDelivery();
        },
      })
    );
  } catch (error) {
    retainUncertainPublication(state.timing, 'publication-acknowledgment', identity, error);
  }
  notePushedHead(state, head);
}

function notePushedHead(state, head) {
  state.pushed = head;
  if (state.shared?.group.pr) state.shared.group.pr.head = head;
}

function fetchBatchHead(ctx, workspace, invoke, state) {
  const { remote } = deliveryTarget(ctx.flow);
  return state.connection.read('Fetch Boss integration branch', () =>
    ctx.fetchBranch({ remote, branch: workspace.branch }, invoke)
  );
}

async function fetchAndAdoptBatchHead(ctx, workspace, invoke, state) {
  const remoteHead = await fetchBatchHead(ctx, workspace, invoke, state);
  await adoptBatchHead(ctx, workspace, { head: { sha: remoteHead } }, invoke, state);
  return remoteHead;
}

async function adoptBatchHead(ctx, workspace, pr, invoke, state) {
  const local = headOf(workspace);
  if (local === pr.head.sha) {
    await recoverAdoptedRepair(ctx, workspace, state, local);
    return;
  }
  const remote = await fetchBatchHead(ctx, workspace, invoke, state);
  if (remote !== pr.head.sha) throw pending('Waiting for the final PR to observe the integration branch.');
  if (includesCommit(workspace, local, remote)) return;
  requireCleanCandidate(workspace, local);
  await checkRefreshedBatchRepair(ctx, workspace, state, local, remote);
  requireBatchFastForward(workspace, local, remote);
  await invoke('git', ['merge', '--ff-only', remote]);
}

async function recoverAdoptedRepair(ctx, workspace, state, head) {
  if (state.inspectedBatchHead === head) return;
  const {
    parents: [, prepared],
  } = commitIdentity(workspace, head);
  if (prepared && savedBatchRepairExpectation(workspace, prepared))
    await checkRefreshedBatchRepair(ctx, workspace, state, prepared, head);
  state.inspectedBatchHead = head;
}

function requireBatchFastForward(workspace, local, remote) {
  requireThat(
    includesCommit(workspace, remote, local) && treeOf(workspace) === commitIdentity(workspace, remote).tree,
    'The protected batch branch changed independently. Reconcile its candidate before merging.'
  );
}

async function checkRefreshedBatchRepair(ctx, workspace, state, local, remote) {
  const provider = state.batchRepair;
  const saved = savedBatchRepairExpectation(workspace, local);
  const repair = await findBatchRepair(provider, ctx, state.connection, local);
  if (![saved, repair].some(Boolean)) return;
  if (!repair?.merged_at) throw pending('Waiting for GitHub to confirm the Boss batch repair PR.');
  const expected = batchRepairExpectation(workspace, ctx, state.folder, repair, saved);
  await requireBatchRepairMerge(provider, repair.merge_commit_sha, repair, expected);
  requireThat(remote === repair.merge_commit_sha, 'The protected batch head differs from the checked repair merge.');
  state.batchRepairSource = { head: remote, prepared: local };
  state.inspectedBatchHead = remote;
}

async function updateProtectedBatch(ctx, workspace, provider, pr, invoke, state) {
  const { head, target, tree } = state.candidate;
  verifiedBatchIdentity(workspace, state, head, target);
  requireBatchLineage(state.batchFinal, workspace, head);
  const { remote } = deliveryTarget(ctx.flow);
  const base = pr.head.sha;
  const authorize = () => {
    ctx.signal.throwIfAborted();
    requireCleanCandidate(workspace, head);
    assertFlowRemote(workspace, remote, provider.config.repository);
  };
  const revalidate = async () => {
    await requireFreshCandidateTarget(ctx, invoke, state);
    if ((await fetchBatchHead(ctx, workspace, invoke, state)) !== base)
      throw pending('The Boss integration branch advanced during local checks. Preparing the candidate again.');
    authorize();
    await state.authorizeDelivery();
  };
  const timing = {
    recorder: state.timing,
    identity: { ...timingOf(state.candidate), target: base, ...state.repaired.get(head) },
  };
  const repair = await publishBatchRepair(state.batchRepair, ctx, workspace, state.connection, {
    head,
    base,
    remote,
    invoke,
    authorize,
    revalidate,
    timing,
  });
  ctx.onProgress(`Waiting for the protected batch update through PR #${repair.number}.\n`, true);
  const authorizeMerge = async () => {
    await revalidate();
    saveBatchRepairExpectation(workspace, repair, base, tree);
  };
  const revision = await mergeBatchRepair(
    state.batchRepair,
    ctx,
    repair,
    state.connection,
    base,
    authorizeMerge,
    timing
  );
  const expected = batchRepairExpectation(workspace, ctx, state.folder, repair);
  await requireBatchRepairMerge(provider, revision, repair, expected);
  throw pending('Refreshing the final PR after the protected batch update.');
}

function stageProtectedCandidate(ctx, workspace, provider, pr, invoke, state) {
  if ([!requiresProtectedBatchUpdate(state), pr.head.sha === state.candidate.head].some(Boolean)) return;
  return updateProtectedBatch(ctx, workspace, provider, pr, invoke, state);
}

async function stageMergeCandidate(ctx, workspace, provider, pr, invoke, state) {
  if (requiresProtectedBatchUpdate(state)) return;
  await pushMergeCandidate(ctx, workspace, provider, pr, invoke, state);
  if (pr.head.sha !== state.candidate.head) {
    state.timing.wait('publication-acknowledgment', { ...timingOf(state.candidate), pr: pr.number });
    throw pending('Waiting for GitHub to observe the pushed PR commit.');
  }
}

function requiresProtectedBatchUpdate({ batchFinal, workspaceBranch }) {
  return batchFinal && !independentBatchWorkspace(batchFinal, workspaceBranch);
}

function acknowledgePRHead(state, pr) {
  const { head } = state.candidate;
  if (pr.head.sha !== head || state.acknowledged === head) return;
  const identity = { ...timingOf(state.candidate), pr: pr.number };
  state.timing.wait('publication-acknowledgment', identity, { observed: false })?.();
  state.timing.mark('pr-head-acknowledged', identity);
  state.acknowledged = head;
}

function requireReviewChecks(replays) {
  const failed = replays.find(({ exit }) => exit !== 0);
  if (!failed) return;
  const reason = failed.exit === 124 ? 'timed out' : 'failed';
  throw focusedCheckBlocker(failed, 'Focused check ' + reason);
}

function focusedCheckBlocker({ command, commandExit, log, record }, summary) {
  const { original, operationCode } = focusedCheckDiagnostic(command, commandExit, log?.path);
  const message = [summary + ': ' + command.join(' '), original].filter(Boolean).join('\n');
  const evidence = [log, record].filter(Boolean);
  if (operationCode || commandExit === null)
    return Object.assign(Error(message), { code: 'CHECK_UNAVAILABLE', evidence });
  const error = repairableBlocker('ci-failure', message, evidence);
  error.retainedChecks = [{ name: 'focused', command, log, exit: commandExit }];
  return error;
}

function candidateReview(ctx, workspace, state, candidate, root) {
  const { head, tree } = candidate;
  const base = state.comparisonTarget ?? workspace.base;
  const files = ctx.flow.bossBatch
    ? []
    : git(workspace.checkout, 'diff', '--name-only', base + '...' + head).split('\n');
  const workProof = deliveryWorkProof(ctx, candidate);
  const interactive = !ctx.flow.bossBatch && requiresReviewTutorial(workProof, files);
  return {
    interactive,
    verify() {
      if ([!interactive, workspace.localOnly].some(Boolean)) return;
      requireReviewChecks(state.focused.get(head) ?? []);
      const proof = deliveryFeatureProof(root, {
        candidate: { commit: head, tree },
        workProof,
        orderedBrowserReplays: state.orderedBrowserReplays,
        ...receiptReplays(state, head),
      });
      requireReviewTutorial(
        ctx.issue,
        workProof,
        files,
        verifiedWalkthroughs((file) => readProofAttachment(root, file), proof?.current)
      );
    },
  };
}

function remainingRepair(state, head, origin) {
  if (state.githubRepair !== head + ':' + state.comparisonTarget) return origin;
  return { ...origin, failedChecks: [], replayedBeforePush: true };
}

async function prepareFocusedEvidence(service, ctx, workspace, head, options, state) {
  const candidate = { head, tree: treeOf(workspace) };
  const repairs = state.repairHistory.revisions();
  const repair = repairs.findLast(({ candidate }) => candidate.commit === head);
  const origin = repairReplayOrigin(workspace, state, head);
  const identity = {
    ...timingOf({ ...candidate, target: state.comparisonTarget }),
    repairAttemptId: origin?.repairAttemptId,
  };
  const directory = join(state.folder, 'browser-' + head);
  mkdirSync(directory, { recursive: true });
  try {
    const review = candidateReview(ctx, workspace, state, candidate, service.root);
    await prepareCommandEvidence(
      ctx,
      workspace,
      directory,
      candidate,
      options,
      state,
      remainingRepair(state, head, origin),
      service.root,
      review.interactive
    );
    checkSchedule(workspace);
    await prepareOrderedWorkReplays(ctx, workspace, candidate, options, state, { identity, origin });
    await prepareBrowserEvidence(service, ctx, workspace, directory, candidate, options, state, identity);
    review.verify();
  } finally {
    const browsers = state.browser.get(head) ?? [];
    browsers.forEach((browser) => bindReplayOrigin(browser, origin));
    if (repair) retainRepairReplays(state, repair, browsers);
  }
}

function retainRepairReplays(state, repair, browsers) {
  const { commit } = repair.candidate;
  const commands = state.focused.get(commit) ?? [];
  const ordered = state.orderedBrowserReplays.filter(({ candidate }) => candidate.head === commit);
  const browserReplays = new Map([...ordered, ...browsers].map((replay) => [JSON.stringify(replay.command), replay]));
  state.repairHistory.recordReplays(repair.round, [...commands, ...browserReplays.values()]);
}

function reportBrowserReplays(ctx, commands) {
  if (commands.length) ctx.onPhase('browser');
}

function stageEvidence(ctx, files) {
  ctx.stageEvidence?.(files);
}

function checkSchedule(workspace) {
  workspace.scheduleSignal?.throwIfAborted();
}

function checkBrowserSchedule(workspace, state, head) {
  if (workspace.scheduleSignal?.aborted) state.browser.delete(head);
  checkSchedule(workspace);
}

function browserTimeout(workspace, state, head, command) {
  const comparison = { head, target: state.comparisonTarget, jobs: state.failedJobs, shared: combinedDelivery(state) };
  const records = compatibilityChecks(workspace.checkout, state.originalHead, comparison);
  return records.find(
    (check) => JSON.stringify(check.command) === JSON.stringify(command) && !Object.keys(check.environment ?? {}).length
  )?.timeoutMs;
}

async function prepareBrowserEvidence(service, ctx, workspace, directory, candidate, options, state, identity) {
  const { head } = candidate;
  if (state.browser.has(head)) return;
  const exact = Boolean(state.batch);
  const commands = candidateBrowserCommands(ctx, workspace, head, exact);
  const results = [];
  state.browser.set(head, results);
  reportBrowserReplays(ctx, commands);
  for (const [index, command] of commands.entries()) {
    checkBrowserSchedule(workspace, state, head);
    const folder = index ? join(directory, 'browser-' + (index + 1)) : directory;
    mkdirSync(folder, { recursive: true });
    const run = () =>
      runCandidateBrowser(ctx, workspace, folder, candidate, options.execute, {
        command,
        exact,
        root: service.root,
        ordered: state.orderedBrowserReplays,
        timeoutMs: browserTimeout(workspace, state, head, command),
      });
    const result = await state.timing.measure('focused-replay', { ...identity, command }, run, focusedBrowserTiming);
    await verificationStep(state.shared, head, command);
    results.push(result);
    stageEvidence(ctx, [result.log, result.results, ...result.files].filter(Boolean));
    retainBrowserEvidence(state, result, exact);
  }
}

function retainBrowserEvidence(state, result, exact) {
  result.comparisonTarget = state.comparisonTarget;
  state.evidence.push(...[result.log, result.results, ...result.files].filter(Boolean));
  if (!exact && result.exit) throw failedBrowserCandidate(result.candidate.head, result);
}

function focusedBrowserTiming(result) {
  const { log, results, files = [], command, exit } = result;
  return {
    status: exit === 0 ? 'passed' : 'failed',
    command,
    log,
    evidence: [log, results, ...files].filter(Boolean),
    replay: result,
  };
}

async function prepareMemberChecks(ctx, workspace, execute, state) {
  if (![combinedDelivery(state), state.bossContributions].every(Boolean)) return;
  const { head } = state.candidate;
  workspace.verificationPlan.remember(state.focused.get(head) ?? []);
  const records = await memberReplays(ctx, workspace, execute, state);
  const checks = records.map((record) => record.check).filter(Boolean);
  state.preparation.members = new Map(
    checks.map((check) => [JSON.stringify(check.command), { check, target: state.comparisonTarget }])
  );
  stageEvidence(ctx, records.flatMap(bossReplayEvidence));
  requirePassingMembers(records);
}

async function prepareBossEvidence(ctx, workspace, execute, state) {
  const { head } = state.candidate;
  if ([!state.bossContributions, state.bossReplays.has(head)].some(Boolean)) return;
  const preparedMembers = preparedPlan(state)?.members;
  const records = await memberReplays(ctx, { ...workspace, preparedMembers }, execute, state);
  if (state.shared) requireSharedChecks(records, state.bossContributions);
  state.bossReplays.set(head, records);
  state.evidence.push(...records.flatMap(bossReplayEvidence));
}

async function memberReplays(ctx, workspace, execute, state) {
  const { head } = state.candidate;
  const candidate = { head, tree: treeOf(workspace) };
  return replayBossContributions(
    ctx,
    workspace,
    state.folder,
    candidate,
    state.bossContributions,
    execute,
    state.timing,
    {
      repair: remainingRepair(state, head, repairReplayOrigin(workspace, state, head)),
      target: state.comparisonTarget,
      githubCoverage: state.githubCoverage,
    }
  );
}

function requireSharedChecks(records, contributions) {
  const commands = new Set(
    contributions.flatMap((item) => item.requirements.map((row) => JSON.stringify(row.command)))
  );
  requireThat(
    records.length === commands.size,
    'A required member check cannot run on this candidate. Review the selected Work evidence.'
  );
  requirePassingMembers(records);
}

function requirePassingMembers(records) {
  const failed = records.filter(({ check, browser }) => (check ?? browser).exit !== 0);
  if (!failed.length) return;
  const retainedChecks = failed.map(sharedFailure);
  const error = repairableBlocker(
    'ci-failure',
    'Shared PR check failed: ' + retainedChecks.map(({ name }) => name).join('\n'),
    failed.flatMap(bossReplayEvidence)
  );
  error.retainedChecks = retainedChecks;
  throw error;
}

function sharedFailure({ check, browser }) {
  const { command, exit, log } = check ?? browser;
  return { name: command.join(' '), command, exit, log };
}

function bossReplayEvidence({ browser, check }) {
  if (check) return [check.log, ...check.files].filter(Boolean);
  return [browser.log, browser.results, ...browser.files].filter(Boolean);
}

function receiptReplays(state, commit) {
  const records = state.bossReplays.get(commit) ?? [];
  const [browser] = state.browser.get(commit) ?? [];
  const bossBrowser = [...state.bossReplays.values()].flatMap((entries) =>
    entries.map(({ browser }) => browser).filter(Boolean)
  );
  return {
    browser,
    browserReplays: [...state.browser.values()].flat().concat(bossBrowser),
    focusedReplays: [...state.focused.values()].flat(),
    bossContributions: state.bossContributions,
    bossChecks: state.bossContributions && records.map(({ check }) => check).filter(Boolean),
  };
}

function repairReplayOrigin(workspace, state, head) {
  return [...state.previousRepairs, ...state.repairHistory.revisions()].findLast(({ candidate }) =>
    repairAncestor(workspace, head, candidate.commit)
  );
}

function repairAncestor(workspace, head, commit) {
  try {
    return includesCommit(workspace, head, commit);
  } catch {
    return false;
  }
}

function bindReplayOrigin(replay, repair) {
  if (!repair) return;
  replay.repairOrigin = repair.repairOrigin;
  replay.repairAttemptId = repair.repairAttemptId;
}

async function prepareCommandEvidence(
  ctx,
  workspace,
  directory,
  candidate,
  { execute, readFocusedPasses },
  state,
  repair,
  root,
  interactive
) {
  const { failed, records } = repairReplayPlan(ctx, workspace, candidate, repair, root, {
    interactive,
    batch: state.batch || state.batchFinal,
  });
  const { replays, pending } = pendingFocusedReplays(state, ctx, candidate, failed, records, workspace);
  if (!pending.length) return;
  pending.forEach(([record]) => workspace.pendingFocused?.add(focusedReplayKey(record)));
  reportFailedReplayStart(ctx, failed);
  return runFocusedPlans(ctx, workspace, directory, candidate, { execute, readFocusedPasses }, state, repair, {
    failed,
    replays,
    pending,
  });
}

function repairBrowserRunner(ctx, workspace, candidate, execute, state) {
  return async (record, log) => {
    const folder = log + '-browser';
    mkdirSync(folder, { recursive: true });
    const plan = candidatePlan(state, workspace, candidate);
    const prepared = { ...workspace, verificationPlan: plan, verificationTarget: state.comparisonTarget };
    const { command, timeoutMs, environment } = record;
    const check = await runFocusedBrowser(ctx, prepared, folder, candidate, command, execute, {
      timeoutMs,
      environment,
    });
    if (check.log) copyFileSync(check.log.path, log);
    const files = [check.log, check.results, ...check.files].filter(Boolean);
    stageEvidence(ctx, files);
    state.evidence.push(...files);
    return check.exit;
  };
}

async function runFocusedPlans(
  ctx,
  workspace,
  directory,
  candidate,
  { execute, readFocusedPasses },
  state,
  repair,
  { failed, replays, pending }
) {
  const next = 'focused-' + (replays.length + 1) + '.json';
  if (existsSync(join(directory, next))) directory = mkdtempSync(join(directory, 'recheck-'));
  state.focused.set(candidate.head, replays);
  for await (const replay of replayFocusedCommands(ctx, workspace, directory, candidate, pending, execute, {
    offset: replays.length,
    replayBrowser: repairBrowserRunner(ctx, workspace, candidate, execute, state),
    readPasses: readFocusedPasses,
    githubCoverage: state.githubCoverage,
    repair,
    timing: state.timing,
    target: state.comparisonTarget,
  })) {
    await verificationStep(state.shared, candidate.head, replay.command);
    bindReplayOrigin(replay, repair);
    replays.push(replay);
    const files = [replay.log, replay.record, ...replay.files].filter(Boolean);
    ctx.stageEvidence?.(files);
    state.evidence.push(...files);
    checkSchedule(workspace);
    requireFailedReplayPass(ctx, candidate, failed, replay);
  }
}

function pendingFocusedReplays(state, ctx, candidate, failed, records, { checkout, localOnly }) {
  if (localOnly) records = records.filter(localOnly);
  const context = replayContext(ctx, checkout);
  const identity = { ...candidate, target: state.comparisonTarget };
  const replays = (state.focused.get(candidate.head) ?? []).filter((replay) =>
    currentReplay(replay, context, identity)
  );
  state.focused.set(candidate.head, replays);
  for (const replay of replays) requireFailedReplayPass(ctx, candidate, failed, replay);
  return { replays, pending: focusedGroups(records, focusedReplayKey, replays) };
}

function repairReplayPlan(ctx, workspace, candidate, repair, root, { interactive, batch }) {
  if (importedOperations(workspace.checkout)) return { failed: [], records: [] };
  return timeyReplayPlan(ctx, workspace, candidate, repair, root, interactive, batch);
}
function timeyReplayPlan(ctx, workspace, candidate, repair, root, interactive, batch) {
  const policy = candidateBrowserTestPolicy(workspace.checkout, candidate.head);
  const failed = failedTestReplays(root, repair?.failedChecks ?? [], policy, workspace.checkout);
  reportFailedReplayFallback(ctx, repair, failed);
  const planned = focusedReplayCommands(ctx, workspace, candidate, repair || interactive, batch);
  const commands = new Set(failed.map(({ command }) => JSON.stringify(command)));
  const extra = planned.filter((command) => !commands.has(JSON.stringify(command))).map((command) => ({ command }));
  return {
    failed,
    records: [...failed, ...extra],
  };
}

function reportFailedReplayFallback(ctx, repair, failed) {
  if (repair && !repair.replayedBeforePush && !failed.length)
    ctx.onProgress(
      'Retained failure evidence does not identify a supported focused command. Continuing with the verification plan.\n',
      true
    );
}

function reportFailedReplayStart(ctx, failed) {
  if (failed.length)
    ctx.onProgress(
      `Replaying ${failed.length} focused check${failed.length === 1 ? '' : 's'} from the retained failure.\n`,
      true
    );
}

function requireFailedReplayPass(ctx, candidate, failed, replay) {
  const check = failed.find((required) => focusedReplayKey(required) === replay.replayKey);
  if (!check) return;
  const passed = replay.exit === 0;
  ctx.onProgress(`Focused repair check ${passed ? 'passed' : 'failed'}: ${replay.command.join(' ')}\n`, true);
  if (!passed) throw focusedReplayFailure(candidate, replay, check, failed);
}

function focusedReplayFailure(candidate, replay, check, failed) {
  const summary = `Focused repair check failed on ${candidate.head.slice(0, 12)}`;
  const error = focusedCheckBlocker(replay, summary);
  error.blockerKey = summary + ': ' + replay.command.join(' ');
  if (flowBrowserCommand(replay.command) && replay.commandExit === 0)
    error.recheck = (input) => recheckBrowserFailure(replay, check, input);
  error.retainedChecks = failed.map((required) =>
    required === check ? { ...required, exit: replay.exit, log: replay.log } : required
  );
  return error;
}

function sameWorkSnapshot(checkout, attempt, candidate) {
  if (attempt.head === candidate.head) return true;
  if (![attempt.tree, attempt.tree === candidate.tree, attempt.head].every(Boolean)) return false;
  try {
    return [
      isAncestor(checkout, attempt.head, candidate.head),
      git(checkout, 'rev-parse', attempt.head + '^{tree}') === candidate.tree,
    ].every(Boolean);
  } catch {
    return false;
  }
}

function focusedReplayCommands(ctx, workspace, candidate, repair, batch) {
  const { attempts } = deliveryWorkProof(ctx, candidate);
  const { fingerprint } = focusedContext(workspace.checkout);
  const changed = attempts.some((attempt) => {
    if (batch && !attempt.tree) return false;
    return [
      !fingerprint,
      attempt.status !== 'retained',
      attempt.uncommitted,
      !sameWorkSnapshot(workspace.checkout, attempt, candidate),
      attempt.focusedContext?.fingerprint !== fingerprint,
    ].some(Boolean);
  });
  const commands = workFocusedCommands(attempts);
  const planned = repair || changed ? commands : commands.filter(authBrowserCommand);
  return applicableFocusedCommands(
    workspace.checkout,
    candidate.head,
    planned.filter((command) => !flowBrowserCommand(command))
  );
}

async function prepareOrderedWorkReplays(ctx, workspace, candidate, options, state, { identity, origin }) {
  const prior = state.orderedBrowserReplays;
  const open = unresolvedWorkReplays(upstreamBlocks(ctx.block, ctx.flow.blocks), candidate.head, prior);
  reportBrowserReplays(ctx, open);
  for (const { command } of open) {
    checkSchedule(workspace);
    const directory = join(state.folder, 'ordered-browser-' + prior.length);
    mkdirSync(directory, { recursive: true });
    await state.timing.measure(
      'focused-replay',
      { ...identity, command },
      async () => {
        const check = await runFocusedBrowser(ctx, workspace, directory, candidate, command, options.execute, {
          ordered: true,
        });
        bindReplayOrigin(check, origin);
        check.comparisonTarget = state.comparisonTarget;
        prior.push(check);
        state.evidence.push(...[check.log, check.results, ...check.files].filter(Boolean));
        if (check.exit)
          throw repairableBlocker(
            'ci-failure',
            orderedReplayMessage(check),
            [check.log, check.results].filter(Boolean)
          );
        return check;
      },
      focusedBrowserTiming
    );
  }
}

function failedBrowserCandidate(head, result) {
  const { scenario, assertion } = browserFailure(result);
  const diagnostic = [scenario, assertion].filter(Boolean).join('. ');
  const error = repairableBlocker(
    'ci-failure',
    `Focused browser check failed on ${head.slice(0, 12)}. ${diagnostic}`,
    [result.log, result.results].filter(Boolean)
  );
  const { command, log, exit, runnerEnvironment: environment, timeoutMs } = result;
  const failedScenarios = result.scenarios?.filter((item) => item.passed === false).map((item) => item.name) ?? [];
  if (scenario && !failedScenarios.includes(scenario)) failedScenarios.push(scenario);
  error.retainedChecks = [{ name: 'focused-browser', command, log, exit, environment, timeoutMs, failedScenarios }];
  return error;
}

async function buildDeliveryReceipt(service, ctx, state, provider, workspace, result, candidate) {
  const repairs = [...state.previousRepairs, ...state.repairHistory.revisions()];
  const delivered = state.delivered ?? (await deliveryProofIdentity(ctx, provider, workspace, result.revision));
  const current = deliveryReceipt(service, ctx, state, provider, result, candidate, delivered);
  const receipt = state.batchFinal ? recoverObservedBatchReceipt(service.root, ctx, result, current) : current;
  receipt.featureProof = deliveryFeatureProof(service.root, receipt, repairs);
  receipt.proofRevisions = deliveryProofRevisions((file) => readProofAttachment(service.root, file), receipt);
  return receipt;
}

function recoverObservedBatchReceipt(root, ctx, result, receipt) {
  if (result.mergeOrigin !== 'observed-merged') return receipt;
  return recoverBossProof(root, receipt, ctx.block.attempts, { ...result, reopenId: ctx.flow.reopen?.id });
}

function deliveryReceipt(service, ctx, state, provider, result, candidate, delivered) {
  const work = { ...ctx, evidenceRoot: service.root, liveProofRequirements: result.liveProofRequirements };
  const repairBrowserProof =
    state.repairHistory.browserProof(candidate) ?? priorRepairBrowserProof(service.root, ctx.block.attempts, candidate);
  const { checks = [], target: comparisonTarget } = result;
  const replayCommit = result.head;
  const replays = receiptReplays(state, replayCommit);
  return {
    candidate,
    delivered,
    comparisonTarget,
    checks,
    jobs: githubCheckRuns(provider.config.repository, checks),
    workProof: deliveryWorkProof(work, candidate, delivered?.tree, state.orderedBrowserReplays),
    orderedBrowserReplays: state.orderedBrowserReplays,
    repairBrowserProof,
    ...replays,
    bossDelivery: state.bossDeliveryTiming,
    fullSuite: retainedBatchSuite(result.batchDelivery),
    batchCI: batchReceiptCI(result, candidate),
    rejoin: result.rejoin,
    compatibility: state.compatibility.get(compatibilityKey(state, replayCommit, comparisonTarget)),
    browserProofReason: replays.browser && 'Focused scenarios rerun on this candidate commit and tree.',
  };
}

function retainDeliveryReceipt(state, receipt) {
  const path = join(state.folder, 'delivery-receipt.json');
  writeJson(path, receipt);
  const file = {
    key: 'deliveryReceipt',
    label: 'Candidate delivery receipt',
    path,
    sha256: digest(readFileSync(path)),
  };
  state.evidence.push(file);
  return file;
}

function batchReceiptCI({ batchDelivery, pr, checks = [] }, candidate) {
  if (batchDelivery) return { pr, candidate, checks };
}

function retainedBatchSuite(delivery) {
  if (delivery?.tested) return delivery;
}

async function deliveryProofIdentity(ctx, provider, workspace, revision) {
  if (!revision) return;
  const identity = localDeliveryIdentity(workspace.checkout, revision);
  if (identity.tree) return identity;
  try {
    return await mergedIdentity(provider, revision);
  } catch {
    ctx.signal.throwIfAborted();
    return identity;
  }
}

function requireMergeBranch(workspace) {
  requireThat(
    git(workspace.checkout, 'branch', '--show-current') === workspace.branch,
    'The issue branch changed. Open the managed issue branch and retry.'
  );
}

async function fetchMergeHead(ctx, workspace, state, provider) {
  const { remote } = deliveryTarget(ctx.flow);
  const { branch } = workspace;
  assertFlowRemote(workspace, remote, provider.config.repository, 'fetch');
  try {
    return await state.connection.read('Fetch PR branch', () => ctx.fetchBranch({ remote, branch }, state.invoke));
  } catch (error) {
    ctx.signal.throwIfAborted();
    error.message = `Could not fetch PR branch ${remote}/${branch}. Check branch access and retry Merge. ${error.message}`;
    throw error;
  }
}

async function refreshMergeHead(ctx, workspace, state, provider) {
  const { pr } = state;
  const remote = pr.head.sha;
  const fetched = await fetchMergeHead(ctx, workspace, state, provider);
  requireThat(fetched === remote, 'The PR branch moved during fetch. Refresh the existing PR and retry Merge.');
  const actual = await lookupFlowPR(provider, workspace.branch, pr.number);
  requireThat(
    actual?.head.sha === remote,
    'The PR head changed during fetch. Refresh the existing PR and retry Merge.'
  );
  requireThat(!actual.merged_at, 'The PR merged during recovery. Refresh the issue to confirm delivery.');
  await requireOpenMergePR(workspace, provider, actual, pr.base.ref);
}

function equivalentTargetMerge(workspace, local, remote, target) {
  const left = commitIdentity(workspace, local);
  const right = commitIdentity(workspace, remote);
  return (
    left.tree === right.tree &&
    left.parents.length === 2 &&
    left.parents[1] === target &&
    right.parents.join(' ') === left.parents.join(' ')
  );
}

async function reconcileMergeHead(ctx, workspace, state, provider, target, local) {
  const { pr } = state;
  const remote = pr.head.sha;
  const available = publicationCommitAvailable(workspace, remote);
  if (!available) await refreshMergeHead(ctx, workspace, state, provider);
  if (isAncestor(workspace.checkout, remote, local)) return;
  if (available) await refreshMergeHead(ctx, workspace, state, provider);
  await adoptEquivalentMerge(ctx, workspace, state, target, local);
}

async function adoptEquivalentMerge(ctx, workspace, state, target, local) {
  const { pr } = state;
  const remote = pr.head.sha;
  requireThat(
    equivalentTargetMerge(workspace, local, remote, target),
    'The PR branch changed independently. Reconcile it before merging.'
  );
  requireStackMergeLineage(ctx, workspace, remote);
  await state.authorizeDelivery();
  await state.boss.assertOwner(ctx.attempt.id, { operation: 'adopt', head: remote, target, pr: pr.number });
  ctx.signal.throwIfAborted();
  requireCleanCandidate(workspace, local);
  git(
    workspace.checkout,
    'update-ref',
    '--create-reflog',
    '-m',
    `Adopt equivalent PR #${pr.number} merge`,
    'refs/heads/' + workspace.branch,
    remote,
    local
  );
  state.pushed = remote;
  ctx.onProgress(`Adopted the equivalent merge ${remote} from PR #${pr.number}.\n`, true);
}

async function updateMergeCandidate(ctx, workspace, invoke, state, execute, provider) {
  requireMergeBranch(workspace);
  const target = await fetchTarget(ctx, invoke, state, { head: headOf(workspace), tree: treeOf(workspace) });
  const prepare = async () => {
    await synchronizeCandidateTarget(ctx, workspace, invoke, state, execute, target, provider);
    if (provider && !state.batchFinal)
      await reconcileMergeHead(ctx, workspace, state, provider, target, headOf(workspace));
    const head = headOf(workspace);
    requireCleanCandidate(workspace, head);
    return { head, tree: treeOf(workspace), target };
  };
  const basis = timingOf({ head: headOf(workspace), tree: treeOf(workspace), target });
  state.candidate = await state.timing.measure('candidate-preparation', basis, prepare, (candidate) => {
    const { head, tree } = candidate;
    return { preparedRevision: head, preparedTree: tree };
  });
  state.timing.candidate({
    ...timingOf(state.candidate),
    ...repairTimingContext(state, state.candidate.head),
  });
  return state.candidate;
}

async function synchronizeCandidateTarget(ctx, workspace, invoke, state, execute, target, provider) {
  const moved = rolledContributionBase(ctx, state, workspace);
  requireContributionBase(ctx.flow, state.batch, workspace, target, moved);
  state.comparisonTarget = target;
  await projectMovedContribution(ctx, workspace, invoke, moved, target);
  const prepareDependencies = (logFolder) => prepareBatchSync(ctx, workspace, state, execute, logFolder);
  if (
    !(await adoptQueuedPreparation(ctx, workspace, state, target, invoke)) &&
    (!provider || (await requiresRecoveredBranchUpdate(ctx, provider, state, workspace, target)))
  )
    await synchronize(workspace, target, invoke, prepareDependencies, state, ctx.onPhase);
}

function resumingMerge(ctx, previous) {
  return ctx.block.kind === 'merge' && (ctx.continuing || (previous && previous.status !== 'completed'));
}

async function refreshResumedTarget(service, ctx, workspace, invoke, options, state, resuming) {
  if (!resuming) return;
  requireMergeBranch(workspace);
  const target = await fetchTarget(ctx, invoke, state, {
    head: state.originalHead,
    tree: treeOf(workspace),
  }).catch((error) => {
    ctx.signal.throwIfAborted();
    const { remote, branch } = deliveryTarget(ctx.flow);
    error.message = `Could not fetch ${remote}/${branch} before resuming Merge. ${error.message}`;
    throw error;
  });
  requirePausedRepairTarget(service, ctx, workspace, state, target);
  if (requiresProtectedBatchUpdate(state) && !includesCommit(workspace, state.originalHead, target))
    await fetchAndAdoptBatchHead(ctx, workspace, invoke, state);
  const synchronize = () => synchronizeCandidateTarget(ctx, workspace, invoke, state, options.execute, target);
  await synchronize().catch(async (error) => {
    if (!error.conflict) throw error;
    await repairCandidate(service, ctx, workspace, error, options, state);
    await synchronize();
  });
}

function requirePausedRepairTarget(service, ctx, workspace, state, target) {
  if (cleanCheckout(workspace)) return;
  const failure = pausedMergeRepair(service.root, ctx.block.attempts, state.originalHead);
  requireThat(
    !failure || target === failure.revision.comparisonTarget,
    'The target revision changed since the paused repair. Preserve the repair edits before updating.'
  );
}

async function adoptQueuedPreparation(ctx, workspace, state, target, invoke) {
  const prepared = takeQueuedPreparation(ctx, workspace, state);
  if (!prepared) return false;
  const result = await promoteQueuedMerge(workspace, prepared, state.batch?.branch, headOf(workspace), target, invoke);
  if (!result) return false;
  recordPreparationVerification(state, target, result);
  ctx.onProgress('Reused the prepared Boss contribution against the confirmed batch tip.\n', true);
  return true;
}

function takeQueuedPreparation(ctx, workspace, state) {
  const prepared = state.preparedMerge;
  state.preparedMerge = undefined;
  if (!prepared || pendingIssueMerge(workspace.checkout) || !cleanCheckout(workspace)) return;
  return prepared;
}

function recordPreparationVerification(state, target, result) {
  if (!result.verification) return;
  state.checked = result.head + ':' + target;
  state.evidence.push(...result.verification.evidence);
}

function rolledContributionBase(ctx, state, workspace) {
  if (!state.batch) return;
  const { bossContribution = { branch: state.batch.branch } } = ctx.flow;
  const published = parkedContributionTarget(ctx.block, state);
  if (published) return published;
  if (bossContribution.branch !== state.batch.branch) return workspace.base;
}

function requireContributionBase(flow, batch, workspace, target, moved) {
  if (batch && flow.bossContribution && !moved)
    requireThat(
      includesCommit(workspace, target, workspace.base),
      'The assigned batch no longer contains the original Work base. Reconcile the contribution before publishing.'
    );
}

function parkedContributionTarget(block, { sourcePR, boss }) {
  if (!sourcePR || sourcePR.base.ref === boss.scope.branch) return;
  const parked = block.attempts.findLast(({ result = {} }) => result.head === sourcePR.head.sha);
  return parked && parked.result.target;
}

async function projectMovedContribution(ctx, workspace, invoke, moved, target) {
  if ([!moved, pendingIssueMerge(workspace.checkout)].some(Boolean)) return;
  const head = headOf(workspace);
  ctx.onPhase('update');
  const projected = projectRolledContribution(workspace.checkout, ctx.issue.id, moved, head, target);
  if (head === projected) return;
  requireCleanCandidate(workspace, head);
  await invoke('git', ['merge', '--ff-only', projected]);
}

async function prepareBatchSync(ctx, { checkout }, state, execute, logFolder) {
  if (!hasBossTarget(state)) return;
  if (![importedOperations(checkout), existsSync(join(checkout, 'pnpm-lock.yaml'))].some(Boolean)) return;
  const folder = join(state.folder, logFolder);
  mkdirSync(folder, { recursive: true });
  const prepare = state.batchFinal ? ensureFinalBatchDependencies : ensureWorkDependencies;
  await prepare(ctx, checkout, folder, execute);
}

async function checkMergeCandidate(
  ctx,
  workspace,
  options,
  state,
  head,
  target,
  githubCoverage = state.githubCoverage
) {
  checkImportTarget(deliveryTarget(ctx.flow).branch);
  const identity = head + ':' + target;
  if (state.checked === identity) return;
  await verificationStep(state.shared, identity, 'preflight');
  ctx.onPhase('verification', { pr: state.pr?.number });
  const folder = join(state.folder, 'audit-' + head + '-' + target);
  const auditWorkspace = {
    ...workspace,
    base: target,
    githubCoverage,
    localCoverage: preparedCoverage(state, { head, target }),
  };
  const timing = timingOf({ head, tree: treeOf(workspace), target });
  const verify = (directory, retry) =>
    state.timing.measure(
      'local-preflight',
      timing,
      () => options.verifyWork({ ...ctx, verificationRetry: retry }, auditWorkspace, directory),
      ({ evidence }) => ({ evidence })
    );
  try {
    const check = await recoverVerification({
      ctx,
      workspace: auditWorkspace,
      folder,
      async verify(directory, retry) {
        if (retry && state.candidate) await requireFreshCandidateTarget(ctx, state.invoke, state);
        requireCleanCandidate(workspace, head);
        return verify(directory, retry);
      },
    });
    requireCleanCandidate(workspace, head);
    stageEvidence(ctx, check.evidence);
    state.evidence.push(...check.evidence);
    state.projectChecks = check.evidence;
    state.affected = sharedPreflight(workspace, state);
    await verificationStep(state.shared, identity, 'preflight-complete');
    state.checked = identity;
  } catch (error) {
    throw mergeCandidateAuditFailure(error, head);
  }
}

function mergeCandidateAuditFailure(error, head) {
  if (!error.verificationFailure) return error;
  if (error.recoveryStopped) return error;
  return Object.assign(error, {
    code: 'ci-failure',
    blockerKey: 'merge-candidate-audit',
    message: `Local verification stopped on ${head.slice(0, 12)}. ${verificationFailureMessage(error)}`,
  });
}

function localRepairPass(ctx, workspace, record, candidate) {
  const replay = workspace.verificationPlan.local(
    record,
    focusedReplayKey(record),
    candidate,
    replayContext(ctx, workspace.checkout)
  );
  if (!replay?.repairAttemptId) return;
  return {
    ...record,
    passed: true,
    exit: 0,
    reasons: [],
    log: replay.log.path,
    files: [replay.log, ...replay.files],
    repairAttemptId: replay.repairAttemptId,
  };
}

function preparedCoverage(state, candidate) {
  return preparedPlan(state, candidate)?.report;
}

function preparedPlan(state, { head, target } = state.candidate) {
  if (state.preparation?.key === compatibilityKey(state, head, target)) return state.preparation;
}

function compatibilityKey(state, head, target) {
  const jobs = combinedDelivery(state) && state.failedJobs;
  return head + ':' + target + (jobs ? ':' + digest(JSON.stringify(jobs)) : '');
}

function localReport(selector, evidence) {
  if (selector.affected?.length) return evidence.find((file) => file.key === 'compatibility');
}

async function prepareCompatibilityEvidence(ctx, workspace, execute, state) {
  const { head, target } = state.candidate;
  const key = compatibilityKey(state, head, target);
  if (state.compatibility.has(key)) return;
  const prefix = workspace.localOnly ? 'pending-' : 'compatibility-';
  const directory = join(state.folder, prefix + key.replaceAll(':', '-'));
  const comparison = {
    ...state.candidate,
    jobs: state.failedJobs,
    shared: combinedDelivery(state),
    focused: state.focused.get(head),
  };
  const evidence = await state.timing.measure(
    'local-compatibility',
    timingOf(state.candidate),
    () =>
      runMergeCompatibility(
        ctx,
        {
          ...workspace,
          githubCoverage: state.githubCoverage,
          checkHistory: state.checkHistory,
          preparedChecks: preparedPlan(state)?.checks,
          repairPass: (record) => localRepairPass(ctx, workspace, record, state.candidate),
        },
        directory,
        state.originalHead,
        comparison,
        execute
      ),
    (evidence) => ({ status: evidence.length ? 'passed' : 'skipped', evidence })
  );
  if (workspace.localOnly) {
    state.preparation.report = localReport(workspace.localOnly, evidence);
    stageEvidence(
      ctx,
      evidence.filter((file) => file.key === 'compatibility')
    );
    state.evidence.push(...evidence);
    return;
  }
  state.compatibility.set(
    key,
    evidence.find(({ key }) => key === 'compatibility')
  );
  const retained = new Set(state.evidence.map((file) => file.path));
  state.evidence.push(...evidence.filter((file) => !retained.has(file.path)));
}

async function checkMergeStack(ctx, workspace, options, state) {
  const proof = state.stackVerification ?? state.stackBase;
  const { head, target } = state.candidate;
  if (!needsStackVerification(proof, head, target)) return;
  ctx.onPhase('verification');
  const folder = join(state.folder, 'stack-suite-' + head + '-' + target);
  const verify = options.verifyStack ?? runStackVerification;
  const evidence = await measureMergeSuite(state, 'assembled-stack', () =>
    verifyMergeStack(
      verify,
      ctx,
      { ...workspace, base: target, githubCoverage: state.githubCoverage },
      folder,
      options.execute
    )
  );
  requireCleanCandidate(workspace, head);
  state.evidence.push(...evidence);
  state.stackVerification = { head, target, children: proof.children, sourceHead: state.stackBase.head };
}

function measureMergeSuite(state, phase, run) {
  const identity = timingOf(state.candidate);
  const observeCheck = (interval) => state.timing.record(interval.phase, { ...identity, ...interval });
  const collect = (evidence) => {
    for (const interval of verificationTiming(evidence, identity.revision)) observeCheck(interval);
  };
  return state.timing.measure(
    phase,
    identity,
    async () => {
      try {
        const evidence = await run(observeCheck);
        collect(evidence);
        return evidence;
      } catch (error) {
        collect(error.evidence);
        if (error.evidence?.length)
          state.timing.mark('local-failure-evidence-available', { ...identity, evidence: error.evidence });
        throw error;
      }
    },
    (evidence) => ({ evidence })
  );
}

function needsStackVerification(proof, head, target) {
  return proof && (proof.head !== head || proof.target !== target);
}

async function verifyBossCompatibility(ctx, workspace, folder, options) {
  const verify = options.verifyBossCompatibility ?? runBossCompatibility;
  try {
    return await recoverVerification({
      ctx,
      workspace,
      folder,
      verify: (dir, verificationRetry) => verify({ ...ctx, verificationRetry }, workspace, dir, options.execute),
    });
  } catch (error) {
    if (!error.verificationFailure) throw error;
    throw Object.assign(error, { code: 'ci-failure', blockerKey: 'boss-compatibility', bossCompatibility: true });
  }
}

async function checkBossCompatibility(ctx, workspace, options, state) {
  const { head, target } = state.candidate;
  const key = head + ':' + target;
  if (!state.batchFinal || state.bossCompatibility === key) return;
  requireBatchLineage(state.batchFinal, workspace, head);
  const scope = bossVerificationScope(ctx, state);
  const inputs = reusableCompatibilityInputs(workspace, state.candidate, scope);
  const saved = readBossCompatibility(workspace, inputs, bossVerificationAttempts(ctx));
  if (saved) {
    requireCleanCandidate(workspace, head);
    recordBossCompatibilityReuse(ctx, state, saved);
  } else {
    const folder = join(state.folder, 'boss-compatibility-' + head + '-' + target);
    const evidence = await measureMergeSuite(state, 'boss-compatibility', () =>
      verifyBossCompatibility(ctx, { ...workspace, base: target }, folder, options)
    ).catch(markBatchCompatibilityFailure);
    requireCleanCandidate(workspace, head);
    retainBossCompatibility(ctx, workspace, state.candidate, inputs, evidence);
    state.evidence.push(...evidence);
  }
  state.bossCompatibility = key;
}

function reusableCompatibilityInputs(workspace, candidate, scope) {
  if (!process.env.FACTORY_IMPORT_ROOT) return bossCompatibilityInputs(workspace, candidate, scope);
}

function retainBossCompatibility(ctx, workspace, candidate, inputs, evidence) {
  if (!inputs) return;
  const current = bossCompatibilityInputs(workspace, candidate, inputs.scope);
  if (JSON.stringify(inputs) === JSON.stringify(current))
    saveBossCompatibility(workspace, inputs, ctx.attempt.id, evidence);
}

function recordBossCompatibilityReuse(ctx, state, { report, attempt }) {
  const original = { ...report, key: 'report', label: 'Original Boss compatibility summary' };
  state.evidence.push(original);
  state.timing.mark('boss-compatibility-reused', {
    ...timingOf(state.candidate),
    fromAttemptId: attempt,
    evidence: [original],
  });
  ctx.onProgress('Reusing the completed Boss compatibility checks.\n', true);
}

function markBatchCompatibilityFailure(error) {
  if (error.bossCompatibility) error.batchSuite = true;
  throw error;
}

async function verifyMergeStack(verify, ...inputs) {
  try {
    const [ctx, workspace, folder, ...args] = inputs;
    return (
      (await recoverVerification({
        ctx,
        workspace,
        folder,
        verify: (dir, verificationRetry) => verify({ ...ctx, verificationRetry }, workspace, dir, ...args),
      })) ?? []
    );
  } catch (error) {
    if (!error.verificationFailure) throw error;
    throw mergeStackFailure(error);
  }
}

function mergeStackFailure(error) {
  return Object.assign(error, {
    code: 'ci-failure',
    blockerKey: 'merge-stack-suite',
    message: 'The assembled stack suite failed before pushing the Merge candidate. ' + error.message,
  });
}

async function checkBatchCandidate(service, ctx, workspace, options, state) {
  const { head, target } = state.candidate;
  const identity = head + ':' + target;
  if (!needsBatchVerification(state, identity)) return;
  requireBatchLineage(state.batchFinal, workspace, head);
  const folder = join(state.folder, 'boss-batch-' + identity.replace(':', '-'));
  if (!reuseSharedPlan(ctx, workspace, state, folder, identity))
    await checkBatchSuite(service, ctx, workspace, options, state, folder);
  if (state.rejoin) await checkRejoiningContribution(ctx, workspace, options, state, folder);
  requireCleanCandidate(workspace, head);
  state.batchChecked = identity;
}

function reuseSharedPlan(ctx, workspace, state, folder, identity) {
  if (
    ![
      combinedDelivery(state),
      !state.batchFinal,
      !state.batch,
      !state.stackBase,
      state.checked === identity,
      preparedPlan(state),
      state.affected,
    ].every(Boolean)
  )
    return false;
  if (JSON.stringify(state.affected) !== JSON.stringify(sharedPreflight(workspace, state))) return false;
  const proof = sharedProof(state.candidate, state.preparation, state.githubCoverage);
  if (!proof) return false;
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'shared-verification.json');
  writeJson(path, { ...proof, preflight: state.affected.report });
  const file = {
    path,
    sha256: digest(readFileSync(path)),
    key: 'sharedVerification',
    label: 'Shared verification plan',
  };
  state.evidence.push(file);
  stageEvidence(ctx, [file]);
  state.timing.mark('local-suite-reused', { ...timingOf(state.candidate), evidence: [file] });
  ctx.onProgress(
    'Shared verification completed during GitHub checks. Reusing the matching local and hosted results.\n',
    true
  );
  return true;
}

async function checkBatchSuite(service, ctx, workspace, options, state, folder) {
  const { head } = state.candidate;
  const inputs = currentBossSuiteInputs(ctx, workspace, state);
  const reused =
    inputs &&
    (await state.timing.measure(
      'local-suite-evidence',
      timingOf(state.candidate),
      () => reuseBossSuite(ctx, workspace, state, inputs, folder),
      (reuse) => ({ status: reuse ? 'reused' : 'unavailable' })
    ));
  if (reused) return;
  ctx.onPhase('verification');
  ctx.onProgress('Checking remaining batch requirements and reusing matching results.\n', true);
  const evidence = await runBatchSuiteWithRepair(service, ctx, workspace, options, state, folder);
  requireCleanCandidate(workspace, head);
  saveCurrentBossSuite(ctx, workspace, state, inputs, evidence);
  stageEvidence(ctx, evidence);
  state.batchSuiteSource = undefined;
  state.evidence.push(...evidence);
}

function saveCurrentBossSuite(ctx, workspace, state, inputs, evidence) {
  if (inputs && JSON.stringify(inputs) === JSON.stringify(currentBossSuiteInputs(ctx, workspace, state)))
    saveBossSuite(workspace, state.candidate.head, inputs, ctx.attempt.id, evidence);
}

function currentBossSuiteInputs(ctx, workspace, state) {
  if (process.env.FACTORY_IMPORT_ROOT) return;
  if (state.batchFinal) return bossSuiteInputs(workspace, state.candidate, bossVerificationScope(ctx, state));
  return sharedSuiteInputs(workspace, state.candidate, state.shared?.group);
}

function bossVerificationScope(ctx, state) {
  return [state.repository, state.batchFinal.id, state.workspaceBranch, deliveryTarget(ctx.flow).branch];
}

function bossVerificationAttempts(ctx) {
  const active = ctx.block.attempts.filter(({ invalidatedAt }) => !invalidatedAt).map(({ id }) => id);
  return [...active, ctx.attempt.id];
}

function reuseBossSuite(ctx, workspace, state, inputs, folder) {
  const attempts = bossVerificationAttempts(ctx);
  const { head } = state.candidate;
  const repair = state.batchRepairSource;
  const sources = repair?.head === head ? [head, repair.prepared] : [head];
  const saved = sources.map((source) => readBossSuite(workspace, source, inputs, attempts)).find(Boolean);
  if (!saved) return false;
  recordBossSuiteReuse(ctx, state, saved, folder);
  return true;
}

function recordBossSuiteReuse(ctx, state, saved, folder) {
  const candidate = timingOf(state.candidate);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'reused-local-suite.json');
  writeJson(path, { candidate, source: saved });
  const evidence = {
    path,
    sha256: digest(readFileSync(path)),
    key: 'reusedLocalSuite',
    label: 'Reused Boss local suite',
  };
  state.evidence.push(evidence, { ...saved.report, label: 'Original Boss verification summary' });
  state.batchSuiteSource = saved.head;
  state.timing.mark('local-suite-reused', {
    ...candidate,
    verificationCommit: saved.head,
    fromAttemptId: saved.attempt,
    evidence: [evidence],
  });
  ctx.onProgress('Reusing the completed Boss local suite from ' + saved.head.slice(0, 12) + '.\n', true);
}

function sharedPreflight(workspace, state) {
  if (combinedDelivery(state)) return affectedProof(workspace, state.candidate, state.projectChecks);
}

function batchWorkspace(workspace, state) {
  const result = { ...workspace, base: state.candidate.target, githubCoverage: state.githubCoverage };
  if (state.affected && JSON.stringify(state.affected) === JSON.stringify(sharedPreflight(workspace, state)))
    result.affected = state.affected.report;
  return result;
}

async function runBatchSuiteWithRepair(service, ctx, workspace, options, state, folder) {
  const candidate = state.candidate;
  const verificationWorkspace = batchWorkspace(workspace, state);
  let early;
  const startRepair = (error) => {
    early ??= beginBatchRepair(service, ctx, workspace, error, options, state);
  };
  const onFailure = state.batchFinal && startRepair;
  try {
    const evidence = await measureMergeSuite(state, 'local-suite', (observeCheck) =>
      verifyBatchCandidate(
        ctx,
        verificationWorkspace,
        folder,
        options,
        state.batchFinal || combinedDelivery(state),
        observeCheck,
        onFailure
      )
    );
    if (early) throw early.error;
    return evidence;
  } catch (error) {
    throw retainBatchSuiteFailure(state, error, early);
  }
}

function beginBatchRepair(service, ctx, workspace, error, options, state) {
  const { candidate } = state;
  if (
    [ctx.signal.aborted, !matchesFirstFailure(error, candidate), failureKind(error) === 'infrastructure'].some(Boolean)
  )
    return;
  mergeStackFailure(error);
  state.timing.mark('local-failure-evidence-available', { ...timingOf(candidate), evidence: error.evidence });
  const outcome = Promise.resolve().then(() => {
    requireCleanCandidate(workspace, candidate.head);
    return repairCandidate(service, ctx, workspace, error, options, state);
  });
  // The verifier may still be running when the repair stops.
  void outcome.catch(() => {});
  return { error, outcome };
}

function retainBatchSuiteFailure(state, error, early) {
  if (state.batchFinal && error.code === 'ci-failure') error.batchSuite = true;
  if (!early) return error;
  const { evidence = [] } = error;
  const logs = verificationTiming(evidence, state.candidate.head)
    .filter(({ status }) => status === 'failed')
    .map(({ log }) => log)
    .filter(Boolean);
  state.evidence.push(...evidence, ...logs);
  error.earlyRepair = early.outcome;
  return error;
}

function matchesFirstFailure(error, candidate) {
  try {
    const [path] = error.verificationFailure.summaries;
    const report = JSON.parse(readFileSync(path, 'utf8'));
    const [check] = report.checks;
    return matchesSuiteCandidate(report, candidate) && check.passed === false && existsSync(check.log);
  } catch {
    return false;
  }
}

function needsBatchVerification(state, identity) {
  return [state.batchFinal, state.batch, combinedDelivery(state)].some(Boolean) && state.batchChecked !== identity;
}

function combinedDelivery(state) {
  return state.shared?.group.members.length > 1;
}

function verifyBatchCandidate(ctx, workspace, folder, options, finalBatch, observeCheck, onFailure) {
  const commands = verificationCommands(ctx, finalBatch);
  if (commands?.length === 0) return [];
  const verify = options.verifyStack ?? runStackVerification;
  return verifyMergeStack(
    verify,
    ctx,
    workspace,
    folder,
    options.execute,
    commands,
    observeCheck,
    onFailure,
    finalBatch
  );
}

function verificationCommands(ctx, finalBatch) {
  if (!finalBatch) return batchFocusedTests(ctx);
}

async function checkRejoiningContribution(ctx, workspace, options, state, folder) {
  const { head, target, tree } = state.candidate;
  requireThat(tree !== commitIdentity(workspace, target).tree, 'The replacement PR has no contribution to integrate.');
  const verificationWorkspace = { ...workspace, base: target };
  const compatibility = await verifyBossCompatibility(
    ctx,
    verificationWorkspace,
    join(folder, 'rejoin-compatibility'),
    options
  );
  const evidence = await measureMergeSuite(state, 'deferred-contribution-suite', () =>
    verifyBatchCandidate(ctx, verificationWorkspace, join(folder, 'rejoin'), options, true)
  );
  const proof = [...evidence, ...compatibility];
  state.evidence.push(...proof);
  requireThat(
    passedBatchChecks(proof, state.candidate, state.rejoin.checks),
    'This contribution remains deferred. The receiving candidate needs a passing result for ' +
      state.rejoin.checks.join(', ') +
      ' on ' +
      head.slice(0, 12) +
      '.'
  );
  state.rejoinProof = {
    deferralId: state.rejoin.deferralId,
    candidate: commitIdentity(workspace, head),
    target,
    checks: state.rejoin.checks,
    evidence: proof,
  };
}

function matchesSuiteCandidate(report, { head, tree, target }) {
  return report.revision === head && report.snapshot_tree === tree && report.base === target;
}

function batchFocusedTests(ctx) {
  return ctx.flow.blocks
    .map(latestCurrentAttempt)
    .filter((attempt) => attempt?.status === 'completed')
    .flatMap(({ result }) => result?.focusedTests ?? [])
    .filter(([command, script]) => command !== 'node' || script !== 'scripts/flow-browser.mjs');
}

async function checkCombinedCandidate(service, ctx, workspace, options, state) {
  if (!state.batch) await checkMergeStack(ctx, workspace, options, state);
  await checkBatchCandidate(service, ctx, workspace, options, state);
}

function samePublishedCandidate(pr, provider, { head, target }) {
  if (!pr) return false;
  return [
    pr.state === 'open',
    !pr.draft,
    pr.head.sha === head,
    pr.base.ref === provider.config.target,
    pr.base.sha === target,
  ].every(Boolean);
}

async function collectConcurrentFailure(ctx, workspace, provider, pr, state, local) {
  if (![canRepairCandidate(ctx, local), local.code === 'ci-failure', !local.earlyRepair].every(Boolean)) return;
  if (!samePublishedCandidate(pr, provider, state.candidate)) return;
  const hosted = await publishedFailure(ctx, workspace, provider, pr, state);
  if (hosted) await attachHostedFailure(ctx, provider, pr, state, local, hosted);
}

async function attachHostedFailure(ctx, provider, pr, state, local, hosted) {
  const identity = { ...timingOf(state.candidate), pr: pr.number };
  const checks = hosted.observedChecks ?? hosted.githubChecks;
  await observeOwnerChecks(ctx, state, identity, checks);
  observeReadiness(state, identity, checks);
  try {
    await retainHostedFailure(ctx, provider, pr, state, hosted);
  } catch (error) {
    unavailableHostedEvidence(ctx, error);
    return;
  }
  if (hosted.githubRuns.length) combineFailures(local, hosted);
}

function combineFailures(local, hosted) {
  local.githubRuns = hosted.githubRuns;
  local.ciFailure = hosted.ciFailure;
  local.evidence = [...(local.evidence ?? []), ...hosted.evidence];
  local.verificationFailure = {
    ...local.verificationFailure,
    summaries: [...new Set([...failureSummaries(local), ...failureSummaries(hosted)])],
  };
  local.message += '\nGitHub also reported: ' + hosted.message;
}

function failureSummaries(error) {
  return error.verificationFailure?.summaries ?? [];
}

function unavailableHostedEvidence(ctx, error) {
  ctx.signal.throwIfAborted();
  if (permissionFailure(error)) throw error;
  if (error.code !== 'STRATEGY_PENDING')
    ctx.onProgress('GitHub failure evidence is unavailable. Keeping local failures for repair.\n', true);
}

async function publishedFailure(ctx, workspace, provider, pr, state, changed) {
  try {
    const live = await lookupFlowPR(provider, workspace.branch, pr.number);
    if (!samePublishedCandidate(live, provider, state.candidate)) return changed;
    await provider.ready(live, workspace.branch, state.candidate.head, { waitForChecks: true });
  } catch (error) {
    if ([error.code === 'ci-failure', error.githubChecks].every(Boolean)) return error;
    unavailableHostedEvidence(ctx, error);
  }
}

function preparedReceipt(state) {
  return preparedPlan(state)?.coverage;
}

function readHostedCoverage(ctx, workspace, provider, pr, state, polls, prepared) {
  const candidate = state.candidate;
  return state.timing.measure('github-coverage', timingOf(candidate), () =>
    githubTestCoverage(ctx, provider, pr.number, workspace.checkout, state.folder, candidate, polls, prepared)
  );
}

async function observePublishedTests(ctx, workspace, provider, pr, state) {
  const { head, target } = state.candidate;
  const key = head + ':' + target;
  if (state.coverageKey === key) return;
  state.githubCoverage = undefined;
  state.refreshCoverage = undefined;
  if ([!samePublishedCandidate(pr, provider, state.candidate), process.env.FACTORY_IMPORT_ROOT].some(Boolean)) return;
  state.coverageKey = key;
  requireCleanCandidate(workspace, head);
  const prepared = preparedReceipt(state);
  const read = (polls) => readHostedCoverage(ctx, workspace, provider, pr, state, polls, prepared);
  state.githubCoverage = await read(8);
  if ([prepared, prepared !== state.githubCoverage].every(Boolean)) state.checked = undefined;
  rememberGithubEvidence(state);
  state.refreshCoverage = refreshNeeded(state.githubCoverage, read);
}

function refreshNeeded(coverage, read) {
  if (!coverage?.suites.factory) return () => read(0);
}
function rememberGithubEvidence(state) {
  const file = state.githubCoverage?.file;
  if (file && !state.evidence.some((item) => item.path === file.path)) state.evidence.push(file);
}

async function refreshCoverage(state) {
  if (!state.refreshCoverage) return;
  const latest = await state.refreshCoverage();
  state.refreshCoverage = undefined;
  state.githubCoverage = latest;
  rememberGithubEvidence(state);
}

function matchesInterruptedRepair(workspace, state, repair) {
  if (!repair?.before.pullRequest) return false;
  const {
    candidate: { head, tree, target },
    pr,
  } = state;
  const saved = repair.before.pullRequest;
  return [
    repair.candidate.commit === head,
    repair.candidate.tree === tree,
    repair.before.comparisonTarget === target,
    saved.repository === state.repository,
    saved.number === pr.number,
    saved.branch === pr.base.ref,
    saved.head === pr.head.sha,
    head !== pr.head.sha,
    repairAncestor(workspace, head, repair.before.commit),
  ].every(Boolean);
}

async function replayInterruptedRepair(root, ctx, workspace, options, state) {
  if (state.githubRepair || state.repairHistory.hasRepairs) return;
  const prior = ctx.block.attempts.filter((attempt) => attempt.id !== ctx.attempt.id);
  const repair = restartRepair(root, state.folder, prior);
  if (!matchesInterruptedRepair(workspace, state, repair)) return;
  await replayBeforePush(root, ctx, workspace, options, state, repair);
}

function canPreparePublished(pr, provider, state, workspace) {
  if ([state.batchFinal, state.batch, state.stackBase, process.env.FACTORY_IMPORT_ROOT].some(Boolean)) return false;
  return (
    samePublishedCandidate(pr, provider, state.candidate) &&
    existsSync(join(workspace.checkout, 'scripts/pr-repair-tests.mjs'))
  );
}

async function advanceMerge(service, ctx, workspace, provider, pr, invoke, options, state) {
  const { head, target } = state.candidate;
  requireThat(
    includesCommit(workspace, head, pr.head.sha),
    'The PR branch changed independently. Reconcile it before merging.'
  );
  await checkPublishedBatchFailure(ctx, workspace, provider, pr, invoke, state);
  await replayInterruptedRepair(service.root, ctx, workspace, options, state);
  const deferred = [
    state.githubRepair === head + ':' + target,
    canPreparePublished(pr, provider, state, workspace),
  ].some(Boolean);
  const verify = () => verifyPublishedOrLocal(service, ctx, workspace, provider, pr, options, state);
  if (!deferred) await verify();
  await stageProtectedCandidate(ctx, workspace, provider, pr, invoke, state);
  pr = await retargetMergeCandidate(service, ctx, workspace, provider, pr, invoke, state);
  await stageMergeCandidate(ctx, workspace, provider, pr, invoke, state);
  acknowledgePRHead(state, pr);
  await showCheckingPR(state, pr);
  const candidate = state.candidate;
  const refreshTarget = () => fetchTarget(ctx, invoke, state, candidate);
  const ready = () => currentReadiness(ctx, workspace, provider, pr, state, refreshTarget);
  const prepare = (error) => prepareDuringCI(service, ctx, workspace, provider, pr, options, state, error);
  const readiness = await preparedReadiness(ctx, state, options, ready, prepare, deferred);
  if (!readiness) return;
  if (deferred) await verify();
  return mergeWhenReady(service, ctx, workspace, provider, pr, readiness, state, refreshTarget);
}

function requirePendingHead(error, head, deferred) {
  if (![deferred, error.code === 'STRATEGY_PENDING', error.ciProgress?.head === head].every(Boolean)) throw error;
}

async function preparedReadiness(ctx, state, options, ready, prepare, deferred) {
  const { head } = state.candidate;
  while (true) {
    try {
      return await ready();
    } catch (error) {
      requirePendingHead(error, head, deferred);
      if (await prepare(error)) continue;
      await waitForFinalTest(ctx, state, options, error, head);
    }
  }
}

async function waitForFinalTest(ctx, state, options, error, head) {
  if (![preparedReceipt(state), finalTestRunning(error)].every(Boolean)) throw error;
  await waitForMergeChecks(ctx, state, error, head, options);
  ctx.signal.throwIfAborted();
}

async function currentReadiness(ctx, workspace, provider, pr, state, refreshTarget) {
  const { candidate } = state;
  const { target } = candidate;
  let { readiness, readinessError } = await readMergeReadiness(ctx, workspace, provider, pr, state);
  const refreshed = await refreshTarget();
  if (refreshed !== target) {
    state.timing.mark('merge-gate', { ...timingOf(candidate), gate: 'target-changed', nextTarget: refreshed });
    return;
  }
  readiness = (await requireObservedChecks(ctx, provider, readinessError, pr, state)) ?? readiness;
  if (readiness.target !== target) throw pending('GitHub and the fetched target differ. Refreshing both revisions.');
  return readiness;
}

function candidatePlan(state, workspace, candidate) {
  const identity = { head: candidate.head, tree: candidate.tree, target: state.comparisonTarget };
  if (!state.plan?.matches(identity)) {
    state.plan = verificationPlan(identity, candidateBrowserTestPolicy(workspace.checkout, candidate.head));
  }
  return state.plan;
}

function finalTestRunning(error) {
  return error.observedChecks?.some(
    (check) => check.name === 'test' && ['QUEUED', 'IN_PROGRESS'].includes(check.status)
  );
}

async function prepareAudit(ctx, workspace, provider, pr, options, state, error) {
  if (![finalTestRunning(error), !state.preparation.probed].every(Boolean)) return false;
  state.preparation.probed = true;
  const { head, target } = state.candidate;
  requireCleanCandidate(workspace, head);
  const coverage = await readHostedCoverage(ctx, workspace, provider, pr, state, 0);
  if (!coverage?.source.readyForPreflight) return false;
  if ([state.preparation.shared.length, !coverage.suites.browser].every(Boolean)) return false;
  stageEvidence(ctx, [coverage.file]);
  state.preparation.coverage = coverage;
  state.evidence.push(coverage.file);
  ctx.onProgress('Running preflight while the final GitHub check is pending.\n', true);
  await checkMergeCandidate(ctx, workspace, options, state, head, target, coverage);
  return true;
}

async function prepareDuringCI(service, ctx, workspace, provider, pr, options, state, error) {
  const { head, target } = state.candidate;
  const key = compatibilityKey(state, head, target);
  if (!samePublishedCandidate(pr, provider, state.candidate)) return false;
  if (state.preparation?.key === key) return prepareAudit(ctx, workspace, provider, pr, options, state, error);
  return prepareLocalChecks(service, ctx, workspace, provider, pr, options, state, key);
}

async function prepareLocalChecks(service, ctx, workspace, provider, pr, options, state, key) {
  const { head, target } = state.candidate;
  requireCleanCandidate(workspace, head);
  let localOnly;
  try {
    localOnly = localCheckSelector(workspace.checkout, target);
  } catch {
    return false;
  }
  const shared = combinedDelivery(state)
    ? prepareSharedChecks(workspace.checkout, state.candidate, localOnly)
    : { shared: [] };
  state.preparation = { key, checks: new Map(), ...shared };
  ctx.onProgress('Running local-only checks while GitHub verifies the pushed commit.\n', true);
  await watchPublished(ctx, workspace, provider, pr, state, async (scheduleSignal) => {
    const plan = candidatePlan(state, workspace, state.candidate);
    const early = {
      ...workspace,
      localOnly,
      pendingFocused: new Set(),
      verificationPlan: plan,
      verificationTarget: target,
    };
    plan.remember(state.focused.get(head) ?? []);
    const focused = async (signal) => {
      const pendingWorkspace = { ...early, scheduleSignal: signal };
      await prepareFocusedEvidence(service, ctx, pendingWorkspace, head, options, state);
      signal.throwIfAborted();
      await prepareMemberChecks(ctx, pendingWorkspace, options.execute, state);
    };
    const compatibility = (signal, pendingPool) =>
      prepareCompatibilityEvidence(ctx, { ...early, scheduleSignal: signal, pendingPool }, options.execute, state);
    await prepareIndependentChecks(scheduleSignal, focused, compatibility);
    requireCleanCandidate(workspace, head);
  });
  return true;
}

async function watchPublished(ctx, workspace, provider, pr, state, verify) {
  const changed = pending('The published candidate changed. Refreshing the PR.');
  const observe = () => publishedFailure(ctx, workspace, provider, pr, state, changed);
  try {
    await monitorVerification(ctx.signal, observe, verify);
  } catch (error) {
    ctx.signal.throwIfAborted();
    if ([error.githubChecks, error.code === 'ci-failure'].every(Boolean)) {
      const target = await state.refreshRepairTarget(state.candidate);
      if (target !== state.candidate.target) throw pending('Target changed while checking GitHub.');
      await requireObservedChecks(ctx, provider, error, pr, state);
      throw pending('Refreshing GitHub after the failed checks changed.');
    }
    await collectConcurrentFailure(ctx, workspace, provider, pr, state, error);
    throw error;
  }
}

async function verifyPublishedOrLocal(service, ctx, workspace, provider, pr, options, state) {
  await observePublishedTests(ctx, workspace, provider, pr, state);
  if (!samePublishedCandidate(pr, provider, state.candidate) || state.githubCoverage?.source.verified)
    return checkLocalMergeEvidence(service, ctx, workspace, options, state);
  return watchPublished(ctx, workspace, provider, pr, state, (scheduleSignal) =>
    checkLocalMergeEvidence(service, ctx, { ...workspace, scheduleSignal }, options, state)
  );
}

async function checkPublishedBatchFailure(ctx, workspace, provider, pr, invoke, state) {
  const { head, target } = state.candidate;
  const key = `${pr.number}:${head}:${target}`;
  if (!needsPublishedBatchCheck(provider, pr, state, key)) return;
  const { readinessError } = await readMergeReadiness(ctx, workspace, provider, pr, state);
  if (readinessError?.code === 'ci-failure') {
    await requireFreshCandidateTarget(ctx, invoke, state);
    await requireObservedChecks(ctx, provider, readinessError, pr, state);
  }
  state.precheckedBatch = key;
}

function needsPublishedBatchCheck(provider, pr, state, key) {
  const { head, target } = state.candidate;
  return [
    state.batchFinal,
    pr.head.sha === head,
    pr.base.ref === provider.config.target,
    state.precheckedBatch !== key,
    state.batchChecked !== head + ':' + target,
  ].every(Boolean);
}

function parallelSharedChecks(state) {
  return (
    verifiedSharedRepair(state) ||
    [preparedPlan(state)?.shared?.length, state.githubCoverage?.suites.factory, combinedDelivery(state)].every(Boolean)
  );
}

function verifiedSharedRepair(state) {
  const { head, target } = state.candidate;
  return [
    combinedDelivery(state),
    !state.batchFinal,
    !state.stackBase,
    state.githubRepair === head + ':' + target,
    state.githubCoverage?.suites.factory,
  ].every(Boolean);
}

async function checkLocalMergeEvidence(service, ctx, workspace, options, state) {
  const { head, target } = state.candidate;
  recordVerificationGate(state, head, target);
  await checkMergeCandidate(ctx, workspace, options, state, head, target);
  if (process.env.FACTORY_IMPORT_ROOT) {
    requireCleanCandidate(workspace, head);
    requireImportedReport(state.projectChecks, workspace.checkout, target);
    await checkBossCompatibility(ctx, workspace, options, state);
    return checkCombinedCandidate(service, ctx, workspace, options, state);
  }
  const plan = candidatePlan(state, workspace, state.candidate);
  workspace = { ...workspace, verificationPlan: plan, verificationTarget: target };
  await prepareFocusedEvidence(service, ctx, workspace, head, options, state);
  workspace.scheduleSignal?.throwIfAborted();
  await checkBossCompatibility(ctx, workspace, options, state);
  plan.remember(state.focused.get(head) ?? []);
  const compatibility = () => prepareCompatibilityEvidence(ctx, workspace, options.execute, state);
  const combined = () => checkCombinedCandidate(service, ctx, workspace, options, state);
  if (parallelSharedChecks(state)) await drainVerification([compatibility(), combined()]);
  else {
    await compatibility();
    await refreshCoverage(state);
    await combined();
  }
  await prepareBossEvidence(ctx, workspace, options.execute, state);
  requireCleanCandidate(workspace, head);
}

async function retargetMergeCandidate(service, ctx, workspace, provider, pr, invoke, state) {
  if (!authorizedBatchSource(pr, state.sourcePR)) return pr;
  const lookup = mergePRLookup(provider, workspace, ctx.flow);
  const authorize = async () => {
    await requireFreshCandidateTarget(ctx, invoke, state);
    requireCleanCandidate(workspace, state.candidate.head);
    authorizeBatchAssignment(service, ctx, workspace, provider);
    await state.authorizeDelivery();
  };
  const identity = { ...timingOf(state.candidate), pr: pr.number, branch: provider.config.target };
  const updated = await state.timing.measure('publication', identity, () =>
    retargetBatchPR(provider, ctx, state.connection, lookup, pr, authorize)
  );
  await requireOpenMergePR(workspace, provider, updated);
  requireThat(
    [updated.number === pr.number, updated.head.sha === pr.head.sha].every(Boolean),
    'GitHub did not confirm the same PR and head for batch integration.'
  );
  state.pr = updated;
  state.sourcePR = undefined;
  state.pullRequest = repairPullRequest(provider, updated);
  return updated;
}

function recordVerificationGate(state, head, target) {
  const key = head + ':' + target;
  if (state.verificationGate === key) return;
  state.verificationGate = key;
  state.timing.mark('merge-gate', {
    ...timingOf(state.candidate),
    gate: 'candidate-verification',
    ...state.repaired.get(head),
  });
}

function reportCheckWait(ctx, state, error) {
  ctx.onPhase(error.ciProgress && !error.mergeabilityPending ? 'ci' : 'github', {
    pendingChecks: error.pendingNames,
    detail: error.message,
    pr: state.pr?.number,
  });
}

function pollLimit(error, head) {
  if (error.ciProgress?.head !== head) return Infinity;
  return finalTestRunning(error) ? 1500 : 5000;
}

async function waitForMergeChecks(ctx, state, error, head, options) {
  const next = observeMergeWait(mergeWait(state, head, options.mergeNow), error.ciProgress);
  requireThat(next.kind !== 'timeout', 'GitHub checks did not finish in time. ' + error.message);
  if (next.kind === 'refresh') {
    ctx.onProgress('Checking GitHub once more before the CI wait times out.\n', true);
    return;
  }
  reportCheckWait(ctx, state, error);
  ctx.onProgress(error.message + '\n', true);
  state.wait.poll ??= readinessPoll(state.workflow.pollSeconds * 1000);
  const interval = Math.min(state.wait.poll(error), next.remaining, pollLimit(error, head));
  const wait = () => waitForReadinessPoll(ctx, state, head, error.ciProgress, interval, options.mergeDelay ?? delay);
  const basis = contributionPreparationBasis(ctx, state, error.ciProgress, head);
  const checkpoint = async (checkRestart) => {
    checkRestart?.();
    await waitForChecksWithPreparation(ctx, state.boss, basis, wait);
    checkRestart?.();
  };
  if (ctx.waitAtCheckpoint) await ctx.waitAtCheckpoint(error.message, checkpoint);
  else await checkpoint();
}

function contributionPreparationBasis(ctx, { batch, pr }, progress, head) {
  if (!preparationCandidateMatches(ctx, batch, pr, progress, head)) return;
  return { batchBranch: batch.branch, candidateRef: pr.head.ref, candidateHead: head };
}

function preparationCandidateMatches(ctx, batch, pr, progress, head) {
  return [
    ctx.flow.bossContribution,
    batch,
    pr?.head.ref,
    progress?.head === head,
    pr?.base.ref === batch?.branch,
    pr?.head.sha === head,
  ].every(Boolean);
}

async function waitForChecksWithPreparation(ctx, boss, basis, wait) {
  if (!basis) return wait();
  const setBasis = (value) => boss.setPreparationBasis(ctx.attempt.id, value).catch(() => undefined);
  await setBasis(basis);
  try {
    ctx.signal.throwIfAborted();
    return await wait();
  } finally {
    await setBasis(null);
  }
}

function waitForReadinessPoll(ctx, state, head, progress, interval, wait) {
  const identity = {
    ...timingOf(state.candidate ?? { head }),
    pr: state.pr?.number,
    ...repairTimingContext(state, head),
  };
  return state.timing.measure('readiness-wait', { ...identity, reason: readinessWaitReason(progress, head) }, () =>
    wait(interval, undefined, { signal: ctx.signal })
  );
}

function readinessWaitReason(progress, head) {
  return progress?.head === head ? 'hosted-checks' : 'github-readiness';
}

function mergeWait(state, head, now) {
  if (state.wait?.head !== head) state.wait = startMergeWait(head, state.workflow.checkTimeoutSeconds * 1000, now);
  return state.wait;
}

function retainMergeFailure(error, pr, repository, evidence) {
  error.evidence = [...evidence, ...(error.evidence ?? [])];
  if ([error.humanInput, pr].every(Boolean))
    error.humanInput = { ...error.humanInput, url: pr.html_url, repository, pr: pr.number, head: pr.head?.sha };
}

async function finishMerge(ctx, state, provider, workspace, outcome, observed = outcome.result) {
  if (state.repairHistory.hasRepairs) {
    const identity = await deliveryIdentity(ctx, provider, workspace, observed);
    state.delivered = identity.merge;
    state.repairHistory.complete(identity);
  }
  return outcome;
}

async function reportBatchPullRequest(ctx, state, pr) {
  if (!state.batchFinal || state.reportedBatchPR === pr.number) return;
  await recordBatchMergeStart(state.boss, state.batchFinal, pr.number);
  ctx.onMergePullRequest?.(batchPullRequestLink(state, pr));
  state.reportedBatchPR = pr.number;
}

function batchPullRequestLink(state, pr) {
  const link = { number: pr.number, url: pr.html_url, title: pr.title };
  if (independentBatchWorkspace(state.batchFinal, pr.head.ref)) link.sourceBranch = pr.head.ref;
  return link;
}

async function reviewMerge(service, ctx, workspace, provider, pr, invoke, options, state, originalHead) {
  requireThat(pr, missingMergePR(workspace.branch));
  const sourceBase = authorizedBatchSource(pr, state.sourcePR);
  requireMergeTarget(ctx, pr, sourceBase);
  await reportBatchPullRequest(ctx, state, pr);
  if (pr.merged_at) return observeMergedPR(ctx, state, provider, workspace, pr, originalHead, state.previousAttemptId);
  await requireOpenMergePR(workspace, provider, pr, sourceBase);
  if (state.batchFinal) await adoptBatchHead(ctx, workspace, pr, invoke, state);
  await installBatchRebuild(workspace, invoke, state.batchFinal);
  state.pullRequest = repairPullRequest(provider, pr);
  await updateMergeCandidate(ctx, workspace, invoke, state, options.execute, provider);
  const outcome = await advanceMerge(service, ctx, workspace, provider, pr, invoke, options, state);
  if (outcome) return finishMerge(ctx, state, provider, workspace, outcome);
}

function batchPublication(ctx, pr) {
  requireMergeTarget(ctx, pr);
  return {
    result: { pr: pr.number, url: pr.html_url, title: pr.title, head: pr.head.sha, target: pr.base.ref },
    summary: 'Published the Boss batch PR.',
  };
}

async function publishVerifiedBatch(service, ctx, workspace, provider, invoke, options, state) {
  const remoteHead = await fetchAndAdoptBatchHead(ctx, workspace, invoke, state);
  await installBatchRebuild(workspace, invoke, state.batchFinal);
  await updateMergeCandidate(ctx, workspace, invoke, state, options.execute);
  await checkLocalMergeEvidence(service, ctx, workspace, options, state);
  const { head } = state.candidate;
  if (head !== remoteHead)
    return updateProtectedBatch(ctx, workspace, provider, { head: { sha: remoteHead } }, invoke, state);
  return publishVerifiedPR(ctx, workspace, provider, state, async () => {
    await requireFreshCandidateTarget(ctx, invoke, state);
    if ((await fetchBatchHead(ctx, workspace, invoke, state)) !== head)
      throw pending('The Boss integration branch advanced during local checks. Preparing the candidate again.');
    requireCleanCandidate(workspace, head);
    await state.authorizeDelivery();
  });
}

async function publishVerifiedContribution(service, ctx, workspace, provider, invoke, options, state) {
  requireThat(provider.credentials, 'PR publication requires configured GitHub App credentials.');
  await updateMergeCandidate(ctx, workspace, invoke, state, options.execute);
  const { head, target, tree } = state.candidate;
  requireThat(
    tree !== commitIdentity(workspace, target).tree,
    'No changes to publish against the assigned Boss batch.'
  );
  requireSeparateQueuePR(service, workspace, target, head);
  await checkLocalMergeEvidence(service, ctx, workspace, options, state);
  const { remote } = deliveryTarget(ctx.flow);
  const validateRemote = () => assertFlowRemote(workspace, remote, provider.config.repository);
  const validate = async () => {
    await requireFreshCandidateTarget(ctx, invoke, state);
    requireCleanCandidate(workspace, head);
    validateRemote();
    await state.authorizeDelivery();
  };
  const before = await state.connection.read('Find contribution branch', () =>
    bossBranchRevision(provider, workspace.branch)
  );
  requireThat(!before || includesCommit(workspace, head, before), 'The remote issue branch changed independently.');
  const identity = { ...timingOf(state.candidate), branch: workspace.branch };
  await state.timing.measure('push', identity, () =>
    recoverDeliveryPush(state.connection, {
      workspace,
      remote,
      before,
      head,
      invoke,
      validateRemote,
      target: state.candidate.target,
      revalidate: validate,
      resume: resumeDeliveryWrite(ctx, 'Git push'),
    })
  );
  state.pushed = head;
  return publishVerifiedPR(ctx, workspace, provider, state, validate);
}

async function publishVerifiedPR(ctx, workspace, provider, state, validate) {
  const { head } = state.candidate;
  ctx.onPhase('publication');
  const operation = 'GitHub PR creation';
  const identity = { ...timingOf(state.candidate), branch: provider.config.target };
  try {
    const pr = await state.timing.measure(
      'publication',
      identity,
      () =>
        state.connection.reconcile(operation, {
          update: { branch: workspace.branch, head, target: state.candidate.target },
          resume: resumeDeliveryWrite(ctx, operation),
          async observe() {
            const pr = await mergePRLookup(provider, workspace, ctx.flow)();
            if (!pr) return null;
            requireMergeTarget(ctx, pr);
            requireThat(pr.head.sha === head, 'The opened PR has a different verified candidate.');
            return pr;
          },
          validate,
          write: () =>
            provider.publish(workspace, head, {
              title: ctx.issue.title,
              body: requestData(ctx.flow).wording || ctx.issue.title,
            }),
        }),
      ({ number }) => ({ pr: number })
    );
    observePublishedHead(state.timing, pr);
    return pr;
  } catch (error) {
    retainUncertainPublication(state.timing, 'publication-recovery', identity, error);
  }
}

function retainUncertainPublication(timing, phase, identity, error) {
  if (error.deliveryRecovery?.outcome === 'uncertain') timing.wait(phase, identity);
  throw error;
}

async function requireOpenMergePR(workspace, provider, pr, target) {
  requireThat(pr.state === 'open' && !pr.draft, 'Open the PR and mark it ready for review on GitHub.');
  await assertPublicationIdle(provider, pr, workspace.branch, target);
}

async function handleMergeBlocker(service, ctx, workspace, error, options, state) {
  if (error.code === 'STRATEGY_PENDING') return waitForPendingCandidate(ctx, workspace, error, options, state);
  try {
    await repairCandidate(service, ctx, workspace, error, options, state);
  } catch (stop) {
    explainStoppedRejoin(state, error, stop);
    if (!canIsolateFailure(ctx, error, stop)) throw stop;
    return deferFailingContribution(service, ctx, workspace, options, state, error, stop);
  }
}

function explainStoppedRejoin(state, error, stop) {
  if ([state.rejoin, error.verificationFailure, stop.code === 'MERGE_REPAIR_STOPPED'].every(Boolean))
    stop.message = 'This contribution remains deferred. ' + error.message + ' ' + stop.message;
}

function waitForPendingCandidate(ctx, workspace, error, options, state) {
  return waitForMergeChecks(ctx, state, error, state.candidate?.head ?? headOf(workspace), options);
}

function canIsolateFailure(ctx, error, stop) {
  return error.batchSuite && stop.code === 'MERGE_REPAIR_STOPPED' && !ctx.signal.aborted;
}

async function installBatchRebuild(workspace, invoke, batch) {
  const rebuild = latestApplicableBatchRebuild(workspace, batch);
  if (!rebuild) return;
  const head = headOf(workspace);
  if (includesCommit(workspace, head, rebuild.rebuilt)) return;
  requireCleanCandidate(workspace, rebuild.failure.head);
  await invoke('git', ['merge', '--ff-only', rebuild.rebuilt]);
}

function latestApplicableBatchRebuild(workspace, batch = {}) {
  const { rebuilds = [] } = batch;
  const rebuild = rebuilds.at(-1);
  if (!rebuild) return;
  if (!independentBatchWorkspace(batch, workspace.branch)) return rebuild;
  if (includesCommit(workspace, rebuild.failure.head, workspace.base)) return rebuild;
}

function batchFailure(error, candidate) {
  if (failureKind(error) !== 'source') return;
  const proof = attributionEvidence(candidate, error.evidence);
  if (proof?.signature) return { ...candidate, ...proof, bossCompatibility: error.bossCompatibility };
}

async function deferFailingContribution(service, ctx, workspace, options, state, error, stop) {
  const failure = batchFailure(error, state.candidate);
  requireBossTargetClear(
    [failure, state.repairHistory.hasRepairs].every(Boolean),
    'Boss held the batch because no failed check and repair history could be matched to the candidate. ' + stop.message
  );
  const isolation = await probeBatchFailure(service, ctx, workspace, options, state, failure);
  const decision = retainBatchIsolation(state, failure, isolation, error, stop);
  await requireFreshCandidateTarget(ctx, state.invoke, state);
  const current = await batchPrerequisites(ctx, Object.keys(state.batchFinal.included));
  requireBossTargetClear(
    inputDigest(Object.fromEntries(current)) === inputDigest(decision.prerequisites),
    'The dependency graph changed during Boss isolation.'
  );
  service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
  ctx.signal.throwIfAborted();
  requireCleanCandidate(workspace, failure.head);
  state.batchFinal = await deferBatchContributions(state.boss, ctx.attempt.id, ctx.issue.id, decision);
  state.bossContributions = await finalBatchContributions(service, state.batchFinal);
  if (!Object.keys(state.batchFinal.included).length)
    return {
      result: { pr: state.pr?.number, ...failure },
      summary: 'Boss deferred every contribution in this batch. ' + stop.message,
      ...(!state.pr && { status: 'blocked' }),
    };
}

async function probeBatchFailure(service, ctx, workspace, options, state, failure) {
  const batch = state.batchFinal;
  const prerequisites = await batchPrerequisites(ctx, Object.keys(batch.included));
  const authorize = () => {
    ctx.signal.throwIfAborted();
    service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
    requireCleanCandidate(workspace, failure.head);
  };
  ctx.onProgress('Checking which contribution caused the combined suite failure.\n', true);
  await ensureBatchTip(ctx, workspace, deliveryTarget(ctx.flow).remote, batch, state.invoke);
  const isolation = await isolateBatchFailure({
    workspace: { ...workspace, base: failure.target },
    batch,
    failure,
    folder: batchIsolationDirectory(state, failure),
    verify: (checkout, folder) => {
      const trial = { ...workspace, checkout, base: failure.target };
      return failure.bossCompatibility
        ? verifyBossCompatibility(ctx, trial, folder, options)
        : verifyBatchCandidate(ctx, trial, folder, options, true);
    },
    signal: ctx.signal,
    prerequisites,
    authorize,
  });
  return {
    ...isolation,
    prerequisites: Object.fromEntries(prerequisites),
    membership: inputDigest([batch.tip, batch.included]),
  };
}

function batchIsolationDirectory(state, failure) {
  return join(state.folder, 'isolate-' + failure.head);
}

function retainBatchIsolation(state, failure, isolation, error, stop) {
  const { culprit, rebuilt } = isolation;
  const directory = batchIsolationDirectory(state, failure);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'decision.json');
  const decision = { failure, repairStop: stop.message, ...isolation, repairs: state.repairHistory.evidence() };
  writeJson(path, decision);
  const file = { path, sha256: digest(readFileSync(path)), label: 'Boss batch failure isolation' };
  state.evidence.push(file, ...(error.evidence ?? []), ...isolation.probes.flatMap(({ evidence }) => evidence ?? []));
  requireBossTargetClear(
    [culprit, rebuilt].every(Boolean),
    'Boss held the batch after repair stopped. The failed check could not be isolated to one contribution. ' +
      [isolation.diagnostic, stop.message].filter(Boolean).join('\n')
  );
  return { ...decision, file };
}

function requireBossTargetClear(condition, message) {
  if (!condition) throw Object.assign(Error(message), { bossTargetBlocked: true });
}

async function observeMergedPR(ctx, state, provider, workspace, pr, head, fromAttemptId) {
  requireThat(!state.rejoin, 'The replacement PR merged before Boss could qualify it. Reconcile that merge first.');
  const identity = {
    revision: head,
    tree: commitIdentity(workspace, head).tree,
    pr: pr.number,
    targetBranch: pr.base.ref,
  };
  if (fromAttemptId)
    state.timing.mark('confirmation-resume', { ...identity, fromAttemptId, reason: 'observe-already-merged' });
  const ready = await state.timing.measure(
    'merge-confirmation',
    identity,
    () => provider.ready(pr, workspace.branch, head),
    ({ merge }) => ({ mergedRevision: merge.revision, mergedAt: pr.merged_at })
  );
  state.timing.candidate(identity);
  state.timing.checks(identity, ready.checks, state.repository);
  const result = {
    ...ready.merge,
    pr: pr.number,
    head: pr.head.sha,
    checks: ready.checks,
    alreadyMerged: true,
    mergeOrigin: 'observed-merged',
  };
  const outcome = { result, summary: 'GitHub confirms the PR was already merged. Acceptance remains separate.' };
  return finishMerge(ctx, state, provider, workspace, outcome, { ...ready, ...result });
}

function authorizedBatchSource(pr, sourcePR) {
  if (!sourcePR) return;
  const matches = [
    !pr.merged_at,
    pr.number === sourcePR.number,
    pr.head.sha === sourcePR.head.sha,
    pr.base.ref === sourcePR.base.ref,
  ];
  if (matches.every(Boolean)) return sourcePR.base.ref;
}

function requireMergeTarget(ctx, pr, target = deliveryTarget(ctx.flow).branch) {
  requireThat(
    pr.base.ref === target,
    'GitHub changed the PR base to ' + pr.base.ref + '. Accept it in Destination before merging.'
  );
}

function mergePRLookup(provider, workspace, flow) {
  const saved = flowPullRequestNumber(flow, workspace);
  return async (number = saved) =>
    (await lookupFlowPR(provider, workspace.branch, number, { metadataOnly: true })) ?? undefined;
}

async function observeMergePR(ctx, workspace, lookup, state) {
  const { number } = state.pr ?? {};
  const identity = publicationLookupTiming(ctx, workspace, state, number);
  const pr = await state.timing.measure('publication-lookup', identity, () => lookup(number), observedPublicationHead);
  if (pr?.base.ref === deliveryTarget(ctx.flow).branch) observePublishedHead(state.timing, pr);
  return pr;
}

function publicationLookupTiming(ctx, workspace, state, number) {
  const head = headOf(workspace);
  const candidate = state.candidate?.head === head ? state.candidate : { head, tree: treeOf(workspace) };
  return {
    ...timingOf(candidate),
    pr: number ?? flowPullRequestNumber(ctx.flow, workspace),
    ...repairTimingContext(state, head),
  };
}

function observedPublicationHead(observed) {
  if (observed) return { pr: observed.number, observedHead: observed.head.sha };
}

function observePublishedHead(timing, { number: pr, head }) {
  const identity = { revision: head.sha };
  timing.wait('publication-recovery', identity, { observed: false })?.({ pr });
  timing.wait('publication-acknowledgment', { ...identity, pr }, { observed: false })?.();
}

function mergeEvidence(state, log) {
  return [
    ...state.evidence,
    ...state.conflicts.evidence(),
    ...state.repairHistory.evidence(),
    ...(existsSync(log) ? [{ key: 'log', path: log, label: 'Target fetch and merge output' }] : []),
  ];
}

async function completeMergeResult(service, ctx, state, provider, workspace, pr, outcome, log) {
  retainLiveRequirements(outcome.result, state);
  retainMergeStackProof(service, ctx, state, workspace, outcome.result);
  outcome.result.orderedBrowserReplays = state.orderedBrowserReplays.map(({ files, log, ...replay }) => replay);
  const { head, revision: mergedRevision, target } = outcome.result;
  const candidate = commitIdentity(workspace, head);
  const identity = {
    revision: candidate.commit,
    tree: candidate.tree,
    target,
    pr: pr.number,
    mergedRevision,
    ...repairTimingContext(state, head),
  };
  const receipt = await state.timing.measure('delivery-receipt-construction', identity, () =>
    buildDeliveryReceipt(service, ctx, state, provider, workspace, outcome.result, candidate)
  );
  confirmProjectMerge(service.root, outcome.result, receipt);
  outcome.result.tree = receipt.candidate.tree;
  outcome.result.deliveryReceipt = await state.timing.measure(
    'delivery-receipt-persistence',
    identity,
    () => retainDeliveryReceipt(state, receipt),
    (evidence) => ({ receiptSha256: evidence.sha256, evidence: [evidence] })
  );
  if (outcome.result.batch)
    state.timing.bossDelivery([
      bossDeliveryTiming(ctx.issue.id, outcome.result.batch.issue, {
        ...outcome.result,
        attemptId: ctx.attempt.id,
        receiptSha256: outcome.result.deliveryReceipt.sha256,
      }),
    ]);
  recordCompletedProof(outcome, receipt);
  reconcileObservedTree(outcome, receipt, state.shared);
  return { ...outcome, evidence: mergeEvidence(state, log), workspace: { ...workspace, pr: pr.number } };
}

function recordCompletedProof(outcome, receipt) {
  const { batch, revision } = outcome.result;
  if (batch) batch.proof = { ...bossContributionProof(receipt), deliveryReceipt: outcome.result.deliveryReceipt };
  else if (revision) recordDeliveryVerification(outcome, receipt.featureProof);
}

function reconcileObservedTree(outcome, receipt, shared) {
  if ([shared, outcome.result.alreadyMerged, receipt.delivered?.tree !== receipt.candidate.tree].every(Boolean)) {
    outcome.status = 'blocked';
    outcome.summary += ' The landed tree does not match the shared candidate. Reconcile delivery.';
  }
}

export function recordDeliveryVerification(outcome, { current = {}, outstandingBrowser = [] } = {}) {
  const reason = current.status === 'outstanding' ? current.reason : pendingBrowserReason(outstandingBrowser);
  if (!reason) {
    if (replayPassed(current)) outcome.summary += ' Feature replay passed on the delivered tree.';
    return;
  }
  recordOutstandingVerification(outcome, reason, current.checks);
}

function replayPassed({ status, checks }) {
  return status === 'passed' && !checks.some(({ workAttempt }) => workAttempt);
}

function recordOutstandingVerification(outcome, reason, checks = []) {
  const failures = checks
    .filter(({ status }) => status === 'failed')
    .map(({ command, replay }) => ({ command, log: replay.log }));
  if (failures.length) {
    outcome.result.deliveryVerification = { status: 'failed', reason, failures };
    outcome.summary += ' ' + reason;
    return;
  }
  outcome.result.deliveryVerification = { status: 'pending', reason };
  outcome.summary += ' Delivery verification pending. ' + reason;
}

function pendingBrowserReason(requirements) {
  const browser = requirements.find(({ source }) => source === 'requested-browser');
  if (browser) return browser.check + ' ' + browser.reason;
}

function retainMergeStackProof(service, ctx, state, workspace, result) {
  const proof = state.stackVerification;
  if (needsStackVerification(proof, result.head, result.target) || !proof) return;
  const tree = commitIdentity(workspace, proof.head).tree;
  Object.assign(result, { tree, base: proof.target, stackedVerification: proof });
  const sourceTree = commitIdentity(workspace, proof.sourceHead).tree;
  const rows = groupProofRows(ctx.flow, sourceTree, ctx.block, service.root);
  if (!proof.children.every((id) => rows.get(id)?.status === 'passed')) return;
  recordMergeSubIssueProof(state, proof.children, rows);
}

function recordMergeSubIssueProof(state, children, rows) {
  const path = join(state.folder, 'stacked-merge-sub-issue-proof.json');
  writeJson(
    path,
    children.map((id) => ({
      id,
      status: 'passed',
      observation: rows.get(id).observation + ' The full stack suite passed again on the Merge candidate.',
    }))
  );
  state.evidence.push({
    key: 'subIssueProof',
    label: 'Stacked Merge sub-issue proof',
    path,
    sha256: digest(readFileSync(path)),
  });
}

function requireStackMergeLineage(ctx, workspace, head) {
  const proof = stackedMergeBase(ctx.issue, ctx.flow);
  if (!proof) return;
  requireThat(includesCommit(workspace, head, proof.head), 'The issue branch no longer contains the verified stack.');
  return proof;
}

export function mergeFlowPR(service, ctx, workspace, folder, options) {
  return withMergeFetches(
    workspace.checkout,
    (fetchBranch) =>
      runMergeAttempt(service, { ...ctx, fetchBranch, onPhase: ctx.onPhase ?? (() => {}) }, workspace, folder, options),
    (error) => ctx.onProgress(error.message + '\n', true)
  );
}

async function runMergeAttempt(service, ctx, workspace, folder, options) {
  const previous = ctx.block.attempts?.findLast(({ id, invalidatedAt }) => id !== ctx.attempt.id && !invalidatedAt);
  const timing = ctx.mergeTiming ?? mergeTiming(folder, ctx.attempt, undefined, previous);
  const execute = async () => {
    const targetBranch = deliveryTarget(ctx.flow).branch;
    const entry = {
      revision: headOf(workspace),
      tree: treeOf(workspace),
      targetBranch: timingBranch(ctx.flow, targetBranch),
    };
    timing.candidate(entry);
    timing.mark('merge-entry', entry);
    const workflow = ctx.definition?.mergeWorkflow;
    requireThat(workflow, 'The Merge block needs workflow settings in its Markdown definition.');
    requireThat(workspace.branch !== targetBranch, 'Merge must use the saved issue branch.');
    const provider = flowDeliveryProvider(service, ctx, workspace, options);
    const repair = await authorizeBossRepairMerge(service, ctx, provider);
    const boss = mergeCoordinator(service, provider.config.repository, ctx.flow);
    const connection = deliveryConnection(ctx, options.mergeDelay, boss, options.shared);
    requireRejoinCoordinator(ctx.flow, boss);
    return withBossAdmission(
      service,
      boss,
      ctx,
      provider,
      workspace,
      { connection, timing, shared: options.shared },
      (deliveryCtx, effectiveProvider, contribution, finalBatch, preparedMerge) =>
        executeMergeFlow(
          service,
          deliveryCtx,
          workspace,
          folder,
          timeMergeCommands(options, timing),
          effectiveProvider,
          {
            workflow: repair ? { ...workflow, policy: 'automatic' } : workflow,
            connection,
            boss,
            contribution,
            finalBatch,
            preparedMerge,
            timing,
            previousAttemptId: previous?.id,
            resuming: resumingMerge(ctx, previous),
          }
        ),
      (basis) => prepareBehindBoss(service, ctx, workspace, basis, provider.config.repository, folder, options)
    );
  };
  return ctx.mergeTiming ? execute() : retainMergeTiming(timing, execute);
}

async function prepareBehindBoss(service, ctx, workspace, basis, repository, folder, options) {
  if (!canPrepareBehindBoss(service, workspace)) return;
  ctx.onPhase('workspace');
  try {
    requireMergeBranch(workspace);
    const { remote } = deliveryTarget(ctx.flow);
    assertFlowRemote(workspace, remote, repository, 'fetch');
    const log = join(folder, 'queued-merge-preparation.log');
    const invoke = (command, args) =>
      mergeCommand(options.execute, {
        command,
        args,
        cwd: workspace.checkout,
        log,
        signal: ctx.signal,
        onProgress: ctx.onProgress,
      });
    return await prepareQueuedMerge({
      fetchBranch: ctx.fetchBranch,
      workspace,
      basis,
      remote,
      invoke,
      verify: (checkout) => {
        ctx.onPhase('verification');
        return options.verifyWork(ctx, checkout, join(folder, 'queued-merge-verification'));
      },
      folder,
      progress: ctx.onProgress,
    });
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error.name === 'MergeRefConflict') throw error;
    ctx.onProgress(
      'Local Merge preparation could not finish. ' +
        error.message +
        '. Merge will check the confirmed batch tip after admission.\n',
      true
    );
  } finally {
    ctx.onPhase('merge-capacity');
  }
}

function canPrepareBehindBoss(service, workspace) {
  return (service.serverControl?.phase?.() ?? 'idle') === 'idle' && cleanCheckout(workspace);
}

function timeMergeCommands(options, timing) {
  let started = false;
  return {
    ...options,
    execute(input) {
      if (!started) {
        started = true;
        timing.mark('first-command-start');
      }
      const { args = [] } = input;
      if (options.shared && args[0] === workVerificationScript)
        return observeSuite(options.shared, options.execute, input);
      return options.execute(input);
    },
  };
}

function requireRejoinCoordinator(flow, boss) {
  const saved = flow.reopen?.deferredBatch;
  if (!saved) return;
  requireThat(
    boss && deliveryTarget(flow).branch === saved.branch,
    'Batch repair must merge through Boss on its original managed destination.'
  );
}

async function retainMergeTiming(timing, execute) {
  try {
    const outcome = await execute();
    return { ...outcome, evidence: [...(outcome.evidence ?? []), timing.evidence()] };
  } catch (error) {
    error.evidence = [...(error.evidence ?? []), timing.evidence()];
    throw error;
  }
}

function needsIndependentBatchSource(batch = {}) {
  const { base, included = {}, delivery, membershipEdited } = batch;
  return (
    !delivery &&
    Boolean(
      base ||
      membershipEdited ||
      Object.values(included).some(({ projected, importedFrom }) => projected || importedFrom)
    )
  );
}

function independentBatchWorkspace(batch, branch) {
  return batch && branch === batchFinalBranch(batch.id);
}

async function prepareIndependentBatchSource(service, ctx, workspace, batch, provider, options, log, timing) {
  if ([!needsIndependentBatchSource(batch), independentBatchWorkspace(batch, workspace.branch)].some(Boolean))
    return workspace;
  return timing.measure(
    'batch-candidate-preparation',
    { batchIssueId: batch.issue },
    async () => {
      if (await alreadyMergedBatchSource(provider, workspace, ctx.flow)) return workspace;
      const next = await independentBatchCheckout(
        service,
        ctx,
        workspace,
        batch,
        provider.config.repository,
        options,
        log
      );
      await ctx.onWorkspace?.(next);
      return next;
    },
    (prepared) => ({ preparedRevision: headOf(prepared), preparedTree: treeOf(prepared) })
  );
}

async function alreadyMergedBatchSource(provider, workspace, flow) {
  const pr = await mergePRLookup(provider, workspace, flow)();
  return Boolean(pr?.merged_at);
}

async function independentBatchCheckout(service, ctx, workspace, batch, repository, options, log) {
  const checkout = join(service.root, '.issues/issue-work', batch.issue + '-final');
  const branch = batchFinalBranch(batch.id);
  const { root } = service;
  assertFlowRemote(workspace, deliveryTarget(ctx.flow).remote, repository, 'fetch');
  service.guard(root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
  if (!existsSync(checkout))
    await createIndependentBatchCheckout(ctx, workspace, { checkout, branch }, batch, options, log);
  requireIndependentBatchCheckout(workspace, { checkout, branch });
  const base = git(
    checkout,
    'log',
    'HEAD',
    '--first-parent',
    '-1',
    '--format=%H',
    '--fixed-strings',
    '--grep=Prepare isolated Boss batch ' + batch.id
  );
  requireThat(base, 'The independently prepared batch checkout has no replay commit.');
  return { checkout, branch, base };
}

function requireIndependentBatchCheckout(original, workspace) {
  requireMergeBranch(workspace);
  const top = git(workspace.checkout, 'rev-parse', '--show-toplevel');
  const common = ({ checkout }) => git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  requireThat(
    [top === realpathSync(workspace.checkout), common(original) === common(workspace)].every(Boolean),
    'The final Boss batch checkout must be a worktree of the batch repository.'
  );
}

async function createIndependentBatchCheckout(ctx, workspace, { checkout, branch }, batch, options, log) {
  const existing = git(workspace.checkout, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + branch);
  if (existing === 'refs/heads/' + branch) {
    git(workspace.checkout, 'worktree', 'add', checkout, branch);
    return;
  }
  const destination = deliveryTarget(ctx.flow);
  const invoke = (command, args) =>
    mergeCommand(options.execute, {
      command,
      args,
      cwd: workspace.checkout,
      log,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
    });
  const target = await ctx.fetchBranch(destination, invoke);
  await ensureBatchTip(ctx, workspace, destination.remote, batch, invoke);
  await fetchImportedContributions(ctx, workspace, destination, batch, invoke);
  const { head, conflict } = projectBatchHead(workspace.checkout, batch, target);
  if (conflict) ctx.onProgress(conflict + '\n', true);
  ctx.signal.throwIfAborted();
  mkdirSync(join(checkout, '..'), { recursive: true });
  git(workspace.checkout, 'worktree', 'add', '-b', branch, checkout, head);
}

async function ensureBatchTip(ctx, workspace, remote, batch, invoke) {
  if (!batch.tip || publicationCommitAvailable(workspace, batch.tip)) return;
  const { branch } = batch.carriedFrom ?? batch;
  const head = await ctx.fetchBranch({ remote, branch }, invoke);
  const missing = `The saved Boss batch revision ${batch.tip} is missing from ${branch}. Reconcile the integration branch before retrying Merge.`;
  requireThat(publicationCommitAvailable(workspace, batch.tip), missing);
  requireThat(includesCommit(workspace, head, batch.tip), missing);
}

async function fetchImportedContributions(ctx, workspace, destination, batch, invoke) {
  const imported = Object.values(batch.included).filter(({ importedFrom }) => importedFrom);
  for (const branch of new Set(imported.map(({ importedFrom }) => importedFrom))) {
    const tip = await ctx.fetchBranch({ remote: destination.remote, branch }, invoke);
    requireThat(
      imported
        .filter(({ importedFrom }) => importedFrom === branch)
        .every(({ revision }) => includesCommit(workspace, tip, revision)),
      'A saved Boss contribution is missing from its original integration branch.'
    );
  }
}

async function executeMergeFlow(service, ctx, workspace, folder, options, source, delivery) {
  const { connection, workflow, boss, contribution, finalBatch, preparedMerge, timing, previousAttemptId } = delivery;
  const { batch, deferred: rejoin, sourcePR } = contribution;
  const provider = mergeGitHubProvider(source, ctx, connection);
  const log = join(folder, 'merge.log');
  workspace = await prepareIndependentBatchSource(service, ctx, workspace, finalBatch, provider, options, log, timing);
  const invoke = (command, args) =>
    mergeCommand(options.execute, {
      command,
      args,
      cwd: workspace.checkout,
      log,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
    });
  const state = {
    invoke,
    connection,
    refreshRepairTarget: (candidate) => fetchTarget(ctx, invoke, state, candidate),
    workflow,
    boss,
    batch,
    sourcePR,
    batchFinal: finalBatch,
    mergeAttempts: ctx.block.attempts,
    preparedMerge,
    shared: options.shared,
    async authorizeDelivery() {
      if (this.shared) {
        await options.authorizeMembers();
        await options.deliverySlot();
        requireSelectedCommits(workspace, this.shared.group, headOf(workspace));
        return requireOpenDeliveryIssues(service, ctx, this.shared.group.members);
      }
      return requireOpenDeliveryIssues(service, ctx, Object.keys(this.batchFinal?.included ?? {}));
    },
    rejoin,
    bossReplays: new Map(),
    batchRepair: batchProvider(source, workspace.branch),
    prepareOnly: ctx.input?.prepareMerge === true,
    comparisonTarget: null,
    folder,
    browser: new Map(),
    orderedBrowserReplays: [],
    focused: new Map(),
    previousRepairs: previousRepairRevisions(service.root, ctx.block.attempts),
    compatibility: new Map(),
    checkHistory: new Map(),
    repairs: 0,
    blockers: previousRepairBudgets(service.root, ctx.block.attempts, folder),
    liveProofRequirements: new Map(),
    evidence: [],
    repairHistory: createMergeRepairRecorder(folder, ctx.attempt.id, log),
    conflicts: mergeConflictJournal(service.root, folder, ctx),
    telemetry: service.telemetry,
    timing,
    previousAttemptId,
    repository: provider.config.repository,
    workspaceBranch: workspace.branch,
    hostedReruns: new Set(),
    repaired: new Map(),
    ci: mergeCICheckpoint(service.root, provider.config.repository, ctx),
  };
  const evidence = () => mergeEvidence(state, log);
  const completed = (pr, outcome) => finishMergeAttempt(service, ctx, state, provider, workspace, pr, outcome, log);

  const lookup = mergePRLookup(provider, workspace, ctx.flow);
  try {
    state.bossContributions = await finalBatchContributions(service, finalBatch, state.shared);
    await checkFinalPrerequisites(boss, ctx, finalBatch);
    state.originalHead = headOf(workspace);
    state.conflicts.validatePriorResolutions(workspace.checkout, state.originalHead);
    state.stackBase = requireStackMergeLineage(ctx, workspace, state.originalHead);
    assertFlowRemote(workspace, deliveryTarget(ctx.flow).remote, provider.config.repository, 'fetch');
    service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
    await refreshResumedTarget(service, ctx, workspace, invoke, options, state, delivery.resuming);
    await resumePausedRepair(service, ctx, workspace, provider, lookup, invoke, options, state);
    const recovered = await resumeUncertainMerge(ctx, workspace, provider, lookup, state);
    const outcome = await mergeOrRecover(service, ctx, workspace, provider, lookup, invoke, options, state, recovered);
    return await completeBatchMerge(state, ctx, workspace, provider, completed, outcome);
  } catch (error) {
    retainMergeFailure(error, state.pr, provider.config.repository, evidence());
    retainLiveRequirements(error, state);
    if (error.deliveryRecovery) {
      await deliveryWait(state.shared, 'unavailable');
      return pauseMergeForConnection(error, state.pr, state.ci.saved());
    }
    throw error;
  }
}

function finishMergeAttempt(service, ctx, state, provider, workspace, pr, outcome, log) {
  if (!pr || ctx.block.kind === 'publish')
    return { ...outcome, evidence: mergeEvidence(state, log), workspace: { ...workspace, pr: pr?.number } };
  return completeMergeResult(service, ctx, state, provider, workspace, pr, outcome, log);
}

function finalBatchContributions(service, batch, shared) {
  if (shared) return sharedChecks(shared.group);
  if (batch) return bossContributionSnapshot(service, batch);
}

function mergeOrRecover(service, ctx, workspace, provider, lookup, invoke, options, state, recovered) {
  return recovered ?? runMerge(service, ctx, workspace, provider, lookup, invoke, options, state);
}

async function completeBatchMerge(state, ctx, workspace, provider, completed, outcome) {
  const { result } = outcome;
  if (!result.revision) return completed(state.pr, outcome);
  if (state.batchFinal) {
    await recordBatchDelivery(state, ctx, workspace, provider, result);
    result.bossContributions = state.bossContributions;
    retainBossDeliveryTiming(
      state,
      Object.entries(state.batchFinal.included).map(([id, contribution]) =>
        bossDeliveryTiming(id, ctx.issue.id, contribution, result.batchDelivery)
      )
    );
  }
  await recordRejoinedContribution(provider, state.rejoinProof, result);
  recordBatchContribution(state, ctx, workspace, outcome);
  return completed(state.pr, outcome);
}

function recordBatchContribution(state, ctx, { checkout }, outcome) {
  const { batch } = state;
  if (!batch) return;
  const { result } = outcome;
  result.batch = {
    issue: batch.issue,
    branch: batch.branch,
    ...(usedRolledContribution(checkout, ctx.issue.id, result.head) && { projected: true }),
  };
  result.repaired = state.repairHistory.hasRepairs;
  outcome.summary = 'Integrated into the Boss batch.';
  retainBossDeliveryTiming(state, [
    bossDeliveryTiming(ctx.issue.id, batch.issue, { ...result, attemptId: ctx.attempt.id }),
  ]);
}

function retainBossDeliveryTiming(state, entries) {
  state.bossDeliveryTiming = entries;
  state.timing.bossDelivery(entries);
}

function recordBatchDelivery(state, ctx, workspace, provider, result) {
  const { head, target, pr, revision: mergedRevision } = result;
  const identity = {
    revision: head,
    tree: commitIdentity(workspace, head).tree,
    target,
    pr,
    mergedRevision,
    batchIssueId: ctx.issue.id,
  };
  return state.timing.measure(
    'batch-delivery-confirmation',
    identity,
    () => recordFinalBatch(state, ctx, workspace, provider, result),
    () => ({ target: result.target, deliveredAt: result.batchDelivery?.mergedAt })
  );
}

async function recordRejoinedContribution(provider, proof, result) {
  if (!proof) return;
  requireThat(
    proof.candidate.commit === result.head && proof.target === result.target,
    'The replacement candidate changed after it qualified.'
  );
  const merge = await confirmTestedMerge(provider, result, proof.candidate);
  result.rejoin = { ...proof, merge };
}

function mergeCoordinator(service, repository, flow) {
  const store = service.projectStores?.coordination;
  requireThat(store, 'Merge requires Boss coordination. Reconnect project storage before retrying.');
  return new BossDelivery(store, repository, deliveryTarget(flow).branch);
}

export function reconcileDeliveryRetry(boss, ctx, source, workspace, mergeDelay) {
  if (ctx.block.kind !== 'merge') return;
  const connection = deliveryConnection(ctx, mergeDelay, boss);
  const provider = mergeGitHubProvider(source, ctx, connection);
  const lookup = mergePRLookup(provider, workspace, ctx.flow);
  const reconcile = () => reconcileBossAdmission(boss, ctx, source, workspace, lookup);
  return ctx.mergeTiming ? ctx.mergeTiming.measure('boss-reconciliation', undefined, reconcile) : reconcile();
}

async function withBossAdmission(
  service,
  boss,
  ctx,
  source,
  workspace,
  { connection, timing, shared },
  execute,
  prepare
) {
  const provider = mergeGitHubProvider(source, ctx, connection);
  const lookup = mergePRLookup(provider, workspace, ctx.flow);
  const attempt = ctx.attempt.id;
  let result;
  let failure;
  try {
    await timing.measure('boss-reconciliation', undefined, async () => {
      if (!shared) await reconcileBossAdmission(boss, ctx, source, workspace, lookup);
      await requireFinalBatch(boss, ctx, workspace, { beforeAdmission: true });
    });
    const request = {
      issueId: ctx.issue.id,
      issueNumber: ctx.issue.issueNumber,
      issueTitle: ctx.issue.title,
      blockId: ctx.block.id,
      attempt,
      nightRunId: ctx.attempt.nightRunId,
      publishedAt: firstPublication(ctx.flow, workspace.pr),
      batchFinal: ctx.flow.bossBatch,
      directMaster: Boolean(ctx.flow.bossRepair) || directDelivery(service, ctx.issue, ctx.flow),
      batchBranch: ctx.flow.bossContribution?.branch,
    };
    let preparedMerge;
    const prepareQueued = queuedMergePreparation(request, prepare, (prepared) => {
      preparedMerge = prepared;
    });
    const progress = (...args) => {
      ctx.onPhase('merge-capacity');
      service.flowChanges?.notify('inbox');
      ctx.onProgress(...args);
    };
    await observeMergeStore(service.root, attempt, 'boss-slot-wait', () =>
      waitForBoss(boss, request, ctx.signal, progress, ctx.waitAtCheckpoint, timing, prepareQueued)
    );
    ctx.onPhase('github', { pr: flowPullRequestNumber(ctx.flow, workspace) });
    service.flowChanges?.notify('inbox');
    await boss.assertOwner(attempt, {
      operation: 'merge-entry',
      issueId: ctx.issue.id,
      pr: flowPullRequestNumber(ctx.flow, workspace),
    });
    const [finalBatch, contribution] = await timing.measure('boss-assignment', undefined, async () => [
      await requireFinalBatch(boss, ctx, workspace),
      await prepareContribution(service, boss, ctx, provider, workspace, connection, lookup),
    ]);
    requireContributionAssignment(ctx.flow, contribution);
    result = await executeBossMerge(ctx, source, execute, contribution, finalBatch, preparedMerge);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await timing
      .measure('boss-slot-release', undefined, () =>
        observeMergeStore(service.root, attempt, 'boss-slot-release', () =>
          boss.finish(attempt, deliveryRelease(result, ctx.attempt.startedAt, failure))
        )
      )
      .catch((error) => {
        if (!failure) throw error;
      });
    service.flowChanges?.notify('inbox');
  }
  await timing.measure('boss-result-recording', undefined, () =>
    reportBossMerge(service, boss, ctx, result, source.config.repository)
  );
  return result;
}

function queuedMergePreparation(request, prepare, save) {
  if (!request.batchBranch) return;
  return async (basis) => save(await prepare(basis));
}

function requireContributionAssignment(flow, contribution) {
  if (flow.bossContribution || flow.reopen?.deferredBatch)
    requireThat(contribution, 'Boss must assign the contribution to a protected batch before merging.');
}

async function prepareContribution(service, boss, ctx, provider, workspace, connection, lookup) {
  const assignment = await assignmentFor(boss, ctx.attempt.id);
  if (!assignment) return;
  const { deferred } = assignment;
  const pr = await lookup();
  requireReplacementPR(ctx.flow, pr, deferred);
  await requireBatchPrerequisites(boss, ctx, [ctx.issue.id], assignment.batch);
  const authorize = async () => {
    authorizeBatchAssignment(service, ctx, workspace, provider);
    await requireOpenDeliveryIssues(service, ctx);
  };
  const contribution = await prepareBatchPR(provider, ctx, connection, assignment, boss.scope.branch, pr, authorize);
  if (contribution) return { ...contribution, deferred };
}

function requireReplacementPR(flow, pr, deferred) {
  if (!deferred) return;
  if (flow.bossContribution && !pr) return;
  requireThat(
    validReplacementPR(pr, deferred),
    'This contribution remains deferred. Publish a repaired candidate on a replacement PR. ' + deferred.reason
  );
}

function validReplacementPR(pr, deferred) {
  if (!pr) return false;
  return [!pr.merged_at, pr.number !== deferred.contribution.pr, pr.head.sha !== deferred.contribution.head].every(
    Boolean
  );
}

async function batchPrerequisites(ctx, issues) {
  return (await ctx.batchPrerequisites?.(issues)) ?? new Map();
}

async function checkFinalPrerequisites(boss, ctx, batch) {
  if (batch) await requireBatchPrerequisites(boss, ctx, Object.keys(batch.included), batch);
}

async function requireBatchPrerequisites(boss, ctx, issues, batch) {
  const prerequisites = await batchPrerequisites(ctx, issues);
  const ids = new Set([...prerequisites.values()].flat());
  for (const id of ids) {
    if (!Object.hasOwn(batch.included, id)) await requireDeliveredPrerequisite(boss, id);
  }
}

async function requireDeliveredPrerequisite(boss, id) {
  const status = await boss.contribution(id);
  requireThat(
    !['Integrated', 'Deferred', 'Removed from batch', 'Waiting for next batch'].includes(status?.status),
    'Boss batch is blocked by prerequisite ' + id + '. ' + (status?.reason ?? 'It has not reached the target.')
  );
}

function executeBossMerge(ctx, source, execute, contribution, finalBatch, preparedMerge) {
  if (contribution) {
    const { branch } = contribution.batch;
    return execute(withBatchTarget(ctx, branch), batchProvider(source, branch), contribution, undefined, preparedMerge);
  }
  const provider = finalBatch ? batchProvider(source, source.config.target, true) : source;
  return execute(ctx, provider, {}, finalBatch);
}

function authorizeBatchAssignment(service, ctx, workspace, provider) {
  ctx.signal.throwIfAborted();
  requireMergeBranch(workspace);
  assertFlowRemote(workspace, deliveryTarget(ctx.flow).remote, provider.config.repository, 'fetch');
  service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
}

async function requireFinalBatch(boss, ctx, workspace, { beforeAdmission = false } = {}) {
  if (!ctx.flow.bossBatch) return;
  const batch = (await boss.batch(ctx.issue.id, { final: true })) ?? {};
  requireThat(
    [
      [beforeAdmission, batch.sealedAt].some(Boolean),
      ownsBatchWorkspace(batch, ctx.flow.bossBatch, workspace.branch),
    ].every(Boolean),
    'This Boss batch is not ready to merge from its saved branch.'
  );
  return batch;
}

function ownsBatchWorkspace(batch, id, branch) {
  return batch.id === id && [batch.branch, batchFinalBranch(id)].includes(branch);
}

function withBatchTarget(ctx, branch) {
  return { ...ctx, flow: { ...ctx.flow, destination: { ...ctx.flow.destination, branch } } };
}

function firstPublication(flow, workspacePR) {
  const pr = flow.destination?.pr ?? workspacePR;
  if (pr) return publicationTimes(flow.blocks, pr)[0];
}

async function reportBossMerge(service, boss, ctx, result, repository) {
  if (ctx.flow.bossRepair) return;
  const { issue, block, attempt } = ctx;
  if (qualifiesForAutoRestart(result.result))
    queueBossRestart(service.autoRestart, { ...boss.scope, repository }, ctx, result.result);
  const params = new URLSearchParams({ issue: issue.id, block: block.id });
  await recordDeliveryMessage(boss.store, {
    attempt: attempt.id,
    scope: { conversation: 'project-discussion', issueId: issue.id, runId: attempt.nightRunId ?? null },
    summary: result.summary,
    operation: '/?' + params,
  });
}

function qualifiesForAutoRestart({ revision, mergeOrigin, batch }) {
  return mergeOrigin === 'factory-confirmed' && revision && !batch;
}

function queueBossRestart(autoRestart, scope, ctx, { revision, pr, bossContributions = [] }) {
  try {
    autoRestart?.enqueue({
      ...scope,
      remote: deliveryTarget(ctx.flow).remote,
      id: ctx.attempt.id,
      source: ctx.flow.bossBatch ? 'batch' : 'issue',
      trigger: ctx.flow.bossBatch ?? ctx.issue.id,
      revision,
      delivery: {
        pr,
        issues: [ctx.issue, ...bossContributions].map(({ id, title }) => ({ id, title })),
      },
    });
  } catch (error) {
    ctx.onProgress('Boss could not queue the Factory restart: ' + error.message + '\n', true);
  }
}

function deliveryRelease(result, startedAt, failure) {
  if (failure instanceof DeliveryRestart) return { paused: true, uncertain: true, restart: true };
  if (!result || result.status === 'blocked') return { paused: true, uncertain: true };
  return { elapsedMs: Date.now() - Date.parse(startedAt), result: result.result };
}

async function reconcileBossAdmission(boss, ctx, provider, workspace, lookup) {
  const attempts = ctx.block.attempts ?? [];
  const completed = attempts.findLastIndex(({ status }) => status === 'completed');
  const observe = async (write) => {
    if (write.operation) return observeUpdate(provider, write);
    const observed = await observeBossWrite(ctx, provider, workspace, lookup, write);
    if (observed.revision) await confirmRecoveredBatch(boss, ctx, provider, observed, write);
    return observed;
  };
  for (const attempt of attempts.slice(completed + 1).filter((entry) => canRecoverAttempt(entry, ctx.attempt.id)))
    await boss.recover(attempt.id, observe);
}

export async function reconcileInterruptedBossBatch(flows, stores, flow, owner) {
  const { workspace, provider, boss, batch } = await interruptedBossBatch(flows, stores, flow, owner.issueId);
  if (!batch.sealedAt) return boss.recover(owner.attemptId, () => 'unknown');
  const target = await stores.coordination.get(boss.key);
  const write = target?.value.writes[owner.attemptId];
  const pr = await interruptedBatchPR(provider, workspace, flow, batch, write);
  const result = await observeInterruptedBatch({ boss, batch, provider, flow, pr, write }, flows.service.root);
  await boss.recover(owner.attemptId, () => result ?? 'unknown');
  return result;
}

async function interruptedBossBatch(flows, stores, flow, issueId) {
  const workspace = flow.workspace;
  requireThat(workspace?.branch, 'The interrupted Boss batch has no saved source branch.');
  const provider = flows.deliveryProvider(flow, workspace);
  const { branch } = deliveryTarget(flow);
  const boss = new BossDelivery(stores.coordination, provider.config.repository, branch);
  const batch = await boss.batch(issueId);
  requireThat(
    batch && ownsBatchWorkspace(batch, flow.bossBatch, workspace.branch),
    'The saved Boss batch or its source branch changed.'
  );
  return { workspace, provider, boss, batch };
}

export async function reconcileStoppedBossWrite(boss, provider, flow, entry, write) {
  const batch = await boss.batch(entry.issue);
  requireStoppedBatchWorkspace(batch, flow);
  const pr = await interruptedBatchPR(provider, flow.workspace, flow, batch, write);
  const expected = pr.merged_at ? pr.merge_commit_sha : write.target;
  await requireInterruptedTarget(provider, boss.scope.branch, expected);
  const result = await observeInterruptedBatch({ boss, batch, provider, flow, pr, write }, provider.root);
  await boss.recover(entry.attempt, () => result ?? 'unknown');
}

function requireStoppedBatchWorkspace(batch, flow) {
  requireThat(batch?.sealedAt && flow?.workspace, 'The stopped Boss batch has no sealed batch checkout.');
  requireThat(
    ownsBatchWorkspace(batch, flow.bossBatch, flow.workspace.branch),
    'The stopped Boss batch or its source branch changed.'
  );
}

async function requireInterruptedTarget(provider, branch, expected) {
  const tip = await bossBranchRevision(provider, branch);
  requireThat(
    tip && tip === expected,
    'The managed target changed after the interrupted Merge. Reconcile it before continuing.'
  );
}

async function interruptedBatchPR(provider, workspace, flow, batch, write) {
  const number = [write?.pr, batch.delivery?.pr, flowPullRequestNumber(flow, workspace)].find(Number.isSafeInteger);
  const pr = await mergePRLookup(provider, workspace, flow)(number);
  validateInterruptedPR(flow, number, pr, write);
  return pr;
}

function validateInterruptedPR(flow, number, pr, write) {
  requireThat(pr || number === undefined, 'GitHub did not resolve the interrupted batch PR.');
  if (pr) requireMergeTarget({ flow }, pr);
  if (write) requireThat(pr.head.sha === write.head, 'The interrupted batch PR head changed.');
}

async function observeInterruptedBatch({ boss, batch, provider, flow, pr, write }, root) {
  if (!pr?.merged_at) {
    requireThat(
      [!batch.delivery, !pr || pr.state === 'open'].every(Boolean),
      'The interrupted batch PR outcome is uncertain.'
    );
    return;
  }
  const result = {
    pr: pr.number,
    url: pr.html_url,
    head: pr.head.sha,
    branch: pr.base.ref,
    revision: pr.merge_commit_sha,
    mergedAt: pr.merged_at,
    mergeOrigin: 'observed-merged',
    bossContributions: flow.bossContributions,
  };
  requireThat(result.revision, 'GitHub did not return the batch merge revision.');
  const batchDelivery = await retainInterruptedBatch(boss, batch, provider, { checkout: root }, result, write);
  return { ...result, target: batchDelivery.target, batchDelivery };
}

function retainInterruptedBatch(boss, batch, provider, workspace, result, write) {
  if (write?.tested && !batch.delivery)
    return confirmFinalBatch(
      boss,
      { issue: { id: batch.issue } },
      provider,
      { ...result, target: write.target },
      write.tested
    );
  return retainObservedBatchDelivery(boss, batch, provider, workspace, result);
}

async function confirmRecoveredBatch(boss, ctx, provider, observed, write) {
  if (write.tested) await confirmFinalBatch(boss, ctx, provider, observed, write.tested);
  await recordRejoinedContribution(provider, write.rejoin, observed);
}

function canRecoverAttempt(previous, current) {
  return previous.id !== current && (previous.reconciledAt || !['running', 'queued'].includes(previous.status));
}

async function observeUpdate(provider, { operation, branch, head, pr }) {
  if (['Git push', 'Create Boss batch branch'].includes(operation)) {
    return updateStatus((await bossBranchRevision(provider, branch)) === head);
  }
  const actual = pr ? await provider.inspect(pr) : await provider.findByBranch(branch);
  return updateStatus(confirmedUpdate(operation, actual, branch, head));
}

function updateStatus(confirmed) {
  return confirmed ? 'rejected' : 'unknown';
}

function confirmedUpdate(operation, actual, branch, head) {
  if (actual?.head.sha !== head) return false;
  return matchesUpdate(operation, actual, branch);
}

function matchesUpdate(operation, actual, branch) {
  if (operation === 'Retarget batch contribution PR') return actual.base.ref === branch;
  if (operation === 'Merge Boss batch repair PR') return Boolean(actual.merged_at);
  return actual.head.ref === branch;
}

async function observeBossWrite(ctx, provider, workspace, lookup, write) {
  const pr = await lookup(write.pr);
  requireThat(pr?.number === write.pr, 'Reconcile the exact interrupted PR before continuing.');
  const branch = expectedWriteBranch(ctx, pr, write);
  if (!pr.merged_at) return observeUnmergedBossWrite(ctx, pr, provider, branch, write);
  const scoped = branch === provider.config.target ? provider : batchProvider(provider, branch);
  const ready = await scoped.ready(pr, workspace.branch, write.head);
  return { ...ready.merge, pr: write.pr, head: write.head, target: write.target, slotWait: write.slotWait };
}

async function observeUnmergedBossWrite(ctx, pr, provider, branch, write) {
  requireThat(
    pr.state === 'open' && pr.head.sha === write.head,
    'The interrupted PR changed. Reconcile it before continuing.'
  );
  if (ctx.flow.bossBatch) await requireInterruptedTarget(provider, branch, write.target);
  return 'unknown';
}

function expectedWriteBranch(ctx, pr, write) {
  const branch = write.branch ?? deliveryTarget(ctx.flow).branch;
  requireThat(pr.base.ref === branch, 'The interrupted PR has a different target. Reconcile it before continuing.');
  return branch;
}

async function recordFinalBatch(state, ctx, workspace, provider, result) {
  const saved = (await state.boss.batch(ctx.issue.id)).delivery;
  if (saved) {
    requireThat(
      saved.revision === result.revision,
      'The batch PR landed a different revision than its recorded receipt.'
    );
    result.target = saved.target;
    result.batchDelivery = saved;
    return;
  }
  if (result.alreadyMerged) {
    result.batchDelivery = await retainObservedBatchDelivery(state.boss, state.batchFinal, provider, workspace, result);
    result.target = result.batchDelivery.target;
    return;
  }
  result.batchDelivery = await confirmFinalBatch(
    state.boss,
    ctx,
    provider,
    result,
    verifiedBatchIdentity(workspace, state, result.head, result.target)
  );
}

function verifiedBatchIdentity(workspace, state, head, target) {
  const identity = commitIdentity(workspace, head);
  requireThat(state.batchChecked === head + ':' + target, 'The landed batch has no matching full suite result.');
  const verificationCommit = state.batchSuiteSource;
  return { ...identity, ...(verificationCommit && verificationCommit !== head && { verificationCommit }) };
}

async function confirmFinalBatch(boss, ctx, provider, result, tested) {
  const merge = await confirmTestedMerge(provider, result, tested);
  const { pr, revision, target, branch, mergedAt } = result;
  const delivery = { pr, revision, target, tested, merge, branch, mergedAt };
  await deliverBatch(boss, ctx.issue.id, delivery);
  return delivery;
}

async function confirmTestedMerge(provider, result, tested) {
  const merge = await mergedIdentity(provider, result.revision);
  requireThat(
    merge.parents.length === 2 &&
      merge.tree === tested.tree &&
      merge.parents[0] === result.target &&
      merge.parents[1] === tested.commit,
    'The merge does not match the tested Boss candidate and target.'
  );
  return merge;
}

async function runMerge(service, ctx, workspace, provider, lookup, invoke, options, state) {
  for (;;) {
    ctx.signal.throwIfAborted();
    const outcome = await mergeStepOrRepair(service, ctx, workspace, provider, lookup, invoke, options, state);
    if (outcome) return outcome;
  }
}

async function mergeStepOrRepair(service, ctx, workspace, provider, lookup, invoke, options, state) {
  try {
    return await mergeStep(service, ctx, workspace, provider, lookup, invoke, options, state);
  } catch (error) {
    return handleMergeBlocker(service, ctx, workspace, error, options, state);
  }
}

async function mergeStep(service, ctx, workspace, provider, lookup, invoke, options, state) {
  state.pr = await observeMergePR(ctx, workspace, lookup, state);
  await replayPendingMergeRepair(service, ctx, workspace, options, state);
  state.pr ??= await batchPublicationAction(ctx.flow, state)?.(
    service,
    ctx,
    workspace,
    provider,
    invoke,
    options,
    state
  );
  return reviewOrPublishResult(service, ctx, workspace, provider, invoke, options, state);
}

async function replayPendingMergeRepair(service, ctx, workspace, options, state) {
  if (state.pr?.merged_at) return;
  const repair = state.repairHistory.revisions().at(-1);
  if (!pendingRepairReplay(workspace, repair)) return;
  const { commit: head, tree } = repair.candidate;
  const identity = {
    ...timingOf({ head, tree, target: state.comparisonTarget }),
    repairAttemptId: repair.repairAttemptId,
  };
  await state.timing.measure('repair-verification', identity, async () => {
    if (await replayBeforePush(service.root, ctx, workspace, options, state, repair)) return;
    const plan = candidatePlan(state, workspace, { head, tree });
    await prepareFocusedEvidence(
      service,
      ctx,
      { ...workspace, verificationPlan: plan, verificationTarget: state.comparisonTarget },
      head,
      options,
      state
    );
    await checkMergeCandidate(ctx, workspace, options, state, head, state.comparisonTarget);
  });
}

function pushBlocker(ctx, state, repair) {
  const { pr, comparisonTarget } = state;
  if (!pr) return 'no published PR';
  const blockers = [
    [ctx.block.kind !== 'merge', 'outside Merge'],
    [pr.state !== 'open', 'PR closed'],
    [pr.draft, 'draft PR'],
    [pr.base.ref !== deliveryTarget(ctx.flow).branch, 'PR destination changed'],
    [pr.base.sha !== comparisonTarget, 'PR target changed'],
    [requiresProtectedBatchUpdate(state), 'protected batch update'],
    [process.env.FACTORY_IMPORT_ROOT, 'imported project'],
    [!repair.pushChecks?.length, 'no failed checks retained'],
  ];
  return blockers.find(([blocked]) => blocked)?.[1];
}

function repairPushChecks(root, ctx, workspace, state, repair) {
  if (importedOperations(workspace.checkout))
    return recordFallback(ctx, state, repair, 'replay the reviewed project checks');
  const reason = pushBlocker(ctx, state, repair);
  if (reason) return recordFallback(ctx, state, repair, reason);
  const policy = candidateBrowserTestPolicy(workspace.checkout, repair.candidate.commit);
  const failed = pushTestReplays(root, repair.pushChecks, policy, workspace.checkout);
  return failed.length ? failed : recordFallback(ctx, state, repair, 'no supported failed test selector');
}

function recordFallback(ctx, state, repair, reason) {
  const { commit: head, tree } = repair.candidate;
  state.timing.mark('repair-verification-fallback', {
    ...timingOf({ head, tree, target: state.comparisonTarget }),
    reason,
    repairAttemptId: repair.repairAttemptId,
  });
  ctx.onProgress('Broader verification before push because of ' + reason + '.\n', true);
  return [];
}

async function replayBeforePush(root, ctx, workspace, options, state, repair) {
  const failed = repairPushChecks(root, ctx, workspace, state, repair);
  if (!failed.length) return false;
  const { commit: head, tree } = repair.candidate;
  const directory = join(state.folder, 'browser-' + head);
  mkdirSync(directory, { recursive: true });
  requireCleanCandidate(workspace, head);
  state.githubCoverage = undefined;
  state.coverageKey = undefined;
  reportFailedReplayStart(ctx, failed);
  try {
    const pending = focusedGroups(failed, focusedReplayKey);
    await runFocusedPlans(ctx, workspace, directory, { head, tree }, options, state, repair, {
      failed,
      replays: [],
      pending,
    });
    requireCleanCandidate(workspace, head);
    state.githubRepair = head + ':' + state.comparisonTarget;
    ctx.onProgress('Failed checks passed locally. Publishing for GitHub verification.\n', true);
    return true;
  } finally {
    if (repair.attemptId === ctx.attempt.id) retainRepairReplays(state, repair, []);
  }
}

function reviewOrPublishResult(service, ctx, workspace, provider, invoke, options, state) {
  if (ctx.block.kind === 'publish') return batchPublication(ctx, state.pr);
  return reviewMerge(service, ctx, workspace, provider, state.pr, invoke, options, state, state.originalHead);
}

function batchPublicationAction(flow, state) {
  if (state.batchFinal)
    return independentBatchWorkspace(state.batchFinal, state.workspaceBranch)
      ? publishVerifiedContribution
      : publishVerifiedBatch;
  if ([state.batch, flow.bossContribution].every(Boolean)) return publishVerifiedContribution;
}

function pendingRepairReplay(workspace, repair) {
  return repair && !repair.replays && headOf(workspace) === repair.candidate.commit;
}

function mergeCommand(execute, input) {
  return ['fetch', 'push', 'ls-remote'].includes(input.args[0]) ? executeDeliveryGit(execute, input) : execute(input);
}

async function resumeUncertainMerge(ctx, workspace, provider, lookup, state) {
  if (!resumeDeliveryWrite(ctx, 'GitHub merge')) return null;
  state.timing.mark('confirmation-resume', {
    revision: state.originalHead,
    tree: treeOf(workspace),
    pr: flowPullRequestNumber(ctx.flow, workspace),
    reason: 'retry-uncertain-merge',
  });
  const pr = await observeMergePR(ctx, workspace, lookup, state);
  if (!pr?.merged_at) return null;
  requireMergeTarget(ctx, pr);
  state.pr = pr;
  return observeMergedPR(ctx, state, provider, workspace, pr, state.originalHead);
}

function pauseMergeForConnection(error, pr, ciCheckpoint) {
  return {
    status: 'blocked',
    summary: error.message,
    result: {
      pr: pr?.number,
      deliveryRecovery: error.deliveryRecovery,
      ciCheckpoint,
      liveProofRequirements: error.liveProofRequirements,
    },
    evidence: error.evidence,
  };
}

async function showCheckingPR(state, pr) {
  if (state.shared?.group.pr)
    await state.shared.update({
      pr: { ...state.shared.group.pr, head: pr.head.sha },
      activity: 'Checking PR',
      failingChecks: [],
    });
}

function sharedChecks(group) {
  if (group.members.length < 2) return;
  return group.selected
    .filter((item) => item.issue !== group.leader && group.members.includes(item.issue))
    .map(({ issue, title, candidate }) => ({
      id: issue,
      title,
      requirements: candidate.checks.map((command) => ({ command })),
    }));
}
