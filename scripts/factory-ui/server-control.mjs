import { blockDefinitionId } from './flow-block-data.mjs';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readJson, requireThat, writeJson } from './common.mjs';
import { readQueue } from './data.mjs';
import { openSiblingIssueIds } from './linked-issues.mjs';
import { cleanupActionRecords } from './issue-cleanup.mjs';
import { canCancelInterruptedPreparation } from './issue-action-cancellation.mjs';
import { isActiveRun } from './runs.mjs';
import { storedIssuePath } from './issue-report-storage.mjs';
import {
  backgroundAction,
  captureActionItems,
  lifecycleActionItems,
  nativeActionItems,
  projectActionItems,
} from './server-action-inventory.mjs';

const finishing = new Set([
  '/api/server-play',
  '/api/server-pause',
  '/api/server-auto-restart-retry',
  '/api/server-cancel-restart',
  '/api/issue-chat-send',
  '/api/issue-chat-control',
  '/api/issue-chat-stop',
  '/api/answer',
  '/api/issue-strategy-stop',
  '/api/server-action',
  '/api/background-job',
  '/api/discussion-summary',
  '/api/discussion-retro-file',
  '/api/discussion-prepare',
  '/api/discussion-commit',
  '/api/discussion-end',
]);
const chatRoutes = new Set([
  '/api/native-chat-prepare',
  '/api/discussion-open',
  '/api/discussion-turn',
  '/api/discussion-skills',
  '/api/discussion-retro',
  '/api/coordinator-send',
  '/api/coordinator-stop',
  '/api/coordinator-fresh',
]);
const chatActions = new Set(['create', 'send', 'retry', 'resume', 'steer', 'close']);
const routeActions = new Map([
  ['/api/project-discuss-action', chatActions],
  ['/api/report-discuss-action', chatActions],
  [
    '/api/project-home-action',
    new Set(['investigation-discuss', 'automate-start', 'automate-message', 'automate-retry']),
  ],
]);
function isChatRequest(path, input) {
  if (chatRoutes.has(path)) return true;
  return routeActions.get(path)?.has(input.action);
}
function allowedWhilePaused(phase, path, input) {
  if (path === '/api/flow-action' && input.action === 'capture') return phase !== 'restarting';
  if (path === '/api/project-discuss-action' && input.action === 'create') return phase !== 'restarting';
  if (finishing.has(path)) return true;
  if (path === '/api/flow-action' && input.action === 'destination-branches') return true;
  return phase === 'paused' && isChatRequest(path, input);
}

function savedMode(path) {
  if (!existsSync(path)) return 'running';
  const { mode } = readJson(path);
  requireThat(['running', 'paused'].includes(mode), 'Invalid saved Factory mode.');
  return mode;
}

export function serverControl(service, restart) {
  const modePath = join(service.root, '.issues', 'factory-ui', 'server-mode.json');
  let mode = savedMode(modePath);
  let localPhase = 'idle',
    error = null;
  let tickFailure;
  let finishingCaptures = false;
  const timer = setInterval(() => {
    void tick().then(
      () => (tickFailure = undefined),
      (failure) => {
        if (tickFailure !== failure.message) console.warn('Factory server control: ' + failure.message);
        tickFailure = failure.message;
      }
    );
  }, 300);
  timer.unref();
  function activity() {
    const { runs, flow, cleanup, background, chats } = actionInventory(service);
    const conversation = conversationActivity(service);
    const locks = [
      'factory.lock',
      'factory-progress.lock',
      'factory-progress-record.lock',
      'factory-integration.lock',
    ].filter((name) => existsSync(join(service.root, '.issues', name)));
    return {
      queueBusy: runs.size + flow.length > 0,
      actions:
        runs.size + flow.length + cleanup.length + background.length + Number(Boolean(service.releases?.running)),
      operations: conversation.operations,
      uncertain: conversation.uncertain,
      chats: chats.length,
      approvals: pendingPermissions(service),
      locks,
    };
  }
  function currentPhase() {
    const activeRestart = restartPhase();
    if (['blocked', 'deployment'].includes(activeRestart)) return 'paused';
    return activeRestart ?? (mode === 'paused' ? 'paused' : localPhase);
  }
  const restartState = () => service.autoRestart?.active?.();
  const restartPhase = () => restartState()?.phase ?? localRestartPhase();
  function localRestartPhase() {
    if (service.deploymentDraining) return 'deployment';
    return localPhase === 'idle' ? null : localPhase;
  }
  const restartError = () => restartState()?.reason ?? error ?? service.autoRestart?.updateProblem?.() ?? null;
  function status() {
    return {
      ...activity(),
      autoRestart: service.autoRestart?.status() ?? null,
      phase: currentPhase(),
      mode,
      restartPhase: restartPhase(),
      error: restartError(),
      hosted: Boolean(service.hosted),
      supported: Boolean(restart) && service.reviewMode !== 'preview',
      pauseSupported: canChangeMode(),
      pid: process.pid,
    };
  }
  function canChangeMode() {
    return [service.reviewMode !== 'preview', !service.deploymentDraining, restartPhase() !== 'restarting'].every(
      Boolean
    );
  }
  function changeMode(next) {
    requireThat(service.reviewMode !== 'preview', 'Control Factory from the live server.');
    if (!canChangeMode()) return status();
    service.ownServer();
    if (mode !== next) saveMode(next);
    service.flowChanges?.notify('actions');
    return status();
  }
  function play() {
    const state = changeMode('running');
    if (state.phase === 'idle') {
      void service.autoRestart?.resume?.().catch((failure) => {
        console.warn('Could not resume Flow routes: ' + failure.message);
      });
      service.wakeBossRunQueue?.();
    }
    return state;
  }
  function saveMode(next) {
    mkdirSync(dirname(modePath), { recursive: true });
    writeJson(modePath, { mode: next });
    mode = next;
  }
  function pauseForDeployment() {
    requireThat(service.reviewMode !== 'preview', 'Drain Factory from the live server.');
    const phase = restartPhase();
    requireThat(!phase || phase === 'deployment', 'Another server restart is already in progress.');
    service.ownServer();
    service.assetSweep?.stop('deployment');
    localPhase = 'deployment';
    service.flowChanges?.notify('actions');
    return status();
  }
  function cancelDeployment() {
    service.deploymentDraining = false;
    if (localPhase === 'deployment') localPhase = 'idle';
    service.flowChanges?.notify('actions');
    if (currentPhase() === 'idle') service.wakeBossRunQueue?.();
  }
  function request(pull, fast = false) {
    requireThat(typeof fast === 'boolean', 'Choose whether to interrupt active conversations.');
    requireThat(pull === undefined || typeof pull === 'boolean', 'Choose whether to pull before restarting.');
    if (service.hosted) return requestOperatorDeployment();
    requireThat([restart, service.reviewMode !== 'preview'].every(Boolean), 'Restart the live server, not a preview.');
    service.ownServer();
    if (service.autoRestart?.requestUser) {
      service.autoRestart.requestUser(pull, fast);
      localPhase = 'idle';
      return status();
    }
    if (!restartPhase()) localPhase = 'draining';
    return status();
  }
  function requestOperatorDeployment() {
    requireThat(service.reviewMode !== 'preview', 'Restart the live server, not a preview.');
    const state = pauseForDeployment();
    const path = join(service.root, '.issues', 'factory-ui', 'operator-deployment.json');
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, { requestedAt: new Date().toISOString(), task: process.env.ECS_TASK_ARN || null });
    return { ...state, deployment: 'operator' };
  }
  function allowNewBlock() {
    pollRestart();
    const current = currentPhase();
    if (current === 'idle') return;
    const manualPause = mode === 'paused' && !restartPhase();
    const guidance = manualPause
      ? 'Press Play in the Factory header to start more work.'
      : 'Wait for Factory to restart.';
    throw Object.assign(Error('New work is paused. ' + guidance), {
      code: 'FACTORY_ADMISSION_PAUSED',
      manualPause,
    });
  }
  function allow(path, input = {}) {
    pollRestart();
    const current = currentPhase();
    if (current === 'idle') return;
    if (path === '/api/flow-action' && input.action === 'capture' && finishingCaptures && restartPhase() === 'draining')
      throw Error('The listener is changing. Retry the same draft after restart.');
    if (!allowsPausedRequest(current, path, input)) allowNewBlock();
    requireThat(!input.continue, 'Save these results without continuing while new actions are paused.');
  }
  function allowsPausedRequest(current, path, input) {
    if (path === '/api/server-restart') return localPhase === 'idle' && !restartState();
    if (path === '/api/flow-action' && input.action === 'stop')
      return service.flows?.active.get(input.issueId)?.kind === 'cleanup';
    return allowedWhilePaused(restartPhase() ?? current, path, input);
  }
  function cancel() {
    requireThat(currentPhase() !== 'restarting', 'Restart has already started.');
    requireThat(restartPhase() !== 'deployment', 'The deployment command owns this restart.');
    const playbacks = service.autoRestart?.cancel?.();
    localPhase = 'idle';
    error = null;
    if (playbacks?.length)
      void service.flows?.resumeRestartPlaybacks(playbacks).catch((failure) => {
        console.warn('Could not resume Flow routes: ' + failure.message);
      });
    return status();
  }
  function pollRestart() {
    if (localPhase === 'idle') service.autoRestart?.poll?.();
    return restartState();
  }
  async function tick() {
    if (localPhase === 'draining') return drain();
    if (localPhase === 'idle') await drainRestart();
  }
  async function drainRestart() {
    const request = pollRestart();
    if (request?.phase !== 'draining') return;
    if (request.fast) service.flows?.interruptRestartTurns();
    if (!readyForRestart()) return;
    await service.autoRestart.start(restart, readyForRestart);
  }
  function canUpdate() {
    return (
      [localPhase === 'idle', !service.deploymentDraining, !service.flows?.runCapacity?.slots.size].every(Boolean) &&
      readyForRestart()
    );
  }
  function readyForRestart() {
    if (restartPhase() === 'draining') service.assetSweep?.stop('Restart');
    finishingCaptures = false;
    if (service.bossBusy?.()) return false;
    const current = activity();
    const captures = service.flows?.captures?.size ?? 0;
    finishingCaptures = restartPhase() === 'draining' && ready({ ...current, actions: current.actions - captures });
    return ready(current);
  }
  async function drain() {
    if (!readyForRestart()) return;
    localPhase = 'restarting';
    try {
      await restart();
    } catch (failure) {
      localPhase = 'draining';
      error = failure.message;
      // An explicit retry/cancel is required after a failed handoff.
      clearInterval(timer);
    }
  }
  return {
    status,
    phase: currentPhase,
    allowNewBlock,
    actions: (runEntries = []) => actionItems(service, runEntries),
    request,
    checkForUpdate: (signal) => service.autoRestart?.checkForUpdate?.(() => !signal.aborted && canUpdate()),
    pause: () => changeMode('paused'),
    play,
    pauseForDeployment,
    cancelDeployment,
    cancel,
    allow,
    close: () => clearInterval(timer),
  };
}

function actionInventory(service) {
  const runs = new Set(service.store.connected);
  for (const run of service.store.runs) if (isActiveRun(run)) runs.add(run.id);
  const flow = flowOperations(service.flows);
  const cleanup = cleanupActionRecords(service);
  const project = basename(service.root);
  const background = [
    ...nativeActionItems(service.codex, project),
    ...lifecycleActionItems(service, runs),
    ...captureActionItems(service),
    ...projectActionItems(service, project),
    ...(service.issueStorageTasks || []),
  ];
  const chats = [...service.discussions.sessions].map(([id, session]) =>
    backgroundAction('discussion', id, 'Temporary issue discussion', session.issueId || project, {
      issueId: session.issueId,
      status: session.busy ? 'running' : 'open',
      startedAt: session.created,
    })
  );
  return { runs, flow, cleanup, background, chats };
}

function actionItems(service, runEntries) {
  const inventory = actionInventory(service);
  const queue = readQueue(service.root);
  const runs = service.store.runs
    .filter((run) => inventory.runs.has(run.id) || (isRecentAction(run) && hasRestartableStatus(run)))
    .sort((left, right) => Date.parse(right.updated || right.created) - Date.parse(left.updated || left.created))
    .map((run) => actionEntry(run, service, queue));
  const current = [
    ...flowActionItems(service, queue, inventory.flow, runEntries),
    ...runs.filter((item) => item.active),
    ...unrecordedRuns(inventory.runs, runs, service.root),
    ...[...inventory.background, ...inventory.chats].map(({ issueId, ...item }) => ({
      ...item,
      active: true,
      issues: issueId ? [issueLink(queue, issueId)] : [],
    })),
  ];
  const recent = runs.filter((item) => !item.active && item.currentStrategy);
  const cleanup = inventory.cleanup.map((record) => ({
    id: `cleanup:${record.issueId}`,
    title: 'Cleanup',
    trigger: 'Issue cleanup',
    purpose: 'Remove the selected issue resources while retaining its history.',
    kind: 'cleanup',
    status: record.status,
    startedAt: record.startedAt ?? record.created,
    active: true,
    summary: cleanupSummary(record),
    details: (record.selected || []).join(', '),
    issues: [issueLink(queue, record.issueId)],
    outputHref: `/?issue=${encodeURIComponent(record.issueId)}`,
    currentStrategy: true,
    canStop: false,
    canRestart: false,
    canSkip: false,
    canCancel: false,
    canPause: false,
    canSteer: false,
  }));
  const assetCleanup = service.assetCleanupResult;
  if (assetCleanup && !current.some(({ id }) => id === assetCleanup.id))
    recent.unshift({ ...assetCleanup, active: false, issues: [] });
  return [...cleanup, ...current, ...recent.slice(0, 40)];
}

function unrecordedRuns(ids, saved, root) {
  const displayed = new Set(saved.map(({ id }) => id));
  return [...ids]
    .filter((id) => !displayed.has(id))
    .map((id) => ({
      ...backgroundAction('connected', id, 'Connected action', basename(root)),
      active: true,
      issues: [],
    }));
}

function flowOperations({ active = [], branchRepairs = { active: new Map() }, flowBuilds = [] } = {}) {
  return [
    ...active,
    ...Array.from(branchRepairs.active, ([id, { startedAt }]) => [id, { blockId: 'fix-the-branch', startedAt }]),
    ...Array.from(flowBuilds, ([id, startedAt]) => [id, { blockId: 'build-flow', startedAt }]),
  ];
}

function flowActionItems(service, queue, operations, runEntries) {
  const waitReasons = new Map(
    runEntries
      .filter(({ state, owner }) => owner && state !== 'granted')
      .map(({ owner, reason }) => [owner.attemptId, reason])
  );
  return operations.map(([issueId, active]) => {
    const issue = service.flows.selected(issueId);
    const flow = service.flows.read(issue);
    const block = flow.blocks.find((item) => item.id === active.blockId);
    const operation = flowActionDescription(service.flows, block, active, waitReasons.get(active.attemptId));
    return {
      id: `flow:${issueId}:${active.attemptId || active.blockId}`,
      ...operation,
      kind: 'flow',
      blockId: block?.id,
      active: true,
      telemetryPaused: flowTelemetryPaused(service.flows, issueId, block, active.attemptId),
      issues: [issueLink(queue, issueId)],
      outputHref: `/?issue=${encodeURIComponent(issueId)}${block ? `&block=${encodeURIComponent(block.id)}` : ''}`,
      canStop: false,
      canRestart: false,
      canSkip: false,
      canCancel: false,
      canPause: false,
      canSteer: false,
    };
  });
}

function flowActionDescription(flows, block, active, waitReason) {
  const operation = flowOperation(flows, block, active);
  const progress = flowActionProgress(block, active);
  if ([['retro', 'cleanup'].includes(block?.kind), progress.status === 'completed', progress.endedAt].every(Boolean)) {
    return {
      title: 'Saving ' + block.label + ' result',
      purpose: 'Retain the evidence and confirm the result in shared storage.',
      status: 'saving',
      startedAt: progress.endedAt,
    };
  }
  return { ...operation, ...progress, ...flowActionWait(waitReason, progress) };
}

function flowActionWait(reason, { status }) {
  if (!reason || status !== 'running') return;
  return { status: 'waiting', summary: reason, details: reason };
}

function flowOperation(flows, block, active) {
  if (block) {
    const definition = flows.catalog.read().entries.find((item) => item.id === blockDefinitionId(block));
    return {
      title: block.label,
      trigger: `Block: ${block.label}`,
      purpose: definition?.description || `Run ${block.label} for the linked issue.`,
    };
  }
  const operations = {
    'fix-the-branch': ['Fix Branch', 'Branch repair request', 'Repair the issue branch so its work can continue.'],
    'build-flow': ['Build flow', 'Flow structure request', 'Build the blocks and dependencies for the linked issue.'],
    'abort-merge': ['Abort merge', 'Branch menu: Abort merge', 'Discard the pending merge so issue work can continue.'],
    'move-starting-point': [
      'Move starting point',
      'Starting point change',
      'Move saved issue work onto the selected starting branch.',
    ],
    'update-branch': [
      'Update Branch',
      'Branch menu: Update Branch',
      'Bring the latest starting branch changes into the issue branch.',
    ],
  };
  const [title, trigger, purpose] = operations[active.blockId] || [
    active.blockId.replaceAll('-', ' '),
    'Issue operation outside a flow block',
    'Apply the selected operation to the linked issue.',
  ];
  return { title, trigger, purpose };
}

function flowTelemetryPaused(flows, issueId, block, attemptId) {
  const attempt = block?.attempts.find((item) => item.id === attemptId);
  const playback = flows.autoplay?.get(issueId);
  return [
    attempt?.inputRequestedAt,
    attempt?.result?.humanInput,
    flows.agentApprovals?.(issueId).length,
    playback?.mode === 'waiting',
    playback?.reason?.includes('Waiting for shared storage'),
  ].some(Boolean);
}

function flowActionProgress({ attempts = [] } = {}, { attemptId, startedAt }) {
  const attempt = attempts.find((item) => item.id === attemptId) ?? {
    status: 'running',
    summary: 'Action is running.',
    startedAt,
  };
  const summary = attempt.summary;
  return {
    status: attempt.status,
    startedAt: attempt.startedAt,
    endedAt: attempt.endedAt,
    summary,
    details: attempt.step || summary,
  };
}

function cleanupSummary(record) {
  if (record.status === 'preparing') return 'Preparing selected resources for cleanup.';
  const complete = (record.results || []).filter((item) => item.status === 'complete').length;
  const pending = (record.selected || []).length - complete;
  return `${complete} cleanup items complete; ${Math.max(0, pending)} pending or needing attention.`;
}

function isRecentAction(run) {
  return withinRecentWindow(run) && isActionKind(run);
}

function withinRecentWindow(run) {
  const age = Date.now() - Date.parse(run.updated || run.created || 0);
  return age >= 0 && age < 24 * 60 * 60 * 1000;
}

function isActionKind(run) {
  return ['worker', 'integration', 'issue-work'].includes(run.kind);
}

function hasRestartableStatus(run) {
  return ['blocked', 'failed', 'paused'].includes(run.status);
}

function linkedIssueIds(run, action) {
  return [...new Set([run.issueId, ...(action?.issues || [])].filter(Boolean))];
}

function issueConnection(service, issueIds) {
  return issueIds.map((id) => service.issueChats?.connections?.get(id)).find(Boolean);
}

function strategyForIssue(service, issueIds, run) {
  return issueIds.map((id) => service.lifecycleRuns[id]).find((record) => record?.work?.runId === run.id);
}

function actionEntry(run, service, queue) {
  const action = queue.actions.find((item) => item.id === run.actionId);
  const issueIds = linkedIssueIds(run, action);
  const issues = issueIds.map((id) => issueLink(queue, id));
  const connection = issueConnection(service, issueIds);
  const turn = actionTurn(service.codex, connection, run.threadId);
  const activeIssue = issueIds.find((id) => service.lifecycleTasks.has(id));
  const strategy = strategyForIssue(service, issueIds, run);
  const connected = service.store.connected.has(run.id);
  const interruptedPreparation = canCancelInterruptedPreparation(service, run);
  const controls = actionCapabilities(run, action, strategy, activeIssue, connected, turn, queue);
  return {
    id: run.id,
    title: actionTitle(action, run),
    kind: run.kind,
    trigger: action ? 'Factory assignment' : run.kind === 'issue-work' ? 'Issue strategy' : 'Issue conversation',
    purpose: action?.scope || run.summary || 'Continue the saved assignment for the linked issue.',
    status: run.status,
    active: connected || isActiveRun(run),
    ...savedRunActionTiming(run),
    ...runTelemetry(service, run, action),
    summary: actionSummary(run),
    details: interruptedPreparation ? 'Setup was interrupted. No worker thread was saved.' : actionDetails(action, run),
    target: unlinkedRunTarget(run, issues, service.root),
    outputHref: `/api/run?id=${encodeURIComponent(run.id)}`,
    issues,
    ...controls,
    ...(interruptedPreparation && { canCancel: true, cancelReason: '' }),
  };
}
function savedRunActionTiming(run) {
  return {
    startedAt: run.created,
    endedAt: isActiveRun(run) ? undefined : (run.timing?.endedAt ?? run.updated),
  };
}

function waitingOnRunPermission(service, threadId) {
  if (!threadId) return false;
  const requests = service.permissionRequests?.() ?? new Map();
  return [...requests.values()].some(({ params }) => params?.threadId === threadId);
}

function waitsForRunInput(service, run) {
  return waitingOnRunPermission(service, run.threadId) || Boolean(run.approvals?.length);
}

function runTelemetry(service, run, action) {
  return {
    telemetryPaused: waitsForRunInput(service, run),
    actionIdentity: run.threadId ? 'codex-turn:' + run.threadId : (action?.id ?? run.id),
  };
}

function unlinkedRunTarget(run, issues, root) {
  if (!issues.length) return run.checkout || run.threadId || basename(root);
}

function actionTurn(codex, connection, threadId) {
  return codex.turns.get(threadId) || connection?.turns.get(threadId);
}

function actionTitle(action, run) {
  if (action?.title) return action.title;
  return runTitle(run);
}

function runTitle(run) {
  return run.title || (run.kind === 'issue-work' ? 'Issue strategy' : run.kind);
}

function actionSummary(run) {
  return run.summary || 'Action is running.';
}

function actionDetails(action, run) {
  return action?.scope || run.summary || '';
}

function actionCapabilities(run, action, strategy, activeIssue, connected, turn, queue) {
  const canRestart = restartable(run, action, strategy, connected);
  const canSkip = skippable(run, action, connected, turn);
  const canCancel = cancellableAction(run, action, strategy, activeIssue, connected, queue);
  return {
    currentStrategy: isCurrentStrategy(run, strategy),
    canStop: connected && canStopAction(activeIssue, turn),
    canRestart,
    canSkip,
    canCancel,
    canPause: Boolean(activeIssue),
    canSteer: canSteerAction(turn),
    restartReason: controlReason(canRestart, 'Restart is available after this action stops or fails.'),
    skipReason: controlReason(canSkip, 'This action cannot be skipped while its required work is running.'),
    cancelReason: controlReason(canCancel, 'Only a stopped action without another open issue can be cancelled.'),
  };
}

function cancellableAction(run, action, strategy, activeIssue, connected, queue) {
  return (
    actionCanBeCancelled(run, activeIssue, connected) &&
    (cancelableStrategyRun(run, strategy) || cancelableLedgerAction(run, action, queue))
  );
}

function actionCanBeCancelled(run, activeIssue, connected) {
  return !connected && !activeIssue && stoppedRun(run);
}

function cancelableLedgerAction(run, action, queue) {
  return stoppedAction(action) && openSiblingIssueIds(queue, action.issues, run.issueId).length === 0;
}

function cancelableStrategyRun(run, strategy) {
  return run.kind === 'issue-work' && Boolean(strategy) && ['blocked', 'failed', 'paused'].includes(strategy.status);
}

function stoppedAction(action) {
  return Boolean(action && ['blocked', 'failed'].includes(action.status));
}

function stoppedRun(run) {
  return ['blocked', 'failed', 'paused'].includes(run.status);
}

function isCurrentStrategy(run, strategy) {
  return run.kind !== 'issue-work' || Boolean(strategy);
}

function canStopAction(activeIssue, turn) {
  return Boolean(activeIssue || turn);
}

function canSteerAction(turn) {
  return Boolean(turn?.id);
}

function controlReason(enabled, reason) {
  return enabled ? '' : reason;
}

function issueLink(queue, id) {
  const issue = queue.issues.find((item) => item.id === id) ?? inactiveIssue(queue.root, id);
  return { id, title: issue?.title || id, issueNumber: issue?.issueNumber };
}

function inactiveIssue(root, id) {
  const location = ['closed', 'archive'].find((entry) => existsSync(storedIssuePath(root, id, entry)));
  if (location) return readQueue(root, { location, issueId: id }).issues.find((item) => item.id === id);
}

function restartable(run, action, strategy, connected) {
  if (connected) return false;
  if (run.kind === 'issue-work') return canRestartStrategy(strategy);
  return canRestartAssignment(run, action);
}

function canRestartStrategy(strategy) {
  return Boolean(strategy && ['blocked', 'paused'].includes(strategy.status));
}

function canRestartAssignment(run, action) {
  return (
    ['worker', 'integration'].includes(run.kind) &&
    ['blocked', 'running', 'checking'].includes(run.status) &&
    ['blocked', 'running'].includes(action?.status)
  );
}

function skippable(run, action, connected, turn) {
  return (
    run.kind === 'worker' && (canSkipActiveWorker(action, connected, turn) || canSkipStoppedWorker(action, connected))
  );
}

function canSkipActiveWorker(action, connected, turn) {
  return Boolean(connected && turn) && action?.status === 'running';
}

function canSkipStoppedWorker(action, connected) {
  return ['blocked', 'failed'].includes(action?.status) && !connected;
}

function ready(current) {
  if (current.operations || current.uncertain) return false;
  return [current.actions, current.chats, current.approvals, current.locks.length].every((count) => count === 0);
}

function conversationActivity(service) {
  return service.issueChats?.activity?.() || { operations: 0, uncertain: 0 };
}
function pendingPermissions(service) {
  return service.permissionRequests?.().size ?? service.codex.requests.size;
}
