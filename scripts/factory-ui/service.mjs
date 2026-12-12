import { sharedChatTools } from './shared-chat-tools.mjs';
import {
  classicOperation,
  startClassicOperation,
  trackClassicTask,
  bindClassicRun,
  recordClassicInput,
  classicFailure,
} from './stores/classic-operation.mjs';
import { createIssueFlows } from './flow-service.mjs';
import { factoryOperation } from './issue-operation.mjs';
import { strategyView, prepareIssueChatCheckout } from './issue-strategy.mjs';
import { readOnlyReviewTurn } from './review-recovery.mjs';
import { selectNextIssue } from './queue-selection.mjs';
import { coordinatorContext } from './coordinator-store.mjs';
import { createCoordinator } from './coordinator.mjs';
import { queueHumanInput, queueHumanInputReader } from './queue-human-input.mjs';
import { deliveryMode, draftHandoff, draftAssembly } from './delivery-mode.mjs';
import { checkHandoff } from './handoff-checks.mjs';
import { createSharedIssueQueue } from './shared-issue-queue.mjs';
import { createCaptures } from './issue-capture.mjs';
import { stageWorkerArtifacts } from './evidence-staging.mjs';
import { pinWorkerTurn } from './worker-turn.mjs';
import { recoverWorkerText, readWorkerResult } from './worker-result-recovery.mjs';
import { eligibleContinuations } from './planning-revalidation.mjs';
import {
  classicWorkerProfile,
  classicWorkerScope,
  classicWorkerText,
  releaseClassicWorker,
  resumeClassicWorker,
} from './classic-worker-connection.mjs';
import { requireConnectionOwner } from './openai-operator.mjs';
import { issueWorkChat, issueWorkerBinding } from './issue-work-chat.mjs';
import { beginCompletionReview } from './completion-review.mjs';
import { requestPublication } from './pr-publication.mjs';
import { bindVerification } from './verification-handoff.mjs';
import { assemblyRecoveryView } from './assembly-recovery.mjs';
import { retryIntegrationRecovery } from './integration-recovery.mjs';
import { failedVerification, verificationView, retryVerification } from './verification-recovery.mjs';
import { IssueDelivery } from '../issue-delivery.mjs';
import { proof } from '../issue-delivery-store.mjs';
import { createIssueChats } from './issue-chat.mjs';
import { conversationPrompt } from './conversation-context.mjs';
import { stageSource } from './stage-source.mjs';
import { startChat } from './chat-start.mjs';
import { decisionBasis } from './recorded-result.mjs';
import { runtimeInfo } from './runtime.mjs';
import { resumeDelivery } from './delivery-integration.mjs';
import { redactValue } from './activity.mjs';
import { cleanupActionRecords, issueCleanupRecord } from './issue-cleanup.mjs';

import { createSiteReviews } from './site-review.mjs';
import { createDiscussions } from './discussion.mjs';
import { issueContext } from '../factory-inputs.mjs';
import { installWorkerHealth } from './worker-health.mjs';
import { runAuthorization, describeAuthorization } from '../factory-authorization.mjs';
import { canResumeLifecycle } from './lifecycle-stop.mjs';
import { loadLifecycles, lifecycleView, approvedLifecyclePlan } from './lifecycle-store.mjs';
import { finishRecordUpdate } from './record-update.mjs';
import { mkdirSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { factory } from '../factory-ledger.mjs';
import { actionFingerprint, currentAction, describeLaunch, readQueue } from './data.mjs';
import { humanGuard } from './guard.mjs';
import { CodexConnection } from './codex.mjs';
import { RunStore } from './runs.mjs';
import { checkCandidate } from './checks.mjs';
import {
  workerPrompt,
  workerPermissionGuidance,
  workerResultSchema,
  evaluationPrompt,
  evaluationSchema,
} from './prompts.mjs';
import { git, requireThat, writeJson, digest } from './common.mjs';

import { readinessView, checkReadiness, explainBlock } from './readiness.mjs';
import { issueLifecycleView } from './lifecycle-view.mjs';
import { latestResult, reviewInput, savedReviewInput, reviewSaveCurrent } from './review-followup.mjs';
import { validateRoutes } from './lifecycle.mjs';
import { readPlan } from './plan-document.mjs';
import { readSavedReport } from './report-document.mjs';
import { readShownFile } from './shown-file.mjs';
import { findConnection, connectWorker } from './worker-connection.mjs';
import { decideIssue } from './issue-decision.mjs';
import { resolveNextAction } from './next-action.mjs';
import { prepareProgress, triggerProgress } from './progress.mjs';
import { checklistView, readChecklistEvidence } from './plan-checks.mjs';
import { checkImplementation } from './plan-review.mjs';
import { decidePlanCheck } from './plan-approval.mjs';
import { skipPlanChecks } from './plan-skips.mjs';
import { approveReviewFile } from './review-file-access.mjs';
import { readIssueModelSettings, readModelSettings } from './model-settings.mjs';

const codeAction = (action) => ['implement', 'integrate'].includes(action.kind);
const operation = (action) =>
  codeAction(action)
    ? 'implement'
    : action.kind === 'prototype'
      ? 'prototype'
      : action.kind === 'verify'
        ? 'verify'
        : 'investigate';

async function recoverWorkerTurn(service, run, error) {
  if (run.skipRequested) throw error;
  return recoverWorkerText(service, run, error);
}

function selectedClosedIssues(root, queue, id) {
  if (!id || !/^[\w-]+$/.test(id)) return [];
  if (queue.issues.some((issue) => issue.id === id)) return [];
  return readQueue(root, { location: 'closed', issueId: id }).issues;
}

function projectCodexConnection(service) {
  return new CodexConnection({
    root: service.root,
    onEvent: (message) => service.store.event(message),
    mcpTools: () => sharedChatTools(service),
  });
}

export class FactoryUI {
  constructor(project, options = {}) {
    this.reviewMode = options.preview ? 'preview' : 'live';
    this.authoritativeUrl = options.authoritativeUrl || null;
    this.projectHomeOptions = options.projectHome;
    this.projectDiscussOptions = options.projectDiscuss;
    this.root = git(project, 'rev-parse', '--show-toplevel');
    this.runtimeIdentity = runtimeInfo(this);
    this.store = new RunStore(this.root, (subject, kind) => runAuthorization(this, subject, kind));
    this.intents = new Map();
    this.deliveries = new IssueDelivery(this.root, {
      check: (...args) => this.check(...args),
      guard: (...args) => this.guard(...args),
    });
    this.captures = createCaptures(this, options.capture);
    this.discussions = createDiscussions(this);
    this.issueChats = createIssueChats(this);
    this.siteReviews = createSiteReviews(this);
    this.lifecycleRuns = loadLifecycles(this.root);
    this.lifecycleTasks = new Map();
    this.issueCleanupTasks = new Map();
    cleanupActionRecords(this.root, true);
    this.workerTools = () => sharedChatTools(this);
    this.workerConnections = new Map();
    this.codex = projectCodexConnection(this);
    this.coordinator = createCoordinator(this, options.coordinatorConnection);
    this.check = (root, base, folder, options = {}) => {
      const run = this.store.runs.find((r) => join(this.store.directory, r.id) === folder);
      const event = (method, params) => this.store.event({ method, params: { threadId: run?.threadId, ...params } });
      const item = { id: 'verification-' + run?.id, type: 'commandExecution', command: 'Verification' };
      if (run?.threadId) event('item/started', { item });
      return checkCandidate(root, base, folder, {
        ...options,
        onProgress: (delta) => {
          options.onProgress?.(delta);
          if (run?.threadId) event('item/commandExecution/outputDelta', { itemId: item.id, delta });
        },
      }).then(
        (result) => {
          if (run?.threadId) event('item/completed', { item: { ...item, status: 'completed', exitCode: 0 } });
          return result;
        },
        (error) => {
          if (run?.threadId) event('item/completed', { item: { ...item, status: 'failed', exitCode: 1 } });
          throw error;
        }
      );
    };
    this.guard = humanGuard;
    try {
      this.sharedIssues = createSharedIssueQueue(this, options.sharedIssues);
    } catch (error) {
      if (error.code !== 'SHARED_QUEUE_GIT_SETUP') throw error;
      this.sharedIssues = null;
      this.sharedQueueStartupWarning = error.message;
    }
    installWorkerHealth(this);
  }
  get api() {
    this.factoryApi ||= factory(this.root);
    return this.factoryApi;
  }
  snapshot(owner = null, { includeCoordinatorDiscussion = true, selectedIssue = null, includeClosed = false } = {}) {
    if (!this.serverLock) this.store.reload();
    let sharedQueueWarning = this.sharedQueueStartupWarning;
    if (this.sharedIssues) {
      try {
        this.ownServer();
        sharedQueueWarning = this.sharedIssues.refreshInBackground();
      } catch (error) {
        sharedQueueWarning = error.message;
      }
    }
    const queue = readQueue(this.root);
    const closed = includeClosed
      ? readQueue(this.root, { location: 'closed' }).issues
      : selectedClosedIssues(this.root, queue, selectedIssue);
    const existing = new Set(queue.issues.map((issue) => issue.id));
    queue.issues.push(...closed.filter((issue) => !existing.has(issue.id)));
    const runs = this.store.list(this.permissionRequests());
    const issues = selectedIssue ? queue.issues.filter((issue) => issue.id === selectedIssue) : queue.issues;
    const humanInputs = queueHumanInputReader({ ...queue, issues });
    return {
      ...queue,
      sharedQueueEnabled: Boolean(this.sharedIssues),
      sharedQueueWarning,
      modelSettings: readModelSettings(this.root, { initialize: false }),
      coordinator: includeCoordinatorDiscussion
        ? this.coordinator.view()
        : redactValue(this.coordinator.reviewActivity()),
      reviewBasis: digest(JSON.stringify(queue)),
      issues: issues.map((issue) => this.issueView(queue, issue, runs, owner, humanInputs)),
      runs: runs.map((run) => ({
        ...run,
        output: redactValue(run.output || []),
        displaySummary: redactValue(explainBlock(run.summary)),
      })),
      actions: queue.actions.map((a) => ({
        ...a,
        launchBlocked: describeLaunch(queue, a),
        integrationBlocked: existsSync(join(this.root, '.issues/factory-integration.lock'))
          ? 'An integration is already in progress or needs review. Open its issue to continue it.'
          : null,
      })),
    };
  }
  issueView(queue, issue, runs, owner, humanInputs = (entry) => queueHumanInput(queue, entry)) {
    const readiness = readinessView(queue, issue, runs);
    const { choice: progress } = resolveNextAction(queue, issue, runs);
    const lifecycle = visibleLifecycle(this.lifecycleStatus(queue, issue, runs), progress);
    const { stageStates, queueLifecycle } = issueLifecycleView(queue, { ...issue, lifecycle }, runs, readiness);
    const issueDelivery = this.deliveries.inspect(issue.id);
    const humanInputView = humanInputs({ ...issue, issueDelivery });
    return {
      ...issue,
      strategy: strategyView(this, issue),
      sharedQueue: this.sharedIssues?.view(issue.id),
      humanInputView,
      readiness,
      verificationRecovery: verificationView(this, queue, issue),
      assemblyRecovery: assemblyRecoveryView(this, issue, lifecycle),
      issueDelivery,
      decisionBasis: decisionBasis(queue, issue),
      progressBasis: reviewInput(queue, issue),
      lifecycle,
      latestResult: latestResult(queue, issue, runs, progress),
      stageStates,
      queueLifecycle,
      progress,
      implementation: checklistView(queue, issue, runs),
      siteReview: this.siteReviews.view(queue, issue, owner),
      modelSelection: readIssueModelSettings(this.root, issue.id),
      cleanup: issueCleanupRecord(this.root, issue.id),
    };
  }
  lifecycleStatus(queue, issue, runs) {
    const record = lifecycleView(this, issue);
    if (!record) return null;
    return { ...record, canResume: canResumeLifecycle(this, record, queue, issue, runs) };
  }
  readSavedReport(id) {
    return readSavedReport(this.root, id);
  }
  readPlan(path) {
    return readPlan(this.root, path);
  }
  readShownFile(path, options) {
    return readShownFile(this.root, path, options);
  }
  readChecklistEvidence(id, path) {
    return readChecklistEvidence(readQueue(this.root), id, path);
  }
  checkImplementation(id, state, path, basis) {
    return checkImplementation(this, id, state, path, basis);
  }
  decidePlanCheck(id, state, checkId, status, basis, result) {
    return decidePlanCheck(this, id, state, checkId, status, basis, result);
  }
  skipPlanChecks(input) {
    return skipPlanChecks(this, input);
  }
  approveReviewFile(input) {
    return approveReviewFile(this, input);
  }
  findConnection(id, state, basis) {
    return findConnection(this, id, state, basis);
  }
  connectWorker(id, state, basis, link) {
    return connectWorker(this, id, state, basis, link);
  }
  decideIssue(id, state, kind, basis, reason, resolution, cleanup, artifact, options) {
    return decideIssue(this, id, state, kind, basis, reason, resolution, cleanup, artifact, options);
  }
  checkReadiness(id, state) {
    return checkReadiness(this, id, state);
  }
  retryIntegrationRecovery(input) {
    return retryIntegrationRecovery(this, input);
  }
  ensureIssueFlows() {
    this.flows ||= createIssueFlows(this);
    return this.flows;
  }
  prepareCompletion(issueId) {
    return beginCompletionReview(this, issueId);
  }
  requestPublication(issueId) {
    return requestPublication(this, issueId);
  }
  bindVerification(actionId, candidate) {
    return bindVerification(this, actionId, candidate);
  }
  progressPreflight(id, state) {
    return prepareProgress(this, id, state);
  }
  progressStart(token, humanApproved = false) {
    return triggerProgress(this, token, humanApproved);
  }
  preflight(id, kind) {
    requireThat(['launch', 'integrate'].includes(kind), 'Unknown operation.');
    const { queue, action } = currentAction(this.root, id);
    this.validateOperation(queue, action, kind);
    const handoff = kind === 'integrate' && draftAssembly(queue, action);
    const guards = handoff
      ? []
      : this.guard(this.root, action, kind === 'launch' ? operation(action) : 'merge', queue.head);
    const token = randomUUID();
    this.intents.set(token, { id, kind, fingerprint: actionFingerprint(queue, action), expires: Date.now() + 600000 });
    return {
      token,
      kind,
      action,
      head: queue.head,
      guards,
      diff: kind === 'integrate' ? git(this.root, 'diff', action.basis.head, action.worker_revision) : null,
      requiresApproval: !handoff && kind === 'integrate' && action.merge === 'human-first',
    };
  }
  validateOperation(queue, action, kind) {
    requireThat(
      !action.issues.some((id) => this.lifecycleRuns[id]?.work),
      'This issue uses strategy execution. Its old role assignments are history; use the strategy controls.'
    );
    if (kind === 'launch') requireThat(!describeLaunch(queue, action), describeLaunch(queue, action));
    else {
      requireThat(
        action.status === 'completed' && codeAction(action),
        'Only completed code actions can be integrated.'
      );
      requireThat(
        action.merge !== 'none' && /^[0-9a-f]{40}$/.test(action.worker_revision),
        'This action has no integration candidate.'
      );
      requireThat(queue.sourceClean, 'The target checkout is dirty. Preserve its changes before integration.');
      requireThat(
        !existsSync(join(this.root, '.issues/factory-progress.lock')),
        'A coordinator review is recording results. Finish it before integration.'
      );
      requireThat(
        !existsSync(join(this.root, '.issues/factory-integration.lock')),
        'Another integration needs reconciliation.'
      );
    }
  }
  consume(token, humanApproved) {
    const intent = this.intents.get(token);
    requireThat(intent && intent.expires > Date.now(), 'This confirmation expired. Review the current action again.');
    this.intents.delete(token);
    const { queue, action } = currentAction(this.root, intent.id);
    requireThat(
      actionFingerprint(queue, action) === intent.fingerprint,
      'The project, report or action changed. Review it again.'
    );
    this.validateOperation(queue, action, intent.kind);
    const handoff = intent.kind === 'integrate' && draftAssembly(queue, action);
    if (!handoff) this.guard(this.root, action, intent.kind === 'launch' ? operation(action) : 'merge', queue.head);
    if (!handoff && needsApproval(action, intent.kind))
      requireThat(humanApproved === true, 'Explicit approval of these exact changes is required.');
    return { queue, action, kind: intent.kind, humanApproved };
  }
  start(token, humanApproved = false) {
    this.ownServer();
    const selection = this.consume(token, humanApproved);
    return selection.kind === 'launch' ? this.launch(selection) : this.integrate(selection);
  }
  launch(selection) {
    requireThat(
      !selection.queue.issues.some(
        (issue) => issue.github_issue?.workflow && selection.action.issues.includes(issue.id)
      ),
      'Use Start in the linked GitHub issue’s Flow to acquire and verify its run claim.'
    );
    return classicOperation(this, {
      issueIds: selection.action.issues,
      label: 'Classic worker',
      shareSourceCheckpoint: true,
      run: (service) => this.launchOwned.call(service, selection),
    });
  }
  launchOwned({ queue, action }) {
    const run = reserveClassicWorker(this, action);
    bindClassicRun(this, run);
    if (this.classicOperation) this.store.update(run, { issueId: action.issues[0], issueIds: action.issues });
    const issue = queue.issues.find((i) => i.id === action.issues[0]);
    this.store.update(run, {
      deliveryMode: action.issues.length === 1 ? deliveryMode(queue, issue, this.store.runs) : 'verified-delivery',
    });
    this.api.attach(action.id, { clientThreadId: `factory-ui:${run.id}` });
    this.perform(run, (service) => classicWorkerScope(service, run).prepareWorker(run, action, queue));
    return { runId: run.id };
  }
  async prepareWorker(run, action, queue) {
    const checkout = join(this.store.directory, 'workers', action.id);
    mkdirSync(join(this.store.directory, 'workers'), { recursive: true });
    requireThat(!existsSync(checkout), 'Worker checkout already exists. Reconcile it instead of recreating it.');
    this.store.update(run, {
      checkout,
      sourceBranch: git(this.root, 'rev-parse', '--symbolic-full-name', 'HEAD'),
    });
    git(
      this.root,
      'worktree',
      'add',
      '-b',
      `codex/factory-${action.id}`,
      checkout,
      action.start?.revision || action.basis.head
    );
    const threadId =
      action.issues.length === 1
        ? await issueWorkChat(this, run, action.issues[0], checkout)
        : await startChat(this, run, checkout);
    this.store.update(run, { threadId });
    this.api.attach(action.id, { threadId, hostId: workerHost(run) });
    await this.runTurn(
      run,
      workerPrompt(
        action,
        queue.issues.filter((r) => action.issues.includes(r.id)),
        run.authorization,
        run.deliveryMode
      )
    );
  }
  integrate(selection) {
    return classicOperation(this, {
      issueIds: selection.action.issues,
      label: 'Classic integration',
      run: (service) => this.integrateOwned.call(service, selection),
    });
  }
  integrateOwned({ queue, action, humanApproved }) {
    const previous = this.store.runs.findLast(
      (r) =>
        r.kind === 'assembly' &&
        r.actionId === action.id &&
        r.candidate === action.worker_revision &&
        r.base === queue.head &&
        r.status === 'blocked'
    );
    const run = previous || this.store.add(action, 'assembly', queue.head);
    bindClassicRun(this, run);
    this.store.connected.add(run.id);
    this.store.update(run, {
      status: 'checking',
      summary: 'Checking the existing issue contribution. No implementation is restarting.',
    });
    const reviewPath = join(this.store.directory, run.id + '-assembly-review.json');
    if (!existsSync(reviewPath))
      writeJson(reviewPath, {
        action,
        target: queue.head,
        humanApproved,
        evidence: action.evidence,
        retainedArtifacts:
          this.store.runs.findLast((r) => r.actionId === action.id && r.status === 'completed' && r.retainedArtifacts)
            ?.retainedArtifacts || null,
      });
    this.perform(run, (service) =>
      factoryOperation(
        service,
        action.issues[0],
        { kind: 'assembly', id: 'assembly:' + run.id, runId: run.id, cancellable: false },
        () => this.assembleContribution.call(service, run, action, reviewPath)
      )
    );
    return { runId: run.id };
  }
  async assembleContribution(run, action, reviewPath) {
    const existing = this.deliveries.inspect(action.issues[0]);
    const result = await this.deliveries.operate('assemble', {
      issueId: action.issues[0],
      actionId: action.id,
      expectedCandidate: existing?.candidate || action.basis.head,
      review: proof(reviewPath),
    });
    this.store.update(run, {
      status: 'completed',
      summary: 'Contribution assembled on the issue branch. Issue completion and PR delivery remain separate.',
      result,
    });
  }
  async runTurn(run, prompt) {
    recordClassicInput(this, run, prompt);
    const completed = run.issueId
      ? await factoryOperation(
          this,
          run.issueId,
          { kind: 'work', id: 'work:' + run.id, runId: run.id, cancellable: true },
          () => this.runWorkerTurn(run, prompt)
        )
      : await this.runWorkerTurn(run, prompt);
    if (!completed) return;
    const finish = () => this.finishWorker(run, completed.action, completed.result);
    if (!run.issueId) return finish();
    return factoryOperation(
      this,
      run.issueId,
      { kind: 'verification', id: 'verification:' + run.id, runId: run.id, cancellable: false },
      finish
    );
  }
  async runWorkerTurn(run, prompt) {
    this.store.update(run, { status: 'running', summary: 'Codex is working. Permission requests will appear here.' });
    const result = await this.completedWorkerResult(run, prompt);
    const { action } = currentAction(this.root, run.actionId);
    const delivered = normalizeWorkerOutcome(run, action, result);
    if (delivered.outcome !== 'completed') return this.unfinished(run, delivered);
    this.store.update(run, {
      status: 'checking',
      summary: 'Checking the returned result independently.',
      result: delivered,
    });
    requireThat(run.kind !== 'integration', 'Reconcile historical integration without another model-executed merge.');
    return { action, result: delivered };
  }
  async completedWorkerResult(run, prompt) {
    const response = await this.workerResponse(run, prompt);
    try {
      await pinWorkerTurn(this, run, response.text);
      return await readWorkerResult(this, run, response.text, response.cli);
    } finally {
      if (response.cli !== this.codex) response.cli.close();
    }
  }
  async workerResponse(run, prompt) {
    try {
      const text = await classicWorkerText(this, run, conversationPrompt(this, run, prompt), workerResultSchema);
      return { text, cli: this.codex };
    } catch (error) {
      const recovered = await recoverWorkerTurn(this, run, error);
      return { text: recovered.text, cli: recovered.cli || this.codex };
    }
  }
  unfinished(run, result) {
    this.store.update(run, { status: result.outcome, summary: result.summary, result });
    if (run.kind === 'worker')
      this.api.record(run.actionId, {
        status: result.outcome,
        evidence: JSON.stringify(result),
        authorization: run.authorization,
      });
  }
  retryVerification(input) {
    return retryVerification(this, input);
  }
  async finishWorker(run, action, result, checkOptions = {}) {
    const update = { status: 'completed', evidence: JSON.stringify(result), authorization: run.authorization };
    if (codeAction(action)) {
      const folder = join(this.store.directory, run.id);
      let checked;
      try {
        checked =
          run.deliveryMode === draftHandoff
            ? await checkHandoff(this.check, run.checkout, run.base, folder)
            : await this.check(run.checkout, run.base, folder, checkOptions);
      } catch (error) {
        await failedVerification(this, run, action, result, error);
        throw error;
      }
      git(run.checkout, 'merge-base', '--is-ancestor', run.base, checked.head);
      if (run.deliveryMode === draftHandoff)
        result = {
          ...result,
          handoffChecks: checked,
          remaining: [...(result.remaining || []), ...(checked.failure ? [checked.failure] : [])],
        };
      result = { ...result, retainedArtifacts: stageWorkerArtifacts(this.root, action, checked, result.artifacts) };
      update.evidence = JSON.stringify(result);
      update.worker_revision = checked.head;
      update.evidence += ` Independent checks: ${JSON.stringify(checked)}`;
    }
    this.api.record(action.id, update);
    this.store.update(run, { status: 'completed', summary: result.summary, result });
  }
  perform(run, task) {
    let executed = false;
    const execute = (service) => {
      executed = true;
      return task(service);
    };
    bindClassicRun(this, run);
    const pending = Promise.resolve()
      .then(async () => {
        if (this.projectStores && !this.classicOperation && run.issueId) {
          this.ensureIssueFlows();
          const owned = await startClassicOperation(this, {
            issueIds: [run.issueId],
            label: 'Classic ' + run.kind,
            runRecord: run,
            shareSourceCheckpoint: ['worker', 'issue-work'].includes(run.kind),
            run: (service) => {
              bindClassicRun(service, run);
              return execute(service);
            },
          });
          return owned.task;
        }
        return execute(this);
      })
      .catch((error) => {
        if (!executed && this.projectStores) releaseUnstartedReviewLock(this.root, run);
        if (this.projectStores) classicFailure(run, error);
        this.store.update(run, {
          status: error.uncertain ? 'uncertain' : 'blocked',
          summary: error.message,
          recovery: error.recovery || null,
          ...fileFailure(error),
        });
        if (run.kind === 'worker') {
          const { action } = currentAction(this.root, run.actionId);
          if (['running', 'setup', 'reserved'].includes(action.status)) {
            try {
              this.api.record(action.id, {
                status: 'blocked',
                evidence: `UI worker blocked: ${error.message}. Run ${run.id}; reconcile retained checkout and conversation.`,
              });
            } catch (recordError) {
              this.store.update(run, {
                summary: `${error.message} Registry reconciliation also failed: ${recordError.message}`,
              });
            }
          }
        }
      })
      .finally(() => {
        releaseClassicWorker(this, run.id);
        this.store.connected.delete(run.id);
      });
    return trackClassicTask(this, pending);
  }
  ownServer() {
    const lock = join(this.root, '.issues/factory-ui-server.lock');
    if (existsSync(lock)) {
      requireThat(
        JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).pid === process.pid,
        'Another UI server or an uncertain previous run owns this project. Reconcile it before making changes.'
      );
      return;
    }
    mkdirSync(lock);
    writeJson(join(lock, 'owner.json'), { pid: process.pid });
    this.serverLock = lock;
    this.store.reload();
  }
  async resume(id, text, authorization = { kind: 'direct-user', operation: 'resume' }) {
    this.ownServer();
    const run = this.store.runs.find((r) => r.id === id);
    this.validateResume(run, id, text);
    retainWorkerProfile(this, run, classicWorkerProfile(this, run));
    const { action, queue } = currentAction(this.root, run.actionId);
    requireThat(
      run.kind !== 'integration' || action.status === 'integrated',
      'Historical direct integration cannot resume new merges. Reconcile it before issue PR delivery.'
    );
    if (completedIntegration(run, action)) return resumeDelivery(this, run, action);
    this.guard(this.root, action, run.kind === 'worker' ? operation(action) : 'merge', queue.head);
    if (run.kind === 'integration') this.requireLock(run);
    await resumeClassicWorker(classicWorkerScope(this, run), run);
    this.store.update(run, { authorization });
    this.recordResumed(run, action);
    this.store.connected.add(id);
    this.perform(run, (service) =>
      classicWorkerScope(service, run).runTurn(
        run,
        `Continue only the original saved assignment. No new scope, other launches, pushes, closure or acceptance. Recorded base remains ${run.base}. ${describeAuthorization(run.authorization)} ${workerPermissionGuidance} Follow-up: ${text}`
      )
    );
    return { runId: id };
  }
  validateResume(run, id, text) {
    requireThat(run, 'This run does not exist.');
    requireThat(
      ['worker', 'integration'].includes(run.kind),
      'Review this coordinator result in its chat; do not resume it as a worker.'
    );
    requireThat(run.threadId, 'No conversation is known. Reconcile uncertain setup first.');
    requireThat(!this.store.connected.has(id), 'This run is still active.');
    requireThat(['blocked', 'running', 'checking'].includes(run.status), 'This run is finished.');
    requireThat(typeof text === 'string' && text.trim(), 'Describe how to continue this same assignment.');
  }
  recordResumed(run, action) {
    if (run.kind === 'worker' && action.status === 'blocked')
      this.api.record(action.id, {
        status: 'running',
        authorization: run.authorization,
        evidence: `Resumed UI run ${run.id} within its original scope. ${describeAuthorization(run.authorization)}`,
      });
  }
  requireLock(run) {
    const owner = JSON.parse(readFileSync(join(this.root, '.issues/factory-integration.lock/owner.json'), 'utf8'));
    requireThat(owner.runId === run.id, 'This integration lock belongs to another operation.');
    if (owner.pid !== process.pid) {
      let alive = true;
      try {
        process.kill(owner.pid, 0);
      } catch {
        alive = false;
      }
      requireThat(!alive, 'The previous UI process is still running. Continue there.');
      writeJson(join(this.root, '.issues/factory-integration.lock/owner.json'), { ...owner, pid: process.pid });
    }
  }
  async reviewIssue(run, prompt, schema) {
    return factoryOperation(
      this,
      run.issueId,
      { kind: 'review', id: 'review:' + run.id, runId: run.id, cancellable: true },
      async () => {
        const threadId = await issueWorkChat(this, run, run.issueId, this.root, 'read-only');
        return readOnlyReviewTurn(this, run, threadId, prompt, schema);
      }
    );
  }
  evaluate(basis, issueId = null, afterReview = null) {
    this.ownServer();
    const queue = readQueue(this.root);
    requireThat(digest(JSON.stringify(queue)) === basis, 'The queue changed. Refresh before reviewing it.');
    const selected = issueId ? queue.issues.find((issue) => issue.id === issueId) : null;
    requireThat(!issueId || selected, 'This selected issue no longer exists.');
    const run = this.store.add({ id: 'queue-review' }, 'evaluation', queue.head);
    this.store.update(run, evaluationMetadata(queue, selected, basis));
    this.perform(run, async (service) => {
      if (!issueId) {
        const result = await selectNextIssue(service, run, queue);
        service.store.update(run, { status: 'completed', summary: result.summary, result });
        return;
      }
      const result = JSON.parse(
        await service.reviewIssue(
          run,
          conversationPrompt(
            service,
            run,
            evaluationPrompt({
              sources: coordinatorContext(service, issueId),
              lifecycle: queue.lifecycle.map(({ state, name, role }) => ({ state, name, role })),
              approved_lifecycle_plan: approvedLifecyclePlan(service, issueId)
                ? {
                    source: join(service.root, '.issues/factory-ui/lifecycle.json'),
                    issue_id: issueId,
                  }
                : null,
              lifecycle_followup: lifecycleFollowup(service, issueId)?.summary || null,
              focus_issue_ids: issueId ? [issueId] : null,
              eligible_worker_continuations: issueId ? eligibleContinuations(service, queue, issueId) : [],
              continuation_rule:
                'Use only an action_id from eligible_worker_continuations. If empty, no worker exists to continue: propose a new bounded assignment when authorized, never a lifecycle or stage-skip run ID.',
            }),
            true
          ),
          continuationOutputSchema(service, queue, issueId)
        )
      );
      requireThat(
        Array.isArray(result.recommendations) && typeof result.summary === 'string',
        'Invalid queue review result.'
      );
      service.store.update(run, { status: 'completed', summary: result.summary, result });
      if (afterReview) await afterReview(result, queue, selected, run);
    });
    return { runId: run.id };
  }
  recordUpdate(id, state, basis, update) {
    return finishRecordUpdate(this, id, state, basis, update);
  }
  saveReview(runId, basis) {
    this.ownServer();
    const run = this.store.runs.find((r) => r.id === runId);
    requireThat(reviewReady(run), 'This review is not ready or has already been saved.');
    const queue = readQueue(this.root);
    requireThat(reviewSaveCurrent(queue, run, basis), 'The review is stale. Review the current queue again.');
    const routes = routesForReview(queue, run);
    requireThat(hasSuggestions(run.result, routes), 'There is no suggested work or route to save.');
    if (run.issueId)
      requireThat(
        run.result.recommendations.every((action) => action.issues.every((id) => id === run.issueId)),
        'The review proposed work outside the selected issue. Review its scope before saving.'
      );
    const skipsCurrent = defersForStageSkip(queue, run, routes);
    requireThat(
      run.result.recommendations.every(
        (a) => !['implement', 'integrate'].includes(a.kind) || ['automatic', 'human-first'].includes(a.merge)
      ),
      'Code actions need an automatic or human-first integration policy. No route or stage change was saved.'
    );
    const actions = saveAssignments(this.api, skipsCurrent ? [] : run.result.recommendations);
    this.store.update(run, {
      savedActions: actions.map((a) => a.id),
      savedRoutes: routes,
      deferredRecommendations: skipsCurrent ? run.result.recommendations : null,
      savedReviewInput: savedReviewInput(queue, run, actions),
    });
    return { savedActions: actions.map((a) => a.id) };
  }
  prepareIssueChatCheckout(issueId) {
    return prepareIssueChatCheckout(this, issueId);
  }
  closeWorkerConnections() {
    for (const id of this.workerConnections.keys()) releaseClassicWorker(this, id);
  }
  permissionConnections() {
    return [
      ...new Set([this.codex, ...this.workerConnections.values(), ...(this.issueChats.connections?.values() || [])]),
    ];
  }
  permissionRequests() {
    const requests = new Map();
    for (const connection of this.permissionConnections()) addPermissionRequests(requests, connection);
    return requests;
  }
  answer(runId, id, response) {
    const run = this.store.runs.find((r) => r.id === runId);
    requireThat(run && this.store.connected.has(runId), 'That worker is not connected here.');
    requireConnectionOwner(run.executionConnection);
    const connection = this.permissionConnections().find(
      (owner) => owner.requests?.get(String(id))?.params.threadId === run.threadId
    );
    requireThat(connection, 'This permission request is no longer pending.');
    connection.answer(id, run.threadId, response);
    return { answered: true };
  }
  close() {
    this.fixer?.close();
    this.projectApp?.close();
    this.projectDiscuss?.close();
    this.projectHome?.close();
    this.sharedIssues?.close();
    this.flows?.close();
    this.store.flush();
    this.discussions.close();
    this.issueChats.close();
    this.coordinator.close();
    this.closeWorkerConnections();
    this.codex.close();
    if (this.serverLock && existsSync(this.serverLock)) {
      const owner = JSON.parse(readFileSync(join(this.serverLock, 'owner.json'), 'utf8'));
      if (owner.pid === process.pid) rmSync(this.serverLock, { recursive: true });
    }
  }
}

function retainWorkerProfile(service, run, profile) {
  if (profile && !run.executionConnection) service.store.update(run, { executionConnection: profile });
}
function reserveClassicWorker(service, action) {
  const binding = action.issues.length === 1 ? issueWorkerBinding(service, action.issues[0]).binding : undefined;
  const profile = classicWorkerProfile(service, binding);
  service.api.reserve(action.id, runAuthorization(service, action, 'worker'));
  const run = service.store.add(action, 'worker', action.start?.revision || action.basis.head);
  retainWorkerProfile(service, run, profile);
  return run;
}

function workerHost(run) {
  return run.executionConnection?.runnerId ?? 'codex-cli';
}

function needsApproval(action, kind) {
  return kind === 'integrate' && action.merge === 'human-first';
}

function reviewReady(run) {
  if (!run) return false;
  return run.kind === 'evaluation' && run.status === 'completed' && !run.savedActions;
}

function routesForReview(queue, run) {
  return validateRoutes(
    { ...queue, actions: [...queue.actions, ...run.result.recommendations] },
    run.result.routes || [],
    run.issueId
  ).map((route) => ({
    ...route,
    steps: route.steps.map((step) => ({
      ...step,
      source: stageSource(
        queue.issues.find((issue) => issue.id === route.issueId),
        run
      ),
    })),
  }));
}
function saveAssignments(api, proposals) {
  return proposals.length ? api.recommend(proposals) : [];
}
function hasSuggestions(result, routes) {
  return result.recommendations.length > 0 || routes.length > 0;
}

function evaluationMetadata(queue, selected, basis) {
  const selection = selected
    ? { issueId: selected.id, issueState: selected.state, reviewInput: reviewInput(queue, selected) }
    : { issueId: null };
  return { ...selection, reviewBasis: basis, checkout: queue.root };
}

function fileFailure(error) {
  if (!error.fileProblems) return {};
  return { fileProblems: error.fileProblems, reviewedEvidence: error.reviewedEvidence || [] };
}

function lifecycleFollowup(service, issueId) {
  return service.lifecycleRuns[issueId]?.lastFailure || null;
}

function defersForStageSkip(queue, run, routes) {
  return (
    Boolean(run.issueId) &&
    routes.some((route) =>
      queue.issues.some(
        (issue) =>
          issue.id === route.issueId &&
          route.steps.some((step) => step.state === issue.state && step.decision === 'skip')
      )
    )
  );
}

function completedIntegration(run, action) {
  return run.kind === 'integration' && action.status === 'integrated';
}

function visibleLifecycle(record, progress) {
  if (!record) return record;
  if (record.status !== 'blocked') return record;
  return visibleStoppedReason(record, progress);
}
export function visibleStoppedReason(record, progress) {
  if (progress.blocker) return { ...record, summary: progress.summary };
  if (record.canResume)
    return {
      ...record,
      summary: record.summary || 'No action is currently running.',
      resumeSummary: `Next: ${progress.title || 'Review the saved work'}. ${progress.summary || ''}`,
    };
  return record;
}

function continuationOutputSchema(service, queue, issueId) {
  const ids = issueId ? eligibleContinuations(service, queue, issueId).map((a) => a.action_id) : [];
  const continuation = ids.length
    ? {
        ...evaluationSchema.properties.continuation,
        properties: {
          ...evaluationSchema.properties.continuation.properties,
          action_id: { type: 'string', enum: ids },
        },
      }
    : { type: 'null' };
  return { ...evaluationSchema, properties: { ...evaluationSchema.properties, continuation } };
}

function addPermissionRequests(requests, connection) {
  for (const [id, request] of connection.requests || []) requests.set(permissionKey(id, request), request);
}
function normalizeWorkerOutcome(run, action, result) {
  if (implementedWorker(run, action, result)) return completedOutcome({ ...result, reported_outcome: result.outcome });
  if (run.deliveryMode === draftHandoff && codeAction(action)) return completedOutcome(result);
  return result;
}
function implementedWorker(run, action, result) {
  return workerImplementation(run, action) && result.implementation_complete && result.outcome !== 'completed';
}
function completedOutcome(result) {
  return { ...result, reported_outcome: result.reported_outcome || result.outcome, outcome: 'completed' };
}

function permissionKey(id, request) {
  return (request.params?.threadId || '') + ':' + id;
}
function workerImplementation(run, action) {
  return run.kind === 'worker' && action.kind === 'implement';
}

function releaseUnstartedReviewLock(root, run) {
  const lock = join(root, '.issues/factory-progress.lock');
  const owner = join(lock, 'owner.json');
  if (existsSync(owner) && JSON.parse(readFileSync(owner, 'utf8')).runId === run.id) rmSync(lock, { recursive: true });
}
