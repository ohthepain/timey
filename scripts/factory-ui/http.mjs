import { approveChecks, previewAcceptance, closeReady } from './bulk-acceptance.mjs';
import { designCatalog } from './design-skills.mjs';
import { projectReleases } from './project-releases.mjs';
import { chatContext } from './chat-context.mjs';
import { mergeStoreFailures } from './merge-store-failures.mjs';
import { resolutionRequired, resolvedStrategyDelivery } from './issue-resolution.mjs';
import { individualBossContribution } from './merged-issue.mjs';
import { bossRunQueue } from './boss-run-queue.mjs';
import { killBossBatch } from './boss-batch-kill.mjs';
import { changeBossBatchMembership } from './boss-batch-membership.mjs';
import { withBatchQueues } from './boss-batches.mjs';
import {
  reviewScreens,
  closureReviewDays,
  closureReviewEntry,
  markClosureReviewed,
  updateTutorial,
} from './closure-review.mjs';
import { approveBossPolicy, assignBossBranch, scheduleBossAssetCleanup } from './boss-policy.mjs';
import { startBossRuntime } from './boss-runtime.mjs';
import { createBossAutoRestart } from './boss-auto-restart.mjs';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { flowBranches } from './flow-branches.mjs';
import { scheduleMorning } from './boss-handoff.mjs';
import { mergeDiagnostics } from './merge-diagnostics.mjs';
import { BossDelivery, bossQueueWait, canRemoveBossEntry, orderedMergeGroups } from './boss-delivery.mjs';
import { validIdentity } from './stores/coordination.mjs';
import { bossExchange, bossMessages, recordFixerCompletion, recordFixerRestart } from './boss-chat.mjs';
import { createFixerRuntime } from './fixer-runtime.mjs';
import { createFactoryTelemetry } from './factory-telemetry.mjs';
import { createProjectApp } from './project-app.mjs';
import { selectedFlowViews } from './selected-flow-views.mjs';
import { createFlowChanges } from './flow-changes.mjs';
import { issueAnnotations } from './issue-annotations.mjs';
import { userInfo } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { openAiAction, openAiOperator, checkedOpenAiView, operatorQuota } from './openai-operator.mjs';
import { readProviderConfig } from './provider-config.mjs';
import {
  assertProviderActive,
  changeProviderEnabled,
  providerIsActive,
  providerSettings,
  saveProviderSettings,
} from './provider-runtime.mjs';
import { runProviderAction } from './provider-setup.mjs';
import { flushDiagnosticActivity, readDiagnosticActivity, resetCodexActivity } from './diagnostic-activity.mjs';
import { readCodexQuota } from './codex-quota.mjs';
import { readGitHubCalls, resetGitHubCalls } from './github-call-history.mjs';
import { readPostgresCalls, resetPostgresCalls } from '../../src/server/postgres-call-history.mjs';
import { readOwnership, recoverOwnership } from './stores/recovery.mjs';
import { skillSetup } from './required-skills.mjs';
import { skillCollections } from './skill-collections.mjs';
import { projectUserSkills } from './skills.mjs';
import { simplifyAIText } from './ai-text-bro.mjs';
import { flowOwnsIssue } from './flow-ownership.mjs';
import { execFile } from 'node:child_process';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { issueStorageDirectory, migrateClosedIssues, storedIssuePath } from './issue-report-storage.mjs';
import {
  displayNumbers,
  listIssueStorage,
  moveIssueStorage,
  readIssueStorageReport,
  storedIssueId,
} from './issue-storage-actions.mjs';
import { outputHistory } from './output-history.mjs';
import { changePriority } from './issue-priority.mjs';
import { changeImplementationOrder } from './implementation-order-route.mjs';
import { assignIssueFolder, createIssueFolder } from './issue-folders.mjs';
import { GitHubIssueFolders } from './github-issues.mjs';
import { editProjectIssues } from './project-issues-bulk.mjs';
import { projectIssueReportMatches, projectIssuesList } from './project-issues-list.mjs';
import { prepareDeployment } from './deployment.mjs';
import { serverControl } from './server-control.mjs';
import { developerSessions, factoryUser } from './developer-session.mjs';
import { createServer } from 'node:http';
import { codexDeviceRoutes } from './device-routes.mjs';
import { admitFactoryRequest, hostedSettings, sessionCookie } from './hosted-access.mjs';
import { remoteMcpSettings } from './remote-mcp-auth.mjs';
import { remoteMcpRoute } from './remote-mcp.mjs';
import { z } from 'zod';
import { runtimeInfo } from './runtime.mjs';
import { queueResponse } from './queue-response.mjs';
import { readQueue } from './data.mjs';
import { issueClosurePreview } from './issue-decision.mjs';
import { constants, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { join, basename, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { digest, requireThat } from './common.mjs';
import { serveFloatingChat } from '../design-integration.mjs';
import { uiDirectory } from './ui-source.mjs';
import { ViewSources } from './view-sources.mjs';
import { prepareNativeChat, nativeChatStatus } from '../factory-native-chat.mjs';
import { recoverMergedStrategyDelivery } from './strategy-delivery-recovery.mjs';
import { createIssueFlows, prepareFlowActionStores, readInitialIssueView } from './flow-service.mjs';
import { requireIssueId } from './flow-store.mjs';
import { SidebarFiles, revealMarkdownInFinder, skillDraft } from './sidebar-files.mjs';
import { markdownDraft } from './markdown-discuss.mjs';
import { previewFlowDefinition } from './flow-definitions.mjs';
import { folderSettingsView, changeFolderSettings, folderSettingsDirectory } from './folder-settings-routes.mjs';
import { folderStrategies, changeFolderStrategy } from './folder-strategies.mjs';
import { defaultIssueFolder, readIssueFolderSettings, requireIssueFolder } from './issue-folder-settings.mjs';
import { projectAssetStorage, projectAssetStorageStatus } from './project-asset-storage.mjs';
import { initializeProjectLifecycle, bossProjectName } from './project-settings.mjs';
import { flowLibrary } from './flow-library.mjs';
import { readProjectSettingsOverview, changeProjectSettings } from './project-settings-overview.mjs';
import { readProjectPreferences, saveProjectPreferences } from './project-preferences.mjs';
import { ProjectHome } from './project-home.mjs';
import { projectIssueRecords } from './project-home-stats.mjs';
import { ProjectWorktreeCleanup } from './project-worktree-cleanup.mjs';
import { ProjectRemoteBranchCleanup } from './project-remote-branch-cleanup.mjs';
import { ProjectLocalBranchCleanup } from './project-local-branch-cleanup.mjs';
import { ProjectArchiveDeletion } from './project-archive-deletion.mjs';
import { deleteProjectIssues, startDeletionJobs } from './project-issue-deletion.mjs';
import {
  ProjectDiscuss,
  readClarificationSkills,
  projectDiscussionSkills,
  discussionContext,
  discussChatIndex,
  searchChats,
  hideChatNotification,
  recordFixerMessage,
} from './project-discuss.mjs';
import { InvestigationReports } from './investigation-reports.mjs';
import { investigationCreatedIssues } from './investigation-history.mjs';
import { linkedReportContext, reportDiscussionView, reportDiscussionAction } from './report-discussion.mjs';
import { LocalNotes } from './local-notes.mjs';
import { localNoteAction, captureNote } from './local-note-routes.mjs';
import { controlBackgroundJob, listBackgroundJobs, readBackgroundJob } from './background-jobs.mjs';
import { controlServerAction, stopsAssetSweep } from './server-action.mjs';
import {
  ensureProjectStores,
  ensureProjectCoordination,
  testStoreConnection,
  closeProjectStores,
  openProjectEvidence,
  stageReportDeletionAssets,
  s3ReferenceStatus,
} from './stores/runtime.mjs';
import { issueStoresView, handleStoreAction, postgresDiskUsage } from './stores/routes.mjs';
import {
  deleteIssueWorktree,
  issueCleanupIdentities,
  issueHasActiveWork,
  previewIssueCleanup,
  previewIssueCleanupResource,
  startIssueCleanupRetry,
} from './issue-cleanup.mjs';
async function body(request, maxBytes) {
  const limit = [
    '/api/project-discuss-action',
    '/api/markdown-discuss-action',
    '/api/report-discuss-action',
    '/api/issue-discuss-action',
    '/api/folder-discuss-action',
    '/api/night-discuss-action',
  ].includes(request.url)
    ? 12000000
    : ['/api/sidebar-files-action', '/api/flow-library'].includes(request.url)
      ? 800000
      : 65536;
  request.setEncoding('utf8');
  let text = '';
  let bytes = 0;
  for await (const chunk of request) {
    bytes += Buffer.byteLength(chunk);
    requireThat(bytes < (maxBytes ?? limit), 'Request too large.');
    text += chunk;
  }
  return JSON.parse(text || '{}');
}
function authenticated(request, token, port) {
  return (request.headers.cookie || '').split(';').some((value) => value.trim() === `timey_factory_${port}=${token}`);
}

function isFlowDecision(value, kind) {
  return value.flowRevision !== undefined && value.kind === kind;
}

export async function decideIssueAndCleanup(service, value, reviewProof) {
  if (reviewProof && !reviewProof.current()) return { closureReview: {} };
  value = bossClosureInput(service, value);
  if (value.flowRevision !== undefined) {
    requireThat(!flowOwnsIssue(service, value.issueId), 'Wait for the running block or stop it before closing.');
    service.serverControl?.allow('/api/issue-decision', value);
  }
  let artifact = null;
  if (isFixedAcceptance(value)) {
    try {
      artifact = await fixedAcceptanceArtifact(service, value, reviewProof?.reviewCache);
    } catch (error) {
      if (reviewProof && !reviewProof.current()) return { closureReview: {} };
      retainCloseAdmission(service, value, error, reviewProof);
      throw error;
    }
    if (reviewProof && !reviewProof.current()) return { closureReview: {} };
  }
  if (isFlowDecision(value, 'close')) return flows(service).closeWithReason(value, artifact, reviewProof);
  return decideWithoutFlowClosure(service, value, artifact);
}

function bossClosureInput(service, value) {
  if (value.flowRevision !== undefined || !isFixedAcceptance(value)) return value;
  requireIssueId(value.issueId);
  if (!existsSync(join(service.root, '.issues/flows', value.issueId, 'flow.json'))) return value;
  const workflow = flows(service);
  const flow = workflow.read(workflow.selected(value.issueId));
  return individualBossContribution(flow) ? { ...value, flowRevision: flow.revision } : value;
}

async function decideWithoutFlowClosure(service, value, artifact) {
  const flowReopen = isFlowDecision(value, 'reopen');
  if (flowReopen) flows(service).requireReopen(value);
  const decision = await service.decideIssue(
    value.issueId,
    value.state,
    value.kind,
    value.basis,
    value.reason,
    value.resolution,
    value.cleanup,
    artifact,
    { flowReopen }
  );
  if (value.kind === 'close') service.flows?.pauseAutoplay(value.issueId, 'Issue closed');
  else if (value.kind === 'reopen') await service.flows?.reopened(value.issueId, flowReopen);
  return decision;
}

async function fixedAcceptanceArtifact(service, value, reviewCache) {
  if (value.flowRevision !== undefined) {
    const workflow = flows(service);
    const issue = workflow.selected(value.issueId);
    if (!(await workflow.issueResolved(issue))) await recoverMergedStrategyDelivery(service, issue);
    return workflow.manualClosureArtifact(value.issueId, value.flowRevision, { reviewCache });
  }
  const issue = readQueue(service.root, { issueId: value.issueId }).issues.find(({ id }) => id === value.issueId);
  requireThat(issue, 'Choose a saved issue.');
  await recoverMergedStrategyDelivery(service, issue);
  if (existsSync(join(service.root, '.issues/flows', issue.id, 'flow.json'))) {
    await flows(service).requireResolved(issue.id);
  } else {
    const work = service.lifecycleRuns[issue.id]?.work;
    requireThat(work && resolvedStrategyDelivery(work), resolutionRequired);
  }
  return null;
}

function isFixedAcceptance(value) {
  return value.kind === 'close' && (!value.resolution || value.resolution === 'fixed');
}

function authorize(request, token, port, actionOrigin) {
  requireThat(
    authenticated(request, token, port),
    'This page session expired, possibly because the local server restarted. Reload this page and try again. No action was performed.'
  );
  if (request.method === 'POST') {
    requireThat(request.headers.origin === actionOrigin, 'This operation must come from the factory page.');
    requireThat(
      request.headers['x-factory-action'] === 'manual' && request.headers['content-type'] === 'application/json',
      'Explicit JSON actions are required.'
    );
  }
}
function handlesOwnIssueState(path, action) {
  if (
    [
      '/api/flow-action',
      '/api/issue-storage-move',
      '/api/issue-store-recovery',
      '/api/boss-batch-kill',
      '/api/boss-batch-membership',
    ].includes(path)
  )
    return true;
  return path === '/api/issue-discuss-action' && ['create', 'draft', 'settings'].includes(action);
}

function requireFlowIdle(service, path, value) {
  if (localRunControl(service, path, value)) return;
  if (handlesOwnIssueState(path, value.action)) return;
  if (value.issueId)
    requireThat(
      !flowOwnsIssue(service, value.issueId),
      'A flow block owns this issue. Stop it before editing this issue.'
    );
}

function localRunControl(service, path, value) {
  if (path !== '/api/server-action' || !['stop', 'pause'].includes(value.operation)) return false;
  if (stopsAssetSweep(service, value)) return true;
  return service.store.connected?.has(value.runId) || ownsLegacyControl(service, value);
}

function ownsLegacyControl(service, { issueId, runId }) {
  return [...(service.flows?.active.values() || [])].some(
    ({ classicOperation, storeOwner }) =>
      classicOperation && (storeOwner?.issueId === issueId || classicOperation.runIds.has(runId))
  );
}

const pauseSafeActions = {
  '/api/chat-notification': ['dismiss', 'postpone'],
  '/api/investigation-report-read': ['read'],
  '/api/boss-batch-kill': ['kill'],
  '/api/boss-batch-membership': ['remove'],
  '/api/project-app': ['stop', 'save'],
  '/api/local-notes-action': ['configure', 'create', 'edit', 'complete', 'delete', 'move', 'discuss', 'link'],
  '/api/markdown-discuss-action': ['create', 'stop', 'draft', 'settings', 'edit-queued', 'remove-queued'],
  '/api/project-discuss-action': ['stop', 'answer', 'draft', 'settings', 'edit-queued', 'remove-queued', 'delete-note'],
  '/api/issue-discuss-action': ['create', 'stop', 'answer', 'draft', 'settings', 'edit-queued', 'remove-queued'],
  '/api/folder-discuss-action': ['create', 'stop', 'answer', 'draft', 'settings', 'edit-queued', 'remove-queued'],
  '/api/night-discuss-action': ['stop', 'draft', 'settings', 'edit-queued', 'remove-queued'],
  '/api/report-discuss-action': ['stop', 'answer', 'draft', 'settings', 'edit-queued', 'remove-queued'],
  '/api/flow-action': [
    'stop',
    'pause',
    'cancel-confirmation',
    'folder-night-stop',
    'project-night-stop',
    'branch-repair-stop',
    'agent-answer',
  ],
  '/api/project-home-action': ['investigation-stop', 'automate-stop'],
  '/api/project-settings': ['save-auto-restart'],
};
function mayFinishWhilePaused(path, value) {
  return pauseSafeActions[path]?.includes(value.action);
}

const cachedIssueActions = new Set([
  '/api/issue-cleanup-preview',
  '/api/issue-cleanup-identities',
  '/api/issue-cleanup-resource',
  '/api/issue-report-reveal',
]);

const mergedReadRoutes = new Set([
  '/api/acceptance-preview',
  '/api/acceptance-checks',
  ...cachedIssueActions,
  '/api/boss-batch-kill',
  '/api/boss-batch-membership',
  '/api/issue-store-action',
  '/api/issue-store-recovery',
  '/api/flow-action',
  '/api/issue-storage-open-folder',
  '/api/issue-discuss-action',
  '/api/shared-queue-retry',
  '/api/shared-queue-confirm',
  '/api/shared-queue-recover',
]);
function preservesMergedIssue(path, value) {
  if (path === '/api/issue-decision') return value.kind === 'close' || isFlowDecision(value, 'reopen');
  return mergedReadRoutes.has(path);
}
function savedMutationIssueIds(root, value) {
  return [...new Set([value.issueId, value.input?.issueId, ...(value.issueIds || [])].filter(Boolean))].filter(
    (issueId) =>
      typeof issueId === 'string' &&
      /^[\w-]+$/.test(issueId) &&
      existsSync(join(root, '.issues/flows', issueId, 'flow.json'))
  );
}
function closedIssueCleanup(workflow, path, issueId) {
  return (
    ['/api/issue-cleanup-retry', '/api/issue-worktree-delete', '/api/issue-storage-move'].includes(path) &&
    workflow.selected(issueId).closed
  );
}
async function requireEditableMutation(service, path, value) {
  if (preservesMergedIssue(path, value)) return;
  for (const issueId of savedMutationIssueIds(service.root, value)) {
    const workflow = flows(service);
    if (closedIssueCleanup(workflow, path, issueId)) continue;
    await workflow.requireEditableIssue(issueId);
  }
}

function reportChatAction(service, value) {
  const report = new InvestigationReports(service.root).read(value.reportId);
  return reportDiscussionAction(projectDiscuss(service), projectHome(service).investigations, report, value);
}

function issueDiscussOwner(service, issueId) {
  return { kind: 'issue', issueId: flows(service).selected(issueId).id };
}

function issueDiscussState(service, ownership, view) {
  if (!view.selected) return view;
  return {
    ...view,
    selected: {
      ...view.selected,
      flowLocked: flowOwnsIssue(service, ownership.issueId),
      fixerChats: view.conversations.filter(({ id }) => id.startsWith('fixer-')),
    },
  };
}

async function issueDiscussView(service, issueId, conversation) {
  const ownership = issueDiscussOwner(service, issueId);
  return issueDiscussState(service, ownership, await discussView(service, conversation, ownership));
}

async function issueDiscussAction(service, value, origin) {
  const { action, issueId } = value;
  const ownership = issueDiscussOwner(service, issueId);
  requireThat(!['close', 'delete-note'].includes(action), 'Issue discussion remains attached to its issue.');
  const view = await projectDiscuss(service).action(
    { ...value, ...(action === 'create' && { requestId: 'issue-' + ownership.issueId }) },
    {
      ownership,
      resolveReportContext: (text) => linkedReportContext(service.root, origin, text),
      bossScope: {
        issueNumber: flows(service).selected(ownership.issueId).issueNumber,
        runId: owningNightRun(service, ownership.issueId),
      },
    }
  );
  return issueDiscussState(service, ownership, view);
}

function owningNightRun(service, issueId) {
  const overnight = flows(service).overnight;
  return (
    overnight.attemptRunId(issueId) ??
    overnight.projectView().find((run) => !run.hiddenAt && run.issues?.some(({ id }) => id === issueId))?.id ??
    null
  );
}

function folderDiscussContext(service, folderId) {
  const folders = readIssueFolderSettings(service.root);
  const folder = folders.find(({ id }) => id === folderId);
  requireThat(folder, 'Choose an existing issue folder.');
  return requireIssueFolder(service.root, folder.name, folders);
}

function folderDiscussOwner(service, { folder, root, path }) {
  const directory = folderSettingsDirectory(service.root, { folder, root, path });
  requireThat(lstatSync(directory, { throwIfNoEntry: false })?.isDirectory(), 'This folder no longer exists.');
  return { kind: 'folder', path: relative(realpathSync(service.root), realpathSync(directory)) || '.' };
}

function folderDiscussion(service, value) {
  const folderId = value.folderId || value.folder;
  const configured = readIssueFolderSettings(service.root).find(({ id }) => id === folderId);
  if (value.folderId || configured) {
    const folder = folderDiscussContext(service, value.folderId || configured.id);
    return {
      ownership: { kind: 'folder', folderId: folder.id },
      title: folder.label,
      requestId: 'folder-' + folder.id,
    };
  }
  const ownership = folderDiscussOwner(service, value);
  return { ownership, requestId: 'folder-' + digest(ownership.path) };
}

function folderDiscussAction(service, value) {
  const discussion = folderDiscussion(service, value);
  requireThat(!['close', 'delete-note'].includes(value.action), 'Folder discussion remains attached to its folder.');
  return projectDiscuss(service).action(
    { ...value, ...(value.action === 'create' && { requestId: discussion.requestId }) },
    { ownership: discussion.ownership, ...(discussion.title && { title: discussion.title }) }
  );
}

async function issueMarkdownFile(service, value, options) {
  requireThat(typeof value.path === 'string' && /\.md$/i.test(value.path), 'Choose a Markdown file.');
  const issueId = resolveIssueNumber(service, value.issue);
  const file =
    value.evidence === 'project'
      ? service.readShownFile((await openProjectEvidence(service, null, value.path)) ?? value.path, options)
      : await flows(service).file(issueId, value.path, value.artifact, options);
  return { file, issueId };
}

async function markdownDiscussion(service, value) {
  let ownership;
  if (value.issue) {
    const { file, issueId } = await issueMarkdownFile(service, value);
    ownership = { kind: 'markdown', path: file.path, ...(value.evidence !== 'project' && { issueId }) };
  } else ownership = new SidebarFiles(service.root).markdownOwner(value);
  return { ownership, title: basename(ownership.path) };
}

async function markdownFileLocation(service, value) {
  const files = new SidebarFiles(service.root);
  if (!value.issue) return files.markdownLocation(value);
  const { file, issueId } = await issueMarkdownFile(service, value, { includeAbsolutePath: true });
  return { absolutePath: file.absolutePath, sidebar: files.sidebarLocation(file.absolutePath), issueId };
}

async function revealMarkdownFile(service, value) {
  const { absolutePath } = await markdownFileLocation(service, value);
  return revealMarkdownInFinder(absolutePath);
}

async function markdownDiscussAction(service, value) {
  const { ownership, title } = await markdownDiscussion(service, value);
  requireThat(
    ['create', 'send', 'stop', 'retry', 'resume', 'draft', 'settings', 'edit-queued', 'remove-queued'].includes(
      value.action
    ),
    'Choose a Markdown chat action.'
  );
  return projectDiscuss(service).action(
    {
      ...value,
      ...(value.action === 'create' && { requestId: 'markdown-' + digest(ownership.path) }),
      ...(['send', 'edit-queued'].includes(value.action) && {
        markdownDraft: markdownDraft(value.issue ? { ...value.markdownDraft, writable: false } : value.markdownDraft),
      }),
    },
    { ownership, title }
  );
}

async function markdownSidebarAction(service, value) {
  if (value.action === 'preview-flow') return previewFlowDefinition(value.text, flows(service).catalog.read().entries);
  if (value.action === 'reveal-markdown') return revealMarkdownFile(service, value);
  if (value.action === 'draft-skill') {
    const source =
      value.skill && (await projectDiscussionSkills(projectDiscuss(service))).find(({ name }) => name === value.skill);
    requireThat(!value.skill || source, 'Choose an available skill to copy.');
    const stat = source && lstatSync(source.path, { throwIfNoEntry: false });
    requireThat(!source || (stat?.isFile() && stat.size <= 128000), 'Choose a skill under 128 KB.');
    return {
      path: 'skills/' + value.name + '/SKILL.md',
      text: skillDraft(value.name, source ? readFileSync(source.path, 'utf8') : undefined),
    };
  }
  return new SidebarFiles(service.root).change(value);
}

function nightDiscussOwner(service, id) {
  const run = flows(service).overnight.projectRun(id);
  requireThat(!run.hiddenAt, 'Choose a visible overnight run.');
  return { kind: 'night', runId: run.id };
}

function nightDiscussAction(service, value) {
  const ownership = nightDiscussOwner(service, value.runId);
  requireThat(
    !['close', 'delete-note', 'open-skill-extension'].includes(value.action),
    'Use the overnight planner to manage this run.'
  );
  return projectDiscuss(service).action(value, { ownership });
}

const queueMutations = new Set([
  '/api/issue-storage-migrate',
  '/api/folder-delete',
  '/api/project-worktree-cleanup',
  '/api/project-local-branch-cleanup',
  '/api/project-remote-branch-cleanup',
  '/api/project-archive-deletion',
]);

function actionIntent(service, value) {
  return service.intents?.get(value.token) ?? {};
}

function arrayValue(value) {
  return Array.isArray(value) ? value : [];
}

function numberedIssueIds(service, value) {
  return arrayValue(value.issueNumbers)
    .filter(Number.isSafeInteger)
    .map((number) => resolveIssueNumber(service, String(number)));
}

function mutationIssueIds(service, path, value) {
  const intent = actionIntent(service, value);
  const investigationId = path === '/api/project-home-action' ? value.id : null;
  const ids = [
    value.issueId,
    value.input?.issueId,
    intent.issueId,
    intent.input?.issueId,
    value.subIssueId,
    ...(path === '/api/boss-batch-membership' ? [value.batchIssueId] : []),
    investigationId,
    ...numberedIssueIds(service, value),
    ...arrayValue(value.issueIds),
    ...(path === '/api/project-issue-deletion' ? arrayValue(value.selected).map((row) => row?.id) : []),
  ];
  return [...new Set(ids)].filter((id) => typeof id === 'string' && /^[\w-]+$/.test(id));
}

const independentActions = new Set([
  '/api/chat-notification',
  '/api/investigation-report-read',
  '/api/ai-provider-enabled',
  '/api/ai-providers',
  '/api/ai-provider-action',
  '/api/server-pause',
  '/api/server-play',
  '/api/server-restart',
  '/api/server-auto-restart-retry',
  '/api/server-cancel-restart',
]);

const localActions = new Map([
  ['/api/github-issues', ['view-all']],
  [
    '/api/issue-store-action',
    [
      'configure',
      'test',
      'test-postgres-server',
      'create-postgres-database',
      'test-s3-environment',
      'test-draft-connection',
      'remove-connection',
    ],
  ],
  ['/api/project-settings', ['save-git', 'test-git', 'test-github-issues', 'save-run-capacity', 'save-auto-restart']],
  ['/api/local-notes-action', ['configure', 'create', 'edit', 'complete', 'delete', 'move']],
  ['/api/closure-review', ['review', 'reopen', 'tutorial']],
]);

function activeFlowControl(service, path, value) {
  return (
    path === '/api/flow-action' && ['stop', 'pause'].includes(value.action) && service.flows?.active.has(value.issueId)
  );
}

function skipsStoreAdmission(service, path, value) {
  return (
    independentActions.has(path) ||
    localActions.get(path)?.includes(value.action) ||
    localRunControl(service, path, value) ||
    activeFlowControl(service, path, value)
  );
}

async function prepareStoreMutation(service, path, value) {
  if (skipsStoreAdmission(service, path, value)) return;
  if (path === '/api/issue-store-action') return ensureProjectStores(service, { allowPending: true });
  if (path === '/api/flow-action') return prepareFlowActionStores(service, value);
  if (path === '/api/issue-capture') return ensureProjectStores(service);
  const issueIds = mutationIssueIds(service, path, value);
  const fresh = queueMutations.has(path) || (!cachedIssueActions.has(path) && issueIds.length > 0);
  await ensureProjectStores(service, { fresh, display: !fresh, issueIds });
}

function storeReadNeeded(path, query) {
  if (path === '/api/issue-stores') return query.has('issueId');
  return [
    '/api/issue-store-recovery',
    '/api/flow',
    '/api/merge-repair-history',
    '/api/flow-files',
    '/api/flow-file',
    '/api/shown-file',
    '/api/queue',
    '/api/project-issues',
    '/api/issue',
    '/api/issue-report',
    '/api/issue-storage',
    '/api/issue-storage-report',
    '/api/issue-closure',
    '/api/project-home',
    '/api/closure-review',
    '/api/project-discuss',
    '/api/chat-context',
    '/api/issue-discuss',
    '/api/markdown-discuss',
    '/api/night-discuss',
    '/api/boss-chat',
    '/api/investigation-reports',
  ].includes(path);
}

async function storeAction(service, value) {
  service.testStoreConnection ||= (storeId) => testStoreConnection(service, storeId);
  const result = await handleStoreAction(service, value);
  if (value.action === 'move-role') await ensureProjectStores(service, { fresh: true });
  if (['move-issue', 'resume-move'].includes(value.action))
    await ensureProjectStores(service, { fresh: true, issueIds: result.issues.map(({ id }) => id) });
  return result;
}

function retainCloseAdmission(service, value, error, reviewProof) {
  if (isFlowDecision(value, 'close'))
    flows(service).waitForClose(value.issueId, error, { input: value, reviewRequired: Boolean(reviewProof) });
}

async function mutation(service, path, value, onStorageProgress, origin, signal) {
  requireLiveMutation(service, path);
  await prepareStoreMutation(service, path, value).catch((error) => {
    if (path === '/api/issue-decision') retainCloseAdmission(service, value, error);
    throw error;
  });
  requireFlowIdle(service, path, value);
  await requireEditableMutation(service, path, value);
  if (!mayFinishWhilePaused(path, value)) service.serverControl?.allow(path, value);
  const routes = {
    '/api/github-issues': () =>
      (service.githubIssueFolders ??= new GitHubIssueFolders(service, { flows: () => flows(service) })).action(value),
    '/api/issue-store-recovery': () => recoverOwnership(service, value),
    '/api/issue-store-action': () => storeAction(service, value),
    '/api/ai-text-bro': () => simplifyAIText(service, value),
    '/api/local-notes-action': () => localNoteAction(service, value, () => projectDiscuss(service)),
    '/api/project-discuss-action': () => projectDiscuss(service).action(value),
    '/api/chat-notification': () => hideChatNotification(projectDiscuss(service), value),
    '/api/boss-action': () => bossAction(service, value),
    '/api/boss-batch-kill': () => {
      flows(service);
      return killBossBatch(service, value);
    },
    '/api/boss-batch-membership': () => {
      flows(service);
      return changeBossBatchMembership(service, value);
    },
    '/api/night-discuss-action': () => nightDiscussAction(service, value),
    '/api/report-discuss-action': () => reportChatAction(service, value),
    '/api/issue-discuss-action': () => issueDiscussAction(service, value, origin),
    '/api/folder-discuss-action': () => folderDiscussAction(service, value),
    '/api/investigation-report-read': () =>
      new InvestigationReports(service.root).markRead(value.id, factoryUser.getStore()),
    '/api/investigation-report-delete': async () => {
      const reports = new InvestigationReports(service.root);
      await stageReportDeletionAssets(service, value.ids);
      return reports.deleteReports(value.ids);
    },
    '/api/project-home-action': () => projectHome(service).action(value),
    '/api/project-worktree-cleanup': () => worktreeCleanup(service).apply(value),
    '/api/project-remote-branch-cleanup': () => remoteBranchCleanup(service).apply(value),
    '/api/project-local-branch-cleanup': () => localBranchCleanup(service).apply(value),
    '/api/project-archive-deletion': () => archiveDeletion(service).apply(value),
    '/api/project-issue-deletion': () => deleteProjectIssues(service, flows(service), value, onStorageProgress),
    '/api/folder-settings': () => changeFolderSettings(service, value),
    '/api/folder-strategies': () => {
      service.ownServer();
      return changeFolderStrategy(service.root, value);
    },
    '/api/folder-delete': () => flows(service).deleteFolder(value),
    '/api/sidebar-files-action': () => markdownSidebarAction(service, value),
    '/api/markdown-discuss-action': () => markdownDiscussAction(service, value),
    '/api/ai-providers': () => {
      service.ownServer();
      return saveProviderSettings(service.root, value);
    },
    '/api/ai-provider-enabled': () => {
      service.ownServer();
      return changeProviderEnabled(service.root, value);
    },
    '/api/ai-provider-action': () => {
      service.ownServer();
      assertProviderActive(service.root, value.provider);
      return runProviderAction(service.root, value, { hosted: service.hosted || Boolean(openAiOperator.getStore()) });
    },
    '/api/releases/preview': () => service.releases.preview(value),
    '/api/releases/confirm': () => service.releases.confirm(value, process.env.FACTORY_PUBLIC_ORIGIN || origin),
    '/api/releases/retry': () => service.releases.retry(value),
    '/api/flow-library': () => {
      service.ownServer();
      return flowLibrary(service.root, value);
    },
    '/api/skill-collections': () => {
      service.ownServer();
      return skillCollections(service.codex, service.root, value, {
        hosted: service.hosted || Boolean(openAiOperator.getStore()),
      });
    },
    '/api/project-settings': () => changeProjectSettings(service, value),
    '/api/project-app': () => (service.projectApp ||= createProjectApp(service)).action(value),
    '/api/project-preferences': () => saveProjectPreferences(service, value),
    '/api/project-settings-initialize': () => initializeProjectLifecycle(service, value),
    '/api/ui-sources': () => {
      service.ownServer();
      return viewSources(service).edit(value.id, value.revision, value.label);
    },
    '/api/flow-action': () => {
      const apply = () => flows(service).action(value, { storesReady: true, manual: true });
      if (value.action === 'capture' && value.note)
        return captureNote(service, value, apply, () => projectDiscuss(service));
      return apply();
    },
    '/api/native-chat-prepare': () => {
      service.ownServer();
      return prepareNativeChat(service.root, value);
    },
    '/api/shared-queue-refresh': () => {
      service.ownServer();
      return { warning: service.sharedIssues?.refresh(true) };
    },
    '/api/shared-queue-retry': () => {
      service.ownServer();
      return service.sharedIssues?.retry(value.issueId);
    },
    '/api/shared-queue-confirm': () => {
      service.ownServer();
      return service.sharedIssues?.confirm(value.issueId);
    },
    '/api/shared-queue-publish-draft': () => {
      service.ownServer();
      return service.sharedIssues?.publishDraft(value.issueId);
    },
    '/api/shared-queue-handoff': () => {
      service.ownServer();
      return service.sharedIssues?.handoff(value.issueId);
    },
    '/api/shared-queue-recover': () => {
      service.ownServer();
      requireThat(value.confirmedStopped === true, 'Confirm the previous runner has stopped.');
      return service.sharedIssues?.recover(value.issueId);
    },
    '/api/issue-storage-migrate': () => {
      service.ownServer();
      return { moved: migrateClosedIssues(service.root).length };
    },
    '/api/issue-storage-move': () => moveIssueStorage(service, value, onStorageProgress),
    '/api/issue-report-reveal': () => revealIssueReport(service, value.issueId),
    '/api/issue-storage-open-folder': async () => {
      requireThat(process.platform === 'darwin', 'Finder is available on macOS.');
      const folder = issueStorageDirectory(service.root, value.location);
      mkdirSync(folder, { recursive: true });
      await promisify(execFile)(
        '/usr/bin/open',
        ['-a', 'Finder', issueStorageDirectory(service.root, value.location)],
        {
          timeout: 5000,
        }
      );
      return { opened: true };
    },
    '/api/issue-capture': () => service.captures.save(value),
    '/api/issue-cleanup-preview': () => previewIssueCleanup(service, value.issueId, value.resolution),
    '/api/issue-cleanup-identities': () =>
      issueCleanupIdentities(
        value.flow ? flows(service).cleanupContext(value.issueId) : service,
        value.issueId,
        value.resolution
      ),
    '/api/issue-cleanup-resource': () =>
      previewIssueCleanupResource(
        value.flow ? flows(service).cleanupContext(value.issueId) : service,
        value.issueId,
        value.resourceId,
        value.resolution
      ),
    '/api/issue-cleanup-retry': () => startIssueCleanupRetry(service, value.issueId, value.resourceId || null),
    '/api/issue-worktree-delete': () => deleteIssueWorktree(service, value),
    '/api/server-pause': () => service.serverControl.pause(),
    '/api/server-play': () => service.serverControl.play(),
    '/api/server-restart': () => service.serverControl.request(value.pull, value.fast),
    '/api/server-auto-restart-retry': async () => {
      requireThat(service.autoRestart, 'This Factory server does not support Auto-restart.');
      await service.autoRestart.retry(value.approvedRevision);
      return service.serverControl.status();
    },
    '/api/server-cancel-restart': () => service.serverControl.cancel(),
    '/api/background-job': () => controlBackgroundJob(service, value),
    '/api/server-action': () => controlServerAction(service, value),
    '/api/issue-priority': () => changePriority(service, value),
    '/api/project-issues-bulk-edit': () => editProjectIssues(service, value, projectHome(service)),
    '/api/implementation-order': () => changeImplementationOrder(service, value),
    '/api/issue-folder-create': () => {
      service.ownServer();
      const queue = readQueue(service.root);
      return createIssueFolder(service.root, queue.issues, value);
    },
    '/api/issue-folder-assign': () => {
      service.ownServer();
      const queue = readQueue(service.root);
      return assignIssueFolder(service.root, queue.issues, value);
    },
    '/api/acceptance-preview': () =>
      previewAcceptance(flows(service), value.issueIds, signal, value.withoutAcceptance === true),
    '/api/acceptance-close': () =>
      closeReady(flows(service), value, (input, proof) => closeReviewedIssue(service, input, proof), signal),
    '/api/acceptance-checks': () => approveChecks(flows(service), value),
    '/api/issue-decision': () => decideIssueAndCleanup(service, value),
    '/api/closure-review': () => closureReviewAction(service, value),
  };
  if (Object.hasOwn(routes, path)) return routes[path]();
  throw Error('Unknown operation. No action was taken.');
}
function restartProbe(request, server) {
  return (
    request.method === 'GET' &&
    request.url === '/api/health' &&
    request.headers['x-factory-probe'] === server.instanceId
  );
}

export function createFactoryServer(service, options = {}) {
  const accountOrigin = projectAccountOrigin(
    options.projectAccountOrigin ?? process.env.FACTORY_PROJECT_ACCOUNT_ORIGIN
  );
  service.releases = projectReleases(service, options.releases);
  service.serverControl = serverControl(service, options.restart);

  service.sharedChatToolOptions = { flows: () => flows(service), home: () => projectHome(service) };
  const token = randomBytes(32).toString('hex');
  const hosted = options.hosted === undefined ? hostedSettings(process.env) : options.hosted;
  if ((service.hosted || hosted) && service.reviewMode !== 'preview')
    service.selectedViews = selectedFlowViews(service);
  service.flowChanges = createFlowChanges(service.root, options.onSourceFileChange, service.selectedViews?.invalidate, {
    backgroundCheckout: Boolean(service.selectedViews) && process.platform === 'linux',
    invalidateCheckout: (id) => service.flows?.observer?.invalidateDisplay?.(id),
  });
  service.developerSession = developerSessions(options.developerAccounts);
  const deviceRoute = codexDeviceRoutes(service, hosted, body);
  const mcp = remoteMcpRoute(
    service,
    options.remoteMcp ?? remoteMcpSettings(process.env, hosted),
    remoteIssueControls(service),
    body
  );
  const server = createServer(async (request, response) => {
    if (service.verifyingRestart && !restartProbe(request, server)) {
      response.statusCode = 503;
      return response.end();
    }
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const projectIssueEmbed = request.method === 'GET' && request.url.split('?')[0] === '/project-issues';
    const projectIssueRequestEmbed =
      request.method === 'GET' && request.url.startsWith('/?embed=project-issue-request');
    const parent = process.env.FACTORY_PARENT_ORIGIN;
    const ancestor = /^http:\/\/127\.0\.0\.1:\d+$/.test(parent) ? parent : "'none'";
    const accountFrameOrigin = frameAccountOrigin(request, projectIssueRequestEmbed, accountOrigin);
    response.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors ${projectIssueEmbed || projectIssueRequestEmbed ? "'self'" : ancestor}; base-uri 'none'; form-action 'self'${accountFrameSource(accountFrameOrigin)}`
    );
    try {
      if (request.url === '/factory-device') return await deviceRoute(request, response);
      const remote = mcp(request, response);
      if (remote) return await remote;
      const gate = admitFactoryRequest({
        method: request.method,
        url: request.url,
        host: request.headers.host,
        identity: request.headers['x-amzn-oidc-identity'],
        port: server.address().port,
        hosted,
      });
      if (gate.health) {
        response.statusCode = 204;
        response.setHeader('X-Factory-Instance', server.instanceId);
        return response.end();
      }
      if (!gate.ok) {
        response.statusCode = gate.status;
        response.setHeader('Content-Type', 'application/json');
        return response.end(JSON.stringify({ error: gate.message }));
      }
      response.setHeader('X-Factory-Instance', server.instanceId);
      const operator = gate.audience === 'public' ? { ...browserOperator(request), service } : null;
      const user = service.developerSession.user(request, operator?.operatorId);
      await factoryUser.run(user, () =>
        openAiOperator.run(operator, () =>
          respond(
            service,
            request,
            response,
            token,
            server.address().port,
            accountFrameOrigin,
            gate.actionOrigin,
            hosted
          )
        )
      );
    } catch (error) {
      response.statusCode = 400;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ error: error.message }));
    }
  });
  server.instanceId = randomBytes(16).toString('hex');
  if (service.reviewMode !== 'preview') {
    if (options.restart) service.autoRestart = createBossAutoRestart(service, options.bossSpeech);
    attachFixer(service, server.instanceId, options.fixer);
  }
  service.telemetry = options.telemetry ?? createFactoryTelemetry(service, server.instanceId);
  let stopBoss, stopJobs;
  let releaseTimer;
  server.once('listening', async () => {
    if (options.verifyRestart) await options.verifyRestart();
    service.telemetry.start();
    if (service.reviewMode !== 'preview') {
      releaseTimer = setInterval(() => {
        void service.releases.tick().catch((error) => console.warn('Release delivery: ' + error.message));
      }, 5000);
      releaseTimer.unref();
    }
    const url = options.restart ? 'http://127.0.0.1:' + server.address().port : undefined;
    stopBoss = startBossRuntime(service, () => flows(service), options.fixer?.manual, url);
    const ready = service.autoRestart?.ready((playbacks) => flows(service).resumeRestartPlaybacks(playbacks));
    void Promise.resolve(ready)
      .then(() => {
        if (server.listening && service.reviewMode !== 'preview')
          stopJobs = startDeletionJobs(service, () => flows(service));
      })
      .catch((error) => console.warn('Factory restart verification: ' + error.message));
  });
  server.once('close', () => {
    flushDiagnosticActivity();
    service.fixer?.close();
    stopJobs?.();
    stopBoss?.();
    clearInterval(releaseTimer);
    void service.telemetry.close();
    service.flowChanges.close();
    service.serverControl.close();
    void closeProjectStores(service);
  });
  return server;
}

function browserOperator(request) {
  const match = /(?:^|;\s*)factory_codex_browser=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '');
  return {
    operatorId: request.headers['x-amzn-oidc-identity'],
    browserId: match?.[1] || randomBytes(32).toString('hex'),
  };
}

async function operatorStatus(service, panel) {
  if (!openAiOperator.getStore()) return {};
  const result = { openAi: await checkedOpenAiView(service) };
  if (panel && panel !== result.openAi.machine) result.panel = await checkedOpenAiView(service, panel);
  return result;
}
function remoteIssueControls(service) {
  return {
    flows: () => flows(service),
    close: (value, proof) => closeReviewedIssue(service, value, proof),
    archive: (value) => mutation(service, '/api/issue-storage-move', value),
    requireEditable: (path, value) => requireEditableMutation(service, path, value),
  };
}

function attachFixer(service, generation, options) {
  const coordination = async () => (await ensureProjectStores(service, { display: true })).coordination;
  service.fixer = createFixerRuntime(service, {
    generation,
    openFlows: () => flows(service),
    onMessage: (assignment, event) => recordFixerMessage(projectDiscuss(service), assignment, event),
    onCompletion: async (assignment) => recordFixerCompletion(await coordination(), assignment),
    onRestart: async (restart) => recordFixerRestart(await coordination(), restart),
    advise: options?.advise,
    now: options?.now,
  });
}

function projectAccountOrigin(value) {
  if (!value) return '';
  const parsed = z
    .url({ protocol: /^http$/, hostname: /^127\.0\.0\.1$/ })
    .refine((url) => URL.parse(url)?.origin === url)
    .safeParse(value);
  requireThat(
    parsed.success,
    'FACTORY_PROJECT_ACCOUNT_ORIGIN must be the origin of the trusted Timey server on http://127.0.0.1.'
  );
  return parsed.data;
}

function frameAccountOrigin(request, projectIssueRequestEmbed, origin) {
  if (request.method !== 'GET' || projectIssueRequestEmbed || !/^\/(?:flow)?(?:\?|$)/.test(request.url)) return '';
  return origin;
}

function accountFrameSource(origin) {
  return origin ? `; frame-src 'self' ${origin}` : '';
}

async function respond(service, request, response, token, port, accountOrigin, actionOrigin, hosted) {
  if (isPage(request)) return page(service, request, response, token, port, accountOrigin, actionOrigin, hosted);
  authorize(request, token, port, actionOrigin);
  const url = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'GET' && url.pathname === '/api/flow-changes')
    return service.flowChanges.subscribe(response, resolveIssueNumber(service, url.searchParams.get('issue')));
  response.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/api/developer-session')
    return service.developerSession.handle(request, response, body, actionOrigin.startsWith('https:'));
  if (request.method === 'POST' && url.pathname === '/api/codex-device') {
    requireThat(hosted && request.headers.host === hosted.host, 'Open the hosted Factory page to pair a device.');
    const browserId = /(?:^|;\s*)factory_codex_browser=([\w-]+)(?:;|$)/.exec(request.headers.cookie || '')?.[1];
    return response.end(
      JSON.stringify(
        service.codexDevices.browser(request.headers['x-amzn-oidc-identity'], browserId, await body(request))
      )
    );
  }
  if (request.method === 'GET') return readResource(service, request, response, token);
  if (request.method === 'POST') return respondToAction(service, request, response, url.pathname);
  response.statusCode = 405;
  response.end(JSON.stringify({ error: 'Unsupported method' }));
}

async function streamingIssueStorageAction(service, request, response) {
  response.setHeader('Content-Type', 'application/x-ndjson');
  try {
    const result = await postedAction(service, request, (progress) => {
      if (!response.destroyed) response.write(JSON.stringify({ progress }) + '\n');
    });
    return JSON.stringify(result) + '\n';
  } catch (error) {
    if (!response.headersSent) throw error;
    return JSON.stringify({ error: error.message }) + '\n';
  }
}

const mutationNotifications = new Map([
  ['/api/ui-sources', 'sources'],
  ['/api/flow-action', 'flow'],
  ['/api/issue-storage-move', 'flow'],
  ['/api/project-issue-deletion', 'flow'],
  ['/api/issue-capture', 'flow'],
  ['/api/closure-review', 'flow'],
]);

async function respondToAction(service, request, response, path) {
  const stream =
    ['/api/issue-storage-move', '/api/project-issue-deletion'].includes(path) &&
    request.headers.accept === 'application/x-ndjson';
  const content = stream
    ? await streamingIssueStorageAction(service, request, response)
    : JSON.stringify(await postedAction(service, request, undefined, response));
  const topic = mutationNotifications.get(path);
  if (topic) service.flowChanges.notify(topic);
  return response.end(content);
}
async function withOperatorConnection(service, html) {
  const initial = JSON.stringify(await checkedOpenAiView(service)).replaceAll('<', '\\u003c');
  return html.replace(
    '<!-- operator-connection -->',
    () => '<script type="application/json" id="openai-initial">' + initial + '</script>'
  );
}

async function page(service, request, response, token, port, accountOrigin, actionOrigin, hosted) {
  const url = new URL(request.url, actionOrigin);
  if (url.pathname === '/factory/reports') {
    url.searchParams.set('projectTab', 'reports');
    response.writeHead(302, { Location: '/?' + url.searchParams });
    return response.end();
  }
  const session = sessionCookie(port, token, hosted);
  const operator = openAiOperator.getStore();
  response.setHeader(
    'Set-Cookie',
    operator
      ? [
          session,
          'factory_codex_browser=' +
            operator.browserId +
            '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000',
        ]
      : session
  );
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  const pages = {
    '/decision-prototype': 'decision-prototype.html',
    '/native-chat': 'native-chat.html',
    '/project-issues': 'project-issues.html',
  };
  const name = pages[url.pathname] ?? 'flow.html';
  if (name === 'flow.html') {
    const policy = response.getHeader('Content-Security-Policy');
    response.setHeader('Content-Security-Policy', `${policy}; img-src 'self' data:`);
  }
  const html = pageHtml(service, name, url.searchParams).replace(
    'data-factory-instance=""',
    `data-factory-instance="${response.getHeader('X-Factory-Instance')}"`
  );
  const connectionPage =
    operator && name === 'flow.html' && service.reviewMode !== 'preview'
      ? await withOperatorConnection(service, html)
      : html;
  if (!accountOrigin) return response.end(connectionPage);
  const query = new URLSearchParams({ factoryOrigin: actionOrigin });
  const frame = `<iframe title="Timey account" src="${accountOrigin}/auth/factory-account?${query}" height="40" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"></iframe><script src="/project-account-ui.js" defer></script>`;
  response.end(connectionPage.replace('<!-- project-account -->', frame));
}
function pageHtml(service, name, params) {
  const source = readFileSync(join(uiDirectory(service), name), 'utf8').replace(
    '<!-- factory-revision -->',
    revisionButton(service)
  );
  if (!['flow.html', 'project-issues.html'].includes(name)) return source;
  const numbers = JSON.stringify(displayNumbers(service.root)).replaceAll('<', '\\u003c');
  const page = source.replace(
    '</head>',
    () => '<script type="application/json" id="factory-issue-numbers">' + numbers + '</script></head>'
  );
  if (name !== 'flow.html') return page;
  const initial = initialIssueScript(service, params);
  const html = page.replace('<!-- factory-initial-issue -->', () => initial);
  return initial ? html.replaceAll(' data-issue-secondary-style', ' data-issue-secondary-style media="print"') : html;
}

function initialIssueScript(service, params) {
  const reference = params.get('issue');
  if (!reference || ['embed', 'projectTab', 'chat'].some((key) => params.has(key))) return '';
  try {
    const snapshot = readInitialIssueView(service, resolveIssueNumber(service, reference));
    const json = JSON.stringify(snapshot).replaceAll('<', '\\u003c');
    return '<script type="application/json" id="factory-initial-issue">' + json + '</script>';
  } catch {
    return '';
  }
}
function revisionButton(service) {
  const revision = service.runtimeIdentity?.revision;
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision ?? '')) return '';
  return `<button class="small-button" id="factory-revision" type="button" data-revision="${revision}" aria-label="Copy Factory revision ${revision}" title="Copy ${revision}">${revision.slice(0, 7)}</button>`;
}

function displayRead(url) {
  return url.pathname !== '/api/issue-store-recovery';
}

function scopedReadIds(service, url) {
  const selector = {
    '/api/flow': 'issue',
    '/api/merge-repair-history': 'issue',
    '/api/issue': 'issue',
    '/api/issue-report': 'issue',
    '/api/issue-closure': 'issue',
    '/api/issue-store-recovery': 'issueId',
  }[url.pathname];
  const id = selector && url.searchParams.get(selector);
  return id ? [resolveIssueNumber(service, id)] : undefined;
}

async function read(service, request, response, owner) {
  const started = performance.now();
  const url = new URL(request.url, 'http://127.0.0.1');
  if (service.reviewMode !== 'preview' && storeReadNeeded(url.pathname, url.searchParams))
    await ensureProjectStores(service, {
      fresh: url.searchParams.get('refresh') === 'true' || !displayRead(url),
      allowPending: url.pathname === '/api/issue-stores',
      allowCached: true,
      display: displayRead(url),
      issueIds: scopedReadIds(service, url),
    });
  const selectedIssue = url.searchParams.get('issue');
  const conversation = url.searchParams.get('conversation');
  const issue = (value) => resolveIssueNumber(service, value);
  const routes = {
    '/api/issue-store-recovery': () => readOwnership(service, Object.fromEntries(url.searchParams)),
    '/api/issue-stores': () => issueStoresView(service, Object.fromEntries(url.searchParams)),
    '/api/issue-store-disk-usage': () => postgresDiskUsage(service, url.searchParams.get('store')),
    '/api/folder-settings': () => {
      flows(service);
      return folderSettingsView(service.root, Object.fromEntries(url.searchParams));
    },
    '/api/folder-strategies': () => folderStrategies(service.root, url.searchParams.get('folder')),
    '/api/folder-delete-preview': () => flows(service).previewFolderDeletion(Object.fromEntries(url.searchParams)),
    '/api/sidebar-files': () => new SidebarFiles(service.root).index(),
    '/api/sidebar-directory': () => new SidebarFiles(service.root).directory(Object.fromEntries(url.searchParams)),
    '/api/sidebar-file': () => new SidebarFiles(service.root).file(Object.fromEntries(url.searchParams)),
    '/api/markdown-file-location': () => markdownFileLocation(service, Object.fromEntries(url.searchParams)),
    '/api/ai-provider-status': async () => ({
      ...(readProviderConfig(service.root) ? await providerSettings(service.root) : { providers: [] }),
      ...(await operatorStatus(service, url.searchParams.get('panel'))),
    }),
    '/api/ai-providers': () => ({
      ...providerSettings(service.root, { initialize: service.reviewMode !== 'preview' }),
      browserLoginAvailable: !service.hosted && !openAiOperator.getStore() && service.reviewMode !== 'preview',
    }),
    '/api/releases': () => service.releases.view(url.searchParams),
    '/api/flow-library': () => flowLibrary(service.root, { action: 'list' }),
    '/api/project-settings': () => readProjectSettingsOverview(service),
    '/api/project-run-capacity': () => runCapacitySettings(service),
    '/api/project-app': () => (service.projectApp ||= createProjectApp(service)).view(),
    '/api/project-asset-storage': () =>
      url.searchParams.has('status')
        ? projectAssetStorageStatus(service, url.searchParams.get('refresh') === 'true')
        : projectAssetStorage(service),
    '/api/project-asset-reference': () =>
      s3ReferenceStatus(service, {
        sha256: url.searchParams.get('sha256'),
        bytes: Number(url.searchParams.get('bytes') ?? NaN),
      }),
    '/api/project-preferences': () => readProjectPreferences(service.root),
    '/api/project-home': () => projectHome(service).view(),
    '/api/unread-reports': () => new InvestigationReports(service.root).unread(factoryUser.getStore()),
    '/api/investigation-reports': () => {
      const reports = new InvestigationReports(service.root);
      const id = url.searchParams.get('report');
      if (!id) return { reports: reports.list() };
      const report = reports.read(id);
      return {
        report,
        unread: reports.isUnread(id, factoryUser.getStore()),
        createdIssues: investigationCreatedIssues(projectIssueRecords(service.root), report.source),
        reports: reports.list().filter((entry) => entry.source.issueId === report.source.issueId),
      };
    },
    '/api/report-discuss': () =>
      reportDiscussionView(
        projectDiscuss(service),
        new InvestigationReports(service.root).read(url.searchParams.get('report'))
      ),
    '/api/local-notes': () => (service.localNotes ??= new LocalNotes(service.root)).sidebar(),
    '/api/project-worktree-cleanup': () => worktreeCleanup(service).preview(url.searchParams.get('ref')),
    '/api/project-remote-branch-cleanup': () => remoteBranchCleanup(service).preview(),
    '/api/project-local-branch-cleanup': () => localBranchCleanup(service).preview(url.searchParams.get('ref')),
    '/api/project-archive-deletion': () => archiveDeletion(service).preview(),
    '/api/chat-search': () => searchChats(projectDiscuss(service), url.searchParams),
    '/api/chat-index': () => discussChatIndex(projectDiscuss(service)),
    '/api/merge-diagnostics': () => mergeDiagnostics(service, url.searchParams),
    '/api/boss-chat': () => bossView(service),
    '/api/boss-branches': () => bossBranches(service),
    '/api/issue-discuss': () => issueDiscussView(service, issue(selectedIssue), conversation),
    '/api/folder-discuss': () => {
      const discussion = folderDiscussion(service, Object.fromEntries(url.searchParams));
      return projectDiscuss(service).view(
        discussion.ownership.folderId ? conversation : undefined,
        discussion.ownership
      );
    },
    '/api/night-discuss': () =>
      discussView(service, conversation, nightDiscussOwner(service, url.searchParams.get('run'))),
    '/api/project-discuss': () => discussView(service, conversation),
    '/api/chat-context': () => {
      const details = url.searchParams.get('details') === 'true';
      const automate = url.searchParams.get('automate');
      if (automate) {
        const { threadId, contextPath } = projectHome(service).automateMe.selected(automate);
        return chatContext(threadId, contextPath, null, details);
      }
      return discussionContext(projectDiscuss(service), conversation, details);
    },
    '/api/markdown-discuss': async () => {
      const { ownership } = await markdownDiscussion(service, Object.fromEntries(url.searchParams));
      return projectDiscuss(service).view(conversation, ownership);
    },
    '/api/project-discuss-skills': async () => {
      const skills = await projectDiscussionSkills(
        projectDiscuss(service),
        url.searchParams.get('model') || undefined,
        url.searchParams.get('conversation')
      );
      const choices = readClarificationSkills(service.root);
      return {
        skills,
        ...(url.searchParams.get('all') === 'true' && { designCatalog: designCatalog(service.root) }),
        userSkills: projectUserSkills(service.root).map(({ name }) => name),
        setup: skillSetup(
          skills,
          url.searchParams.get('all') === 'true'
            ? undefined
            : choices.filter((entry) => entry.kind === 'skill').map((entry) => entry.skill),
          service.root,
          Object.fromEntries(choices.filter((entry) => entry.source).map((entry) => [entry.name, entry.source]))
        ),
      };
    },
    '/api/investigation': () =>
      projectHome(service).investigations.issueView(new URL(request.url, 'http://localhost').searchParams.get('issue')),
    '/api/ui-sources': () => ({ ...viewSources(service).update(), editable: service.reviewMode !== 'preview' }),
    '/api/issue-folder-options': () => flows(service).folders(),
    '/api/issue-folder-default': () => {
      flows(service);
      try {
        return { folder: defaultIssueFolder(service.root).name };
      } catch (error) {
        return { folder: null, error: error.message };
      }
    },
    '/api/flow': async () => {
      const sidebarOnly = !selectedIssue && url.searchParams.get('view') === 'sidebar';
      const workflow = flows(service);
      const id = issue(selectedIssue);
      const options = {
        sidebarOnly,
        requestOnly: url.searchParams.get('view') === 'request',
        selectedOnly: url.searchParams.get('view') === 'selected',
        refresh: url.searchParams.get('refresh') === 'true',
      };
      const result = service.selectedViews
        ? await service.selectedViews.read(id, options, response)
        : await workflow.view(id, options);
      if (sidebarOnly) return result;
      const catalogRevision = digest(JSON.stringify(result.catalog));
      if (url.searchParams.get('catalogRevision') === catalogRevision) delete result.catalog;
      return { ...result, catalogRevision };
    },
    '/api/flow-files': () => flows(service).files(issue(selectedIssue)),
    '/api/merge-repair-history': () => flows(service).mergeRepairHistory(issue(selectedIssue)),
    '/api/flow-file': () => {
      const owner = issue(selectedIssue);
      const path = url.searchParams.get('path');
      const sha256 = url.searchParams.get('sha256');
      return sha256 ? flows(service).proofFile(owner, path, sha256) : flows(service).file(owner, path);
    },
    '/api/native-chat': () => nativeChatStatus(service.root, issue(url.searchParams.get('issue'))),
    '/api/runtime': () => ({ ...runtimeInfo(service), server: service.serverControl.status() }),
    '/api/server-status': () => serverStatus(service),
    '/api/server-heap': () => {
      const { used_heap_size: usedBytes, heap_size_limit: limitBytes } = getHeapStatistics();
      return { usedBytes, limitBytes };
    },
    '/api/github-calls': readGitHubCalls,
    '/api/postgres-calls': readPostgresCalls,
    '/api/project-metrics': () => service.telemetry.metrics(url.searchParams),
    '/api/project-tests': () => service.telemetry.tests(url.searchParams),
    '/api/project-local-failures': () => service.telemetry.localFailures(url.searchParams),
    '/api/diagnostic-activity': () =>
      readDiagnosticActivity(url.searchParams.get('group') || url.searchParams.has('issues')),
    '/api/merge-store-failures': () =>
      mergeStoreFailures(
        service.root,
        service.projectStores?.coordination,
        url.searchParams.get('attempt'),
        url.searchParams.get('operation')
      ),
    '/api/codex-quota': async () => {
      if (!providerIsActive(service.root, 'codex')) return { status: 'disabled' };
      const force = url.searchParams.has('refresh');
      const quota = openAiOperator.getStore()
        ? await operatorQuota(service, force)
        : await readCodexQuota({ root: service.root, force });
      return providerIsActive(service.root, 'codex') ? quota : { status: 'disabled' };
    },
    '/api/background-job': () => readBackgroundJob(service, url.searchParams.get('id')),
    '/api/server-actions': () => serverActions(service),
    '/api/document': () => service.readPlan(url.searchParams.get('path')),
    '/api/shown-file': async () => {
      const path = url.searchParams.get('path');
      const artifact = url.searchParams.get('artifact');
      if (artifact) return flows(service).file(issue(selectedIssue), path, artifact);
      return service.readShownFile((await openProjectEvidence(service, null, path)) ?? path);
    },
    '/api/issue-storage': () => storageResponse(service, url.searchParams.get('location')),
    '/api/project-issues': () => projectIssuesResponse(service, url.searchParams),
    '/api/issue-storage-report': () =>
      readIssueStorageReport(service.root, issue(url.searchParams.get('issue')), url.searchParams.get('location')),
    '/api/issue-report': () => service.readSavedReport(issue(url.searchParams.get('issue'))),
    '/api/issue': () => issueResponse(service, owner, issue(selectedIssue)),
    '/api/closure-review': () =>
      url.searchParams.has('screens')
        ? reviewScreens(service.root, url.searchParams.get('screens'))
        : readClosureReview(service),
    '/api/issue-closure': () => {
      const id = issue(selectedIssue);
      const kind = url.searchParams.get('kind');
      if (kind === 'repair') return flows(service).reviewAcceptance(id, false);
      return kind === 'boss-close'
        ? flows(service).reviewAcceptance(id, true)
        : issueClosureContext(service, id, kind === 'reopen');
    },
    '/api/queue': () =>
      selectedIssue
        ? issueResponse(service, owner, issue(selectedIssue))
        : queueListResponse(service, owner, url.searchParams.get('includeClosed') === 'true'),
    '/api/output-history': () =>
      outputHistory(service.store, url.searchParams.get('id'), url.searchParams.get('before')),
    '/api/run': () => savedRun(service, url.searchParams.get('id')),
  };
  if (Object.hasOwn(routes, url.pathname)) {
    const result = await routes[url.pathname]();
    const visible = visibleResult(result, service.pendingIssueDeletions, url.pathname);
    if (url.pathname === '/api/flow') return sendFlow(request, response, visible, started);
    return response.end(JSON.stringify(visible));
  }
  response.statusCode = 404;
  response.end(JSON.stringify({ error: 'Not found' }));
}

function visibleResult(result, pending, path) {
  if (
    !pending?.size ||
    !['/api/flow', '/api/queue', '/api/project-issues', '/api/issue-storage'].includes(path) ||
    !result.issues
  )
    return result;
  return { ...result, issues: result.issues.filter(({ id }) => !pending.has(id)) };
}

async function sendFlow(request, response, result, started) {
  const json = JSON.stringify(result);
  response.setHeader('Vary', 'Accept-Encoding');
  const accepts = (request.headers['accept-encoding'] || '').split(',').some((value) => {
    const match = /^gzip(?:\s*;\s*q=([\d.]+))?$/i.exec(value.trim());
    return match && Number(match[1] ?? 1) > 0;
  });
  let body = json;
  if (accepts && json.length >= 4096) {
    body = await promisify(gzip)(json, { level: 1 });
    response.setHeader('Content-Encoding', 'gzip');
  }
  response.setHeader('Server-Timing', `flow;dur=${(performance.now() - started).toFixed(1)}`);
  response.end(body);
}

function storageResponse(service, location) {
  const result = listIssueStorage(service, location);
  if (location !== 'archive') return result;
  const workflow = flows(service);
  return workflow.badgedList(result, [...workflow.issues(), ...workflow.groups.archivedGroups()]);
}

async function projectIssuesResponse(service, query) {
  const search = query.get('search')?.trim();
  if (query.get('location') !== 'archive')
    return projectIssuesList(service, flows(service), { search, sortByHumanInput: query.get('sort') === 'humanInput' });
  const archive = await storageResponse(service, 'archive');
  if (!search) return archive;
  const reports = archive.issues.map(({ id }) => ({
    id,
    content: readIssueStorageReport(service.root, id, 'archive').content,
  }));
  return { ...archive, ...projectIssueReportMatches(reports, search) };
}

function queueListResponse(service, owner, includeClosed) {
  const result = queueResponse(service.snapshot(owner, { includeClosed }));
  return includeClosed ? flows(service).badgedList(result) : result;
}

async function revealIssueReport(service, issueId) {
  requireThat(process.platform === 'darwin', 'Finder is available on macOS.');
  const { path } = service.readSavedReport(issueId);
  await promisify(execFile)('/usr/bin/open', ['-R', join(service.root, path)], { timeout: 5000 });
  return { opened: true };
}

function reviewReopenAvailable(service, issue) {
  return (
    service.reviewMode !== 'preview' &&
    issue.closed &&
    issue.closure?.reason !== 'fixed-by' &&
    !issue.membership &&
    !service.issueCleanupTasks?.has(issue.id) &&
    !flows(service).closureBusy(issue.id) &&
    !issueHasActiveWork(service, issue.id)
  );
}

function readClosureReview(service) {
  return closureReviewDays(
    service.root,
    (id) => flows(service).issues(id)[0],
    (issue) => reviewReopenAvailable(service, issue)
  );
}

async function closureReviewAction(service, { id, action, comment, tutorial }) {
  service.ownServer();
  if (action === 'tutorial') return updateTutorial(service.root, id, tutorial);
  if (action === 'review') return markClosureReviewed(service.root, id);
  requireThat(action === 'reopen', 'Choose Mark reviewed or Reopen.');
  const { issueId } = closureReviewEntry(service.root, id);
  await prepareStoreMutation(service, '/api/issue-decision', { issueId });
  const workflow = flows(service);
  const issue = workflow.selected(issueId);
  requireThat(
    issue.closure?.review_id === id && reviewReopenAvailable(service, issue),
    'This closure is no longer eligible to reopen. Refresh the review list.'
  );
  return decideIssueAndCleanup(service, {
    ...(await issueClosureContext(service, issueId, true)),
    kind: 'reopen',
    flowRevision: workflow.read(issue).revision,
    reason: comment,
  });
}

function closureReportLocation(root, issueId, reopen) {
  if (!reopen || existsSync(storedIssuePath(root, issueId))) return 'open';
  return existsSync(storedIssuePath(root, issueId, 'closed')) ? 'closed' : 'archive';
}

async function issueClosureContext(service, issueId, reopen) {
  requireThat(typeof issueId === 'string' && /^[\w-]+$/.test(issueId), 'Choose a valid saved issue ID.');
  const location = closureReportLocation(service.root, issueId, reopen);
  const queue = readQueue(service.root, { location, issueId });
  const issue = queue.issues.find((entry) => entry.id === issueId);
  const closed = queue.lifecycle.some((stage) => stage.role === 'closed' && stage.state === issue?.state);
  requireThat(
    issue && closed === reopen,
    reopen ? 'This issue is no longer closed.' : 'This issue is no longer open. Refresh to see its saved closure.'
  );
  return {
    ...issueClosurePreview(service, issue, queue),
    resolved: !reopen && (await flows(service).issueResolved(issue)),
  };
}

function issueResponse(service, owner, id) {
  requireThat(typeof id === 'string' && /^[\w-]+$/.test(id), 'Choose a valid saved issue ID.');
  return queueResponse(service.snapshot(owner, { includeCoordinatorDiscussion: false, selectedIssue: id }), id);
}

function isPage(request) {
  return (
    request.method === 'GET' &&
    ['/', '/flow', '/decision-prototype', '/native-chat', '/project-issues', '/factory/reports'].includes(
      request.url.split('?')[0]
    )
  );
}

function reportEvidenceContentType(original) {
  const extension = /\.([a-z]+)$/i.exec(original || '')?.[1].toLowerCase();
  return (
    { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' }[extension] ||
    'text/plain; charset=utf-8'
  );
}

function readReportEvidence(service, request, response) {
  const url = new URL(request.url, 'http://localhost');
  const report = new InvestigationReports(service.root).read(url.searchParams.get('report'));
  const index = Number(url.searchParams.get('item'));
  requireThat(Number.isInteger(index) && index >= 0, 'Choose retained report evidence.');
  const item = report.evidence[index];
  requireThat(item, 'Choose retained report evidence.');
  requireThat(item.status === 'verified', 'This report evidence is unavailable or unverified.');
  const type = reportEvidenceContentType(item.original);
  response.setHeader('Content-Type', type);
  response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  return response.end(readFileSync(item.path));
}

async function readFlowCommandLog(service, request, response) {
  const { searchParams } = new URL(request.url, 'http://localhost');
  const issueId = resolveIssueNumber(service, searchParams.get('issue'));
  requireThat(issueId, 'Choose an issue for this command log.');
  await ensureProjectStores(service, { display: true, allowCached: true, issueIds: [issueId] });
  const path = await flows(service).commandLog(issueId, searchParams.get('artifact'));
  const stream = createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
  await once(stream, 'open');
  response.setHeader('Content-Type', 'text/plain; charset=utf-8');
  response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  await pipeline(stream, response).catch((error) => response.destroy(error));
}

const resourceReaders = new Map([
  ['/api/report-evidence', readReportEvidence],
  ['/api/flow-command-log', readFlowCommandLog],
]);
for (const script of [
  'markdown-it/dist/markdown-it.min.js',
  'pdfmake/build/pdfmake.min.js',
  'pdfmake/build/vfs_fonts.js',
  'html-to-pdfmake/browser.js',
]) {
  resourceReaders.set('/node_modules/' + script, (_service, _request, response) => {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    return response.end(readFileSync(createRequire(import.meta.url).resolve(script)));
  });
}

const chatIcons = new Set([
  'chat_folder.png',
  'chat_gangster.png',
  'chat_king.png',
  'chat_hill-climb.png',
  'chat_grill.png',
  'chat_book-on-grill.png',
  'chat_magnifying-glass.png',
  'chat_issue.png',
  'chat_night-run.png',
  'chat_notes.png',
  'chat_potato.png',
  'chat_project.png',
  'icon_chat_banana.png',
  'icon_chat_ghost.png',
  'icon_chat_notepad.png',
  'icon_chat_star.png',
]);

function readResource(service, request, response, owner) {
  const path = request.url.split('?')[0];
  const icon = basename(path);
  if (path === '/assets/chat-icons/' + icon && chatIcons.has(icon)) {
    response.setHeader('Content-Type', 'image/png');
    return response.end(readFileSync(join(uiDirectory(service), 'assets', 'chat-icons', icon)));
  }
  if (path === '/floating-chat.js') return serveFloatingChat(service, request, response);
  const resource = resourceReaders.get(path);
  if (resource) return resource(service, request, response);
  if (request.url.startsWith('/api/project-discuss-attachment?')) {
    const url = new URL(request.url, 'http://localhost');
    const file = projectDiscuss(service).attachment(
      url.searchParams.get('conversation'),
      url.searchParams.get('attachment')
    );
    const image = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mime);
    response.setHeader('Content-Type', image ? file.mime : 'application/octet-stream');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Disposition',
      `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`
    );
    return response.end(readFileSync(file.path));
  }
  if (path === '/favicon.ico') {
    response.setHeader('Content-Type', 'image/x-icon');
    return response.end(readFileSync(new URL('../../public/favicon.ico', import.meta.url)));
  }
  const scripts = {
    '/ai-text-ui.js': 'ai-text-ui.js',
    '/ai-text.css': 'ai-text.css',
    '/deletion-feedback.js': 'deletion-feedback.js',
    '/view-state.js': 'view-state.js',
    '/sidebar-list-resize-ui.js': 'sidebar-list-resize-ui.js',
    '/activity-indicator-ui.js': 'activity-indicator-ui.js',
    '/local-notes-ui.js': 'local-notes-ui.js',
    '/local-notes.css': 'local-notes.css',
    '/chat-search.css': 'chat-search.css',
    '/chat-composer-dock.js': 'chat-composer-dock.js',
    '/chat-bridge-ui.js': 'chat-bridge-ui.js',
    '/project-discuss-ui.js': 'project-discuss-ui.js',
    '/chat-context-ui.js': 'chat-context-ui.js',
    '/boss-chat-ui.js': 'boss-chat-ui.js',
    '/project-night-ui.js': 'project-night-ui.js',
    '/project-telemetry-ui.js': 'project-telemetry-ui.js',
    '/project-telemetry.css': 'project-telemetry.css',
    '/project-reports-ui.js': 'project-reports-ui.js',
    '/report-pdf.js': 'report-pdf.js',
    '/project-reports.css': 'project-reports.css',
    '/skill-select.js': 'skill-select.js',
    '/project-discuss.css': 'project-discuss.css',
    '/chat-progress.css': 'chat-progress.css',
    '/decision-ui.js': 'decision-ui.js',
    '/flow-ui.js': 'flow-ui.js',
    '/preservation-ui.js': 'preservation-ui.js',
    '/flow-order.mjs': 'flow-order.mjs',
    '/chat-match.mjs': 'chat-match.mjs',
    '/merge-repair-history-ui.mjs': 'merge-repair-history-ui.mjs',
    '/merge-timing-ui.mjs': 'merge-timing-ui.mjs',
    '/flow-interactions.css': 'flow-interactions.css',
    '/branch-repair-ui.js': 'branch-repair-ui.js',
    '/app-chat-connection.js': 'app-chat-connection.js',
    '/project-home-ui.js': 'project-home-ui.js',
    '/tutorial-guide.js': 'tutorial-guide.js',
    '/review-guide.js': 'review-guide.js',
    '/design-tutorial.js': 'design-tutorial.js',
    '/closure-review-ui.js': 'closure-review-ui.js',
    '/project-account-ui.js': 'project-account-ui.js',
    '/github-calls-ui.js': 'github-calls-ui.js',
    '/postgres-calls-ui.js': 'postgres-calls-ui.js',
    '/github-calls.css': 'github-calls.css',
    '/diagnostics-ui.js': 'diagnostics-ui.js',
    '/diagnostics.css': 'diagnostics.css',
    '/openai-connection-ui.js': 'openai-connection-ui.js',
    '/provider-settings-ui.js': 'provider-settings-ui.js',
    '/developer-session-ui.js': 'developer-session-ui.js',
    '/project-publish-ui.js': 'project-publish-ui.js',
    '/flow-library-ui.js': 'flow-library-ui.js',
    '/skill-inspector.js': 'skill-inspector.js',
    '/skill-inspector.css': 'skill-inspector.css',
    '/project-settings-ui.js': 'project-settings-ui.js',
    '/project-asset-storage-ui.js': 'project-asset-storage-ui.js',
    '/project-settings.css': 'project-settings.css',
    '/project-asset-storage.css': 'project-asset-storage.css',
    '/hotkeys-ui.js': 'hotkeys-ui.js',
    '/project-admin-ui.js': 'project-admin-ui.js',
    '/investigation-issue-ui.js': 'investigation-issue-ui.js',
    '/investigation-flow-controls-ui.js': 'investigation-flow-controls-ui.js',
    '/project-workspace.css': 'project-workspace.css',
    '/project-home.css': 'project-home.css',
    '/closure-review.css': 'closure-review.css',
    '/issue-folder-drag-ui.js': 'issue-folder-drag-ui.js',
    '/github-issues-ui.js': 'github-issues-ui.js',
    '/sidebar-files-ui.js': 'sidebar-files-ui.js',
    '/markdown-editor-ui.js': 'markdown-editor-ui.js',
    '/markdown-draft-edit.mjs': 'markdown-draft-edit.mjs',
    '/block-model-ui.js': 'block-model-ui.js',
    '/folder-settings-ui.js': 'folder-settings-ui.js',
    '/investigation-followups-ui.js': 'investigation-followups-ui.js',
    '/view-inspection.js': 'view-inspection.js',
    '/flow.css': 'flow.css',
    '/issue-links.js': 'issue-links.js',
    '/factory-theme.css': 'factory-theme.css',
    '/factory-theme.js': 'factory-theme.js',
    '/factory-header.css': 'factory-header.css',
    '/issue-group-ui.js': 'issue-group-ui.js',
    '/issue-group.css': 'issue-group.css',
    '/native-chat-ui.js': 'native-chat-ui.js',
    '/server-control-ui.js': 'server-control-ui.js',
    '/project-issues.css': 'project-issues.css',
    '/issue-chat-ui.js': 'issue-chat-ui.js',
    '/queue-sort-ui.js': 'queue-sort-ui.js',
    '/issue-closure-ui.js': 'issue-closure-ui.js',
    '/issue-store-ui.js': 'issue-store-ui.js',
    '/issue-ownership-ui.js': 'issue-ownership-ui.js',
  };
  if (Object.hasOwn(scripts, request.url)) {
    response.setHeader(
      'Content-Type',
      request.url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'
    );
    return response.end(readFileSync(join(uiDirectory(service), basename(scripts[request.url]))));
  }
  return read(service, request, response, owner);
}

function flows(service) {
  service.flows ||= createIssueFlows(service);
  return service.flows;
}

function projectHome(service) {
  const readOnly = service.reviewMode === 'preview';
  if (!readOnly) service.ownServer();
  service.projectHome ||= new ProjectHome(service, readOnly ? null : flows(service), {
    ...service.projectHomeOptions,
    readOnly,
  });
  return service.projectHome;
}

function worktreeCleanup(service) {
  service.projectWorktreeCleanup ||= new ProjectWorktreeCleanup(service);
  return service.projectWorktreeCleanup;
}

function remoteBranchCleanup(service) {
  service.projectRemoteBranchCleanup ||= new ProjectRemoteBranchCleanup(service, service.remoteBranchCleanupOptions);
  return service.projectRemoteBranchCleanup;
}

function localBranchCleanup(service) {
  service.projectLocalBranchCleanup ||= new ProjectLocalBranchCleanup(service, service.localBranchCleanupOptions);
  return service.projectLocalBranchCleanup;
}

function archiveDeletion(service) {
  service.projectArchiveDeletion ||= new ProjectArchiveDeletion(service, localBranchCleanup(service));
  return service.projectArchiveDeletion;
}

function discussView(service, conversation, owner) {
  const discuss = projectDiscuss(service);
  return discuss.coordinationView(discuss.view(conversation, owner));
}

async function runCapacitySettings(service) {
  const store = await ensureProjectCoordination(service);
  const run = store && (await bossRunQueue(store).read());
  return { runCapacity: { limit: run?.limit ?? null } };
}

async function serverStatus(service) {
  const status = service.serverControl.status();
  const check = status.queueBusy && status.supported && !status.hosted;
  return { ...status, pullBlockedByLocalChanges: check && (await service.autoRestart?.pullBlockedByLocalChanges?.()) };
}

async function serverActions(service) {
  const store = !service.storeStatus?.unavailable && service.projectStores?.coordination;
  const run =
    store &&
    (await bossRunQueue(store)
      .read()
      .catch(() => undefined));
  const jobs = service.reviewMode === 'preview' ? [] : await listBackgroundJobs(service);
  return [...service.serverControl.actions(run?.entries), ...jobs.map((job) => ({ backgroundJob: job }))];
}

async function bossView(service) {
  const store = service.projectStores?.coordination;
  if (!store) return { targets: [], messages: [], status: 'sleeping' };
  const [targets, messages, run] = await Promise.all([
    store.list('boss/targets/', ({ value }) => value),
    bossMessages(store),
    bossRunQueue(store).read(),
  ]);
  const views = targets.map((target) => bossTargetView(service.root, target, store.now(), run.entries));
  await showLegacyOwners(store, views);
  const projectName = bossProjectName(service.root);
  const pendingChat = messages.some(({ type, outcome }) => type !== 'run-slot-request' && !outcome);
  const awake = run.entries.length || pendingChat || targets.some(bossTargetWorking);
  const runEntries = run.entries.map(({ issueId, title, state, reason }) => ({ issueId, title, state, reason }));
  return {
    run: { limit: run.limit, entries: runEntries },
    targets: withBatchQueues(views, runEntries),
    messages: messages.map((record) => ({ id: record.id, entries: bossExchange(record, projectName) })),
    status: awake ? 'awake' : 'sleeping',
  };
}

async function showLegacyOwners(store, targets) {
  const legacy = targets.flatMap((target) =>
    target.active.filter((attempt) => attempt !== target.holder).map((attempt) => ({ target, attempt }))
  );
  if (!legacy.length) return;
  const owners = await store.list('claims/', ({ value }) => value);
  for (const { target, attempt } of legacy) {
    const owner = owners.find((item) => item.attemptId === attempt);
    if (owner) target.queue.push({ issue: owner.issueId, attempt, state: 'Needs reconciliation', removable: false });
  }
}

function closedBossIssue(root, issueId) {
  return ['closed', 'archive'].some((location) => existsSync(storedIssuePath(root, issueId, location)));
}

function bossTargetView(root, target, now, runs) {
  const queue = target.queue.map((entry) => ({
    ...entry,
    wait: entry.state === 'waiting' ? bossQueueWait(target, entry, now) : undefined,
    removable: canRemoveBossEntry(target, entry, entry.state === 'active' && closedBossIssue(root, entry.issue)),
  }));
  const { deliveryGroups, ...view } = target;
  const deliveries = target.deliveries?.map(({ issue, title, state, groupId }) => {
    const { pr, activity, failingChecks, conflicts } = deliveryGroups?.[groupId] ?? {};
    if (conflicts?.[issue]) return { issue, title, state, activity: conflicts[issue] };
    return { issue, title, state, pr: pr?.pr, activity, failingChecks };
  });
  return { ...view, deliveries, queue, mergeOrder: orderedMergeGroups(target, runs) };
}

async function bossBranches(service) {
  const config = bossDeliveryConfig(service.root);
  if (!config) return { branches: [] };
  const remoteRef = `refs/remotes/${config.remote}/`;
  const branches = (await flowBranches(service.root))
    .filter(({ ref }) => ref.startsWith(remoteRef))
    .map(({ ref }) => ref.slice(remoteRef.length))
    .filter((name) => name !== service.sharedIssues?.branch)
    .sort();
  const repository = config.repository.toLowerCase();
  const targets = await service.projectStores.coordination.list('boss/targets/', ({ value }) =>
    value.repository === repository ? [value.branch, value.maxIssuesPerPr ?? 5] : undefined
  );
  return { branches, limits: Object.fromEntries(targets) };
}

function bossTargetWorking({ active, handoff, batches, deliveries }) {
  if (deliveries?.length) return true;
  if (
    active.length ||
    batches?.some((batch) => batch.sealedAt && Object.keys(batch.included).length && !batch.delivery)
  )
    return true;
  return Boolean(handoff?.startedAt && !handoff.outcome);
}

const bossControls = {
  'max-issues-per-pr': (boss, { maxIssuesPerPr }) => boss.setMaxIssuesPerPr(maxIssuesPerPr),
  enable: (boss) => boss.enable({ batching: false }),
  'remove-issue': (boss, value, service) => removeBossIssue(boss, value, service),
  hold: (boss, { reason }) =>
    boss.update((target) => {
      requireThat(
        target.managed && typeof reason === 'string' && reason.trim(),
        'Give a reason for holding this managed target.'
      );
      target.hold = { issuer: 'Project operator', recipient: 'The Boss', reason, scope: boss.scope, outcome: 'held' };
    }),
  release: (boss) =>
    boss.update((target) => {
      requireThat(
        !target.handoff || target.handoff.outcome,
        'Wait for the approved morning handoff before releasing this target.'
      );
      delete target.hold;
      target.cutoff = false;
    }),
  morning: (boss, value) => scheduleMorning(boss, value),
  policy: (boss, value) => approveBossPolicy(boss, value),
  'schedule-asset': (boss, value, service) =>
    scheduleBossAssetCleanup(boss, service.projectStores, { ...value, bytes: Number(value.bytes) }),
  'assign-branch': (boss, value, service) => applyBossBranch(boss, value, service),
};

async function removeBossIssue(boss, { queueIssueId, attempt }, service) {
  validIdentity(queueIssueId, 'issue ID');
  validIdentity(attempt, 'attempt ID');
  await boss.remove(queueIssueId, attempt, await canReleaseClosedBossIssue(service, queueIssueId));
}

async function canReleaseClosedBossIssue(service, issueId) {
  if (!closedBossIssue(service.root, issueId)) return false;
  const stores = service.projectStores;
  const [issue, claim] = await Promise.all([stores.readIssue(issueId), stores.coordination.get('claims/' + issueId)]);
  return ['closed', 'archive'].includes(issue.location) && !claim;
}

async function bossAction(service, value) {
  requireThat(value.confirmed === true, 'Confirm the change to Boss coordination.');
  service.ownServer();
  const config = bossDeliveryConfig(service.root);
  requireThat(config, 'Configure the protected delivery repository first.');
  requireThat(
    typeof value.branch === 'string' && value.branch.length > 0 && value.branch.length <= 240,
    'Choose a managed target branch.'
  );
  await promisify(execFile)('git', ['check-ref-format', 'refs/heads/' + value.branch], { cwd: service.root });
  requireThat(Object.hasOwn(bossControls, value.action), 'Choose a Boss coordination operation.');
  const boss = new BossDelivery(service.projectStores.coordination, config.repository, value.branch);
  await bossControls[value.action](boss, value, service);
  return bossView(service);
}

function applyBossBranch(boss, value, service) {
  return assignBossBranch(boss, value, async () => {
    const controller = flows(service);
    const issue = controller.selected(value.issueId);
    const current = controller.read(issue);
    requireThat(!issue.closed, 'Choose an open issue.');
    if (current.destination?.branch === boss.scope.branch) return { issue: issue.id, branch: boss.scope.branch };
    requireThat(current.revision === value.revision, 'The issue changed. Refresh it before assigning a branch.');
    const result = await controller.action({
      action: 'destination',
      issueId: issue.id,
      revision: current.revision,
      branch: boss.scope.branch,
    });
    requireThat(
      result.flow.destination?.branch === boss.scope.branch,
      'The existing published PR controls the branch.'
    );
    return { issue: issue.id, branch: boss.scope.branch };
  });
}

function projectDiscuss(service) {
  service.projectDiscuss ||= new ProjectDiscuss(service, {
    ...service.projectDiscussOptions,
    folderContext: (id) => {
      const { name } = folderDiscussContext(service, id);
      return { folder: { id, name } };
    },
    home: () => projectHome(service),
    flows: () => flows(service),
    closeIssue: (value, reviewProof) => closeReviewedIssue(service, value, reviewProof),
  });
  return service.projectDiscuss;
}

async function closeReviewedIssue(service, value, reviewProof) {
  await prepareStoreMutation(service, '/api/issue-decision', value);
  return decideIssueAndCleanup(service, value, reviewProof);
}

function viewSources(service) {
  service.viewSources ||= new ViewSources(service.root, flows(service).catalog);
  return service.viewSources;
}

function savedRun(service, id) {
  const run = service.store.list(service.permissionRequests()).find((item) => item.id === id);
  requireThat(run, 'This saved run no longer exists.');
  return run;
}

function requireLiveMutation(service, path) {
  if (service.reviewMode === 'preview')
    requireThat(
      ['/api/discussion-skills', '/api/discussion-end'].includes(path),
      'This is a preview copy. Make changes and record approvals on the real issue.'
    );
}

function deploymentAction(service, path) {
  if (path === '/api/deployment-drain') return service.serverControl.pauseForDeployment();
  if (path === '/api/deployment-prepare') return prepareDeployment(service);
  if (path === '/api/deployment-cancel') {
    service.serverControl.cancelDeployment();
    return { cancelled: true };
  }
  throw Error('Unknown deployment operation.');
}

const standaloneMutations = new Map([
  ['/api/codex-activity-reset', () => resetCodexActivity()],
  ['/api/github-calls-reset', () => resetGitHubCalls()],
  ['/api/postgres-calls-reset', () => resetPostgresCalls()],
  [
    '/api/issue-annotation',
    async (service, value) => {
      await ensureProjectStores(service, { display: true });
      const issueId = resolveIssueNumber(service, value.issueId);
      const input = { ...value, issueId };
      if (typeof value.targetIssueId === 'string') {
        const target = value.targetIssueId.trim().replace(/^#(?=\d+$)/, '');
        input.targetIssueId = resolveIssueNumber(service, target);
        requireThat(
          !/^\d+$/.test(input.targetIssueId),
          'Unknown issue number. Enter an existing issue number or full ID.'
        );
      }
      return issueAnnotations(service).mutate(input, { kind: 'user', id: userInfo().username });
    },
  ],
]);

async function postedAction(service, request, onStorageProgress, response) {
  const controller = new AbortController();
  response?.once('close', () => controller.abort());
  if (request.url.startsWith('/api/deployment-')) return deploymentAction(service, request.url);
  requireThat(!service.deploymentDraining, 'The factory UI is restarting. Refresh when it is ready.');
  const value = await body(request);
  const views = request.url === '/api/github-issues' && value.action === 'view-all' ? null : service.selectedViews;
  views?.invalidate();
  try {
    return await applyPostedAction(service, request, value, onStorageProgress, controller.signal);
  } finally {
    views?.invalidate();
  }
}
function applyPostedAction(service, request, value, onStorageProgress, signal) {
  if (request.url === '/api/openai-connection') {
    requireLiveMutation(service, request.url);
    return openAiAction(service, value);
  }
  const standalone = standaloneMutations.get(request.url);
  if (standalone) {
    requireLiveMutation(service, request.url);
    return standalone(service, value);
  }
  if (typeof value.issueId === 'string') value.issueId = resolveIssueNumber(service, value.issueId);
  return mutation(service, request.url, value, onStorageProgress, request.headers.origin, signal);
}

function resolveIssueNumber(service, value) {
  return storedIssueId(service.root, value);
}
