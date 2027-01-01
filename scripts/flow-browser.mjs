import { mergeDisclosuresBrowserChecks } from './flow-browser-merge-disclosures.mjs';
import { recentErrorBrowserChecks } from './flow-browser-recent-error.mjs';
import { issueChatResizeBrowserCheck } from './flow-browser-issue-chat-resize.mjs';
import { factoryThemeBrowserCheck } from './flow-browser-factory-theme.mjs';
import { developerAccounts, developerSessionBrowserCheck } from './flow-browser-developer-session.mjs';
import { projectHomeActivityBrowserCheck } from './flow-browser-home-activity-fixture.mjs';
import { retainProofAttachments } from './factory-ui/close-delivery-record.mjs';
import { firstUnexpectedResponse } from './browser-response-origin.mjs';
import { queueHeaderBrowserChecks } from './flow-browser-queue-header.mjs';
import { projectPublishBrowserCheck } from './flow-browser-project-publish.mjs';
import { workspaceHeaderBrowserChecks } from './flow-browser-workspace-header.mjs';
import { projectNightBrowserChecks } from './flow-browser-project-night-fixture.mjs';
import { proposalBrowserChecks } from './flow-browser-proposals.mjs';
import { fixtureRoute, withHealthyBrowserFixture, observeFlowRefresh } from './flow-browser-routes.mjs';
import { dragGrip, readyControl } from './browser-controls.mjs';
import {
  masterDragBrowserChecks,
  masterIssueBrowserChecks,
  manualSubIssueRemovalBrowserChecks,
} from './flow-browser-master-issues.mjs';
import { investigativeGroupingBrowserChecks } from './flow-browser-investigative-grouping.mjs';
import { issueAnnotationBrowserChecks } from './flow-browser-issue-annotations.mjs';
import { blockModelsBrowserChecks } from './flow-browser-block-models.mjs';
import { providerSettingsBrowserChecks } from './flow-browser-provider-settings.mjs';
import { activityBrowserChecks } from './flow-browser-activity.mjs';
import { chatProgressBrowserChecks } from './flow-browser-chat-progress.mjs';
import { codexFeedbackBrowserCheck } from './flow-browser-codex-feedback.mjs';
import { chatContextBrowserChecks } from './flow-browser-chat-context.mjs';
import { inboxDiscussBrowserChecks, inboxFlowBrowserChecks } from './flow-browser-inbox.mjs';
import { inboxStatusBrowserChecks } from './flow-browser-inbox-status.mjs';
import { mergeRepairRoundsBrowserCheck } from './flow-browser-merge-repair-rounds.mjs';
import { investigationReportsBrowserChecks } from './flow-browser-investigation-reports.mjs';
import { folderLayoutBrowserChecks, reportLibraryBrowserChecks } from './flow-browser-list-layouts.mjs';
import { folderChatBrowserChecks } from './flow-browser-folder-chat.mjs';
import {
  folderIssueProgressBrowserChecks,
  issueStatusFoldersBrowserChecks,
} from './flow-browser-issue-status-folders.mjs';
import {
  issueDiscussWorkspaceChecks,
  reopenWorkspaceChecks,
  projectAppWorkspaceChecks,
  sequentialWorkspaceChecks,
  blockerWorkspaceChecks,
} from './flow-browser-inbox-delivery.mjs';
import { projectIssuesBrowserChecks } from './flow-browser-project-issues.mjs';
import { designTutorialChecks } from './flow-browser-design-tutorial.mjs';
import { closureReviewBrowserChecks } from './flow-browser-closure-review.mjs';
import { bossBatchIssuesBrowserChecks } from './flow-browser-boss-batch-issues.mjs';
import { folderDeletionBrowserChecks } from './flow-browser-folder-deletion.mjs';
import { permanentDeleteBrowserChecks } from './flow-browser-permanent-delete.mjs';
import { gitHubIssuesBrowserChecks, gitHubRefreshFailure } from './flow-browser-github-issues.mjs';
import { serverHeapBrowserChecks } from './flow-browser-server-heap.mjs';
import { errorRecoveryBrowserChecks } from './flow-browser-error-recovery.mjs';
import { mergeStateBrowserChecks } from './flow-browser-merge-state.mjs';
import { liveVerificationBrowserChecks } from './flow-browser-live-verification.mjs';
import { mergeTargetUpdateBrowserChecks } from './flow-browser-merge-target-update.mjs';
import {
  flowBrowserCiParts,
  flowBrowserOrderModifier,
  flowBrowserScenarioNames,
  flowBrowserScenarioSelected,
} from './browser-scenario-policy.mjs';
import { branchRepairBrowserChecks } from './flow-browser-branch-repair.mjs';
import { blockSkillsBrowserChecks } from './flow-browser-block-skills.mjs';
import { nativeAgentBrowserChecks } from './flow-browser-native-agents.mjs';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { browserCoverage } from './verify-browser-coverage.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { traceWorkMarkdown } from './work-markdown-warning-proof.mjs';
import { deliveryTarget, requestData, startingPoint } from './factory-ui/flow-block-data.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { requiredPRReview } from './factory-ui/flow-human-input.mjs';
import { readProjectSettings } from './factory-ui/project-settings.mjs';
import { saveLifecycle } from './factory-ui/lifecycle-store.mjs';
import { moveStoredIssue, updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { git } from './factory-ui/common.mjs';
import { flowIssueFoldersBrowserChecks } from './flow-browser-issue-folders.mjs';
import { sidebarGroupMoveFailure, sidebarMultiDragBrowserChecks } from './flow-browser-sidebar-multi-drag.mjs';
import { flowBlockDeletionBrowserChecks } from './flow-browser-block-deletion.mjs';
import { flowFolderSettingsBrowserChecks } from './flow-browser-folder-settings.mjs';
import { flowFollowupsBrowserChecks } from './flow-browser-followups.mjs';
import { investigationProposals } from './investigation-followups-fixture.mjs';
import { withQueueConfiguration } from './flow-browser-queue-configuration.mjs';
import {
  projectInvestigateBrowserChecks,
  projectNavigationBrowserChecks,
  unavailableNavigationIssue,
} from './flow-browser-project-navigation.mjs';
import {
  projectHomeBrowserChecks,
  investigationFlowsBrowserChecks,
  investigationToolbarBrowserChecks,
  automateActivityBrowserChecks,
} from './flow-browser-project-home.mjs';
import { reviewRetrosBrowserChecks } from './flow-browser-review-retros-fixture.mjs';
import { projectDiscussBrowserChecks } from './flow-browser-project-discuss.mjs';
import { discussFoldersBrowserChecks } from './flow-browser-project-discuss-folders.mjs';
import { bossConversationBrowserChecks, bossQueueMessageBrowserChecks } from './flow-browser-boss-chat.mjs';
import { bossBatchQueueBrowserChecks } from './flow-browser-boss-batch-queues.mjs';
import { pinnedChatComposerBrowserChecks } from './flow-browser-pinned-chat-composer.mjs';
import { discussUiDesignBrowserChecks } from './flow-browser-discuss-ui-design.mjs';
import { discussDispositionBrowserChecks } from './flow-browser-discuss-disposition.mjs';
import { assetStorageBrowserChecks } from './flow-browser-asset-storage.mjs';
import {
  autoRestartBrowserChecks,
  issueDefaultsBrowserCheck,
  projectSettingsBrowserChecks,
} from './flow-browser-project-settings.mjs';
import { aiTextBrowserChecks } from './flow-browser-ai-text.mjs';
import { flowActionTimeoutBrowserChecks, interfaceStateBrowserChecks } from './flow-browser-interface-state.mjs';
import { inboxChatBrowserChecks } from './flow-browser-inbox-chat.mjs';
import { inboxDetailsBrowserChecks } from './flow-browser-inbox-details.mjs';
import { floatNoteBrowserChecks, localNotesBrowserChecks } from './flow-browser-local-notes.mjs';
import {
  actionCardsWithoutDeletionHistory,
  actionsMenuBrowserChecks,
  artifactCleanupActionsBrowserChecks,
} from './flow-browser-actions-menu.mjs';
import { mergedIssueBrowserChecks } from './flow-browser-merged-issue.mjs';
import { manualCloseBrowserChecks } from './flow-browser-manual-close.mjs';
import { closeFeatureProofBrowserCheck } from './flow-browser-close-feature-proof.mjs';
import { retroReportBrowserChecks } from './flow-browser-retro-report.mjs';
import { noChangesBrowserChecks } from './flow-browser-no-changes.mjs';
import {
  importBrowserIssue,
  importBrowserIssues,
  installBrowserHumanInput,
  removeBrowserIssue,
  removeBrowserIssues,
  writeBrowserIssue,
} from './flow-browser-fixture.mjs';
import { issueStoresBrowserChecks } from './flow-browser-stores.mjs';

const timingStarted = performance.now();
// Browser scenarios use local Git remotes or simulated providers.
process.env.GIT_ALLOW_PROTOCOL = 'file';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coverage = browserCoverage(root, process.env.TIMEY_CI_COVERAGE_DIR || process.env.NODE_V8_COVERAGE);
const ciPart = process.argv.find((argument) => argument.startsWith('--ci-part='));
assert.ok(
  !ciPart || flowBrowserCiParts.has(ciPart),
  'Choose Flow browser CI part ' + [...flowBrowserCiParts].map((flag) => flag.split('=')[1]).join(', ') + '.'
);
const discussionParts = ['--ci-part=1b-project', '--ci-part=1b-issues'];
const parts = {
  '--ci-part=1': ['--ci-part=1a-workspace', '--ci-part=1a-inbox', ...discussionParts],
  '--ci-part=1a': ['--ci-part=1a-workspace', '--ci-part=1a-inbox'],
  '--ci-part=1a-workspace': ['--ci-part=1a-workspace'],
  '--ci-part=1a-inbox': ['--ci-part=1a-inbox'],
  '--ci-part=1b': discussionParts,
  '--ci-part=1b-project': ['--ci-part=1b-project'],
  '--ci-part=1b-issues': ['--ci-part=1b-issues'],
  '--ci-part=2': ['--ci-part=2a', '--ci-part=2b'],
  '--ci-part=2a': ['--ci-part=2a'],
  '--ci-part=2b': ['--ci-part=2b'],
};
const selectedParts = parts[ciPart] ?? Object.keys(parts);
let part = '--ci-part=1a-workspace';
const outputPath = resolve(
  process.env.TIMEY_FLOW_BROWSER_OUTPUT ||
    (process.env.TIMEY_BROWSER_OUTPUT && join(process.env.TIMEY_BROWSER_OUTPUT, 'flow')) ||
    join(root, '.issues/evidence/flow-browser-' + randomUUID())
);
mkdirSync(outputPath, { recursive: true });
const output = realpathSync(outputPath);
const project = join(output, 'project');
mkdirSync(project);
mkdirSync(join(project, '.issues'), { recursive: true });
git(project, 'init', '-q', '-b', 'dev');
git(project, 'config', 'user.name', 'Flow browser fixture');
git(project, 'config', 'user.email', 'flow-browser@example.invalid');
writeFileSync(join(project, 'source.txt'), 'Original fixture source.\n');
writeFileSync(join(project, '.gitignore'), '/.issues/\n');
git(project, 'add', 'source.txt', '.gitignore');
git(project, 'commit', '-qm', 'Browser fixture base');
if (ciPart && selectedParts.some((flag) => flag.startsWith('--ci-part=2'))) {
  const { lifecycle } = readProjectSettings(project);
  writeFileSync(join(project, lifecycle.path), lifecycle.content);
}
const branchTree = git(project, 'rev-parse', 'HEAD^{tree}');
const publicationTarget = git(project, 'rev-parse', 'HEAD');
const datedBranch = (date) =>
  execFileSync('git', ['-C', project, 'commit-tree', branchTree, '-m', 'Branch selector fixture'], {
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    encoding: 'utf8',
  }).trim();
const recentBranchCommit = datedBranch('2030-01-02T12:00:00Z');
git(project, 'branch', 'recent', recentBranchCommit);
git(project, 'branch', 'same-tip', recentBranchCommit);
git(project, 'branch', 'older', datedBranch('2000-01-01T12:00:00Z'));
git(project, 'update-ref', 'refs/remotes/origin/recent', recentBranchCommit);
git(project, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/recent');

const assets = [
  'ai-text-ui.js',
  'ai-text.css',
  'ai-text-bro.mjs',
  'view-state.js',
  'sidebar-list-resize-ui.js',
  'activity-indicator-ui.js',
  'flow.html',
  'project-issues.html',
  'project-issues.css',
  'queue-sort-ui.js',
  'issue-group.css',
  'issue-group-ui.js',
  'flow.css',
  'flow-ui.js',
  'issue-links.js',
  'flow-order.mjs',
  'flow-interactions.css',
  'issue-store-ui.js',
  'issue-ownership-ui.js',
  'issue-folder-drag-ui.js',
  'github-issues-ui.js',
  'sidebar-files-ui.js',
  'markdown-editor-ui.js',
  'markdown-draft-edit.mjs',
  'block-model-ui.js',
  'folder-settings-ui.js',
  'provider-settings-ui.js',
  'openai-connection-ui.js',
  'flow-library-ui.js',
  'project-settings-ui.js',
  'developer-session-ui.js',
  'project-asset-storage-ui.js',
  'project-settings.css',
  'project-asset-storage.css',
  'github-calls-ui.js',
  'postgres-calls-ui.js',
  'github-calls.css',
  'diagnostics-ui.js',
  'diagnostics.css',
  'hotkeys-ui.js',
  'investigation-followups-ui.js',
  'project-publish-ui.js',
  'app-chat-connection.js',
  'chat-bridge-ui.js',
  'project-home-ui.js',
  'tutorial-guide.js',
  'review-guide.js',
  'design-tutorial.js',
  'closure-review-ui.js',
  'closure-review.css',
  'project-night-ui.js',
  'project-telemetry-ui.js',
  'project-telemetry.css',
  'project-workspace.css',
  'project-discuss-ui.js',
  'chat-composer-dock.js',
  'project-reports-ui.js',
  'report-pdf.js',
  'project-reports.css',
  'project-discuss.css',
  'chat-progress.css',
  'chat-context-ui.js',
  'local-notes-ui.js',
  'local-notes.css',
  'chat-search.css',
  'issue-chat-ui.js',
  'investigation-issue-ui.js',
  'investigation-flow-controls-ui.js',
  'project-home.css',
  'issue-closure-ui.js',
  'server-control-ui.js',
  'view-inspection.js',
  '../../factory/system/flow/block-inspector.md',
  '../../factory/system/folder.md',
  '../../factory/system/flow/blocks/work.md',
];
const fingerprint = () =>
  Object.fromEntries(
    assets.map((name) => [
      name,
      createHash('sha256')
        .update(readFileSync(join(root, 'scripts/factory-ui', name)))
        .digest('hex'),
    ])
  );
const candidate = {
  revision: git(root, 'rev-parse', 'HEAD'),
  tree: git(root, 'rev-parse', 'HEAD^{tree}'),
  clean: !git(root, 'status', '--porcelain', '--untracked-files=all'),
  assets: fingerprint(),
};
const command = ['node', 'scripts/flow-browser.mjs', ...process.argv.slice(2)];
const runStarted = performance.now();
const results = [];
const timingsFile = process.env.TIMEY_CI_FLOW_TIMINGS;
const scenarioTimings = [];
const { TIMEY_CI_DEPENDENCY_INSTALL_MS: dependencyInstall, TIMEY_CI_BROWSER_INSTALL_MS: browserInstall } = process.env;
const setupMs = {
  dependencyInstall: dependencyInstall ? Number(dependencyInstall) : null,
  browserInstall: browserInstall ? Number(browserInstall) : null,
};

function saveTimings(completed = false) {
  if (!timingsFile) return;
  const { revision, tree } = candidate;
  const record = {
    revision,
    tree,
    part: ciPart?.split('=')[1],
    setupMs,
    elapsedMs: Math.round(performance.now() - timingStarted),
    completed,
    scenarios: scenarioTimings,
  };
  try {
    mkdirSync(dirname(timingsFile), { recursive: true });
    writeFileSync(timingsFile + '.tmp', JSON.stringify(record) + '\n');
    renameSync(timingsFile + '.tmp', timingsFile);
  } catch (error) {
    console.warn('Could not retain Flow browser timings: ' + error.message);
  }
}

saveTimings();
const {
  '--master-issues': masterIssuesCheck,
  '--manual-sub-issue-removal': manualSubIssueRemovalCheck,
  '--investigative-grouping': investigativeGroupingCheck,
  '--issue-annotations': issueAnnotationsCheck,
  '--inbox-flow': inboxFlowCheck,
  '--inbox-discuss': inboxDiscussCheck,
  '--folder-settings': folderSettingsCheck,
  '--block-deletion': blockDeletionCheck,
  '--investigation-followups': followupsCheck,
  '--project-navigation': navigationCheck,
  '--server-heap': serverHeapCheck,
  '--project-home': homeCheck,
  '--investigation-reports': reportsCheck,
  '--investigation-flows': investigationFlowsCheck,
  '--project-discuss': discussCheck,
  '--project-settings': settingsCheck,
  '--asset-storage': assetStorageCheck,
  '--stores': storesCheck,
  '--ai-text': aiTextCheck,
  '--interface-state': interfaceStateCheck,
  '--issue-results': issueResultsCheck,
  '--human-input': humanInputCheck,
  '--merge-settings': mergeSettingsCheck,
  '--merge-target-update': mergeTargetUpdateCheck,
  '--request-save': requestSaveCheck,
  '--block-inspection': blockInspectionCheck,
  '--storage-status': storageStatusCheck,
  '--polling': pollingCheck,
  '--capture-folder-issue': captureFolderIssueCheck,
  '--starting-point-top': startingPointTopCheck,
  '--starting-point': startingPointCheck,
  '--edit-destination': editDestinationCheck,
  '--closed-destination': closedDestinationCheck,
  '--folder-workspace-grouping': folderWorkspaceGroupingCheck,
  '--tab-source': tabSourceCheck,
  '--sidebar-issue-names': sidebarIssueNamesCheck,
  '--issue-nicknames': issueNicknamesCheck,
  '--save-request-route': saveRequestRouteCheck,
  '--flow-menu': flowMenuCheck,
  '--add-parallel-block': addParallelBlockCheck,
  '--reorder-saved-blocks': reorderSavedBlocksCheck,
  '--block-reveal': blockRevealCheck,
  '--assign-folder': assignFolderCheck,
  '--save-block-comment': saveBlockCommentCheck,
  '--work-markdown': workMarkdownCheck,
  '--stop-work': stopWorkCheck,
  '--retry-work': retryWorkCheck,
  '--reload-flow-history': reloadFlowHistoryCheck,
  '--run-extra-work': runExtraWorkCheck,
  '--update-worktree': updateWorktreeCheck,
  '--publish-preview': publishPreviewCheck,
  '--issue-playback': issuePlaybackCheck,
  '--issue-header-close': issueHeaderCloseCheck,
  '--timers': timersCheck,
  '--proposals': proposalsCheck,
} = flowBrowserScenarioNames;
let requestClarification;
const pendingResponses = [];
const expectedScenarioErrors = new Map();
const requestScenarios = new WeakMap();
let activeScenario = null;
const logs = {
  console: [],
  pageErrors: [],
  requests: [],
  responses: [],
  failedRequests: [],
  cancelledReads: [],
  unexpected: [],
  execution: [],
  modelCalls: [],
  searchCalls: [],
};
const playbackIssueId = '20261116-playback-fixture';
const playbackWork = Promise.withResolvers();
const holdFirstWork = (number, block, issue) =>
  number === 1 && block.kind !== 'cleanup' && issue.id !== playbackIssueId;
let firstWorkProgress;
const service = new FactoryUI(project);
service.projectDiscussOptions = { skills: async () => [] };
const deliveryConfig = { provider: 'github', repository: 'test/fixture', remote: 'origin', target: 'dev' };
writeFileSync(join(project, '.issues/git-settings.json'), JSON.stringify(deliveryConfig));
service.codex.ready = async () => {
  logs.modelCalls.push('ready');
  throw Error('This browser fixture must never start a model.');
};
service.codex.call = async (method) => {
  logs.modelCalls.push(method);
  throw Error('Unexpected model call ' + method);
};
const executor = {
  async run({ signal, onProgress, onStep, block, issue, attempt }) {
    const number = logs.execution.length + 1;
    logs.execution.push({ number, kind: block.kind, blockId: block.id, issueId: issue.id, at: Date.now() });
    onStep('pnpm test');
    onProgress('Fixture output for explicit attempt ' + number + '.\n');
    if (issue.id === playbackIssueId && block.kind === 'work')
      await Promise.race([
        playbackWork.promise,
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      ]);
    if (holdFirstWork(number, block, issue)) {
      firstWorkProgress = { onProgress, onStep };
      await new Promise((_, reject) => {
        if (signal.aborted) return reject(Error('Stopped by the user.'));
        signal.addEventListener('abort', () => reject(Error('Stopped by the user.')), { once: true });
      });
    }
    const evidence = join(project, '.issues', 'flow-browser-result-' + attempt.id + '.txt');
    writeFileSync(evidence, 'Explicit browser retry completed.\n');
    return {
      summary: 'Explicit browser retry completed.',
      evidence: [{ path: evidence, label: 'Browser retry evidence' }],
    };
  },
  close() {},
};
service.flows = createIssueFlows(service, {
  executor,
  proposeInvestigationFollowups: async () => investigationProposals,
  trashDirectory(path) {
    assert.ok(path.startsWith(realpathSync(project) + '/user/'));
    const trash = join(output, 'Trash');
    mkdirSync(trash, { recursive: true });
    renameSync(path, join(trash, 'folder-' + randomUUID()));
  },
  searchFolderIssues(query, issues) {
    logs.searchCalls.push({ query, issues });
    return issues.map(({ id }) => ({ id, reason: 'Relevant issue from the full folder view.' }));
  },
  recommendFolderIssues(_strategy, issues) {
    return issues.map(({ id }) => ({ id, reason: 'The fixture requests share save behavior.' }));
  },
  deliveryOptions: {
    validateSummary() {},
    provider: {
      config: deliveryConfig,
      credentials: {
        async session() {
          return { slug: 'factory' };
        },
      },
      async findIssueBranchPR() {
        return null;
      },
      async gh() {
        return `dev\t${publicationTarget}\nolder\t${publicationTarget}\nrecent\t${recentBranchCommit}`;
      },
    },
  },
  clarify: async (_root, _definition, attempt) => {
    const wording = attempt.details.find((item) => item.key === 'wording').value;
    if (requestClarification) await requestClarification.promise;
    const fields = Object.fromEntries(
      wording
        .split('\n')
        .slice(1)
        .filter((line) => /^(type|goal|requestedProof|knownFacts|unconfirmedClaims|constraints): /.test(line))
        .map((line) => {
          const [key, ...value] = line.split(': ');
          return [key, value.join(': ')];
        })
    );
    return { artifacts: { values: fields }, summary: fields.goal };
  },
});
// Have the override directories in place when the recursive source watcher subscribes.
const workOverride = join(project, 'user/flow/overrides/blocks/work.md');
const workExtension = join(project, 'user/flow/extensions/blocks/work.md');
if (
  selectedParts.includes('--ci-part=2a') &&
  flowBrowserScenarioSelected(flowBrowserScenarioNames['--work-markdown'])
) {
  mkdirSync(dirname(workOverride), { recursive: true });
  mkdirSync(dirname(workExtension), { recursive: true });
}
const workOverrideWatcherEvents = [];
const server = createFactoryServer(service, {
  developerAccounts,
  onSourceFileChange(name) {
    if (name === 'flow/overrides/blocks/work.md') workOverrideWatcherEvents.push({ at: Date.now() });
  },
});
service.serverControl.play();
const traceFailures = process.env.TIMEY_FLOW_BROWSER_TRACE === '1';
const serverLog = { requests: [] };
if (traceFailures) {
  server.once('listening', () => {
    serverLog.address = server.address();
  });
  server.prependListener('request', (request, response) => {
    const at = Date.now();
    response.once('close', () => {
      serverLog.requests.push({
        at,
        elapsedMs: Date.now() - at,
        method: request.method,
        path: request.url.split('?')[0],
        status: response.headersSent ? response.statusCode : null,
        completed: response.writableFinished,
      });
    });
  });
}
const require = createRequire(import.meta.url);
const playwrightRequire = createRequire(require.resolve('@playwright/cli/package.json'));
const { chromium } = playwrightRequire('playwright');
const runner = { node: process.version, playwright: playwrightRequire('playwright/package.json').version };
let browser;
let tracing;
let page;
let issueId;
let worktreeIssueId;
let addedId;
let workId;
let passed = false;
let failure;
function expectedReportConsoleError({ text, location }) {
  const sandboxBlock =
    "Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.";
  const source = location?.url;
  if (text === sandboxBlock) return ['', 'about:srcdoc'].includes(source);
  return (
    source === 'about:srcdoc' &&
    text.startsWith("Loading the image 'https://example.invalid/report-tracker.png' violates")
  );
}

const expectedBadRequestSuffixes = [
  '/api/ui-sources',
  '/api/site-review-sources',
  '/api/flow?issue=' + unavailableNavigationIssue,
  '/api/issue-stores?issueId=' + unavailableNavigationIssue,
];

function expectedBadRequest(url, status) {
  return (
    status === 400 &&
    (url.includes('/api/folder-settings') || expectedBadRequestSuffixes.some((suffix) => url.endsWith(suffix)))
  );
}

function expectedResponse({ scenario, url, path, status, body }, expected) {
  const allowed = [...(expectedScenarioErrors.get(scenario) ?? []), ...expected];
  return (
    expectedBadRequest(url, status) ||
    allowed.some(
      ([expectedPath, expectedStatus, error]) =>
        path === expectedPath && status === expectedStatus && body === JSON.stringify({ error })
    )
  );
}

function inScenario(entries, scenario = activeScenario) {
  return entries.filter((entry) => entry.scenario === scenario);
}

function resourceErrorStatus(text) {
  return Number(/^Failed to load resource: .*status of (\d{3})\b/.exec(text)?.[1]);
}

function consoleErrorsWithResponses(responses) {
  const unmatched = [...responses];
  return logs.console
    .filter(({ type }) => type === 'error')
    .map((entry) => {
      const url = entry.location.url;
      const status = resourceErrorStatus(entry.text);
      const index = unmatched.findIndex((response) => response.url === url && response.status === status);
      if (index < 0) return entry;
      const [response] = unmatched.splice(index, 1);
      return { ...entry, scenario: response.scenario, response };
    });
}

function expectedConsoleError(entry) {
  return (
    entry.expected ||
    expectedReportConsoleError(entry) ||
    expectedBadRequest(entry.location.url, resourceErrorStatus(entry.text))
  );
}

function timedOutNoteSave({ scenario, method, url, error }) {
  const action = method + ' ' + new URL(url).pathname;
  return (
    scenario === 'Local notes capture and handoff preserve flow' &&
    action === 'POST /api/local-notes-action' &&
    error?.errorText === 'net::ERR_ABORTED'
  );
}

function failedBrowserRequest(failure) {
  if (timedOutNoteSave(failure)) return false;
  return failure.url !== 'https://example.invalid/report-tracker.png' || failure.error?.errorText !== 'csp';
}

function browserErrors(scenario, expected, shard) {
  const scope = (entries) => (shard ? entries : inScenario(entries, scenario));
  const responses = logs.responses.filter(({ status }) => status >= 400);
  return [
    ...scope(consoleErrorsWithResponses(responses))
      .filter((entry) => !expectedConsoleError(entry))
      .filter(({ response }) => !response || !expectedResponse(response, expected)),
    ...scope(logs.pageErrors),
    ...scope(logs.failedRequests).filter(failedBrowserRequest),
    ...(shard ? [] : scope(responses).filter((entry) => !expectedResponse(entry, expected))),
  ];
}

function observeBrowserPage(page) {
  page.setDefaultTimeout(15000);
  page.on('console', (message) =>
    logs.console.push({
      scenario: activeScenario,
      type: message.type(),
      text: message.text(),
      location: message.location(),
    })
  );
  page.on('pageerror', (error) => logs.pageErrors.push({ scenario: activeScenario, stack: error.stack }));
  page.on('request', (request) => {
    requestScenarios.set(request, activeScenario);
    logs.requests.push({
      scenario: activeScenario,
      at: Date.now(),
      method: request.method(),
      path: new URL(request.url()).pathname,
      body: request.postData(),
    });
  });
  page.on('requestfailed', (request) => {
    const failure = {
      scenario: requestScenarios.get(request),
      method: request.method(),
      url: request.url(),
      error: request.failure(),
    };
    logs[cancelledBrowserRead(failure) ? 'cancelledReads' : 'failedRequests'].push(failure);
  });
  page.on('response', (response) => {
    const request = response.request();
    const url = response.url();
    const path = new URL(url).pathname;
    const entry = {
      scenario: requestScenarios.get(request) ?? null,
      at: Date.now(),
      method: request.method(),
      path,
      url,
      status: response.status(),
      ...(path === '/api/flow-action' && { request: request.postData() }),
    };
    logs.responses.push(entry);
    if (response.status() >= 400)
      pendingResponses.push(
        response
          .text()
          .then((body) => {
            entry.body = body.slice(0, 4000);
            entry.request = request.postData();
          })
          .catch((error) => {
            entry.body = error.message;
          })
      );
  });
}

async function assertCleanBrowser({ expected = [], shard = false } = {}) {
  const scenario = activeScenario;
  if (!shard) expectedScenarioErrors.set(scenario, expected);
  await Promise.all(pendingResponses);
  const errors = browserErrors(scenario, shard ? expected : [], shard);
  if (errors.length) logs.unexpected.push({ scenario, shard, errors });
  assert.deepEqual(errors, [], 'Unexpected browser errors in ' + scenario);
}

function cancelledBrowserRead({ method, url, error }) {
  return (
    method === 'GET' &&
    ['/api/flow', '/api/flow-changes'].includes(new URL(url).pathname) &&
    error?.errorText === 'net::ERR_ABORTED'
  );
}

function ensureFixtureLifecycle() {
  const labels = join(project, '.issues/triage-labels.md');
  if (!existsSync(labels)) copyFileSync(join(root, '.issues/triage-labels.md'), labels);
}

async function connectionRecoveryIssue() {
  const id = '20261120-connection-recovery-fixture';
  ensureFixtureLifecycle();
  await writeBrowserIssue(project, {
    id,
    title: 'Reconnect the selected issue',
    body: 'Keep the selected issue after reconnecting.',
  });
  return id;
}
function checkSelected(name) {
  return selectedParts.includes(part) && flowBrowserScenarioSelected(name);
}

async function check(name, run) {
  if (!checkSelected(name)) return;
  const startedAt = Date.now(),
    started = performance.now();
  const timing = { name, offsetMs: Math.round(started - timingStarted), elapsedMs: null, passed: null };
  scenarioTimings.push(timing);
  saveTimings();
  activeScenario = name;
  console.log('START ' + name);
  try {
    await run();
    timing.elapsedMs = Math.round(performance.now() - started);
    timing.passed = true;
    results.push({ name, passed: true, startedAt, elapsedMs: timing.elapsedMs });
    console.log('PASS browser scenario: ' + name);
  } catch (error) {
    timing.elapsedMs = Math.round(performance.now() - started);
    timing.passed = false;
    timing.failureKind = error.name === 'TimeoutError' ? 'timeout' : 'error';
    results.push({
      name,
      passed: false,
      startedAt,
      elapsedMs: timing.elapsedMs,
      failureKind: timing.failureKind,
      error: error.stack,
    });
    console.error('FAIL ' + name);
    throw error;
  } finally {
    activeScenario = null;
    saveTimings();
  }
}
async function view() {
  const response = await page.request.get('/api/flow?issue=' + issueId, { maxRetries: 1 });
  assert.equal(response.status(), 200);
  const data = await response.json();
  assert.ok(data.flow, JSON.stringify(data));
  return data;
}
async function poll(read, predicate, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await read();
    if (predicate(value)) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(message + '\n' + JSON.stringify(value));
}

function replaceSourceFile(path, content) {
  const temporary = path + '.tmp';
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}
async function observeAction(interact) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/flow-action') &&
        response.request().method() === 'POST' &&
        response.request().postDataJSON().action !== 'open-block' &&
        !response.request().postDataJSON().preview,
      { timeout: 60000 }
    ),
    interact(),
  ]);
  const value = await response.json();
  assert.equal(response.status(), 200, JSON.stringify(value));
  assert.ok(!value.error, JSON.stringify(value));
  return value;
}
function clickAction(locator) {
  return observeAction(() => locator.click());
}
async function checkDiscardPlayback() {
  const discard = page.getByRole('button', { name: 'Rewind', exact: true });
  await discard.waitFor();
  page.once('dialog', (dialog) => void dialog.accept());
  const discarded = await clickAction(discard);
  assert.ok(discarded.flow.blocks.every(({ attempts }) => attempts.length === 0));
  const start = page.locator('#issue-playback[data-playback-mode="start"]:enabled');
  await start.waitFor();
  assert.equal(await discard.isVisible(), false);
  writeFileSync(
    join(output, 'discard-work-playback.json'),
    JSON.stringify(
      { issueId, revision: discarded.flow.revision, playback: await start.getAttribute('data-playback-mode') },
      null,
      2
    )
  );
  await screenshot('discard-work-playback');
}

async function selectBlock(id) {
  const locator = page.locator('.block-card[data-block="' + id + '"]');
  if ((await locator.getAttribute('aria-pressed')) === 'true') return;
  await page.evaluate((blockId) => {
    const scroll = document.getElementById('graph-scroll');
    const card = document.querySelector('.block-card[data-block="' + blockId + '"]');
    if (scroll && card) {
      const bounds = scroll.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      scroll.scrollTop += rect.top - bounds.top - Math.min(64, bounds.height * 0.2);
    }
  }, id);
  try {
    await locator.click({ timeout: 2500 });
  } catch {
    await page.evaluate((blockId) => document.querySelector('.block-card[data-block="' + blockId + '"]')?.click(), id);
  }
  await page.locator('.block-card[data-block="' + id + '"][aria-pressed="true"]').waitFor();
}
async function block(id) {
  await selectBlock(id);
  await page.locator('#tab-details').click();
}
async function screenshot(name) {
  await page.screenshot({ path: join(output, name + '.png'), fullPage: true });
  if (name === 'project-discuss') {
    const entries = await page.locator('.discuss-message').evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node);
        return {
          id: node.dataset.discussMessage,
          classes: node.className,
          backgroundColor: style.backgroundColor,
          borderRadius: style.borderRadius,
          padding: style.padding,
          borderTopStyle: style.borderTopStyle,
          borderTopWidth: style.borderTopWidth,
          borderBottomStyle: style.borderBottomStyle,
          borderBottomWidth: style.borderBottomWidth,
        };
      })
    );
    writeFileSync(
      join(output, name + '-styles.json'),
      JSON.stringify(
        {
          sourceCommit: git(root, 'rev-parse', 'HEAD'),
          sourceStatus: git(root, 'status', '--porcelain'),
          observedAt: new Date().toISOString(),
          selector: '.discuss-message',
          entries,
        },
        null,
        2
      ) + '\n'
    );
  }
}
async function selectedGeometry() {
  return page.evaluate(() => {
    const scroll = document.getElementById('graph-scroll');
    const card = document.querySelector('[data-block][aria-pressed="true"]');
    const bounds = scroll.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    const centered = scroll.scrollTop + rect.top + rect.height / 2 - bounds.top - scroll.clientHeight / 2;
    return {
      blockId: card.dataset.block,
      top: rect.top - bounds.top,
      bottom: rect.bottom - bounds.top,
      viewportHeight: scroll.clientHeight,
      scrollTop: scroll.scrollTop,
      centerOffset: rect.top + rect.height / 2 - bounds.top - scroll.clientHeight / 2,
      expectedCenter: Math.max(0, Math.min(scroll.scrollHeight - scroll.clientHeight, centered)),
    };
  });
}
async function graphGeometry(headerPadding) {
  return page.evaluate((padding) => {
    const header = document.querySelector('.factory-header');
    const previousPadding = header.style.paddingBottom;
    if (padding) header.style.paddingBottom = padding;
    const scroll = document.getElementById('graph-scroll');
    const viewport = scroll.getBoundingClientRect();
    const first = document.querySelector('[data-node="__base"]').getBoundingClientRect();
    const last = document.querySelector('[data-node="__destination"]').getBoundingClientRect();
    const bounds = {
      start: first.top - viewport.top,
      end: last.bottom - viewport.top - scroll.clientHeight,
      leadingRoom: first.top - viewport.top + scroll.scrollTop,
      trailingRoom: scroll.scrollHeight - (last.bottom - viewport.top + scroll.scrollTop),
      range: scroll.scrollHeight - scroll.clientHeight,
      viewportHeight: scroll.clientHeight,
      contentHeight: last.bottom - first.top,
    };
    if (padding) header.style.paddingBottom = previousPadding;
    return bounds;
  }, headerPadding);
}

function assertGraphBounds(bounds) {
  const measured = JSON.stringify(bounds);
  assert.ok(bounds.leadingRoom >= 0 && bounds.leadingRoom <= 24, 'Excess space before Starting point. ' + measured);
  assert.ok(
    bounds.trailingRoom >= 0 && bounds.trailingRoom <= Math.max(0, bounds.viewportHeight - bounds.contentHeight) + 24,
    'Excess scroll space after Destination. ' + measured
  );
  assert.ok(
    bounds.range <= Math.max(0, bounds.contentHeight - bounds.viewportHeight) + 48,
    'The graph has blank scroll extents beyond its content. ' + measured
  );
}

async function addSidebarLabel(issueId, label) {
  const response = await page.request.post('/api/issue-annotation', {
    headers: { origin: new URL(page.url()).origin, 'x-factory-action': 'manual' },
    data: { action: 'add', type: 'label', issueId, label },
  });
  assert.ok(response.ok(), await response.text());
}

function observeSidebar(list) {
  const column = list.closest('.sidebar-content');
  const rows = [...list.querySelectorAll('a[data-issue]')];
  const bottom = rows[9].getBoundingClientRect().bottom;
  column.scrollTop += bottom - column.getBoundingClientRect().bottom + 6;
  const snapshot = () => ({
    top: column.scrollTop,
    listTop: list.scrollTop,
    search: document.querySelector('#issue-search').value,
    badge: column.querySelector('[data-issue-badge-filter]').value,
    attention: column.querySelector('[data-issue-attention-first]').checked,
    open: [...column.querySelectorAll('details[open], [aria-expanded=true]')].map((node) => node.id || node.ariaLabel),
    positions: rows.map((row) => row.getBoundingClientRect().top),
    text: column.querySelector('#issue-list').innerText,
  });
  const initial = snapshot();
  let frames = 0;
  let changed;
  function sample() {
    frames++;
    const current = snapshot();
    if (JSON.stringify(current) !== JSON.stringify(initial)) changed ??= current;
    requestAnimationFrame(sample);
  }
  sample();
  window.sidebarEvidence = () => ({ frames, changed, current: snapshot() });
  return { initial, gap: column.getBoundingClientRect().bottom - rows[9].getBoundingClientRect().bottom };
}

async function configureSidebarSelection(ids) {
  await page.setViewportSize({ width: 1440, height: 600 });
  for (const id of ids.slice(0, 13)) await addSidebarLabel(id, 'not-ready');
  await page.reload();
  const { list, toggle } = await sidebarListControls(page, 'Overflow A');
  await toggle.click();
  await page.locator('#inbox-filter-toggle').click();
  const filter = page.locator('#issue-badge-controls [data-issue-badge-filter]');
  const order = page.locator('#issue-badge-controls [data-issue-attention-first]');
  await filter.selectOption('not-ready');
  await order.check();
  const search = page.getByRole('searchbox', { name: 'Search notes, issues and chats' });
  await search.fill('Overflowing issue');
  await page.getByRole('navigation', { name: 'Search results' }).getByRole('link').first().waitFor();
  await search.clear();
  assert.equal(await filter.inputValue(), 'not-ready');
  assert.ok(await order.isChecked());
  await page.locator('#blocked-status-issues summary').click();
  const more = list.locator('..').locator('[data-sidebar-list-more]');
  while (await more.isVisible()) await more.click();
  const rows = list.locator('a[data-issue]');
  assert.equal(await rows.count(), 13);
  return { list, toggle, order, filter, rows };
}

async function checkSidebarSelection(ids) {
  const { list, toggle, order, filter, rows } = await configureSidebarSelection(ids);
  const { initial, gap } = await list.evaluate(observeSidebar);
  assert.ok(initial.top > 0 && Math.abs(gap - 6) <= 1, JSON.stringify({ initial, gap }));
  const selections = [];
  for (const index of [8, 9]) {
    const row = rows.nth(index);
    const id = await row.getAttribute('data-issue');
    const title = 'Overflowing issue ' + ids.indexOf(id);
    await row.click();
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    await list.locator('a.selected[aria-current=page][data-issue="' + id + '"]').waitFor();
    await screenshot('sidebar-selection-' + index);
    const observation = await page.evaluate(() => window.sidebarEvidence());
    assert.deepEqual(observation.current, initial);
    assert.equal(observation.changed, undefined);
    selections.push({ id, title, frames: observation.frames });
  }
  await addSidebarLabel(selections[1].id, 'investigate');
  await list.locator('a.selected [data-issue-badge="investigate"]').waitFor({ state: 'attached' });
  const live = await page.evaluate(() => window.sidebarEvidence().current);
  assert.equal(live.top, initial.top);
  assert.equal(live.listTop, initial.listTop);
  assert.deepEqual(live.open, initial.open);
  await screenshot('sidebar-selection-live');
  await order.uncheck();
  await filter.selectOption('');
  await page.locator('#inbox-filter-toggle').click();
  await toggle.click();
  return { initial, gap, selections, live };
}

async function seedSidebarOverflow() {
  const ids = Array.from({ length: 26 }, (_, index) => '20261120-sidebar-overflow-' + index);
  await importBrowserIssues(
    project,
    ids.map((id, index) => {
      const folder = index < 13 ? 'Overflow A' : 'Overflow B';
      return {
        id,
        report: `---\nid: ${id}\ntitle: Overflowing issue ${index}\nstate: backlog\nfolder: ${folder}\n---\n\nSidebar scrolling fixture.\n`,
      };
    })
  );
  const store = new LocalNotes(project);
  const noteIds = Array.from({ length: 12 }, () => randomUUID());
  for (const [index, id] of noteIds.entries())
    store.action({ action: 'create', id, text: 'Overflowing local note ' + index });
  return { ids, store, noteIds };
}

async function removeSidebarOverflow({ ids, store, noteIds }) {
  await removeBrowserIssues(project, ids);
  for (const id of noteIds) store.action({ action: 'delete', id, basis: store.view().basis });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.reload();
  await page.locator('#sidebar-file-tree details').first().waitFor();
  assert.equal(await page.locator('#open-issues [data-issue^="20261120-sidebar-overflow-"]').count(), 0);
}

async function sidebarListControls(page, label) {
  const toggle = page.getByRole('button', { name: 'Scroll within ' + label, exact: true });
  const id = await toggle.getAttribute('aria-controls');
  const list = page.locator('[id="' + id + '"]');
  return {
    toggle,
    list,
    grip: page.getByRole('separator', { name: 'Resize ' + label, exact: true }),
    height: () => list.evaluate((node) => node.clientHeight),
    visibleCount: () => list.locator(':scope > :visible').count(),
  };
}

async function assertSidebarMode({ toggle, grip }, enabled) {
  assert.equal(await toggle.getAttribute('aria-pressed'), String(enabled));
  assert.equal(await grip.isVisible(), enabled);
  assert.equal(await toggle.evaluate((node) => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
}

async function checkWholeSidebarScroll(page, list) {
  const sidebar = page.locator('.sidebar-content');
  const scrollTop = () => sidebar.evaluate((node) => node.scrollTop);
  await list.locator(':scope > :visible').first().hover();
  const before = await scrollTop();
  await page.mouse.wheel(0, 100);
  await poll(scrollTop, (top) => top > before, 'An off section did not scroll the sidebar');
  assert.equal(await list.evaluate((node) => node.scrollTop), 0);
}

async function checkNestedSidebarScroll(list, page) {
  const point = await list.evaluate((node) => {
    node.scrollIntoView({ block: 'center', inline: 'nearest' });
    node.scrollTop = 0;
    const bounds = node.getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  });
  assert.ok(await list.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)), point));
  await page.mouse.move(point.x, point.y);
  const scrollTop = (element) => element.evaluate((node) => node.scrollTop);
  const sidebar = page.locator('.sidebar-content');
  const before = await scrollTop(sidebar);
  const listBefore = await scrollTop(list);
  await page.mouse.wheel(0, 100);
  await poll(
    () => scrollTop(list),
    (top) => top > listBefore,
    (await list.getAttribute('id')) + ' did not scroll'
  );
  assert.equal(await scrollTop(sidebar), before);
}

async function checkSidebarHeightPersistence(page) {
  const a = await sidebarListControls(page, 'Overflow A');
  const b = await sidebarListControls(page, 'Overflow B');
  await assertSidebarMode(a, false);
  await assertSidebarMode(b, false);
  await assertSidebarMode(await sidebarListControls(page, 'Local notes'), false);
  await checkWholeSidebarScroll(page, a.list);

  await a.toggle.click();
  await dragGrip(page, a.grip, -26);
  const savedA = await a.height();
  await a.toggle.click();
  const more = a.list.locator('..').getByRole('button', { name: 'Show more…', exact: true });
  const reveals = [];
  for (const count of [5, 10, 13]) {
    assert.equal(await a.visibleCount(), count);
    assert.equal(await b.visibleCount(), 5);
    reveals.push({ count, height: await a.height() });
    if (count < 13) await more.click();
  }
  assert.equal(await more.isVisible(), false);
  assert.ok(reveals[0].height < reveals[1].height && reveals[1].height < reveals[2].height);
  await screenshot('sidebar-scroll-whole-column');

  await a.toggle.click();
  await assertSidebarMode(a, true);
  assert.equal(await a.height(), savedA, 'Show more preserves the height set by the grip');
  await checkNestedSidebarScroll(a.list, page);
  await dragGrip(page, a.grip, -52);
  const resizedA = await a.height();
  assert.equal(resizedA, savedA - 52);

  await b.toggle.click();
  await checkNestedSidebarScroll(b.list, page);
  const beforeB = await b.height();
  await dragGrip(page, b.grip, -26);
  const resizedB = await b.height();
  assert.equal(resizedB, beforeB - 26);
  assert.notEqual(resizedA, resizedB);
  assert.equal(await a.height(), resizedA);
  await b.toggle.click();

  await page.reload();
  await assertSidebarMode(a, true);
  await assertSidebarMode(b, false);
  assert.equal(await a.height(), resizedA);
  await checkWholeSidebarScroll(page, b.list);
  await b.toggle.click();
  await assertSidebarMode(b, true);
  assert.equal(await b.height(), resizedB);
  return {
    reveals,
    heightBeforeReveals: savedA,
    restored: { a: resizedA, b: resizedB },
    modesAfterRefresh: [true, false],
  };
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  coverage?.addOrigin(baseURL, 'factory');
  browser = await chromium.launch({ headless: true, channel: 'chrome', ignoreDefaultArgs: ['--hide-scrollbars'] });
  coverage?.watch(browser);
  runner.browser = browser.version();
  const context = await browser.newContext({ baseURL, colorScheme: 'dark', viewport: { width: 1440, height: 960 } });
  if (traceFailures) {
    await context.tracing.start({ screenshots: true, snapshots: true });
    tracing = context.tracing;
  }
  page = await context.newPage();
  observeBrowserPage(page);
  await check(flowBrowserScenarioNames['--developer-session'], () => developerSessionBrowserCheck(page, baseURL));
  await check(flowBrowserScenarioNames['--project-publish'], () =>
    projectPublishBrowserCheck({ page, project, screenshot })
  );
  await check(flowBrowserScenarioNames['--workspace-header'], () =>
    withQueueConfiguration({ page, project, root }, () => {
      installBrowserHumanInput(project, root);
      return workspaceHeaderBrowserChecks({
        page,
        project,
        output,
        candidate,
        screenshot,
        sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
      });
    })
  );
  await check(flowBrowserScenarioNames['--factory-theme'], () => factoryThemeBrowserCheck(browser, baseURL, output));
  await check(flowBrowserScenarioNames['--queue-header'], () =>
    queueHeaderBrowserChecks({ page, service, project, screenshot, output, candidate })
  );
  await check(flowBrowserScenarioNames['--report-library'], () =>
    reportLibraryBrowserChecks({ page, project, output, candidate, screenshot })
  );
  await check(flowBrowserScenarioNames['--folder-layout'], () =>
    folderLayoutBrowserChecks({ page, project, output, candidate, screenshot })
  );
  await check(flowBrowserScenarioNames['--folder-chat'], () =>
    folderChatBrowserChecks({ page, project, service, output, candidate, screenshot })
  );
  await check('Manual Close remains discoverable after Merge and automatic closing needs no prompt', () =>
    manualCloseBrowserChecks({ page, project, service, output, root, poll, screenshot })
  );
  await check(flowBrowserScenarioNames['--close-feature-proof'], () => {
    ensureFixtureLifecycle();
    return closeFeatureProofBrowserCheck({ page, project, service, output, candidate, screenshot, runner });
  });
  await check('Rejected branch update errors can be dismissed', () =>
    errorRecoveryBrowserChecks({ page, service, project, output })
  );
  const noChangesCheck = () =>
    check('Publication with no changes offers Cannot Reproduce closure', () =>
      noChangesBrowserChecks({ page, service, project, output, root, poll })
    );
  if (!process.argv.includes(flowBrowserOrderModifier)) await noChangesCheck();
  await check(flowBrowserScenarioNames['--sidebar-scroll'], async () => {
    const fixture = await seedSidebarOverflow();
    try {
      await page.goto('/');
      await page.locator('#sidebar-file-tree details').first().waitFor();
      const sizes = await checkSidebarHeightPersistence(page);
      const notes = await sidebarListControls(page, 'Local notes');
      await notes.toggle.click();
      for (const viewport of [
        { width: 1440, height: 720 },
        { width: 768, height: 600 },
      ]) {
        await page.setViewportSize(viewport);
        await page.reload();
        for (const label of ['Local notes', 'Overflow A', 'Overflow B']) {
          const { list } = await sidebarListControls(page, label);
          await checkNestedSidebarScroll(list, page);
        }
        const fileTree = page.locator('#sidebar-file-tree');
        await fileTree.scrollIntoViewIfNeeded();
        await fileTree.hover({ position: { x: 25, y: 8 } });
        const sidebarScroll = () => page.locator('.sidebar-content').evaluate((node) => node.scrollTop);
        const outerBefore = await sidebarScroll();
        await page.mouse.wheel(0, 100);
        await poll(sidebarScroll, (top) => top > outerBefore, 'Files still scroll with the sidebar');
        const footer = page.locator('.sidebar-footer');
        await footer.scrollIntoViewIfNeeded();
        assert.ok(await footer.isVisible());
        const resizer = await page.locator('#sidebar-resizer').boundingBox();
        const sidebar = await page.locator('.sidebar').boundingBox();
        assert.ok(Math.abs(resizer.y - sidebar.y) <= 1 && Math.abs(resizer.height - sidebar.height) <= 1);
        await page.locator('#sidebar-resizer').focus();
        const widthBefore = (await page.locator('.sidebar').boundingBox()).width;
        await page.keyboard.press('ArrowRight');
        assert.ok((await page.locator('.sidebar').boundingBox()).width > widthBefore);
        await screenshot('sidebar-scroll-' + viewport.width);
      }
      await notes.toggle.click();
      const selection = await checkSidebarSelection(fixture.ids);
      writeFileSync(join(output, 'sidebar-scroll.json'), JSON.stringify({ candidate, sizes, selection }, null, 2));
    } finally {
      await removeSidebarOverflow(fixture);
    }
  });
  await check('Status pseudo-folders track project issues without moving them', () =>
    issueStatusFoldersBrowserChecks({ page, project, service, poll, screenshot, output, candidate, runner })
  );
  await check(flowBrowserScenarioNames['--folder-issue-progress'], () =>
    folderIssueProgressBrowserChecks({ page, project, service, output, candidate, screenshot })
  );
  await check(flowBrowserScenarioNames['--folder-delete-selection'], () => {
    ensureFixtureLifecycle();
    return folderDeletionBrowserChecks({ page, project, service, output, candidate, runner, command });
  });
  await check(flowBrowserScenarioNames['--permanent-delete'], () => {
    ensureFixtureLifecycle();
    return permanentDeleteBrowserChecks({ page, project, service, poll, screenshot, output, candidate, command });
  });
  await check(flowBrowserScenarioNames['--github-issues'], () => {
    ensureFixtureLifecycle();
    expectedScenarioErrors.set(activeScenario, [['/api/github-issues', 503, gitHubRefreshFailure]]);
    return gitHubIssuesBrowserChecks({ page, project, root, service, output, candidate, runner, poll, screenshot });
  });
  await check(flowBrowserScenarioNames['--sequential-master'], async () => {
    const { attachment } = await sequentialWorkspaceChecks({
      page,
      project,
      service,
      poll,
      screenshot,
      output,
      root,
      sourceCommit: candidate.revision,
      sourceTree: candidate.tree,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    });
    expectedScenarioErrors.set(activeScenario, [
      ['/api/flow-action', attachment.denied.status, attachment.denied.error],
      ['/api/folder-strategies', 400, 'Choose a listed selection strategy or default.'],
    ]);
  });
  await check(flowBrowserScenarioNames['--issue-blocker-retries'], () =>
    blockerWorkspaceChecks({ page, project, service, poll, screenshot, output })
  );
  await check(flowBrowserScenarioNames['--issue-discuss'], () =>
    issueDiscussWorkspaceChecks({ page, project, service, poll, screenshot, output })
  );
  await check(flowBrowserScenarioNames['--issue-reopen'], () =>
    reopenWorkspaceChecks({ page, project, root, service, screenshot, output, poll })
  );
  await check(flowBrowserScenarioNames['--project-app'], () =>
    projectAppWorkspaceChecks({ page, project, service, output, root, poll })
  );
  await check('Closed issue selections archive together and issue links open the normal view', () =>
    projectIssuesBrowserChecks({ page, project, root, output, service })
  );
  part = '--ci-part=1a-inbox';
  await check(serverHeapCheck, () =>
    withQueueConfiguration({ page, project, root }, () =>
      serverHeapBrowserChecks({ page, baseURL, output, poll, observeBrowserPage })
    )
  );
  await check(flowBrowserScenarioNames['--inbox-group-drag'], () =>
    withHealthyBrowserFixture(page, () => masterDragBrowserChecks({ page, project, root, output, service, poll }))
  );
  await check(flowBrowserScenarioNames['--sidebar-multi-drag'], () => {
    expectedScenarioErrors.set(activeScenario, [['/api/flow-action', 409, sidebarGroupMoveFailure]]);
    return sidebarMultiDragBrowserChecks({ page, project, root, output, service, poll });
  });
  await check(masterIssuesCheck, () =>
    masterIssueBrowserChecks({
      page,
      project,
      root,
      output,
      candidate,
      poll,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(manualSubIssueRemovalCheck, () =>
    manualSubIssueRemovalBrowserChecks({ page, project, root, output, service })
  );
  await check(investigativeGroupingCheck, () =>
    investigativeGroupingBrowserChecks({ page, project, output, candidate, clickAction, poll })
  );
  await check(issueAnnotationsCheck, () =>
    issueAnnotationBrowserChecks({
      page,
      project,
      root,
      output,
      poll,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(navigationCheck, () =>
    withQueueConfiguration({ page, project, root }, () =>
      projectNavigationBrowserChecks({ page, poll, screenshot, output, candidate, project, service, root })
    )
  );
  await check(flowBrowserScenarioNames['--project-investigate'], () =>
    withQueueConfiguration({ page, project, root }, () =>
      projectInvestigateBrowserChecks({ page, project, output, candidate, screenshot })
    )
  );
  await check(inboxFlowCheck, () =>
    inboxFlowBrowserChecks({
      page,
      service,
      project,
      poll,
      screenshot,
      output,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(flowBrowserScenarioNames['--inbox-execution-status'], () =>
    inboxStatusBrowserChecks({
      page,
      service,
      screenshot,
      output,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(flowBrowserScenarioNames['--merge-repair-rounds'], () => {
    ensureFixtureLifecycle();
    return mergeRepairRoundsBrowserCheck({
      page,
      project,
      service,
      output,
      poll,
      screenshot,
      selectBlock,
      clickAction,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch, ci: process.env.CI === 'true' },
    });
  });
  await check(reportsCheck, () =>
    investigationReportsBrowserChecks({ page, project, service, poll, screenshot, output })
  );
  await check('Investigation controls remain above the graph', () =>
    investigationToolbarBrowserChecks({ page, service, screenshot })
  );
  await check(investigationFlowsCheck, () =>
    withQueueConfiguration({ page, project, root }, () =>
      investigationFlowsBrowserChecks({ page, service, poll, screenshot })
    )
  );
  part = '--ci-part=1b-project';
  await check(discussCheck, async () => {
    await projectDiscussBrowserChecks({ page, project, service, poll, screenshot, output });
    await assertCleanBrowser();
  });
  await check(flowBrowserScenarioNames['--project-discuss-folders'], async () => {
    await discussFoldersBrowserChecks({ page, project, service, screenshot, output, candidate, clickAction });
    await assertCleanBrowser();
  });
  await check(flowBrowserScenarioNames['--boss-conversation'], () =>
    bossConversationBrowserChecks({ page, service, poll, screenshot, output, sourceCommit: candidate.revision })
  );
  await check(flowBrowserScenarioNames['--boss-queue-messages'], () =>
    bossQueueMessageBrowserChecks({
      page,
      service,
      output,
      screenshot,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(flowBrowserScenarioNames['--boss-batch-queues'], () =>
    bossBatchQueueBrowserChecks({
      page,
      service,
      poll,
      screenshot,
      output,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(flowBrowserScenarioNames['--pinned-chat-composer'], () =>
    pinnedChatComposerBrowserChecks({ page, project, service, poll, screenshot, output, candidate })
  );
  await check(flowBrowserScenarioNames['--project-night'], () =>
    projectNightBrowserChecks({
      page,
      project,
      service,
      poll,
      screenshot,
      output,
      candidate,
      sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
    })
  );
  await check(flowBrowserScenarioNames['--discuss-ui-design'], () =>
    discussUiDesignBrowserChecks({ page, project, service, poll, screenshot, output })
  );
  await check(flowBrowserScenarioNames['--project-discuss-disposition'], () =>
    discussDispositionBrowserChecks({ page, service, project, root, output, poll, screenshot, candidate, runner })
  );
  await check(flowBrowserScenarioNames['--review-retros'], () =>
    reviewRetrosBrowserChecks({ page, service, project, root, output, poll, screenshot, candidate })
  );
  await check(inboxDiscussCheck, () =>
    inboxDiscussBrowserChecks({ page, service, screenshot, output, candidate, runner })
  );
  await check('Factory provider settings save enablement and quota warnings', () =>
    providerSettingsBrowserChecks({ page, project, screenshot, output, candidate })
  );
  await check(flowBrowserScenarioNames['--issue-default-sections'], () =>
    withQueueConfiguration({ page, project, root }, () =>
      issueDefaultsBrowserCheck({ page, project, poll, screenshot })
    )
  );
  await check(settingsCheck, () =>
    withQueueConfiguration({ page, project, root }, () =>
      projectSettingsBrowserChecks({ page, project, service, logs, poll, screenshot, output, candidate })
    )
  );
  await check(flowBrowserScenarioNames['--boss-auto-restart'], () =>
    autoRestartBrowserChecks({ page, service, screenshot, output, candidate })
  );
  await check(assetStorageCheck, () => assetStorageBrowserChecks({ page, output, poll, screenshot }));
  await check(storesCheck, () => issueStoresBrowserChecks({ page, project, service, logs, poll, screenshot }));
  part = '--ci-part=1b-issues';
  await check(aiTextCheck, () => aiTextBrowserChecks({ page, project, service, poll, screenshot }));
  async function withIsolatedClock(run) {
    const isolated = await browser.newContext({ baseURL, viewport: page.viewportSize() });
    try {
      const fixture = await isolated.newPage();
      observeBrowserPage(fixture);
      await run({
        page: fixture,
        project,
        service,
        screenshot: (name) => fixture.screenshot({ path: join(output, name + '.png'), fullPage: true }),
      });
    } finally {
      await isolated.close();
    }
  }
  await check(interfaceStateCheck, () => withIsolatedClock(interfaceStateBrowserChecks));
  await check(flowBrowserScenarioNames['--stalled-flow-action'], () =>
    withIsolatedClock(flowActionTimeoutBrowserChecks)
  );
  await check('Issues and Local notes use matching text styles', async () => {
    const id = '20261126-sidebar-labels-fixture';
    await writeBrowserIssue(project, {
      id,
      title: 'Saved issue in Project Issues',
      body: 'Open the Project Issues list from the header.',
    });
    try {
      await withQueueConfiguration({ page, project, root }, async () => {
        installBrowserHumanInput(project, root);
        await page.goto('/');
        const issues = page.locator('.sidebar-heading #new-issue');
        const notes = page.locator('#local-notes > header > h2');
        await issues.waitFor();
        await notes.waitFor();
        if (process.env.TIMEY_FLOW_BROWSER_FIXTURE_FAULT === 'notes-style')
          await notes.evaluate((node) => node.style.setProperty('font-size', '41px', 'important'));
        if (process.env.TIMEY_FLOW_BROWSER_FIXTURE_FAULT === 'notes-console')
          await page.evaluate(() => console.error('Injected Local Notes console error'));
        const textStyle = (node) => {
          const style = getComputedStyle(node);
          return Object.fromEntries(
            [
              'fontFamily',
              'fontSize',
              'fontWeight',
              'fontStyle',
              'lineHeight',
              'letterSpacing',
              'textTransform',
              'color',
            ].map((property) => [property, style[property]])
          );
        };
        const styles = { issues: await issues.evaluate(textStyle), notes: await notes.evaluate(textStyle) };
        await screenshot('sidebar-labels');
        writeFileSync(
          join(output, 'sidebar-labels-styles.json'),
          JSON.stringify(
            {
              candidate,
              sourceCommit: candidate.revision,
              sourceTree: candidate.tree,
              sourceClean: candidate.clean,
              sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
              styles,
              screenshot: join(output, 'sidebar-labels.png'),
            },
            null,
            2
          ) + '\n'
        );
        assert.deepEqual(styles.issues, styles.notes, 'Issues text styling matches Local notes');
        const [queue] = await Promise.all([
          page.waitForResponse((response) => new URL(response.url()).pathname === '/api/project-issues'),
          page.locator('#project-tab-issues').click(),
        ]);
        assert.equal(queue.status(), 200, await queue.text());
        await page.locator('#project-issues').waitFor();
        const frame = page.frameLocator('#project-issues iframe');
        await frame.locator('[data-project-issue-mode="open"]').waitFor();
        await frame.locator(`[data-issue-row="${id}"]`).waitFor();
        await assertCleanBrowser();
      });
    } finally {
      await poll(
        async () => {
          try {
            await removeBrowserIssue(project, id);
            return null;
          } catch (error) {
            if (error.code !== 'STORE_PENDING' || error.pending) throw error;
            return error.message;
          }
        },
        (pending) => pending === null,
        'A pending storage operation kept the sidebar labels fixture from being deleted.'
      );
    }
  });
  await check('Local notes capture and handoff preserve flow', async () => {
    await localNotesBrowserChecks({ page, project, service, poll, screenshot, output, candidate, runner });
    await assertCleanBrowser({
      expected: [['/api/local-notes-action', 400, 'Local notes changed. Refresh before saving this edit.']],
    });
  });
  await check('Floating notes retain drafts and save to their original destination', async () => {
    await floatNoteBrowserChecks({ page, project, poll, screenshot, output, candidate });
    await assertCleanBrowser();
  });
  await check('Automate me dots follow each active response', () =>
    automateActivityBrowserChecks({
      page,
      service,
      screenshot,
      poll,
      output,
      source: {
        sourceCommit: candidate.revision,
        sourceTree: candidate.tree,
        sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
      },
    })
  );
  await check('Activity dots stay anchored and reflect actual work', () =>
    activityBrowserChecks({ page, project, service, poll, screenshot, output })
  );
  await check('Issue and project chats retain semantic progress', async () => {
    await chatProgressBrowserChecks({ page, project, service, poll, screenshot, output, clickAction });
    await Promise.all(pendingResponses);
    assert.deepEqual(
      inScenario(logs.responses).filter(({ path, status }) => path === '/api/project-discuss-action' && status >= 400),
      []
    );
  });
  await check(flowBrowserScenarioNames['--codex-block-feedback'], () =>
    codexFeedbackBrowserCheck({ page, service, project, root, poll, screenshot, output, clickAction })
  );
  await check(flowBrowserScenarioNames['--chat-context'], () =>
    chatContextBrowserChecks({ page, project, service, poll, screenshot, output })
  );
  await check('Issue flow scrollbar appears only while scrolling', async () => {
    const id = '20261122-issue-scrollbar-fixture';
    await writeBrowserIssue(project, {
      id,
      title: 'Scroll the issue flow',
      body: 'Show the scrollbar only during scrolling.',
    });
    try {
      await page.setViewportSize({ width: 1440, height: 640 });
      await page.goto('/?issue=' + id);
      await page.locator('[data-node="__destination"]').waitFor();
      const scroll = page.locator('#graph-scroll');
      const observe = () =>
        scroll.evaluate((node) => ({
          scrollbarColor: getComputedStyle(node).scrollbarColor,
          scrollTop: node.scrollTop,
          clientWidth: node.clientWidth,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
        }));
      const transparent = 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)';
      await page.waitForTimeout(900);
      const idle = await observe();
      writeFileSync(join(output, 'issue-scrollbar.json'), JSON.stringify({ candidate, idle }, null, 2) + '\n');
      assert.ok(idle.scrollHeight > idle.clientHeight, 'The issue flow must overflow vertically.');
      assert.equal(idle.scrollbarColor, transparent, 'The issue scrollbar must be hidden while idle.');
      await screenshot('issue-scrollbar-idle');
      await scroll.hover();
      await page.mouse.wheel(0, idle.scrollTop > 0 ? -180 : 180);
      const scrolling = await poll(
        observe,
        (value) => value.scrollTop !== idle.scrollTop && value.scrollbarColor !== transparent,
        'The issue scrollbar appears during wheel scrolling.'
      );
      await screenshot('issue-scrollbar-active');
      const stopped = await poll(
        observe,
        (value) => value.scrollbarColor === transparent,
        'The issue scrollbar hides after scrolling stops.'
      );
      assert.equal(scrolling.clientWidth, idle.clientWidth, 'Showing the scrollbar must not shift the flow.');
      assert.equal(stopped.clientWidth, idle.clientWidth, 'Hiding the scrollbar must not shift the flow.');
      assert.equal(stopped.scrollTop, scrolling.scrollTop, 'Hiding the scrollbar must preserve the scroll position.');
      await screenshot('issue-scrollbar-stopped');
      writeFileSync(
        join(output, 'issue-scrollbar.json'),
        JSON.stringify({ candidate, idle, scrolling, stopped }, null, 2) + '\n'
      );
    } finally {
      await page.goto('about:blank');
      await removeBrowserIssue(project, id);
      await page.setViewportSize({ width: 1440, height: 960 });
    }
  });
  await check(folderSettingsCheck, () =>
    flowFolderSettingsBrowserChecks({
      page,
      project,
      service,
      logs,
      screenshot,
      poll,
      scenarioPageErrors: () => inScenario(logs.pageErrors),
    })
  );
  if (process.argv.includes(flowBrowserOrderModifier)) await noChangesCheck();
  await check(followupsCheck, () => flowFollowupsBrowserChecks({ page, service, logs, screenshot }));
  await check(flowBrowserScenarioNames['--merge-disclosures'], () =>
    mergeDisclosuresBrowserChecks({ page, service, project, screenshot, output })
  );
  await check(flowBrowserScenarioNames['--recent-error'], () =>
    recentErrorBrowserChecks({ page, service, project, screenshot, output })
  );
  await check(flowBrowserScenarioNames['--issue-chat-resize'], () =>
    issueChatResizeBrowserCheck({ page, project, service })
  );
  await check(flowBrowserScenarioNames['--inbox-chat-reading'], () =>
    inboxChatBrowserChecks({ page, service, project, poll, screenshot, output })
  );
  await check(flowBrowserScenarioNames['--inbox-details'], () =>
    inboxDetailsBrowserChecks({ page, service, project, poll, screenshot, output })
  );
  await check(mergeSettingsCheck, async () => {
    const id = '20261119-merge-settings-fixture';
    await importBrowserIssue(
      project,
      id,
      `---\nid: ${id}\ntitle: Merge verification settings\nstate: backlog\n---\n\nUse GitHub checks before merging.\n`
    );
    const request = service.flows.read(service.flows.selected(id)).blocks.find(({ kind }) => kind === 'request');
    await page.goto('/?issue=' + id);
    await block(request.id);
    assert.equal(await page.getByRole('checkbox', { name: 'Run full regression suite' }).count(), 0);
    await page.locator('[data-open-palette]').click();
    const palette = page.locator('#palette-dialog');
    await palette.locator('[data-add-kind="work"]').first().waitFor();
    assert.equal(await palette.locator('[data-add-kind="verify"]').count(), 0);
    await palette.locator('button[data-close-dialog="palette-dialog"]').click();
  });
  await check(flowBrowserScenarioNames['--workspace-open'], async () => {
    const executionCount = logs.execution.length;
    const modelCallCount = logs.modelCalls.length;
    await page.goto('/');
    await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
    assert.equal(logs.execution.length, executionCount);
    assert.equal(logs.modelCalls.length, modelCallCount);
    assert.equal(inScenario(logs.requests).filter((item) => item.path === '/api/flow-skills').length, 0);
    assert.equal(await page.locator('#new-issue').count(), 1);
    await screenshot('empty-desktop');
  });
  await check('Creating an issue uses the default folder and permits an explicit destination', async () => {
    await page.locator('#new-issue').click();
    const folder = page.locator('#capture-folder');
    assert.equal(await folder.inputValue(), 'Inbox');
    assert.notEqual(await folder.getAttribute('required'), null);
    assert.equal(await folder.evaluate((select) => select.validity.valid), true);
    await folder.selectOption('Inbox');
    await page.locator('#capture-dialog .icon-button[data-close-dialog="capture-dialog"]').click();
    assert.equal(await page.locator('#issue-list').getByText('Unfiled', { exact: true }).count(), 0);
  });
  async function checkMarkdownFileMenu(tree) {
    const editor = page.getByRole('region', { name: 'checklist.md' });
    await editor.getByRole('heading', { name: 'checklist.md', exact: true }).waitFor();
    const menu = editor.locator('#markdown-file-menu > summary');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await menu.click();
    await editor.getByRole('button', { name: 'Copy path', exact: true }).click();
    await editor.getByText('Path copied', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), join(project, 'user/Notes/checklist.md'));
    const folder = tree.locator('[data-directory-root="user"][data-directory-path="Notes"]');
    await folder.locator('summary .folder-disclosure').click();
    const file = folder.getByRole('button', { name: 'checklist.md', exact: true });
    await file.waitFor({ state: 'hidden' });
    await menu.click();
    await editor.getByRole('button', { name: 'Reveal in project view' }).click();
    await file.and(page.locator('[aria-current="true"]')).waitFor();
    assert.ok(await editor.isVisible());
    await menu.click();
    await editor.getByRole('button', { name: 'Reveal in Finder' }).waitFor();
    await menu.click();
  }

  async function checkMarkdownResize(form, composer) {
    const handle = form.getByRole('separator', { name: 'Resize chat composer' });
    assert.equal(await composer.evaluate((node) => getComputedStyle(node).resize), 'none');
    await handle.press('End');
    const before = await composer.boundingBox();
    await handle.scrollIntoViewIfNeeded();
    const edge = await handle.boundingBox();
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
    await page.mouse.down();
    await page.mouse.move(edge.x + edge.width / 2, edge.y - 28, { steps: 4 });
    await page.mouse.up();
    assert.ok((await composer.boundingBox()).height < before.height - 15);
  }

  async function checkMarkdownChat() {
    const originalOptions = service.projectDiscussOptions;
    service.projectDiscuss?.close();
    service.projectDiscuss = null;
    service.projectDiscussOptions = {
      ...originalOptions,
      createProvider: () => ({
        async turn(_session, { markdownDraft }) {
          assert.equal(markdownDraft.kind, 'markdown');
          assert.equal(markdownDraft.text, '# Updated checklist');
          return {
            text: 'I revised the title.',
            markdownEdit: '# Edited by chat',
            suggestion: 'Review the revised title',
          };
        },
        close() {},
      }),
    };
    try {
      await page.locator('#markdown-chat-toggle').click();
      const chat = page.getByRole('region', { name: 'Markdown chat' });
      const composerForm = chat.locator('.discuss-composer');
      const composerPrompts = composerForm.getByRole('group', { name: 'Markdown chat suggestions' });
      await composerPrompts.getByRole('button', { name: 'Reword', exact: true }).click();
      const composer = chat.getByRole('textbox', { name: 'Message about checklist.md' });
      await chat.getByText('I revised the title.').waitFor();
      await page.locator('#markdown-status').filter({ hasText: 'Chat edited the draft' }).waitFor();
      assert.equal(await page.locator('#markdown-source').inputValue(), '# Edited by chat');
      assert.equal(readFileSync(join(project, 'user/Notes/checklist.md'), 'utf8'), '# Updated checklist');
      await chat.getByText('Review the revised title', { exact: true }).waitFor();
      await composer.press('Tab');
      assert.equal(await composer.inputValue(), 'Review the revised title');
      await checkMarkdownResize(composerForm, composer);
      await page.locator('#markdown-save').click();
      await page
        .locator('#markdown-status')
        .filter({ hasText: /^Saved$/ })
        .waitFor();
      await chat.getByRole('button', { name: 'Close Markdown chat' }).click();
      await chat.waitFor({ state: 'hidden' });
      assert.equal(
        await page.locator('#markdown-chat-toggle').evaluate((node) => node === document.activeElement),
        true
      );
      await page.locator('#markdown-chat-toggle').click();
      await chat.getByText('I revised the title.').waitFor();
    } finally {
      service.projectDiscuss?.close();
      service.projectDiscuss = null;
      service.projectDiscussOptions = originalOptions;
    }
  }

  await check(flowBrowserScenarioNames['--sidebar-markdown'], async () => {
    mkdirSync(dirname(workOverride), { recursive: true });
    mkdirSync(dirname(workExtension), { recursive: true });
    await page.goto('/');
    const tree = page.locator('#sidebar-file-tree');
    const sidebar = page.locator('.sidebar');
    for (const label of ['Files', 'System', 'Open'])
      assert.equal(await sidebar.getByText(label, { exact: true }).count(), 0);
    assert.equal(await sidebar.getByRole('button', { name: 'Add Folder…', exact: true }).count(), 0);
    assert.equal(await sidebar.getByRole('button', { name: 'New File', exact: true }).count(), 0);
    await tree.locator('a[data-file-root="user"][data-file-path=""]').waitFor();
    assert.equal(await tree.locator('[data-file-root="system-flow"]').count(), 0);
    await page.goto('/?fileRoot=system-flow');
    await page.getByRole('heading', { name: 'flow', exact: true }).waitFor();
    assert.equal(await page.locator('#issue-folder-content').isVisible(), false);
    assert.equal(await page.locator('#graph-scroll').isVisible(), false);
    const folderView = page.locator('#folder-workspace');
    for (const name of ['Chat', 'Open folder in Finder', 'Delete folder'])
      await folderView.getByRole('button', { name, exact: true }).waitFor();
    page.once('dialog', (dialog) => void dialog.dismiss());
    await page.locator('#delete-sidebar-folder').click();
    await page.waitForFunction(() => !document.getElementById('delete-sidebar-folder').disabled);
    assert.ok(existsSync(join(root, 'factory/system/flow')));
    await page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('factory-open-markdown', {
          detail: { root: 'system-flow', path: 'defaults.md' },
        })
      )
    );
    await page.getByRole('region', { name: 'defaults.md' }).waitFor();
    assert.ok((await page.locator('#markdown-source').getAttribute('readonly')) !== null);
    await page.locator('#markdown-close').click();
    await tree
      .locator('[data-directory-root="user"][data-directory-path=""] > summary > .sidebar-folder-create')
      .click();
    await page.locator('#sidebar-file-path').fill('Notes');
    await page.locator('#sidebar-file-submit').click();
    await page.locator('#sidebar-file-dialog').waitFor({ state: 'hidden' });
    writeFileSync(join(project, 'user/Notes/checklist.md'), '# Checklist');
    await tree
      .locator('[data-directory-root="user"][data-directory-path="Notes"] > summary > .folder-disclosure')
      .click();
    await tree.locator('.sidebar-file-link[data-file-root="user"][data-file-path="Notes/checklist.md"]').click();
    await page.getByRole('region', { name: 'checklist.md', exact: true }).waitFor();
    assert.equal(
      await tree
        .locator('[data-file-root="user"][data-file-path="flow"], [data-file-root="user"][data-file-path^="flow/"]')
        .count(),
      0
    );
    assert.equal(await page.locator('#markdown-source').inputValue(), '# Checklist');
    assert.equal(await page.locator('#markdown-template').inputValue(), 'none');
    await checkMarkdownFileMenu(tree);
    const source = page.getByRole('textbox', { name: 'Markdown source' });
    const handle = page.getByRole('separator', { name: 'Resize Markdown source' });
    assert.equal(await source.evaluate((node) => getComputedStyle(node).resize), 'none');
    await handle.press('Home');
    const originalHeight = (await source.boundingBox()).height;
    await handle.press('ArrowDown');
    assert.ok((await source.boundingBox()).height > originalHeight);

    await source.press('End');
    await source.press('Tab');
    assert.equal(await source.inputValue(), '# Checklist  ');
    assert.equal(await source.evaluate((field) => document.activeElement === field), true);
    await source.press('Shift+Tab');
    assert.equal(await source.evaluate((field) => document.activeElement === field), false);

    await page.locator('#markdown-source').fill('# Updated checklist');
    assert.equal(readFileSync(join(project, 'user/Notes/checklist.md'), 'utf8'), '# Checklist');
    await page.locator('#markdown-preview-toggle').click();
    await page.locator('#markdown-preview').getByRole('heading', { name: 'Updated checklist' }).waitFor();
    await page.locator('#markdown-save').click();
    await page
      .locator('#markdown-status')
      .filter({ hasText: /^Saved$/ })
      .waitFor();
    assert.equal(readFileSync(join(project, 'user/Notes/checklist.md'), 'utf8'), '# Updated checklist');
    await checkMarkdownChat();
    await tree.locator('a[data-file-root="user"][data-file-path="Notes"]').click();
    await page.getByRole('heading', { name: 'Notes', exact: true }).waitFor();
    page.once('dialog', (dialog) => void dialog.accept());
    await page.locator('#delete-sidebar-folder').click();
    await page.getByText('Moved folder to Trash.', { exact: true }).waitFor();
    assert.equal(existsSync(join(project, 'user/Notes')), false);
    const trashed = readdirSync(join(output, 'Trash'));
    assert.equal(readFileSync(join(output, 'Trash', trashed[0], 'checklist.md'), 'utf8'), '# Edited by chat');
    const external = mkdtempSync(join(tmpdir(), 'timey-sidebar-outside-'));
    writeFileSync(join(external, 'folder.md'), '# Outside folder');
    await sidebar.evaluate((element, url) => {
      const transfer = new DataTransfer();
      transfer.setData('text/uri-list', url);
      element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, pathToFileURL(external).href);
    await tree.locator('.sidebar-file-link[data-file-path="folder.md"]').waitFor();
    await tree.locator('.sidebar-file-link[data-file-path="folder.md"]').click();
    await page.getByRole('region', { name: 'folder.md', exact: true }).waitFor();
    assert.equal(await page.locator('#markdown-source').inputValue(), '# Outside folder');
    assert.notEqual(await page.locator('#markdown-source').getAttribute('readonly'), null);
    assert.equal(await page.locator('#markdown-install').isVisible(), false);
    await page.locator('#markdown-close').click();
    rmSync(external, { recursive: true, force: true });
    await screenshot('sidebar-folders');
    await page.reload();
    await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
  });
  await check(flowBrowserScenarioNames['--project-settings-initialize'], async () => {
    const executionCount = logs.execution.length;
    const modelCallCount = logs.modelCalls.length;
    const labels = join(project, '.issues/triage-labels.md');
    rmSync(labels, { force: true });
    await page.locator('#project-settings').click();
    const settings = page.locator('#project-settings-view');
    await settings.locator('[data-settings-page="lifecycle"]').click();
    const initialize = settings.locator('[data-settings-initialize]');
    const openFile = settings.locator('[data-settings-action="open-lifecycle"]');
    await initialize.waitFor();
    assert.equal(await openFile.isDisabled(), true);
    await screenshot('project-settings-missing');
    assert.equal(logs.execution.length, executionCount);
    assert.equal(logs.modelCalls.length, modelCallCount);
    await page.keyboard.press('Escape');
    assert.throws(() => readFileSync(labels), /ENOENT/);
    await page.locator('#project-settings').click();
    await settings.locator('[data-settings-page="lifecycle"]').click();
    await initialize.click();
    await poll(() => openFile.isEnabled(), Boolean, 'Initialized lifecycle file did not become available.');
    assert.equal(await initialize.count(), 0);
    const saved = readFileSync(labels, 'utf8');
    assert.match(saved, /ready-to-close/);
    assert.equal(logs.execution.length, executionCount);
    assert.equal(logs.modelCalls.length, modelCallCount);
    await page.keyboard.press('Escape');
    await page.reload();
    await page.locator('#project-settings').click();
    await settings.locator('[data-settings-page="lifecycle"]').click();
    await poll(() => openFile.isEnabled(), Boolean, 'Saved lifecycle file did not remain available.');
    assert.equal(await initialize.count(), 0);
    assert.equal(readFileSync(labels, 'utf8'), saved);
    await screenshot('project-settings-configured');
    await page.keyboard.press('Escape');
  });
  await check(flowBrowserScenarioNames['--action-list-toggle'], () =>
    withQueueConfiguration({ page, project, root }, async () => {
      await page.goto('/');
      await page.getByRole('switch', { name: 'Dev mode' }).check();
      const count = page.locator('#project-actions');
      await count.click();
      const dialog = page.getByRole('dialog', { name: 'Action list' });
      await dialog
        .getByRole('status')
        .filter({ hasText: /^(No current actions|\d+ actions? listed)\.$/ })
        .waitFor();
      assert.equal(await actionCardsWithoutDeletionHistory(dialog).count(), 0);
      assert.equal(await count.innerText(), '0 open actions');
      assert.equal(await count.getAttribute('aria-expanded'), 'true');
      const close = dialog.getByRole('button', { name: 'Close action list', exact: true });
      const appearance = await close.evaluate((button) => {
        const style = getComputedStyle(button);
        return {
          glyph: button.textContent.trim(),
          backgroundColor: style.backgroundColor,
          backgroundImage: style.backgroundImage,
        };
      });
      assert.deepEqual(appearance, { glyph: '×', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' });
      await screenshot('action-list-open');
      await close.click();
      await dialog.waitFor({ state: 'hidden' });
      await count.and(page.locator('[aria-expanded="false"]')).waitFor();
      writeFileSync(
        join(output, 'action-list-close.json'),
        JSON.stringify({ candidate, appearance, dialogClosed: true, triggerExpanded: false }, null, 2) + '\n'
      );
    })
  );
  await check(storageStatusCheck, async () => {
    const id = '20261123-storage-status-fixture';
    await writeBrowserIssue(project, { id, title: 'Confirm storage recovery', body: 'Keep the local draft.' });
    let storage = {
      phase: 'refreshing',
      available: false,
      unavailable: true,
      warning: 'Refreshing shared storage. The last saved snapshot is read-only until storage is confirmed.',
    };
    const projectStorage = async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      if (data.issue?.id === id) {
        data.storeStatus = storage;
        data.sharedQueueWarning = storage.warning || null;
      }
      await route.fulfill({ response, json: data });
    };
    await page.route('**/api/flow?**', projectStorage);
    try {
      await page.goto('/?issue=' + id);
      const warning = page.locator('#shared-queue-message');
      await warning.getByText(storage.warning, { exact: true }).waitFor();
      assert.equal(
        await page.locator('#error-banner').isVisible(),
        false,
        'Initial storage confirmation was presented as a storage failure.'
      );
      assert.equal(await page.locator('#run-block').isDisabled(), true);
      const wording = page.locator('#request-form [name="wording"]');
      await wording.fill('Draft retained through storage recovery.');
      storage = { phase: 'ready', available: true, unavailable: false };
      service.flowChanges.notify();
      await poll(
        () => warning.textContent(),
        (value) => value === '',
        'Recovery retained the startup warning.'
      );
      assert.equal(await page.locator('#run-block').isEnabled(), true);
      storage = {
        phase: 'unavailable',
        available: false,
        unavailable: true,
        warning: 'Shared storage is unavailable. Cached data is read-only; local drafts are retained.',
      };
      service.flowChanges.notify();
      await page.locator('#error-banner').waitFor({ state: 'visible' });
      assert.match(await page.locator('#error-message').textContent(), /Shared storage is unavailable/);
      assert.equal(await page.locator('#run-block').isDisabled(), true);
      assert.equal(await wording.inputValue(), 'Draft retained through storage recovery.');
      storage = { phase: 'ready', available: true, unavailable: false };
      service.flowChanges.notify();
      await poll(
        () => warning.textContent(),
        (value) => value === '',
        'Recovery retained the failure warning.'
      );
      await page.locator('#error-banner').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#run-block').isEnabled(), true);
      await screenshot('storage-status-recovered');
    } finally {
      // Let in-flight Flow reads finish before removing the interceptor.
      await page.unrouteAll({ behavior: 'wait' });
      await page.goto('about:blank');
    }
  });
  await check('Block models preserve history and surface persistent blockers', () =>
    blockModelsBrowserChecks({ page, project, service, poll, screenshot, block })
  );
  await check(blockInspectionCheck, async () => {
    const id = '20261123-block-inspection-fixture';
    await writeBrowserIssue(project, { id, title: 'Read saved state on demand', body: 'Keep navigation local.' });
    const idle = await context.newPage();
    try {
      await idle.clock.install();
      await idle.goto('/?issue=' + id);
      await idle.locator('#request-form [name="wording"]').waitFor();
      const scheduledRead = idle.waitForRequest((request) => new URL(request.url()).pathname === '/api/flow');
      await idle.clock.fastForward(60_000);
      await idle.clock.runFor(200);
      const url = new URL((await scheduledRead).url());
      assert.equal(url.searchParams.has('refresh'), false, 'The one-minute tick reached GitHub.');
    } finally {
      await idle.close();
    }
    const inspections = [];
    const refreshes = [];
    const observeRequest = (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/flow-action' && request.postDataJSON()?.action === 'open-block')
        inspections.push(request.postDataJSON());
      if (url.pathname === '/api/flow' && url.searchParams.get('refresh') === 'true') refreshes.push(url.href);
    };
    page.on('request', observeRequest);
    try {
      await page.goto('/?issue=' + id);
      const wording = page.locator('#request-form [name="wording"]');
      await wording.fill('Unsaved wording survives automatic refresh.');
      for (const blockId of ['work', 'publish', 'request']) await selectBlock(blockId);
      await page.waitForTimeout(2400);
      assert.equal(inspections.length, 0, 'Navigation started automatic block mutation checks.');
      assert.equal(refreshes.length, 0, 'Idle polling requested remote refresh.');
      await observeFlowRefresh(page, service);
      assert.equal(await wording.inputValue(), 'Unsaved wording survives automatic refresh.');
      assert.equal(refreshes.length, 0);
      assert.equal(await page.locator('#run-block').isEnabled(), true);
      assert.match(await page.locator('#connection-status').textContent(), /Watching for changes/);
      await page.getByRole('switch', { name: 'Dev mode' }).check();
      const pulse = page.locator('#diagnostics-trigger');
      const panel = page.locator('#diagnostics-panel');
      await pulse.scrollIntoViewIfNeeded();
      const collapsed = await page.locator('#new-issue').boundingBox();
      assert.equal(await panel.isVisible(), false);
      const quotaResponse = async (route) => route.fulfill({ json: { status: 'unavailable' } });
      const removeQuotaResponse = await fixtureRoute(page, '**/api/codex-quota*', quotaResponse);
      let codexHistory = {
        codexTotal: 3,
        retained: 120,
        rows: [
          {
            category: 'codex',
            project: 'Popup fixture',
            status: 'completed',
            startedAt: Date.now(),
            durationMs: 10,
          },
        ],
      };
      const activityResponse = (route) => route.fulfill({ json: codexHistory });
      const resetResponse = (route) => {
        assert.equal(route.request().method(), 'POST');
        codexHistory = { codexTotal: 0, retained: 120, rows: [] };
        return route.fulfill({ json: codexHistory });
      };
      const removeActivityResponse = await fixtureRoute(page, '**/api/diagnostic-activity', activityResponse);
      const removeResetResponse = await fixtureRoute(page, '**/api/codex-activity-reset', resetResponse);
      let expanded;
      try {
        await pulse.click();
        await panel.waitFor({ state: 'visible' });
        await poll(() => page.locator('#diagnostics-content').textContent(), Boolean, 'Diagnostics did not render.');
        assert.equal(await panel.evaluate((node) => node.matches(':popover-open')), true);
        expanded = await page.locator('#new-issue').boundingBox();
        const bounds = await panel.boundingBox();
        const triggerBounds = await pulse.boundingBox();
        assert.ok(bounds.y >= triggerBounds.y + triggerBounds.height, 'Codex popup covered its trigger.');
        assert.equal(expanded.y, collapsed.y, 'Codex popup moved sidebar content.');
        await screenshot('codex-requests-popup');
        await poll(
          () => page.locator('#codex-call-total').textContent(),
          (value) => value === '3',
          'Codex count missing.'
        );
        page.once('dialog', (dialog) => dialog.accept());
        await page.locator('#diagnostics-reset').click();
        await poll(
          () => page.locator('#codex-call-total').textContent(),
          (value) => value === '0',
          'Codex reset kept its count.'
        );
        assert.match(await page.locator('#diagnostics-content').textContent(), /No Codex turns recorded yet/);
        assert.equal(await page.locator('#diagnostics-reset').isDisabled(), true);
        await pulse.click();
        assert.equal(await panel.isVisible(), false);
        assert.equal(await panel.evaluate((node) => node.matches(':popover-open')), false);
        const hidden = await page.locator('#new-issue').boundingBox();
        assert.equal(hidden.y, collapsed.y, 'Hiding Pulse left space in the column.');
      } finally {
        await removeQuotaResponse();
        await removeActivityResponse();
        await removeResetResponse();
      }
      writeFileSync(join(output, 'pulse-sidebar.json'), JSON.stringify({ collapsed, expanded }, null, 2));
      await screenshot('automatic-flow-refresh');
      writeFileSync(
        join(output, 'automatic-flow-refresh-proof.json'),
        JSON.stringify({ inspections, refreshes }, null, 2)
      );
    } finally {
      page.off('request', observeRequest);
      await page.goto('about:blank');
    }
  });
  await check(requestSaveCheck, async () => {
    const id = '20261123-request-save-fixture';
    await writeBrowserIssue(project, {
      id,
      title: 'Save an existing request',
      body: 'Original request',
    });
    requestClarification = Promise.withResolvers();
    try {
      await page.goto('/?issue=' + id);
      const wording = page.locator('#request-form [name="wording"]');
      const requestText =
        'Edited request\ntype: bug\ngoal: Keep controls usable\nrequestedProof: Check that the controls remain usable after reload.\nunconfirmedClaims: The sidebar count may be stale.';
      const confirmedType = page.locator('#request-form [name="confirmedType"]');
      const expectedBehavior = page.locator('#request-form [name="expectedBehavior"]');
      const observableCheck = page.locator('#request-form [name="observableCheck"]');
      await wording.fill(requestText);
      await confirmedType.selectOption('bug');
      await expectedBehavior.fill('Keep controls usable.');
      await observableCheck.fill('Check that the controls remain usable after reload.');
      const rejectSave = async (route) => {
        if (route.request().postDataJSON().action !== 'request') return route.continue();
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Request admission rejected.' }),
        });
      };
      const removeRejectSave = await fixtureRoute(page, '**/api/flow-action', rejectSave);
      await page.locator('#request-form button[type="submit"]').click();
      await page.locator('#error-message').filter({ hasText: 'Request admission rejected.' }).waitFor();
      assert.equal(await wording.inputValue(), requestText);
      assert.equal(await confirmedType.inputValue(), 'bug');
      assert.equal(await wording.isEnabled(), true);
      await removeRejectSave();
      const saved = await clickAction(page.locator('#request-form button[type="submit"]'));
      assert.equal(saved.accepted, true);
      await page.locator('#run-block[data-action="stop"]').waitFor();
      await poll(() => page.locator('#rename-issue').isEnabled(), Boolean, 'Rename stayed disabled during Request.');
      assert.equal(await page.locator('#close-with-reason').isEnabled(), true);
      assert.equal(await page.locator('#run-block').isEnabled(), true);
      assert.equal(await wording.isEnabled(), true);
      await screenshot('request-save-running');
      requestClarification.resolve();
      await poll(
        async () => {
          const data = await (await page.request.get('/api/flow?issue=' + id)).json();
          return data.flow.blocks.find((item) => item.kind === 'request').attempts.at(-1)?.status;
        },
        (value) => value === 'completed',
        'Request did not finish.'
      );
      await page.reload();
      await poll(() => page.locator('#rename-issue').isEnabled(), Boolean, 'Rename stayed disabled after Request.');
      assert.equal(await wording.inputValue(), requestText);
      assert.equal(await confirmedType.inputValue(), 'bug');
      assert.equal(await expectedBehavior.inputValue(), 'Keep controls usable.');
      assert.equal(await observableCheck.inputValue(), 'Check that the controls remain usable after reload.');
      const inspector = page.locator('#inspector-body');
      assert.match(await inspector.getByLabel('Unconfirmed observations').inputValue(), /sidebar count may be stale/);
      await screenshot('request-save-completed');
      await page.getByRole('button', { name: 'Review Work' }).click();
      await page.locator('#inspector-body').getByLabel('Requested proof').waitFor();
    } finally {
      requestClarification.resolve();
      requestClarification = null;
      await service.flows.active.get(id)?.task;
      await page.goto('about:blank');
    }
  });
  // The remaining scenarios share the issue created in this section.
  part = '--ci-part=2a';
  await check(issueNicknamesCheck, async () => {
    ensureFixtureLifecycle();
    const existing = '20261127-browser-existing-nickname';
    const legacyTitle = 'Organize practice recordings alphabetically for the entire project';
    await writeBrowserIssue(service, {
      id: existing,
      title: legacyTitle,
      body: 'Keep the full title in the issue view.',
    });
    const observe = async (label, title, nickname) => {
      const expectedTab = async () => {
        const issue = new URL(page.url()).searchParams.get('issue');
        const data = await (await page.request.get('/api/flow?issue=' + issue)).json();
        const number = data.issue?.issueNumber;
        return Number.isSafeInteger(number) ? `#${number} - ${nickname}` : nickname;
      };
      await poll(
        async () => ({
          heading: await page.locator('#rename-issue').textContent(),
          tab: await page.title(),
          expected: await expectedTab(),
        }),
        ({ heading, tab, expected }) => heading === title && tab === expected,
        'The issue heading and tab did not show the expected names.'
      );
      return { label, heading: title, tab: await page.title() };
    };
    const rename = async (title) => {
      await page.locator('#rename-issue').click();
      await page.getByRole('textbox', { name: 'Issue title', exact: true }).fill(title);
      await clickAction(page.locator('#rename-issue-form button[type="submit"]'));
    };
    const saveNickname = async (nickname) => {
      await page.getByRole('button', { name: 'Edit nickname', exact: true }).click();
      await page.getByRole('textbox', { name: 'Issue nickname', exact: true }).fill(nickname);
      await clickAction(page.getByRole('button', { name: 'Save nickname', exact: true }));
    };
    await page.goto('/flow?issue=' + existing);
    const observations = [
      await observe('Existing issue', legacyTitle, 'Organize practice recordings alphabetically for…'),
    ];
    await page.locator('#new-issue').click();
    const title = 'Improve the recording library';
    await page.locator('#capture-description').fill(title);
    await page.locator('#capture-type').selectOption('feature');
    const created = await clickAction(page.locator('#capture-submit'));
    observations.push(await observe('New issue', title, title));
    const renamed = 'Improve the practice library';
    await rename(renamed);
    observations.push(await observe('Generated nickname after rename', renamed, renamed));
    await saveNickname('Practice library');
    const finalTitle = 'Keep the practice library sorted by instrument';
    await rename(finalTitle);
    await page.goto('/flow?issue=' + created.issue.id);
    observations.push(await observe('Custom nickname after rename and reload', finalTitle, 'Practice library'));
    await screenshot('issue-nickname');
    await saveNickname('');
    observations.push(await observe('Restored title default', finalTitle, finalTitle));
    writeFileSync(
      join(output, 'issue-nicknames.json'),
      JSON.stringify(
        {
          sourceCommit: candidate.revision,
          sourceTree: candidate.tree,
          sourceClean: candidate.clean,
          sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
          observations,
        },
        null,
        2
      ) + '\n'
    );
  });
  const description =
    'Understand why the save button loses text\nDone: The text survives a reload.\nProof: Retained saved text.\nKnown facts: The problem occurs after refresh.\nConstraints: Reproduce before changing code.';
  await check(captureFolderIssueCheck, async () => {
    ensureFixtureLifecycle();
    const executionCount = logs.execution.length;
    await page.goto('/');
    await page.locator('#new-folder').click();
    await page.locator('#folder-name').fill('Browser folder');
    await page.locator('#folder-form button[type="submit"]').click();
    await page.locator('#issue-list [data-create-folder-issue="Browser folder"]').waitFor();
    await page.locator('#issue-list [data-create-folder-issue="Browser folder"]').click();
    assert.equal(await page.locator('#capture-folder').inputValue(), 'Browser folder');
    assert.equal(await page.locator('#capture-type').inputValue(), '');
    await page.locator('#capture-description').fill(description);
    await page.locator('#capture-type').selectOption('feature');
    const data = await clickAction(page.locator('#capture-submit'));
    issueId = data.issue.id;
    worktreeIssueId = issueId;
    assert.equal(data.flow.folder, 'Browser folder');
    const createdIssue = page.locator('#open-issues [data-issue="' + issueId + '"]');
    await createdIssue.waitFor();
    assert.equal(await createdIssue.getAttribute('aria-current'), 'page');
    await screenshot('folder-plus-created-issue');
    await page.locator('.inspector').waitFor({ state: 'visible' });
    await page.locator('#request-form').waitFor({ state: 'visible' });
    const markdownMenu = page.locator('.block-markdown-menu');
    const markdownToggle = markdownMenu.getByText('.md', { exact: true });
    await markdownToggle.click();
    assert.ok(await markdownMenu.locator('[data-action="reveal-definition"]').isVisible());
    assert.ok(await markdownMenu.locator('[data-action="open-block-extension"]').isVisible());
    await markdownToggle.click();
    assert.equal(await page.locator('[name="wording"]').inputValue(), description);
    assert.equal(data.flow.routeType, 'feature');
    assert.equal(startingPoint(data.flow).ref, 'refs/heads/dev');
    assert.equal(deliveryTarget(data.flow).branch, 'dev');
    assert.equal(requestData(data.flow).fields, null);
    assert.equal(logs.execution.length, executionCount, 'Folder issue creation should not start workflow execution.');
  });
  async function ensureBrowserFolderIssue(type) {
    if (!issueId) {
      await service.flows.action({ action: 'create-folder', name: 'Browser folder' });
      const captured = await service.flows.action({
        action: 'capture',
        requestId: randomUUID(),
        description,
        type,
        folder: 'Browser folder',
        storageProfile: 'default',
      });
      issueId = captured.issue.id;
      worktreeIssueId = issueId;
      await page.goto('/?issue=' + issueId);
      await page.locator('#request-form').waitFor();
    }
  }
  await check('Issue folders retain every issue and accept drags between folders', async () => {
    await ensureBrowserFolderIssue();
    await flowIssueFoldersBrowserChecks(page, issueId, 'Browser folder');
    await screenshot('issue-folder-drag');
    await page.goto('/?issue=' + issueId);
    await page.locator('#request-form').waitFor();
  });
  await check(folderWorkspaceGroupingCheck, async () => {
    await ensureBrowserFolderIssue('feature');
    const openFolder = async () => {
      await page.locator('#issue-list a[data-folder="Browser folder"]').click();
      await page.getByRole('heading', { name: 'Browser folder', exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('folder'), 'Browser folder');
      assert.equal(await page.locator('#graph-scroll').isVisible(), false);
    };
    const scanSource = async () => {
      await openFolder();
      await page.locator('#folder-scan-source').selectOption('Scan source');
      return clickAction(page.locator('#folder-scan-form button[type="submit"]'));
    };
    const sidebarIssue = (id) => page.locator(`#open-issues [data-issue="${id}"]`);
    const disclosure = page.locator('#issue-list [data-toggle-folder="Browser folder"]');
    await disclosure.click();
    assert.equal(await sidebarIssue(issueId).isVisible(), false);
    assert.equal(new URL(page.url()).searchParams.get('issue'), String(service.flows.selected(issueId).issueNumber));
    await disclosure.click();
    await openFolder();

    await page.locator('#new-folder').click();
    await page.locator('#folder-name').fill('Scan source');
    await clickAction(page.locator('#folder-form button[type="submit"]'));
    await page.locator('#issue-list [data-create-folder-issue="Scan source"]').click();
    await page.locator('#capture-description').fill('Keep the save button visible after reload.');
    await page.locator('#capture-type').selectOption('feature');
    const second = await clickAction(page.locator('#capture-submit'));
    await clickAction(page.locator('#issue-folder-locked'));

    await scanSource();
    await page.getByText('No matching issues to move.', { exact: true }).waitFor();
    await sidebarIssue(second.issue.id).click();
    await clickAction(page.locator('#issue-folder-locked'));

    await scanSource();
    await page.getByRole('heading', { name: 'Review suggested moves', exact: true }).waitFor();
    await clickAction(page.locator('#folder-scan-review button[type="submit"]'));
    const members = page.getByRole('list', { name: 'Issues in this folder', exact: true });
    await members.locator(`[data-open-folder-issue="${second.issue.id}"]`).waitFor();
    await clickAction(page.locator('[data-folder-command="recommend"]'));
    await page.getByText('2 selected', { exact: true }).waitFor();
    assert.equal(await members.getByRole('checkbox', { checked: true }).count(), 2);

    const groupButton = page.locator('[data-folder-command="group"]');
    assert.equal(await groupButton.innerText(), 'Create master issue');
    assert.equal(await page.locator('[data-folder-command="bulk"] ~ [data-folder-command="group"]').count(), 1);
    await clickAction(groupButton);
    const combined = page.locator('#folder-master-wording');
    const wording = await combined.inputValue();
    assert.match(wording, /Keep the save button visible/);
    const edited = wording.replace(/^[^\n]*/, 'Keep both save behaviors after reload');
    await combined.fill(edited);
    const submit = page.locator('#folder-group-form button[type="submit"]');
    const pending = page.locator('#folder-group-status');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const replied = Promise.withResolvers();
    const actionUrl = '**/api/flow-action';
    expectedScenarioErrors.set(activeScenario, [['/api/flow-action', 503, 'Issue storage unavailable.']]);
    const failConfirmation = async (route) => {
      const input = route.request().postDataJSON();
      if (input.action !== 'folder-group-create') return route.fallback();
      entered.resolve(input.requestId);
      await release.promise;
      await route
        .fulfill({ status: 503, json: { error: 'Issue storage unavailable.' } })
        .then(replied.resolve, replied.reject);
    };
    await page.route(actionUrl, failConfirmation);
    let requestId;
    try {
      await submit.click();
      requestId = await entered.promise;
      await pending.waitFor();
    } finally {
      release.resolve();
    }
    await replied.promise;
    await page.unroute(actionUrl, failConfirmation);
    const confirmationError = page.locator('#folder-group-error');
    await confirmationError.waitFor();
    assert.equal(await confirmationError.innerText(), 'Issue storage unavailable.');
    await pending.waitFor({ state: 'hidden' });
    assert.equal(await combined.inputValue(), edited);
    const [retry, master] = await Promise.all([
      page.waitForRequest((request) => request.url().endsWith('/api/flow-action') && request.method() === 'POST'),
      clickAction(submit),
    ]);
    assert.equal(retry.postDataJSON().requestId, requestId);
    assert.equal(requestData(master.flow).wording, edited);
    await openFolder();
    const nested = members.getByRole('list', { name: 'Sub-issues', exact: true });
    await poll(
      () => nested.getByRole('checkbox').count(),
      (count) => count === 2,
      'The master did not display both sub-issues after reopening the folder.'
    );
    const masterLink = members.locator(':scope > li > div > a').filter({ hasText: 'Keep both save behaviors' });
    const childLink = nested.getByRole('link').first();
    assert.ok((await childLink.boundingBox()).x > (await masterLink.boundingBox()).x);
    await page.locator('#folder-search-query').fill('Keep the save button visible');
    await page.locator('#folder-search-form button[type="submit"]').click();
    assert.equal(await members.getByRole('checkbox').count(), 1);
    assert.equal(await members.getByRole('list').count(), 0);
    await page.locator('#folder-search-query').fill('');
    await page.locator('#folder-search-form button[type="submit"]').click();
    await screenshot('folder-master-hierarchy');
    await masterLink.click();
    const subIssues = page.locator('#issue-heading').getByRole('list', { name: 'Sub-issues', exact: true });
    await subIssues.waitFor();
    assert.equal(await subIssues.getByRole('link').count(), 2);
    assert.equal(await subIssues.locator('[data-detach-sub-issue]').count(), 2);
    assert.ok((await subIssues.boundingBox()).y > (await page.locator('#issue-title').boundingBox()).y);
    assert.ok(
      (await subIssues.boundingBox()).y < (await page.getByRole('tab', { name: 'Issue settings' }).boundingBox()).y
    );
    const grouping = page.getByRole('region', { name: 'Grouped issues' });
    await grouping.getByRole('heading', { name: 'Sub-issue proof' }).waitFor();
    assert.equal(await grouping.getByText('The fixture requests share save behavior.').count(), 2);
    await subIssues.locator(`[data-open-folder-issue="${issueId}"]`).click();
    const masterRow = page.getByRole('group', { name: 'Master issue', exact: true });
    await masterRow.locator(`[data-open-folder-issue="${master.issue.id}"]`).waitFor();
    assert.ok(
      (await masterRow.boundingBox()).y < (await page.getByRole('tab', { name: 'Issue settings' }).boundingBox()).y
    );
    assert.equal(await page.locator('#issue-playback').isVisible(), false);
    await masterRow.locator(`[data-open-folder-issue="${master.issue.id}"]`).click();
    assert.equal(await masterRow.isVisible(), false);
    await subIssues.locator(`[data-open-folder-issue="${second.issue.id}"]`).click();
    await masterRow.waitFor({ state: 'visible' });
    await screenshot('issue-master-row');
    await clickAction(masterRow.locator('#remove-issue-master'));
    assert.equal(new URL(page.url()).searchParams.get('issue'), String(second.issue.issueNumber));
    assert.equal(await masterRow.isVisible(), false);
    await page.reload();
    await page.getByRole('tab', { name: 'Issue settings' }).waitFor();
    assert.equal(await masterRow.isVisible(), false);
    await page.goto('/?issue=' + master.issue.id);
    await subIssues.waitFor();
    assert.equal(await subIssues.getByRole('link').count(), 1);
    await clickAction(subIssues.locator(`[data-detach-sub-issue="${issueId}"]`));
    assert.equal(new URL(page.url()).searchParams.get('issue'), String(master.issue.issueNumber));
    await subIssues.waitFor({ state: 'hidden' });
    await page.goto('/?issue=' + issueId);
    await page.getByRole('tab', { name: 'Issue settings' }).waitFor();
    assert.equal(await masterRow.isVisible(), false);

    await openFolder();
    await members.locator(`input[value="${second.issue.id}"]`).check();
    assert.equal(await page.getByRole('button', { name: 'Remove from folder', exact: true }).count(), 0);
    await members.locator(`[data-open-folder-issue="${second.issue.id}"]`).waitFor();
    await page.goto('/?issue=' + issueId);
    await page.locator('#request-form').waitFor();
  });
  await check(tabSourceCheck, async () => {
    await ensureBrowserFolderIssue();
    const holdSourceEvents = await page.addInitScript(() => {
      const dispatch = window.dispatchEvent;
      window.dispatchEvent = function (event) {
        if (event.type === 'factory-sources-changed') return true;
        return dispatch.call(this, event);
      };
      window.addEventListener('release-source-events', () => (window.dispatchEvent = dispatch), { once: true });
    });
    await page.goto('/?issue=' + issueId);
    await page.locator('#request-form').waitFor({ state: 'visible' });
    const path = join(project, 'user/flow/overrides/block-inspector.md');
    const tab = page.locator('#tab-details');
    const draft = page.locator('#request-form [name="wording"]');
    const flowPosts = () =>
      inScenario(logs.requests).filter(({ path, method }) => path === '/api/flow-action' && method === 'POST').length;
    const before = flowPosts();
    await draft.fill('Unsaved UI editing fixture');
    await page.locator('#view-index-open').click();
    await page.locator('[data-view-source-entry="flow/block-inspector/details-tab"]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#view-inspect').click();
    await observeFlowRefresh(page, service);
    await tab.hover();
    await page.getByRole('tooltip').filter({ hasText: 'Inherited' }).waitFor();
    await tab.click({ button: 'right' });
    await page.locator('#view-source-edit').click();
    await page.locator('#view-source-label').fill('Block notes');
    await page.locator('#view-source-save').click();
    await page
      .locator('#tab-details [data-ui-label]')
      .filter({ hasText: /^Block notes$/ })
      .waitFor();
    assert.match(readFileSync(path, 'utf8'), /## details-tab\n\nBlock notes/);
    assert.equal(await draft.inputValue(), 'Unsaved UI editing fixture');
    await tab.focus();
    await page.keyboard.press('Shift+F10');
    await page.locator('#view-source-edit').click();
    await page.locator('#view-source-label').fill('Stale draft');
    writeFileSync(path, '## details-tab\n\nExternal change\n');
    await page.locator('#view-source-save').click();
    await page.locator('#view-source-error').filter({ hasText: 'changed on disk' }).waitFor();
    const conflictLog = inScenario(logs.console).find(
      (entry) =>
        entry.type === 'error' &&
        entry.location.url.endsWith('/api/ui-sources') &&
        entry.text.includes('400 (Bad Request)')
    );
    assert.ok(conflictLog, 'The stale editor should receive a rejected request.');
    conflictLog.expected = true;
    assert.equal(await page.locator('#view-source-label').inputValue(), 'Stale draft');
    await page.keyboard.press('Escape');
    await page
      .locator('#tab-details [data-ui-label]')
      .filter({ hasText: /^External change$/ })
      .waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('release-source-events')));
    await holdSourceEvents.dispose();
    replaceSourceFile(path, '## missing-tab\n\nInvalid override\n');
    await page.locator('#view-source-status').filter({ hasText: 'unknown section' }).waitFor();
    assert.equal(await tab.innerText(), 'External change');
    rmSync(path);
    await page.locator('#tab-details').waitFor();
    assert.equal(await draft.inputValue(), 'Unsaved UI editing fixture');
    assert.equal(flowPosts(), before);
    assert.equal(logs.execution.length, 0);
    await page.locator('#view-inspect').click();
    await draft.fill(description);
  });
  await check(startingPointTopCheck, async () => {
    await poll(graphGeometry, (value) => Math.abs(value.start) < 2, 'Starting point was not aligned with the top.');
    assert.equal((await selectedGeometry()).blockId, 'request');
    assert.equal(await page.locator('.graph-note').count(), 0);
    assert.equal(logs.execution.length, 0);
  });
  await check(startingPointCheck, async () => {
    const selector = page.locator('#starting-branch');
    await selector.waitFor();
    const data = await view();
    const options = await selector
      .locator('option')
      .evaluateAll((nodes) => nodes.map((node) => ({ value: node.value, text: node.textContent })));
    assert.deepEqual(
      options.map((item) => item.value),
      data.branches.map((item) => item.ref)
    );
    for (const ref of ['refs/heads/recent', 'refs/heads/same-tip', 'refs/remotes/origin/recent']) {
      assert.ok(options.some((item) => item.value === ref && item.text.includes(recentBranchCommit.slice(0, 7))));
      assert.ok(
        options.findIndex((item) => item.value === ref) < options.findIndex((item) => item.value === 'refs/heads/older')
      );
    }
    assert.ok(!options.some((item) => item.value === 'refs/remotes/origin/HEAD'));
    await selector.focus();
    const update = page.waitForResponse((response) => response.url().includes('/api/flow?issue='));
    service.flowChanges.notify();
    await update;
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      'starting-branch',
      'Polling interrupted the branch selector.'
    );
    const saved = page.waitForResponse((response) => response.url().endsWith('/api/flow-action'));
    await selector.selectOption('refs/heads/recent');
    assert.equal((await saved).status(), 200);
    await page.locator('#issue-title').click();
    await poll(
      view,
      (value) => startingPoint(value.flow)?.ref === 'refs/heads/recent',
      'The chosen branch was not saved.'
    );
    await page.reload();
    await selector.waitFor();
    assert.equal(await selector.inputValue(), 'refs/heads/recent');
    const selected = await view();
    assert.equal(startingPoint(selected.flow).commit, recentBranchCommit);
    assert.deepEqual(deliveryTarget(selected.flow), { ...deliveryTarget(data.flow), branch: 'recent' });
    assert.equal(logs.execution.length, 0);
    await screenshot('starting-branch-selected');
  });
  await check(editDestinationCheck, async () => {
    await ensureBrowserFolderIssue();
    const initial = await view();
    const original = initial.issue.title;
    const rename = async (title) => {
      await page.locator('#rename-issue').click();
      await page.locator('#rename-issue-title').fill(title);
      await page.locator('#rename-issue-form button[type="submit"]').click();
      await poll(view, (value) => value.issue.title === title, 'The issue title was not saved.');
    };
    await rename('Edited from the issue heading');
    await poll(
      () => page.locator('#issue-title').innerText(),
      (title) => title === 'Edited from the issue heading',
      'The heading did not show the saved issue title.'
    );
    await rename(original);
    const destination = page.locator('#graph-scroll [data-node="__destination"]');
    await destination.waitFor();
    const openDestination = async () => {
      await (
        await readyControl(destination, {
          selector: '[data-destination-open]',
          action: 'Choose destination branch',
          view: 'Flow graph Destination',
          record: issueId,
        })
      ).click();
    };
    const select = page.locator('#destination-branch');
    service.serverControl.pause();
    try {
      await openDestination();
      await select.waitFor();
      await select.locator('option[value="older"]').waitFor({ state: 'attached' });
      await page.locator('#destination-dialog').getByRole('button', { name: 'Cancel' }).click();
    } finally {
      service.serverControl.play();
    }
    await openDestination();
    await select.waitFor();
    assert.equal(await select.locator('option').first().textContent(), 'Follow starting branch');
    await select.selectOption('older');
    await page.locator('#save-destination').click();
    await poll(view, (value) => value.destination.branch === 'older', 'The destination was not pinned.');
    assert.equal((await view()).flow.startingPoint.ref, initial.flow.startingPoint.ref);
    await openDestination();
    await select.selectOption('');
    await page.locator('#save-destination').click();
    await poll(
      view,
      (value) => value.destination.follows && value.destination.branch === initial.destination.branch,
      'Destination did not resume following Starting point.'
    );
  });
  await check(flowBrowserScenarioNames['--graph-bounds'], async () => {
    await ensureBrowserFolderIssue();
    const viewports = [];
    for (const height of [960, 1600]) {
      await page.setViewportSize({ width: 1440, height });
      await page.reload();
      await page.locator('#request-form').waitFor();
      await poll(graphGeometry, (value) => Math.abs(value.start) < 2, 'A new issue did not open at its top edge.');
      const bounds = await graphGeometry();
      assertGraphBounds(bounds);
      viewports.push({ height, bounds });
    }
    await screenshot('bounded-new-tall');
    await page.setViewportSize({ width: 1440, height: 2000 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const before = await graphGeometry();
    const after = await graphGeometry('48px');
    assert.ok(after.viewportHeight < before.viewportHeight, 'Header padding did not shrink the graph viewport.');
    assertGraphBounds(after);
    writeFileSync(
      join(output, 'graph-bounds.json'),
      JSON.stringify(
        {
          sourceCommit: candidate.revision,
          sourceTree: candidate.tree,
          sourceClean: candidate.clean,
          sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
          fixture: 'An unopened issue in the local browser fixture.',
          viewports,
          headerResize: { before, after },
        },
        null,
        2
      ) + '\n'
    );
    await page.setViewportSize({ width: 1440, height: 960 });
  });
  let closedId;
  await check(closedDestinationCheck, async () => {
    await ensureBrowserFolderIssue();
    const closed = await service.flows.capture({
      folder: 'Inbox',
      requestId: randomUUID(),
      description: 'Retained closed layout fixture',
      storageProfile: 'default',
      type: 'feature',
    });
    closedId = closed.issue.id;
    assert.equal(
      startingPoint(closed.flow).ref,
      'refs/heads/dev',
      'The next issue did not start on its destination branch.'
    );
    await updateStoredIssueMetadata(project, service.flows.selected(closedId), { state: 'closed' });
    await moveStoredIssue(project, closedId, 'open', 'closed');
    for (const short of [false, true]) {
      if (short)
        await service.flows.store.save(
          { ...closed.flow, blocks: closed.flow.blocks.slice(0, 2) },
          closed.flow.revision
        );
      await page.goto('/flow?issue=' + closedId);
      await page.locator('[data-node="__destination"]').waitFor();
      await poll(graphGeometry, (value) => Math.abs(value.end) < 2, 'The closed Destination was not bottom aligned.');
      const bounds = await graphGeometry();
      assert.ok(bounds.range <= Math.max(0, bounds.contentHeight - bounds.viewportHeight) + 48);
      await observeFlowRefresh(page, service);
      assert.ok(Math.abs((await graphGeometry()).end) < 2, 'Polling moved a closed issue away from Destination.');
    }
    await screenshot('bounded-closed');
    await page.setViewportSize({ width: 1440, height: 1600 });
    await page.reload();
    await page.locator('[data-node="__destination"]').waitFor();
    await poll(
      graphGeometry,
      (value) => Math.abs(value.end) < 2,
      'A short closed flow was not bottom aligned in a tall viewport.'
    );
    await screenshot('bounded-closed-tall');
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto('/flow?issue=' + issueId);
    await page.locator('#request-form').waitFor();
    assert.equal(logs.execution.length, 0);
  });
  await check(sidebarIssueNamesCheck, async () => {
    await ensureBrowserFolderIssue();
    await page.goto('/?issue=' + issueId);
    await page.locator('#request-form').waitFor();
    const data = await view();
    const name = page.locator('#open-issues [data-issue="' + issueId + '"] .issue-name');
    assert.equal(
      await name.locator('.issue-title-text').textContent(),
      '#' + data.issue.issueNumber + ' - ' + data.issue.title
    );
    const separator = page.locator('#sidebar-resizer');
    const before = await page.locator('.sidebar').boundingBox();
    const handle = await separator.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 85, handle.y + handle.height / 2, { steps: 8 });
    await page.mouse.up();
    const dragged = await page.locator('.sidebar').boundingBox();
    assert.ok(dragged.width > before.width + 60, 'Dragging did not widen the sidebar.');
    await separator.press('ArrowLeft');
    const resized = await page.locator('.sidebar').boundingBox();
    assert.ok(resized.width < dragged.width, 'Keyboard resize did not reduce the sidebar.');
    await page.reload();
    await page.locator('#request-form').waitFor();
    assert.ok(Math.abs((await page.locator('.sidebar').boundingBox()).width - resized.width) < 2);
    await separator.press('Home');
    const text = await name.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        height: element.clientHeight,
        lineHeight: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2,
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
        whiteSpace: style.whiteSpace,
      };
    });
    assert.notEqual(text.whiteSpace, 'nowrap');
    assert.ok(text.height > text.lineHeight, 'The long issue name does not wrap.');
    assert.ok(text.scrollWidth <= text.width, 'Issue text is clipped horizontally.');
  });
  const edited = {
    wording: description + '\nKeep this exact wording.',
    goal: 'Understand and preserve saved text.',
    requestedProof: 'Reload twice and capture a screen showing the saved text.',
    knownFacts: 'The browser can reproduce this on refresh.',
    constraints: 'Keep the original request and every attempt.',
  };
  await check(flowBrowserScenarioNames['--inspector-resize'], async () => {
    await ensureBrowserFolderIssue();
    const separator = page.locator('#inspector-resizer');
    const before = await page.locator('.inspector').boundingBox();
    const handle = await separator.boundingBox();
    const graphScroll = await page.locator('#graph-scroll').evaluate((node) => node.scrollTop);
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 - 90, handle.y + handle.height / 2, { steps: 8 });
    await page.mouse.up();
    const dragged = await page.locator('.inspector').boundingBox();
    assert.ok(dragged.width > before.width + 70, 'Dragging left did not widen the inspector.');
    assert.ok(
      Math.abs((await page.locator('#graph-scroll').evaluate((node) => node.scrollTop)) - graphScroll) < 2,
      'Resizing the inspector scrolled the graph.'
    );
    await separator.press('ArrowRight');
    const resized = await page.locator('.inspector').boundingBox();
    assert.ok(resized.width < dragged.width, 'The right arrow did not move the inspector boundary right.');
    await page.reload();
    await page.locator('#request-form').waitFor();
    assert.ok(
      Math.abs((await page.locator('.inspector').boundingBox()).width - resized.width) < 2,
      'Inspector width was not retained after reload.'
    );
    await separator.press('End');
    await page.locator('#sidebar-resizer').press('End');
    for (const width of [1440, 1280, 1200]) {
      await page.setViewportSize({ width, height: 960 });
      const layout = await poll(
        () =>
          page.evaluate(() => ({
            total: [...document.querySelectorAll('.sidebar, .flow-main, .inspector')].reduce(
              (sum, node) => sum + node.getBoundingClientRect().width,
              0
            ),
            graph: document.querySelector('.flow-main').getBoundingClientRect().width,
            minimum: 380,
          })),
        (value) => value.total <= width + 1,
        'Combined saved pane widths did not settle within the viewport.'
      );
      assert.ok(layout.total <= width + 1, 'Combined saved pane widths overflow the viewport.');
      assert.ok(layout.graph >= layout.minimum - 1, 'Pane resizing squeezed the graph below its minimum.');
    }
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await separator.isVisible(), false, 'A horizontal resize handle remains visible in the phone layout.');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1440, height: 960 });
    assert.equal(await separator.isVisible(), true);
    await page.locator('#sidebar-resizer').press('Home');
    await separator.press('Home');
    const restored = await page.locator('.inspector').boundingBox();
    const edge = await separator.boundingBox();
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
    await page.mouse.down();
    await page.mouse.move(edge.x + edge.width / 2 - (390 - restored.width), edge.y + edge.height / 2);
    await page.mouse.up();
    await screenshot('resizable-inspector');
    assert.equal(logs.execution.length, 0);
  });
  const { wording: original, ...clarified } = edited;
  const savedWording =
    original +
    '\n\n### User details\n\nKeep this exact text.\n' +
    Object.entries({ ...clarified, type: 'bug' })
      .map(([key, value]) => key + ': ' + value)
      .join('\n');
  await check(saveRequestRouteCheck, async () => {
    await page.locator('#request-form [name="wording"]').fill(savedWording);
    await clickAction(page.locator('#request-form button[type="submit"]'));
    await poll(
      view,
      (value) => value.flow.routeType === 'bug' && requestData(value.flow).fields?.type === 'bug',
      'Request clarification did not save its fields and route.'
    );
    await page.reload();
    await page.locator('#request-form').waitFor();
    assert.equal(await page.locator('#request-form [name="wording"]').inputValue(), savedWording);
    const data = await view();
    assert.equal(data.flow.routeType, 'bug');
    assert.deepEqual(requestData(data.flow).fields, { ...clarified, type: 'bug' });
    assert.equal(await page.locator('#request-form [name="type"]').count(), 0);
    assert.equal(await page.locator('#issue-flow-name').textContent(), 'Standard delivery');
    workId = data.flow.blocks.find((item) => item.kind === 'work').id;
  });
  await check(flowMenuCheck, async () => {
    await ensureBrowserFolderIssue('bug');
    const menu = page.locator('#issue-flow-menu');
    const flows = page.getByRole('group', { name: 'Flows for this issue type' });
    const expected = (await view()).flow.blocks.find((block) => block.kind === 'request').attempts;
    await menu.click();
    assert.equal(await flows.locator('[data-flow-id="investigation"]').count(), 0);
    if (process.platform === 'darwin') assert.ok(await page.locator('[data-action="reveal-flow"]').isVisible());
    await page.locator('[data-action="open-export-flow"]').click();
    assert.equal(await page.locator('#export-flow-id').inputValue(), 'delivery-2');
    assert.equal(await page.locator('#export-flow-path').textContent(), 'user/flow/definitions/delivery-2.md');
    await page.locator('#export-flow-form [name="name"]').fill('Team delivery');
    await page.locator('#export-flow-id').fill('team-delivery');
    assert.equal(await page.locator('#export-flow-path').textContent(), 'user/flow/definitions/team-delivery.md');
    const draft = await clickAction(page.locator('#export-flow-submit'));
    const path = join(project, 'user', draft.path);
    await page.locator('#export-flow-dialog').waitFor({ state: 'hidden' });
    await page.getByRole('region', { name: 'team-delivery.md' }).waitFor();
    assert.equal(await page.locator('#markdown-template').inputValue(), 'flow');
    assert.equal(existsSync(path), false);
    await page.locator('#markdown-preview-flow').click();
    await page.locator('#markdown-flow-preview').getByRole('heading', { name: 'Team delivery' }).waitFor();
    assert.equal(existsSync(path), false);
    await page.locator('#markdown-save').click();
    await page
      .locator('#markdown-status')
      .filter({ hasText: /^Saved$/ })
      .waitFor();
    await page.locator('#markdown-close').click();
    await menu.click();
    const linked = await clickAction(flows.locator('[data-flow-id="team-delivery"]'));
    assert.equal(linked.flow.definition.id, 'team-delivery');
    const source = readFileSync(path, 'utf8');
    writeFileSync(path, source.replace('name: Team delivery', 'name: Updated team delivery'));
    const changed = await view();
    assert.equal(changed.flowDefinitions.updated, true);
    const wand = page.locator('#rebuild-flow');
    const updated = await clickAction(wand);
    assert.equal(updated.flowDefinitions.updated, false);
    assert.equal(updated.flow.definition.id, 'team-delivery');
    assert.equal(updated.flow.definition.name, 'Updated team delivery');
    assert.ok(updated.flow.revision > linked.flow.revision);
    const rebuilt = await clickAction(wand);
    assert.equal(rebuilt.flow.revision, updated.flow.revision);
    await menu.click();
    await page.locator('[data-action="edit-flow-markdown"]').click();
    await page.getByRole('region', { name: 'team-delivery.md' }).waitFor();
    assert.equal(await page.locator('#markdown-source').inputValue(), readFileSync(path, 'utf8'));
    await page.locator('#markdown-close').click();
    await block(rebuilt.flow.blocks.find(({ kind }) => kind === 'work').id);
    assert.equal(await page.locator('#block-form [name="prompt-mode"] option[value="skill"]').count(), 1);
    await page.locator('.block-markdown-menu summary').click();
    await page.locator('[data-action="edit-definition-markdown"]').click();
    await page.getByRole('region', { name: 'work.md' }).waitFor();
    assert.equal(
      await page.locator('#markdown-source').inputValue(),
      readFileSync(join(root, 'factory/system/flow/blocks/work.md'), 'utf8')
    );
    assert.equal(await page.locator('#markdown-source').isEditable(), false);
    await page.locator('#markdown-close').click();
    await block(rebuilt.flow.blocks.find(({ kind }) => kind === 'request').id);
    for (const data of [linked, updated, rebuilt]) {
      assert.deepEqual(data.flow.blocks.find((block) => block.kind === 'request').attempts, expected);
    }
  });
  await check(pollingCheck, async () => {
    const id = '20261124-flow-polling-fixture';
    const body = 'Keep expanded sections open.\ntype: feature\ngoal: Keep the request details visible.';
    await writeBrowserIssue(project, { id, title: 'Read the request while the flow changes', body });
    const flow = service.flows.read(service.flows.selected(id));
    const prepared = await service.flows.action({
      action: 'request',
      issueId: id,
      revision: flow.revision,
      wording: body,
    });
    const reader = await context.newPage();
    reader.setDefaultTimeout(15000);
    try {
      await reader.goto('/?issue=' + id);
      const sections = [
        reader.locator('#inspector-body details').filter({ has: reader.getByText('System prompt', { exact: true }) }),
        reader.locator('#inspector-body details').filter({ has: reader.getByText('Details used', { exact: true }) }),
        reader.locator('#closed-issues'),
      ];
      for (const section of sections) {
        if ((await section.getAttribute('open')) === null) await section.locator('summary').click();
      }
      const retro = reader.locator('#retro-setting');
      assert.equal(await retro.isChecked(), false);
      const changed = await reader.request.post('/api/flow-action', {
        headers: { origin: baseURL, 'x-factory-action': 'manual' },
        data: { action: 'retro-setting', issueId: id, revision: prepared.flow.revision, enabled: true },
      });
      assert.equal(changed.status(), 200, await changed.text());
      await reader.locator('#retro-setting:checked').waitFor();
      for (const section of sections) assert.notEqual(await section.getAttribute('open'), null);
    } finally {
      await reader.close();
      await removeBrowserIssue(project, id);
    }
  });
  await check(assignFolderCheck, async () => {
    await page.locator('#new-folder').click();
    await page.locator('#folder-name').fill('Next release');
    await clickAction(page.locator('#folder-form button[type="submit"]'));
    await page.locator('#folder-dialog').waitFor({ state: 'hidden' });
    await block('request');
    await page.locator('#issue-folder').selectOption('Next release');
    await clickAction(page.locator('#issue-folder-form button[type="submit"]'));
    await poll(view, (data) => data.flow.folder === 'Next release', 'Folder assignment was not retained.');
    await page.locator('.issue-folder .issue-row').filter({ hasText: 'Understand why' }).waitFor();
    assert.equal(logs.execution.length, 0);
  });
  await check(addParallelBlockCheck, async () => {
    await page.locator('[data-open-palette]').click();
    const data = await clickAction(page.locator('[data-add-kind="understand"]'));
    addedId = data.flow.blocks.find((item) => item.kind === 'understand' && item.id !== workId).id;
    await page.locator('#palette-dialog').waitFor({ state: 'hidden' });
    await block(addedId);
    await page.locator('#block-form [name="label"]').fill('Read the save behavior');
    await page.locator('#block-form .system-prompt summary').click();
    await page.locator('#block-form [name="prompt-mode"]').selectOption('skill');
    await page.locator('#block-form [name="skill"]').selectOption('how');
    await page.locator('#block-form [name="lane"]').selectOption('1');
    await clickAction(page.locator('#block-form button[type="submit"]'));
    assert.equal((await view()).flow.blocks.find((item) => item.id === addedId).skill, 'how');
    await page.locator('#block-form [name="prompt-mode"]').selectOption('text');
    await page.locator('#block-form [name="prompt"]').fill('Trace how saving works and retain exact evidence.');
    await clickAction(page.locator('#block-form button[type="submit"]'));
    const saved = (await view()).flow.blocks.find((item) => item.id === addedId);
    assert.equal(saved.label, 'Read the save behavior');
    assert.equal(saved.skill, null);
    assert.equal(saved.prompt, 'Trace how saving works and retain exact evidence.');
    assert.equal(saved.lane, 1);
    assert.equal(saved.attempts.length, 0);
    assert.equal(logs.modelCalls.length, 0);
  });
  await check(reorderSavedBlocksCheck, async () => {
    const { blocks } = (await view()).flow;
    const before = blocks.map((item) => item.id);
    const originalIndex = before.indexOf(addedId);
    const requestBlock = blocks.find((item) => item.kind === 'request');
    assert.equal(await page.locator(`[data-node="${requestBlock.id}"] .block-icon`).textContent(), '💬');
    const card = page.locator(`#graph [data-block="${addedId}"]`);
    const moved = await observeAction(() => card.press('Alt+ArrowDown'));
    const after = moved.flow.blocks.map((item) => item.id);
    assert.equal(after.indexOf(addedId), originalIndex + 1);
    assert.deepEqual(new Set(after), new Set(before));
    assert.equal(moved.flow.blocks[originalIndex + 1].lane, blocks[originalIndex + 1].lane);

    // Restore the lane fixture for the shared reload check.
    await service.flows.action({
      action: 'update',
      issueId,
      blockId: addedId,
      revision: moved.flow.revision,
      changes: { lane: blocks[originalIndex].lane },
    });
    await page.reload();
    await card.waitFor();
    await screenshot('flow-desktop');
  });
  await check('The graph and every dependency run from top to bottom', async () => {
    const data = await view();
    const positions = await page.locator('[data-node]').evaluateAll((nodes) => {
      const scroll = document.getElementById('graph-scroll');
      const viewport = scroll.getBoundingClientRect();
      return Object.fromEntries(
        nodes.map((node) => [node.dataset.node, node.getBoundingClientRect().top - viewport.top + scroll.scrollTop])
      );
    });
    for (const item of data.flow.blocks) {
      assert.ok(positions.__base < positions[item.id]);
      assert.ok(positions[item.id] < positions.__destination);
      for (const parent of item.after) assert.ok(positions[parent] < positions[item.id]);
    }
    const add = await page.locator('[data-open-palette]').boundingBox();
    assert.ok(Math.abs(add.width - add.height) < 1, 'The add-step control is not circular.');
    const paths = await page
      .locator('.graph-lines path')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('d')));
    for (const path of paths) {
      const numbers = path.match(/-?\d+(?:\.\d+)?/g).map(Number);
      assert.ok(numbers[1] < numbers.at(-1), 'A connection points upward.');
    }
  });
  await check(blockRevealCheck, async () => {
    await ensureBrowserFolderIssue();
    const targetId = (await view()).flow.blocks[1].id;
    await page.setViewportSize({ width: 1440, height: 600 });
    const target = page.locator('[data-block="' + targetId + '"]');
    const visible = await target.evaluate((node) => {
      const scroll = document.getElementById('graph-scroll');
      const card = node.getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      scroll.scrollTop += card.top - viewport.top - (viewport.height - card.height) / 2;
      return { scrollTop: scroll.scrollTop, box: node.getBoundingClientRect().toJSON() };
    });
    const before = visible.scrollTop;
    await page.mouse.click(visible.box.x + visible.box.width / 2, visible.box.y + visible.box.height / 2);
    await poll(selectedGeometry, (value) => value.blockId === targetId, 'The visible block was not selected.');
    assert.ok(Math.abs((await selectedGeometry()).scrollTop - before) < 2, 'Selecting a visible card jumped.');
    await observeFlowRefresh(page, service);
    assert.ok(Math.abs((await selectedGeometry()).scrollTop - before) < 2, 'Refreshing shifted the graph.');
    await target.evaluate((node) => {
      const scroll = document.getElementById('graph-scroll');
      scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top + 30;
    });
    const clipped = await selectedGeometry();
    const bounds = await target.evaluate((node) => node.getBoundingClientRect().toJSON());
    const viewport = await page.locator('#graph-scroll').boundingBox();
    const historyLength = await page.evaluate(() => history.length);
    assert.ok(bounds.y < viewport.y - 20, 'The test card must be clipped before selection.');
    await page.mouse.click(bounds.x + bounds.width / 2, viewport.y + 20);
    const after = await poll(
      selectedGeometry,
      (value) =>
        value.blockId === targetId &&
        value.scrollTop < clipped.scrollTop - 20 &&
        value.top >= -1 &&
        value.bottom <= value.viewportHeight + 1,
      'The clipped card was not fully revealed.'
    );
    assert.ok(after.top >= -1);
    assert.ok(after.bottom <= after.viewportHeight + 1);
    assert.ok(clipped.scrollTop - after.scrollTop <= 55, 'The card moved further than necessary.');
    assert.equal(await page.evaluate(() => history.length), historyLength);
    await page.setViewportSize({ width: 1440, height: 960 });
  });
  await check(saveBlockCommentCheck, async () => {
    const executionCount = logs.execution.length;
    await page.reload();
    await block(addedId);
    const comment = page.locator('#comment-form [name="comment"]');
    await comment.fill('Keep every partial attempt for review.');
    assert.equal(await comment.inputValue(), 'Keep every partial attempt for review.');
    await clickAction(page.locator('#comment-form button[type="submit"]'));
    await page.reload();
    await page.locator('[data-block="' + addedId + '"]').waitFor();
    await block(addedId);
    await page.locator('.message-body').filter({ hasText: 'Keep every partial attempt for review.' }).waitFor();
    assert.equal((await view()).flow.blocks.find((item) => item.id === addedId).comments.length, 1);
    assert.equal(logs.execution.length, executionCount, 'Saving a block comment should not start workflow execution.');
  });
  async function addExtraWork() {
    await page.locator('[data-open-palette]').click();
    const data = await clickAction(page.locator('[data-add-kind="work"]'));
    return data.flow.blocks.find((item) => item.kind === 'work' && item.id !== workId).id;
  }
  let extraWorkId;
  await check(workMarkdownCheck, async () => {
    const executionCount = logs.execution.length;
    await ensureBrowserFolderIssue();
    const id = await addExtraWork();
    extraWorkId = id;
    await block(id);
    const prose = page.locator('#inspector-body .block-content');
    assert.equal(await prose.count(), 0);
    await page.locator('.block-markdown-menu summary').waitFor();
    await page.locator('#block-form .system-prompt summary').click();
    const promptMode = page.locator('#block-form [name="prompt-mode"]');
    const originalPromptMode = await promptMode.inputValue();
    await promptMode.selectOption('skill');
    const skillOptions = page.locator('#block-form [name="skill"] option');
    assert.ok((await skillOptions.allTextContents()).includes('poteto-mode'));
    const card = page.locator('[data-block="' + id + '"]');
    const inspect = page.locator('#view-inspect');
    await inspect.click();
    assert.equal(await inspect.getAttribute('aria-pressed'), 'true');
    await card.hover();
    await page
      .getByRole('tooltip')
      .filter({ hasText: 'Optional user extension user/flow/extensions/blocks/work.md' })
      .waitFor();
    await inspect.click();
    assert.equal(await inspect.getAttribute('aria-pressed'), 'false');
    const layout = () => card.locator(':scope > span').evaluateAll((items) => items.map((item) => item.className));
    const originalLayout = await layout();
    const draft = page.locator('#block-form [name="label"]');
    const original = await draft.inputValue();
    const title = await card.locator('.block-label').innerText();
    const status = await card.locator('.block-status').innerText();
    await draft.fill('Unsaved Work draft');
    writeFileSync(workExtension, '## Local evidence\n\nKeep the command output.\n');
    const description = card.locator('.block-description');
    const trace = (file, steps) =>
      traceWorkMarkdown(
        page,
        join(output, file),
        {
          revision: candidate.revision,
          tree: candidate.tree,
          clean: candidate.clean,
          command,
          runner,
          predecessors: results.map(({ name }) => name),
        },
        workOverrideWatcherEvents,
        steps
      );
    await trace('work-markdown-valid-proof.json', {
      write: () =>
        replaceSourceFile(
          workOverride,
          '# Project Work\n\nReady when you are.\n\n## Evidence to retain\n\n- Command output\n- Saved artifact\n\n# Skill list\n\n- arena\n- how\n'
        ),
      assertRendered: async () => {
        assert.equal(await prose.count(), 0);
        await poll(
          () => skillOptions.allTextContents(),
          (labels) => labels.includes('how') && !labels.includes('poteto-mode'),
          'Skill suggestions did not reload.'
        );
        await description.filter({ hasText: /^Ready when you are\.$/ }).waitFor();
      },
    });
    assert.equal(await description.innerText(), 'Ready when you are.');
    assert.deepEqual(await layout(), originalLayout);
    assert.equal(await card.locator('.block-label').innerText(), title);
    assert.equal(await card.locator('.block-status').innerText(), status);
    assert.equal(await draft.inputValue(), 'Unsaved Work draft');
    assert.equal(await page.locator('[data-action="start"]').count(), 1);
    assert.equal(logs.execution.length, executionCount, 'Editing Work Markdown should not start workflow execution.');
    await trace('work-markdown-warning-proof.json', {
      invalid: true,
      write: () => replaceSourceFile(workOverride, '# Empty override\n'),
      assertRendered: () => page.locator('#view-source-status').filter({ hasText: 'needs a paragraph' }).waitFor(),
    });
    assert.equal(await prose.count(), 0);
    rmSync(workOverride);
    rmSync(workExtension);
    assert.equal(await prose.count(), 0);
    await page.locator('.block-markdown-menu summary').waitFor();
    await draft.fill(original);
    await promptMode.selectOption(originalPromptMode);
    await clickAction(page.locator('#block-form button[type="submit"]'));
    await page.locator('#draft-note').filter({ hasText: 'Saved locally' }).waitFor();
  });
  await check(stopWorkCheck, async () => {
    await block(workId);
    await page.locator('#block-form [name="label"]').fill('Work with saved settings');
    await page.locator('#run-block').click();
    assert.equal(logs.execution.length, 0);
    await page.locator('#error-banner').waitFor();
    await clickAction(page.locator('#block-form button[type="submit"]'));
    await clickAction(page.locator('#run-block'));
    await poll(
      view,
      (data) => data.flow.blocks.find((item) => item.id === workId).attempts[0]?.output.includes('attempt 1'),
      'Progress output was not saved.'
    );
    await page.getByRole('tab', { name: 'Full output', exact: true }).click();
    await page.locator('.attempt-output').filter({ hasText: 'explicit attempt 1' }).waitFor();
    assert.equal(logs.execution.length, 1);
    assert.equal(await page.locator('#run-block').innerText(), '■ Stop');
    await page.locator('#tab-conversation').click();
    assert.equal(await page.locator('#run-block').innerText(), '■ Stop');
    await page.locator('#tab-details').click();
    assert.equal(
      await page.locator('#starting-branch').isDisabled(),
      true,
      'A running issue allows its starting branch to change.'
    );
    await page.reload();
    await page.locator('[data-block="' + workId + '"][aria-pressed="true"]').waitFor();
    const card = page.locator('[data-block="' + workId + '"]');
    const attemptTimer = card.locator('[data-timer-start]').first();
    const stepTimer = card.locator('[data-timer-start]').last();
    assert.equal(await card.locator('.block-description').innerText(), 'pnpm test');
    const originalStart = await stepTimer.getAttribute('data-timer-start');
    const originalTime = await stepTimer.innerText();
    firstWorkProgress.onStep('pnpm test');
    firstWorkProgress.onProgress('Test output arrived without a new command.\n');
    await poll(
      () => stepTimer.innerText(),
      (time) => time !== originalTime,
      'The command timer did not tick.'
    );
    assert.equal(await stepTimer.getAttribute('data-timer-start'), originalStart);
    const attemptStart = await attemptTimer.getAttribute('data-timer-start');
    firstWorkProgress.onStep('pnpm run build');
    await card
      .locator('.block-description')
      .filter({ hasText: /^pnpm run build$/ })
      .waitFor();
    assert.notEqual(await stepTimer.getAttribute('data-timer-start'), originalStart);
    assert.equal(await attemptTimer.getAttribute('data-timer-start'), attemptStart);
    await poll(
      selectedGeometry,
      (value) => Math.abs(value.scrollTop - value.expectedCenter) < 2,
      'The running block was not centered within its content bounds on reload.'
    );
    const header = page.locator('.factory-header');
    const { viewportHeight } = await selectedGeometry();
    await header.evaluate((element) => (element.style.paddingBottom = '20px'));
    await poll(
      selectedGeometry,
      (value) => value.viewportHeight < viewportHeight && Math.abs(value.scrollTop - value.expectedCenter) < 2,
      'The running block lost its centering when the header changed height.'
    );
    await header.evaluate((element) => element.style.removeProperty('padding-bottom'));
    assert.equal(await page.locator('#target-update-menu').isDisabled(), true);
    assert.equal(await page.locator('#worktree-menu option[value="update"]').isDisabled(), true);
    await screenshot('work-running-desktop');
    await clickAction(page.locator('[data-action="stop"]'));
    const stopped = await poll(
      view,
      (data) =>
        data.flow.blocks.find((item) => item.id === workId).attempts[0]?.status === 'stopped' &&
        !service.flows.active.has(issueId),
      'Stop was not retained.'
    );
    const attempt = stopped.flow.blocks.find((item) => item.id === workId).attempts[0];
    await card
      .locator('.block-status')
      .filter({ hasText: /^Stopped after \d+:\d+$/ })
      .waitFor();
    assert.equal(await card.locator('[data-timer-start]').count(), 0);
    assert.match(attempt.output, /explicit attempt 1/);
    assert.ok(stopped.flow.blocks.filter((item) => item.suggested).every((item) => item.attempts.length === 0));
  });
  await check(retryWorkCheck, async () => {
    await page.reload();
    await page.locator('#run-block').filter({ hasText: 'Retry' }).waitFor();
    await clickAction(page.locator('#run-block'));
    const completed = await poll(
      view,
      (data) =>
        data.flow.blocks.find((item) => item.id === workId).attempts.at(-1)?.status === 'completed' &&
        !service.flows.active.has(issueId),
      'Retry did not complete.'
    );
    const attempts = completed.flow.blocks.find((item) => item.id === workId).attempts;
    assert.deepEqual(
      attempts.map((item) => item.status),
      ['stopped', 'completed']
    );
    assert.match(attempts[0].output, /explicit attempt 1/);
    assert.match(attempts[1].output, /explicit attempt 2/);
    assert.ok(completed.flow.blocks.filter((item) => item.suggested).every((item) => item.attempts.length === 0));
    assert.equal(logs.execution.length, 2);
    const retry = attempts.at(-1);
    const seconds = Math.floor((Date.parse(retry.endedAt) - Date.parse(retry.startedAt)) / 1000);
    const expected = [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
    await page
      .locator('[data-block="' + workId + '"] .block-status')
      .filter({ hasText: 'Finished in ' + expected })
      .waitFor();
    await page
      .getByRole('tabpanel', { name: 'Full output', exact: true })
      .locator('#attempt-' + retry.id + ' .detail-copy')
      .filter({ hasText: 'Explicit browser retry completed.' })
      .waitFor();
    await screenshot('work-completed-desktop');
  });
  await check('Artifacts can be inspected through the real file route', async () => {
    await page.locator('#tab-artifacts').click();
    const artifact = page.locator('.artifact').filter({ hasText: 'Browser retry evidence' });
    await artifact.locator('[data-open-file]').click();
    await page.locator('#file-dialog').waitFor();
    await poll(
      () => page.locator('#file-content').textContent(),
      (value) => value === 'Explicit browser retry completed.\n',
      'Artifact contents were not shown.'
    );
    await screenshot('artifact-desktop');
    await page.locator('[aria-label="Close artifact"]').click();
  });
  await check(reloadFlowHistoryCheck, async () => {
    await page.reload();
    await page.locator('[data-block="' + workId + '"][aria-pressed="true"]').waitFor();
    const data = await view();
    assert.equal(data.flow.folder, 'Next release');
    assert.deepEqual(requestData(data.flow).fields, { ...clarified, type: 'bug' });
    const added = data.flow.blocks.find((item) => item.id === addedId);
    assert.equal(added.skill, null);
    assert.equal(added.prompt, 'Trace how saving works and retain exact evidence.');
    assert.equal(added.lane, 1);
    assert.equal(added.comments[0].text, 'Keep every partial attempt for review.');
    assert.deepEqual(
      data.flow.blocks.find((item) => item.id === workId).attempts.map((item) => item.status),
      ['stopped', 'completed']
    );
    assert.equal(logs.execution.length, 2);
    assert.equal(logs.modelCalls.length, 0);
    assert.equal(inScenario(logs.requests).filter((item) => item.path === '/api/flow-skills').length, 0);
  });
  await check('The responsive workspace keeps controls usable', async () => {
    await block(workId);
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.locator('#block-form').scrollIntoViewIfNeeded();
      assert.equal(await page.locator('#block-form [name="label"]').isVisible(), true);
      await page.locator('#show-issues').click();
      await page.locator('#new-issue').waitFor();
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        'The page overflows its viewport.'
      );
      await screenshot('flow-responsive');
      await page.locator('#new-issue').click();
      await page.locator('#capture-description').fill('Responsive issue draft');
      assert.equal(await page.locator('#capture-submit').isVisible(), true);
      await screenshot('capture-responsive');
      await page.locator('[aria-label="Close new issue"]').click();
    } finally {
      await page.setViewportSize({ width: 1440, height: 960 });
    }
  });
  await check('Column edge gestures stay local and do not refresh the page', async () => {
    const touchContext = await browser.newContext({
      baseURL,
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    try {
      const touchPage = await touchContext.newPage();
      let navigations = 0;
      const errors = [];
      touchPage.on('framenavigated', (frame) => {
        if (frame === touchPage.mainFrame()) navigations += 1;
      });
      touchPage.on('pageerror', (error) => errors.push(error.message));
      await touchPage.goto('/flow?issue=' + closedId);
      await touchPage.locator('[data-node="__destination"]').waitFor();
      const client = await touchContext.newCDPSession(touchPage);
      async function checkEdges(selector) {
        await touchPage.locator(selector).waitFor();
        const initialNavigations = navigations;
        for (const edge of ['top', 'bottom']) {
          await touchPage.locator(selector).evaluate((node, side) => {
            node.scrollTop = side === 'top' ? 0 : node.scrollHeight;
          }, edge);
          const bounds = await touchPage.locator(selector).boundingBox();
          await client.send('Input.synthesizeScrollGesture', {
            x: bounds.x + 5,
            y: Math.min(bounds.y + bounds.height / 2, 800),
            yDistance: edge === 'top' ? 220 : -220,
            speed: 600,
            gestureSourceType: 'touch',
          });
          await touchPage.waitForTimeout(200);
          assert.equal(navigations, initialNavigations, selector + ' refreshed the page at its ' + edge + ' edge.');
          assert.equal(
            await touchPage.evaluate(() => document.scrollingElement.scrollTop),
            0,
            'The gesture scrolled the outer page.'
          );
        }
      }
      await checkEdges('#graph-scroll');
      await touchPage.locator('.block-card').first().click();
      await checkEdges('#inspector-body');
      await touchPage.locator('#show-issues').click();
      await checkEdges('.issue-list');
      assert.deepEqual(errors, []);
      await touchPage.screenshot({ path: join(output, 'bounded-touch-columns.png'), fullPage: true });
    } finally {
      await touchContext.close();
    }
  });
  await check('Candidate assets are unchanged and browser execution is clean', async () => {
    assert.deepEqual(fingerprint(), candidate.assets);
    await assertCleanBrowser({
      shard: true,
      expected: [
        ['/api/flow-action', 400, 'Model is disabled in Factory settings.'],
        ['/api/flow-action', 409, 'Request admission rejected.'],
      ],
    });
    assert.equal(logs.execution.length, 2);
    assert.equal(logs.modelCalls.length, 0);
  });
  await check(runExtraWorkCheck, async () => {
    if (!extraWorkId) {
      await block(workId);
      extraWorkId = await addExtraWork();
    }
    await block(extraWorkId);
    await clickAction(page.locator('#run-block'));
    await poll(
      view,
      (data) =>
        data.flow.blocks.find((item) => item.id === extraWorkId).attempts.at(-1)?.status === 'completed' &&
        !service.flows.active.has(issueId),
      'The Markdown Work block did not finish.'
    );
    assert.equal(logs.execution.length, 3);
    assert.equal(logs.execution.at(-1).blockId, extraWorkId);
  });
  await check(updateWorktreeCheck, async () => {
    ensureFixtureLifecycle();
    await ensureBrowserFolderIssue('feature');
    await page.goto('/flow?issue=' + issueId);
    await page.locator('[data-node="__base"]').waitFor();
    const menu = page.locator('#environment .environment-chip').and(page.locator('#worktree-menu'));
    await menu.waitFor({ state: 'visible' });
    await page.locator('#worktree-menu[title="No worktree has been created for this issue."]').waitFor();
    assert.equal(await menu.isDisabled(), true);
    assert.equal(await menu.getAttribute('title'), 'No worktree has been created for this issue.');
    const checkout = join(project, '.issues/issue-work', issueId);
    const branch = 'codex/issue-' + issueId;
    const base = git(project, 'rev-parse', 'HEAD');
    git(project, 'worktree', 'add', '-qb', branch, checkout);
    const remote = join(output, 'remote.git');
    git(project, 'init', '--bare', remote);
    git(project, 'remote', 'add', 'origin', remote);
    const target = git(project, 'commit-tree', branchTree, '-p', base, '-m', 'Target update');
    git(project, 'push', 'origin', target + ':refs/heads/older');
    const flow = service.flows.read(service.flows.selected(issueId));
    await service.flows.store.save(
      {
        ...flow,
        startingPoint: { ref: 'refs/remotes/origin/older', name: 'origin/older', commit: base },
        destination: { branch: 'older' },
        workspace: { checkout: realpathSync(checkout), branch, base },
      },
      flow.revision
    );
    const calls = join(output, 'opened-worktree.txt');
    writeFileSync(join(output, 'open'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$TIMEY_TEST_OPEN_LOG"\n', {
      mode: 0o700,
    });
    const originalPath = process.env.PATH;
    process.env.PATH = output + ':' + originalPath;
    process.env.TIMEY_TEST_OPEN_LOG = calls;
    try {
      await page.reload();
      await menu.selectOption('open');
      await page.getByText('Opened the worktree in Finder.', { exact: true }).waitFor();
      assert.equal(readFileSync(calls, 'utf8').trim(), realpathSync(checkout));
      await menu.selectOption('terminal');
      await page.getByText('Opened Terminal in the worktree.', { exact: true }).waitFor();
      assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [
        '-b',
        'com.apple.Terminal',
        realpathSync(checkout),
      ]);
    } finally {
      process.env.PATH = originalPath;
      delete process.env.TIMEY_TEST_OPEN_LOG;
    }
    service.guard = () => [];
    service.flows.executor = createFlowExecutor(service, {
      async verifyCandidate() {
        assert.fail('Update Branch must not run Verify.');
      },
    });
    const targetMenu = page.locator('#target-update-menu');
    await targetMenu.waitFor({ state: 'visible' });
    assert.equal(await targetMenu.getAttribute('aria-label'), 'Starting branch ahead by 1');
    const issueStatus = page.locator(`#open-issues [data-issue="${issueId}"] .status-icon`);
    await issueStatus.waitFor({ state: 'visible' });
    assert.notEqual(await issueStatus.getAttribute('title'), 'need merge from dev');
    await targetMenu.selectOption('add');
    await page.getByText('Update Branch block added.', { exact: true }).waitFor();
    const blocks = (await view()).flow.blocks;
    const workIndex = blocks.findIndex((block) => block.kind === 'work');
    const added = blocks[workIndex - 1];
    assert.equal(added.kind, 'update-branch');
    assert.equal(added.label, 'Update Branch');
    assert.equal(added.attempts.length, 0);
    assert.ok(blocks[workIndex].after.includes(added.id));
    const draft = join(checkout, 'branch-draft.txt');
    writeFileSync(draft, 'Preserve this local change.\n');
    const release = Promise.withResolvers();
    const removeApproval = await fixtureRoute(page, '**/api/flow-action', async (route) => {
      if (route.request().postDataJSON().action === 'update-worktree') await release.promise;
      await route.continue();
    });
    await targetMenu.selectOption('update');
    await page.locator('#target-update-progress').waitFor();
    release.resolve();
    await page
      .locator('#toast')
      .getByText('Updated the issue branch from the starting branch.', { exact: true })
      .waitFor();
    await removeApproval();
    await targetMenu.waitFor({ state: 'hidden' });
    const finished = (await view()).flow.blocks;
    assert.deepEqual(
      finished.map((block) => block.id),
      blocks.map((block) => block.id)
    );
    assert.equal(finished.find((block) => block.id === added.id).attempts.length, 0);
    assert.equal(git(checkout, 'merge-base', 'HEAD', target), target);
    assert.equal(git(checkout, 'show', 'HEAD:branch-draft.txt'), 'Preserve this local change.');
    assert.equal(git(project, 'rev-parse', 'HEAD'), base);
  });
  await check(publishPreviewCheck, async () => {
    const issue = service.flows.selected(issueId);
    const flow = service.flows.read(issue);
    git(project, 'remote', 'set-url', '--push', 'origin', 'git@github.com:test/fixture.git');
    const publish = flow.blocks.find((block) => block.kind === 'publish');
    await page.reload();
    await selectBlock(publish.id);
    assert.equal(await page.locator('#issue-pr-menu').isVisible(), false);
    await page.locator('#inspector-body button[data-block="request"]').waitFor();
    await clickAction(page.locator('#run-block'));
    const description = page.locator('#publish-description');
    await description.waitFor();
    assert.equal(
      await description.textContent(),
      `## Goal\n\n${clarified.goal}\n\n## Requested proof\n\n${clarified.requestedProof}\n\n## Original wording\n\n${savedWording}`
    );
    await screenshot('publish-preview');
    let saved = service.flows.read(issue);
    await service.flows.action({
      action: 'rename-issue',
      issueId,
      revision: saved.revision,
      previousTitle: issue.title,
      title: 'A renamed issue',
    });
    await page.locator('#publish-preview').getByText('A renamed issue', { exact: true }).waitFor();
    await page.locator('#close-publish').click();
    saved = service.flows.read(service.flows.selected(issueId));
    assert.equal(saved.blocks.find((block) => block.id === publish.id).attempts.length, publish.attempts.length);
    const destination = saved.destination;
    const url = 'https://github.com/test/fixture/pull/17';
    saved.destination = { branch: 'older', pr: 17, url, title: 'Update the folder controls' };
    saved = await service.flows.store.save(saved, saved.revision);
    await page.reload();
    await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
    const menu = page.locator('#issue-pr-menu');
    await menu.waitFor();
    await page.locator('#environment-status').getByText('Checking Git…').waitFor({ state: 'hidden' });
    await menu.locator('summary').click();
    const link = menu.locator('#issue-pr-link');
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), url);
    assert.equal(await link.getAttribute('target'), '_blank');
    const approve = menu.locator('#issue-pr-review');
    assert.equal(await approve.getAttribute('href'), url + '/files');
    assert.equal(await approve.getAttribute('target'), '_blank');
    saved.destination = destination;
    await service.flows.store.save(saved, saved.revision);
  });
  await check(issuePlaybackCheck, async () => {
    await ensureBrowserFolderIssue();
    ensureFixtureLifecycle();
    service.flows.executor.close();
    service.flows.executor = executor;
    const previousIssueId = issueId;
    const previousTitle = service.flows.selected(previousIssueId).title;
    await importBrowserIssue(
      project,
      playbackIssueId,
      `---\nid: ${playbackIssueId}\ntitle: Playback fixture\nstate: backlog\ncreated: 2026-11-16T12:00:00Z\n---\n\n## Original request\n\nTest autoplay.\n`
    );
    issueId = playbackIssueId;
    const issue = service.flows.selected(issueId);
    const flow = service.flows.read(issue);
    flow.blocks = flow.blocks.filter(({ kind }) => ['request', 'work'].includes(kind));
    flow.blocks[0].data.fields = { type: 'feature', goal: 'Test autoplay' };
    const saved = await service.flows.store.save(flow, flow.revision);
    const withUpdate = await service.flows.action({
      action: 'add',
      issueId,
      revision: saved.revision,
      kind: 'update-branch',
      afterId: 'work',
    });
    const sync = withUpdate.flow.blocks.find(({ kind }) => kind === 'update-branch');
    await page.goto(new URL('/?issue=' + issueId, page.url()).href);
    await page.getByRole('button', { name: 'Start issue' }).waitFor();
    await block('work');
    await clickAction(page.locator('#run-block'));
    await poll(
      view,
      (data) => data.flow.blocks.find(({ id }) => id === 'work').attempts.at(-1)?.status === 'running',
      'Work did not start.'
    );
    assert.equal((await view()).autoplay.mode, 'paused');
    await screenshot('work-running');
    await clickAction(page.getByRole('button', { name: 'Pause Work', exact: true }));
    await poll(
      view,
      (data) => data.flow.blocks.find((item) => item.id === 'work').attempts.at(-1)?.status === 'stopped',
      'Work did not pause mid-block.'
    );
    await page.reload();
    await block('work');
    await clickAction(page.getByRole('button', { name: 'Resume block', exact: true }));
    await poll(
      view,
      (data) => data.flow.blocks.find((item) => item.id === 'work').attempts.at(-1)?.status === 'running',
      'Work did not resume.'
    );
    await page.getByRole('button', { name: 'Pause issue' }).waitFor({ timeout: 3000 });
    await clickAction(page.getByRole('button', { name: 'Pause issue' }));
    await clickAction(page.getByRole('button', { name: 'Resume issue' }));
    await page.locator(`#open-issues [data-issue="${previousIssueId}"]`).click();
    await page.locator('#issue-title').filter({ hasText: previousTitle }).waitFor();
    assert.equal((await view()).autoplay.mode, 'playing');
    await page.locator(`#open-issues [data-issue="${issueId}"]`).click();
    await page.locator('#issue-playback[data-playback-mode="pause"]').click();
    await poll(view, (data) => data.autoplay.mode === 'paused', 'Pause was not applied.');
    const discard = page.getByRole('button', { name: 'Rewind', exact: true });
    await discard.waitFor();
    await screenshot('playback-paused');
    page.once('dialog', (dialog) => dialog.dismiss());
    await discard.click();
    assert.equal((await view()).flow.blocks.find(({ id }) => id === 'work').attempts.length, 2);
    await page.locator('#issue-playback[data-playback-mode="resume"]').click();
    await poll(view, (data) => data.autoplay.mode === 'playing', 'Resume did not continue during Work.');
    await discard.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Pause Factory', exact: true }).click();
    await poll(
      async () => (await page.request.get('/api/server-status')).json(),
      (data) => data.mode === 'paused',
      'Factory did not pause.'
    );
    assert.equal(await page.locator('#issue-playback[data-playback-mode="pause"]').isEnabled(), true);
    playbackWork.resolve();
    const paused = await poll(
      view,
      (data) =>
        data.flow.blocks.find(({ id }) => id === 'work').attempts.at(-1)?.status === 'completed' &&
        data.autoplay.mode === 'paused',
      'Work did not finish and pause the route.'
    );
    assert.equal(paused.flow.blocks.find(({ id }) => id === sync.id).attempts.length, 0);
    assert.equal(paused.autoplay.mode, 'paused');
    await page.waitForFunction(() => document.getElementById('issue-playback').disabled);
    await page.getByRole('button', { name: 'Play Factory', exact: true }).click();
    assert.equal((await view()).autoplay.mode, 'paused');
    assert.equal((await view()).flow.blocks.find(({ id }) => id === sync.id).attempts.length, 0);
    await clickAction(page.locator('#issue-playback[data-playback-mode="resume"]'));
    await block('request');
    await page.locator('#issue-results-message').filter({ hasText: 'Flow complete' }).waitFor();
    assert.equal(await page.locator('#issue-playback[data-playback-mode="close"]').textContent(), 'Close');
    assert.equal(await page.locator('#close-with-reason').isVisible(), false);
    await page.locator('#issue-playback[data-playback-mode="close"]').click();
    const closeDialog = page.getByRole('dialog', { name: /^Close / });
    await closeDialog.waitFor();
    await closeDialog.locator('#cancel-issue-closure').click();
    assert.equal(await page.locator('#issue-results').isVisible(), true);
    assert.equal(await page.locator('#issue-heading ~ #issue-results').count(), 1);
    assert.equal(await page.locator('#playback-status').textContent(), 'Implemented');
    assert.equal(await page.locator('[data-block="request"][aria-pressed="true"]').count(), 1);
    assert.equal(await page.locator('#waiting-block').isVisible(), false);
    await page.reload();
    assert.equal((await view()).flow.blocks.find(({ id }) => id === sync.id).attempts.at(-1).status, 'completed');
    const interrupted = service.flows.read(issue);
    interrupted.blocks.find(({ id }) => id === 'work').attempts.at(-1).status = 'blocked';
    await service.flows.store.save(interrupted, interrupted.revision);
    await page.reload();
    await page.getByRole('button', { name: 'Resume issue' }).waitFor();
    await checkDiscardPlayback();
    await page.reload();
    await page.locator('#issue-playback[data-playback-mode="start"]').waitFor();
    assert.deepEqual(inScenario(logs.pageErrors), []);
  });
  await check(issueHeaderCloseCheck, async () => {
    const closureIssueId = '20261116-header-close-fixture';
    ensureFixtureLifecycle();
    await writeBrowserIssue(project, {
      id: closureIssueId,
      title: 'Header closure fixture',
      body: 'Close this open issue with a reason.',
    });
    await page.goto('/?issue=' + closureIssueId);
    await page.locator('#issue-title').filter({ hasText: 'Header closure fixture' }).waitFor();
    await page.locator('#issue-playback[data-playback-mode="start"]').waitFor();
    const close = await readyControl(page.locator('.issue-playback'), {
      selector: '#close-with-reason',
      action: 'Close with reason',
      view: 'Flow issue header',
      record: closureIssueId,
    });
    const dialog = page.getByRole('dialog', { name: /^Close / });
    const executionCount = logs.execution.length;
    const decisions = () => inScenario(logs.requests).filter(({ path }) => path === '/api/issue-decision').length;
    const decisionCount = decisions();
    await close.click();
    await dialog.locator('#closure-reason').locator('option[value="fixed"]').waitFor({ state: 'attached' });
    await dialog.locator('#cancel-issue-closure').click();
    assert.equal(decisions(), decisionCount);
    await close.click();
    await dialog.locator('#closure-reason').selectOption('duplicate');
    await dialog.locator('#reopen-reason').fill('Already covered by issue #44');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const dispatched = Promise.withResolvers();
    let intercepted = false;
    const slowClose = async (route) => {
      intercepted = true;
      entered.resolve();
      await release.promise;
      try {
        await route.continue();
      } finally {
        dispatched.resolve();
      }
    };
    await page.route('**/api/issue-decision', slowClose);
    try {
      await dialog.locator('#confirm-issue-closure').click();
      await entered.promise;
      await dialog.waitFor({ state: 'hidden', timeout: 2500 });
      await page.locator('#project-tab-review').click({ trial: true, timeout: 2500 });
      assert.equal(service.flows.selected(closureIssueId).location, 'open');
    } finally {
      release.resolve();
      if (intercepted) await dispatched.promise;
      await page.unroute('**/api/issue-decision', slowClose);
    }
    await close.waitFor({ state: 'hidden' });
    await poll(() => !service.flows.closureBusy(closureIssueId), Boolean, 'Close did not finish Cleanup.');
    const saved = service.flows.selected(closureIssueId);
    const cleanup = service.flows.read(saved).blocks.find(({ kind }) => kind === 'cleanup');
    assert.deepEqual(
      logs.execution.slice(executionCount).map(({ blockId, issueId }) => [issueId, blockId]),
      [[closureIssueId, cleanup.id]]
    );
    assert.equal(saved.location, 'closed');
    assert.equal(saved.closure.reason, 'duplicate');
    assert.equal(saved.closure.details, 'Already covered by issue #44');
    assert.equal(saved.accepted_result, undefined);
  });
  await check(flowBrowserScenarioNames['--manual-fixed-investigation'], async () => {
    ensureFixtureLifecycle();
    installBrowserHumanInput(project, root);
    issueId = '20261116-manual-fixed-fixture';
    await importBrowserIssue(
      project,
      issueId,
      `---\nid: ${issueId}\ntitle: Manual Fixed fixture\nstate: backlog\nrequest_type: investigation\ncreated: 2026-11-16T12:00:00Z\n---\n\nInvestigate the test project.\n`
    );
    const flow = service.flows.read(service.flows.selected(issueId));
    const checkout = join(project, '.issues/issue-work', issueId);
    const branch = 'codex/issue-' + issueId;
    const base = git(project, 'rev-parse', 'HEAD');
    git(project, 'worktree', 'add', '-qb', branch, checkout, base);
    const checkoutRoot = realpathSync(checkout);
    const head = git(checkoutRoot, 'rev-parse', 'HEAD');
    const tree = git(checkoutRoot, 'rev-parse', 'HEAD^{tree}');
    flow.workspace = { checkout: checkoutRoot, branch, base };
    flow.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: base };
    flow.merged = { pr: 91, branch: 'dev', revision: base, mergedAt: new Date().toISOString() };
    flow.blocks[0].data.fields = { type: 'investigation' };
    const inquiry = flow.blocks.find(({ kind }) => kind === 'investigate');
    const path = join(project, '.issues', 'manual-fixed-evidence.txt');
    const output = 'The project serves the saved issue flow.';
    writeFileSync(path, output);
    inquiry.attempts.push({
      id: 'fixture-investigate',
      status: 'completed',
      startedAt: '2026-11-16T12:00:00Z',
      output,
      evidence: [{ path, sha256: createHash('sha256').update(output).digest('hex') }],
      result: { head, base, tree },
    });
    await service.flows.store.save(flow, flow.revision);
    const executionCount = logs.execution.length;
    await page.goto(new URL('/?issue=' + issueId, page.url()).href);
    await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
    await page.locator('#graph [data-block="' + inquiry.id + '"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#investigation-page').isVisible(), false);
    const flowView = await view();
    const closure = await page.request.get('/api/issue-closure?issue=' + encodeURIComponent(issueId));
    assert.equal(closure.status(), 200);
    const response = await page.request.post('/api/issue-decision', {
      timeout: 60_000,
      headers: {
        'Content-Type': 'application/json',
        'X-Factory-Action': 'manual',
        Origin: new URL(page.url()).origin,
      },
      data: {
        ...(await closure.json()),
        kind: 'close',
        flowRevision: flowView.flow.revision,
        resolution: 'fixed',
        reason: '',
      },
    });
    const body = await response.text();
    assert.equal(response.status(), 200, body);
    await poll(
      () => existsSync(join(project, '.issues/closed', issueId + '.md')),
      (present) => present,
      'Issue did not close.'
    );
    await poll(
      () => logs.execution.length,
      (count) => count > executionCount && !service.flows.closureBusy(issueId),
      'Cleanup did not finish.'
    );
    const saved = service.flows.selected(issueId);
    assert.equal(saved.closure.reason, 'fixed');
    assert.equal(saved.accepted_result.revision, base);
    assert.equal(readFileSync(saved.accepted_result.evidence[0].path, 'utf8'), output);
    assert.deepEqual(
      logs.execution.slice(executionCount).map(({ blockId }) => blockId),
      [service.flows.read(saved).blocks.find(({ kind }) => kind === 'cleanup').id]
    );
    assert.deepEqual(inScenario(logs.pageErrors), []);
  });
  await check(proposalsCheck, () =>
    proposalBrowserChecks({ page, project, service, output, candidate, logs, clickAction, previous: issueId })
  );
  await check('Worktree Delete requires confirmation and shows why the menu is disabled afterward', async () => {
    const closedIssueId = issueId;
    issueId = worktreeIssueId;
    assert.ok(issueId);
    await page.goto(new URL('/flow?issue=' + issueId, page.url()).href);
    await page.locator('[data-node="__base"]').waitFor();
    const flow = service.flows.read(service.flows.selected(issueId));
    assert.ok(flow.workspace?.checkout);
    const { checkout, branch } = flow.workspace;
    const previewBranchRevision = git(project, 'rev-parse', branch);
    if (!service.lifecycleRuns[issueId]?.work) {
      saveLifecycle(
        service,
        { issueId, events: [] },
        {
          work: { checkout: realpathSync(checkout), branch, config: deliveryConfig },
        }
      );
    }
    const menu = page.locator('#worktree-menu');
    await menu.waitFor();
    const previewPromise = page.waitForEvent('dialog');
    await menu.selectOption('delete');
    const preview = await previewPromise;
    assert.match(preview.message(), /Delete this worktree\?/);
    assert.ok(preview.message().includes(realpathSync(checkout)));
    await preview.dismiss();
    assert.ok(readFileSync(join(checkout, 'source.txt'), 'utf8'));

    const uncommitted = join(checkout, 'draft.txt');
    writeFileSync(uncommitted, 'Uncommitted work.');
    const blocked = page.waitForEvent('dialog');
    await menu.selectOption('delete');
    const warning = await blocked;
    assert.match(warning.message(), /draft.txt/);
    await warning.accept();
    assert.equal(readFileSync(uncommitted, 'utf8'), 'Uncommitted work.');
    rmSync(uncommitted);
    page.once('dialog', (dialog) => void dialog.accept());
    await menu.selectOption('delete');
    await page.getByText('Worktree deleted.', { exact: true }).waitFor({ state: 'attached' });
    await page.locator('#worktree-menu:disabled[title="This issue’s worktree has been deleted."]').waitFor();
    assert.equal(await menu.isDisabled(), true);
    assert.equal(await menu.getAttribute('title'), 'This issue’s worktree has been deleted.');
    assert.throws(() => readFileSync(join(checkout, 'source.txt')), /ENOENT/);
    assert.equal(existsSync(uncommitted), false);
    assert.equal(git(project, 'rev-parse', branch), previewBranchRevision);
    assert.equal(service.flows.selected(closedIssueId).closure.reason, 'fixed');
    issueId = closedId;
    await page.goto(new URL('/flow?issue=' + issueId, page.url()).href);
    await page.getByRole('img', { name: 'Issue closed' }).waitFor();
  });
  await check(flowBrowserScenarioNames['--reopen-or-archive'], async () => {
    installBrowserHumanInput(project, root);
    await ensureProjectStores(service);
    const reopenId = '20261126-reopen-from-flow';
    const archiveId = '20261126-archive-from-flow';
    for (const id of [reopenId, archiveId]) {
      await importBrowserIssue(
        project,
        id,
        `---\nid: ${id}\ntitle: Closed issue ${id}\nstate: closed\nclosure:\n  reason: duplicate\n  label: Duplicate\n  at: '2026-11-26T12:00:00Z'\n  actor: human\n---\n\nClosed fixture.\n`,
        'closed'
      );
    }
    issueId = reopenId;
    await page.goto('/?issue=' + issueId);
    const archive = page.locator('#issue-archive-menu');
    const close = page.locator('#close-with-reason');
    await archive.waitFor();
    const closedIndicator = page.getByRole('img', { name: 'Issue closed' });
    await closedIndicator.waitFor();
    await screenshot('issue-closed');
    assert.equal(await page.locator('#issue-playback').isVisible(), false);
    assert.equal(await close.isVisible(), false);
    assert.equal(await archive.locator('option[value="reveal"]').textContent(), 'Reveal in Finder');
    await page.locator('#reopen-issue').click();
    await close.waitFor();
    await page.locator('#issue-playback').waitFor();
    assert.equal(await closedIndicator.isVisible(), false);
    assert.equal(service.flows.selected(issueId).location, 'open');
    assert.equal(await archive.isVisible(), false);

    issueId = archiveId;
    await page.goto('/?issue=' + issueId);
    await archive.waitFor();
    const confirmation = page.waitForEvent('dialog');
    const selectArchive = archive.selectOption('archive');
    const dialog = await confirmation;
    assert.equal(dialog.message(), 'Archive this closed issue?');
    await dialog.accept();
    await selectArchive;
    await page.getByText('Issue archived.', { exact: true }).waitFor();
    await archive.waitFor({ state: 'hidden' });
    assert.equal(new URL(page.url()).searchParams.has('issue'), false);
    assert.match(readFileSync(join(project, '.issues/archive', issueId + '.md'), 'utf8'), /duplicate/);
    await page.goto('/?issue=' + issueId);
    await archive.waitFor();
    assert.equal((await view()).issue.location, 'archive');
    assert.equal(await archive.locator('option[value="archive"]').getAttribute('hidden'), '');
    assert.equal(await archive.locator('option[value="cleanup"]').textContent(), 'Run Cleanup');
  });
  await check('The inspector delete button confirms before removing a block', async () => {
    issueId = worktreeIssueId;
    const issue = service.flows.selected(issueId);
    const flow = service.flows.read(issue);
    await service.flows.action({ action: 'add', issueId, revision: flow.revision, kind: 'advice' });
    const added = service.flows.read(issue).blocks.find((item) => item.kind === 'advice');
    await page.goto('/flow?issue=' + issueId);
    await block('request');
    const remove = page.locator('#delete-block');
    assert.equal(await remove.isDisabled(), true);
    await block(added.id);
    await page.locator('#tab-conversation').click();
    page.once('dialog', (dialog) => void dialog.dismiss());
    await remove.click();
    assert.ok((await view()).flow.blocks.some((item) => item.id === added.id));
    page.once('dialog', (dialog) => void dialog.accept());
    await clickAction(remove);
    await page.locator(`[data-block="${added.id}"]`).waitFor({ state: 'detached' });
    assert.ok(!(await view()).flow.blocks.some((item) => item.id === added.id));
  });
  part = '--ci-part=2b';
  await check(issueResultsCheck, async () => {
    const resultsIssueId = '20261118-results-fixture';
    await importBrowserIssue(
      project,
      resultsIssueId,
      `---\nid: ${resultsIssueId}\ntitle: Keep results and status visible\nstate: backlog\n---\n\nShow results below the banner.\n`
    );
    await page.goto('/?issue=' + resultsIssueId);
    await page.locator('#issue-title').filter({ hasText: 'Keep results and status visible' }).waitFor();
    assert.equal(await page.locator('#issue-results').isVisible(), false);
    const message =
      'Commit the verified working-tree snapshot before publishing. If its content is unchanged, its verification remains valid.';
    service.flows.pause(resultsIssueId, message);
    await page.reload();
    await page.locator('#issue-results-message').filter({ hasText: message }).waitFor();
    assert.equal(await page.locator('#issue-heading ~ #issue-results').count(), 1);
    assert.equal(await page.locator('#playback-status').textContent(), '');
    const banner = await page.locator('#issue-heading').boundingBox();
    const results = await page.locator('#issue-results').boundingBox();
    assert.ok(results.y >= banner.y + banner.height);
    await screenshot('issue-results');
    service.flows.pause(resultsIssueId);
    await page.reload();
    await page.locator('#issue-title').filter({ hasText: 'Keep results and status visible' }).waitFor();
    assert.equal(await page.locator('#issue-results').isVisible(), false);
    assert.equal(await page.locator('#playback-status').textContent(), '');
    const flow = service.flows.read(service.flows.selected(resultsIssueId));
    const work = flow.blocks.find(({ kind }) => kind === 'work');
    work.attempts.push({
      id: 'ordered-work-replay',
      status: 'completed',
      result: {
        focusedTests: [['node', 'scripts/flow-browser.mjs', '--local-notes']],
        orderedBrowserReplay: {
          candidate: { head: candidate.revision, tree: candidate.tree },
          command: ['node', 'scripts/flow-browser.mjs', '--local-notes', '--pinned-chat-composer'],
          exit: 1,
          firstUnexpectedResponse: {
            scenario: 'Pinned chat composer retains its conversation across Factory navigation',
            path: '/api/project-discuss-action',
            status: 400,
          },
        },
      },
    });
    await service.flows.store.save(flow, flow.revision);
    await page.reload();
    await page
      .locator('#issue-results-message')
      .filter({
        hasText: /Ordered browser replay failed.*Pinned chat composer.*HTTP 400/,
      })
      .waitFor();
    assert.equal(await page.locator('#playback-status').textContent(), 'Implemented');
    await screenshot('issue-results-ordered-browser-replay');
    if (issueId) await page.goto('/?issue=' + issueId);
  });
  await check(humanInputCheck, async () => {
    const id = '20261118-human-input-fixture';
    await importBrowserIssue(
      project,
      id,
      `---\nid: ${id}\ntitle: Review before merging\nstate: backlog\n---\n\nMake the required review visible.\n`
    );
    const issue = service.flows.selected(id);
    let flow = service.flows.read(issue);
    const merge = flow.blocks.find((block) => block.kind === 'merge');
    for (const block of flow.blocks.slice(0, flow.blocks.indexOf(merge)))
      block.attempts = [{ id: 'done-' + block.id, status: 'completed', startedAt: '2026-11-18T12:00:00Z' }];
    merge.attempts = [
      {
        id: 'legacy-review',
        status: 'blocked',
        startedAt: '2026-11-18T12:00:01Z',
        summary: 'GitHub is waiting for a required review on this PR.',
      },
    ];
    flow.autoClose = false;
    flow.destination = { ...flow.destination, branch: 'dev', pr: 17, url: 'https://github.com/test/fixture/pull/17' };
    await service.flows.store.save(flow, flow.revision);
    const savedMerge = () => service.flows.read(issue).blocks.find((block) => block.id === merge.id);
    let approved = false;
    let calls = 0;
    const run = executor.run;
    const provider = service.flows.deliveryOptions.provider;
    const inspect = provider.inspect;
    provider.inspect = async (number) => {
      assert.equal(number, 17);
      const repo = { full_name: deliveryConfig.repository };
      return {
        number,
        html_url: flow.destination.url,
        state: 'open',
        merged_at: null,
        head: { ref: 'fixture-review', sha: 'fixture-head', repo },
        base: { ref: 'dev', repo },
      };
    };
    executor.run = async (ctx) => {
      if (ctx.issue.id !== id) return run(ctx);
      calls++;
      assert.equal(ctx.continuing, true);
      if (!approved)
        throw Object.assign(requiredPRReview(), {
          humanInput: { ...requiredPRReview().humanInput, url: flow.destination.url },
        });
      return { summary: 'GitHub confirms the protected merge.' };
    };
    const assertRequest = async () => {
      await page.locator('#issue-results-title').filter({ hasText: 'Needs your input' }).waitFor();
      assert.match(await page.locator('#issue-results-message').textContent(), /eligible reviewer.*Continue/);
      assert.equal(await page.locator('#issue-input-link').getAttribute('href'), flow.destination.url);
      await page.locator(`#open-issues [data-issue="${id}"] .issue-input-label`).waitFor();
      await page
        .locator(`#graph [data-block="${merge.id}"] .block-status`)
        .filter({ hasText: 'Needs your input' })
        .waitFor();
      await selectBlock(merge.id);
      assert.equal(await page.locator('#run-block').textContent(), 'Continue');
    };
    try {
      await page.goto('/?issue=' + id);
      await assertRequest();
      assert.equal(calls, 0);
      await page.getByRole('button', { name: 'Pause Factory', exact: true }).click();
      await page.waitForFunction(() => document.getElementById('issue-input-continue').disabled);
      await page.getByRole('button', { name: 'Play Factory', exact: true }).click();
      await page.waitForFunction(() => !document.getElementById('issue-input-continue').disabled);
      assert.equal(calls, 0);
      await page.locator('#issue-input-continue').click();
      await poll(
        savedMerge,
        (block) => block.attempts.length === 2 && !service.flows.active.has(id),
        'Explicit Continue did not record the review request.'
      );
      const attempt = savedMerge().attempts.at(-1);
      assert.equal(attempt.result.humanInput.kind, 'pr-review');
      await page.reload();
      await assertRequest();
      await screenshot('needs-your-input');
      approved = true;
      await page.reload();
      await assertRequest();
      assert.equal(calls, 1, 'Approval and reload must not resume Merge');
      await page.locator('#issue-input-continue').click();
      await poll(
        savedMerge,
        (block) => block.attempts.at(-1)?.status === 'completed' && !service.flows.active.has(id),
        'Continue did not complete Merge.'
      );
      await page.reload();
      await page.locator('#issue-title').filter({ hasText: 'Review before merging' }).waitFor();
      assert.equal(await page.locator('#issue-input-actions').isVisible(), false);
      assert.equal(await page.locator(`#open-issues [data-issue="${id}"] .issue-input-label`).count(), 0);
      assert.equal(calls, 2);
      flow = service.flows.read(issue);
      flow.blocks
        .find((b) => b.id === merge.id)
        .attempts.push({
          id: 'technical-failure',
          status: 'blocked',
          startedAt: '2026-11-18T12:10:00Z',
          endedAt: '2026-11-18T12:10:01Z',
          summary: 'Verification failed.',
        });
      await service.flows.store.save(flow, flow.revision);
      await page.reload();
      await selectBlock(merge.id);
      assert.equal(await page.locator('#run-block').textContent(), 'Retry');
      assert.equal(await page.locator('#issue-input-actions').isVisible(), false);
    } finally {
      executor.run = run;
      if (inspect) provider.inspect = inspect;
      else delete provider.inspect;
    }
    if (issueId) await page.goto('/?issue=' + issueId);
  });
  await check('Branch repair progress survives reload and requires candidate approval', async () => {
    await branchRepairBrowserChecks({ page, service, project, poll, screenshot });
  });
  await check('Block skill choices preserve defaults and offer missing-skill setup', async () => {
    await blockSkillsBrowserChecks({ page, service, project, poll });
  });
  await check('Native Flow approvals and questions retain their exact attempt', () =>
    nativeAgentBrowserChecks({ page, service, project, poll, screenshot })
  );
  await check(blockDeletionCheck, async () => {
    const deletionIssueId = '20261117-block-deletion-fixture';
    await importBrowserIssue(
      project,
      deletionIssueId,
      `---\nid: ${deletionIssueId}\ntitle: Delete selected flow blocks\nstate: backlog\n---\n\nRemove a block after an explicit click.\n`
    );
    await flowBlockDeletionBrowserChecks(page, service, deletionIssueId);
    if (issueId) await page.goto('/?issue=' + issueId);
  });
  await check(timersCheck, async () => {
    const timerIssueId = '20261124-flow-timers-fixture';
    await importBrowserIssue(
      project,
      timerIssueId,
      `---\nid: ${timerIssueId}\ntitle: Attempt timers\nstate: backlog\n---\n\nVerify each saved attempt duration.\n`
    );
    await page.goto('/?issue=' + timerIssueId);
    await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
    const issue = service.flows.selected(timerIssueId);
    let flow = service.flows.read(issue);
    const request = () => flow.blocks.find((item) => item.kind === 'request');
    const badge = page.locator('[data-block="' + request().id + '"] .block-status');
    request().attempts = [
      {
        id: 'waiting-attempt',
        status: 'uncertain',
        startedAt: '2026-11-16T12:00:00Z',
        inputRequestedAt: '2026-11-16T12:00:05Z',
        endedAt: '2026-11-16T12:08:00Z',
      },
    ];
    flow = await service.flows.store.save(flow, flow.revision);
    await badge.filter({ hasText: /^Needs input$/ }).waitFor();
    request().attempts.push({
      id: 'failed-attempt',
      status: 'blocked',
      startedAt: '2026-11-16T12:10:00Z',
      endedAt: '2026-11-16T12:10:07Z',
    });
    flow = await service.flows.store.save(flow, flow.revision);
    await badge.filter({ hasText: /^Failed after 00:07$/ }).waitFor();
    request().attempts.push({
      id: 'disconnected-attempt',
      status: 'running',
      startedAt: '2026-11-16T12:20:00Z',
      lastActiveAt: '2026-11-16T12:20:09Z',
    });
    await service.flows.store.save(flow, flow.revision);
    await badge.filter({ hasText: /^Disconnected after 00:09$/ }).waitFor();
    await page.reload();
    await badge.filter({ hasText: /^Disconnected after 00:09$/ }).waitFor();
  });
  await check('Flow reconnects in place after a lost connection without replaying the click', async () => {
    issueId = await connectionRecoveryIssue();
    const helperDir = '.agents/skills/issues/scripts';
    mkdirSync(join(project, helperDir), { recursive: true });
    for (const file of ['human-input.mjs', 'human-input-version.json']) {
      copyFileSync(join(root, helperDir, file), join(project, helperDir, file));
    }
    writeFileSync(join(project, '.issues/preferences.json'), '{"commit":true}');
    const screens = [{ path: '/?issue=' + issueId, error: '#error-message' }];
    for (const screen of screens) {
      await page.goto(screen.path);
      const control = page.locator('[data-server-toggle]');
      const pause = page.getByRole('button', { name: 'Pause Factory', exact: true });
      const play = page.getByRole('button', { name: 'Play Factory', exact: true });
      const waiting = page.getByText('Waiting for server…', { exact: true });
      await control.waitFor();
      const url = page.url();

      await context.clearCookies();
      service.flowChanges.notify();
      const expired = page.locator(screen.error).filter({ hasText: /session expired.*Reload this page/ });
      await expired.waitFor();
      await page.waitForResponse((response) => response.url().endsWith('/api/health') && response.status() === 204);
      assert.equal(await expired.isVisible(), true);
      assert.equal(await waiting.isVisible(), false);
      assert.equal(page.url(), url);
      await page.reload();
      await page.locator('#server-actions-dialog').waitFor({ state: 'attached' });
      if (await play.isVisible()) await play.click();
      await pause.filter({ hasText: 'Running' }).waitFor();

      const release = Promise.withResolvers();
      const pauseReceived = Promise.withResolvers();
      const removeHealth = await fixtureRoute(page, '**/api/health', async (route) => {
        await pauseReceived.promise;
        await route.abort().catch(() => {});
      });
      let clicks = 0;
      const removePause = await fixtureRoute(page, '**/api/server-pause', async (route) => {
        clicks++;
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.abort();
        pauseReceived.resolve();
      });
      const pauseRequest = page.waitForRequest('**/api/server-pause');
      await page.evaluate(() => {
        window.recoveryDocument = true;
      });
      await pause.click();
      await pauseRequest;
      await waiting.waitFor();
      assert.equal(page.url(), url);
      assert.equal(clicks, 1);

      await removeHealth(release.resolve);
      await play.filter({ hasText: 'Paused' }).waitFor();
      await waiting.waitFor({ state: 'hidden' });
      assert.equal(page.url(), url);
      assert.equal(await page.evaluate(() => window.recoveryDocument), true);
      assert.equal(clicks, 1);
      await removePause();
      await play.click();
      await pause.filter({ hasText: 'Running' }).waitFor();
    }
  });
  await check('Starting branch confirmation moves saved work through the real UI', async () => {
    issueId = '20261117-starting-branch-fixture';
    await importBrowserIssue(
      project,
      issueId,
      `---\nid: ${issueId}\ntitle: Correct the starting branch\nstate: backlog\n---\n\nMove the saved edits.\n`
    );
    const issue = service.flows.selected(issueId);
    const flow = service.flows.read(issue);
    const base = git(project, 'rev-parse', 'refs/heads/dev');
    const checkout = join(realpathSync(project), '.issues/issue-work', issueId);
    const branch = 'codex/browser-branch-move';
    git(project, 'worktree', 'add', '-b', branch, checkout, base);
    writeFileSync(join(checkout, 'saved-edit.txt'), 'Keep this local edit.\n');
    flow.workspace = { branch, base, checkout };
    flow.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: base };
    await service.flows.store.save(flow, flow.revision);
    await page.goto('/?issue=' + issueId);
    const selector = page.locator('#starting-branch');
    const dialog = page.getByRole('dialog', { name: 'Change starting branch' });
    await selector.selectOption('refs/remotes/origin/recent');
    await dialog.locator('button[value="cancel"]').click();
    assert.equal(await selector.inputValue(), 'refs/heads/dev');
    await selector.selectOption('refs/remotes/origin/recent');
    await dialog.locator('#move-starting-branch').click();
    await page.getByText('Moved the issue to the selected starting branch.', { exact: true }).waitFor();
    assert.equal((await view()).flow.workspace.base, recentBranchCommit);
    assert.equal(git(checkout, 'show', 'HEAD:saved-edit.txt'), 'Keep this local edit.');
    await screenshot('starting-branch-moved');
  });
  await check(flowBrowserScenarioNames['--home-closure-activity'], () =>
    projectHomeActivityBrowserCheck({ page, service, output })
  );
  await check(homeCheck, () => projectHomeBrowserChecks({ page, service, poll, screenshot }));
  await check('Pending local merges are visible and can be aborted', () =>
    mergeStateBrowserChecks({ page, project, service, screenshot })
  );
  await check(flowBrowserScenarioNames['--actions-menu'], () =>
    withHealthyBrowserFixture(page, () =>
      actionsMenuBrowserChecks({ page, project, service, poll, screenshot, output })
    )
  );
  await check(flowBrowserScenarioNames['--artifact-cleanup-actions'], () =>
    withHealthyBrowserFixture(page, () =>
      artifactCleanupActionsBrowserChecks({ page, project, service, poll, screenshot, output })
    )
  );
  await check('Merged issues preserve history and expose only closure controls', () =>
    mergedIssueBrowserChecks({ page, project, service, screenshot, output, root, poll })
  );
  await check(flowBrowserScenarioNames['--live-verification'], () =>
    liveVerificationBrowserChecks({ page, project, service, output, root, poll, screenshot, selectBlock, clickAction })
  );
  await check(mergeTargetUpdateCheck, () =>
    mergeTargetUpdateBrowserChecks({ page, project, service, output, root, poll, screenshot, selectBlock, clickAction })
  );
  await check(flowBrowserScenarioNames['--retro-report'], () =>
    retroReportBrowserChecks({ page, project, service, output, root, poll, candidate, runner })
  );
  await check(flowBrowserScenarioNames['--design-tutorial'], () =>
    designTutorialChecks({ page, service, project, output, root, poll, candidate, runner, command, screenshot })
  );
  await check(flowBrowserScenarioNames['--closure-review'], () =>
    closureReviewBrowserChecks({ page, service, project, output, root, poll, candidate, runner, command, screenshot })
  );
  await check(flowBrowserScenarioNames['--boss-batch-included-issues'], () => {
    ensureFixtureLifecycle();
    return bossBatchIssuesBrowserChecks({ page, service, project, output, candidate, screenshot, poll });
  });
  if (process.argv.includes('--animation-frames')) {
    await check(flowBrowserScenarioNames['--animation-frames'], () =>
      page.waitForFunction(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
        undefined,
        { timeout: 5_000 }
      )
    );
  }
  assert.ok(!ciPart || results.length, 'The Flow browser CI part did not execute any scenarios.');
  passed = true;
} catch (error) {
  failure = error.stack;
  console.error(error);
  if (page) await screenshot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  await tracing?.stop(passed ? {} : { path: join(output, 'trace.zip') }).catch((error) => {
    console.error('Unable to finish the browser trace: ' + error.message);
  });
  await coverage?.save();
  await browser?.close();
  await Promise.all(pendingResponses);
  server.closeAllConnections();
  if (server.listening) await new Promise((done) => server.close(done));
  service.close();
  saveTimings(true);
  if (traceFailures && !passed) writeFileSync(join(output, 'server.log.json'), JSON.stringify(serverLog, null, 2));
  writeFileSync(join(output, 'browser.log.json'), JSON.stringify(logs, null, 2));
  const files = readdirSync(output, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        (/\.(?:json|png)$/.test(entry.name) ||
          /^close-proof-[\w-]+\.log$/.test(entry.name) ||
          entry.name === 'trace.zip')
    )
    .filter(({ name }) => name !== 'results.json')
    .map(({ name }) => ({
      name,
      sha256: createHash('sha256')
        .update(readFileSync(join(output, name)))
        .digest('hex'),
    }));
  const path = join(output, 'results.json');
  const attachments = retainProofAttachments(
    project,
    output,
    output,
    'browser-attachments.json',
    {
      candidate,
      files,
      results,
    },
    { parent: path, output }
  );
  if (attachments) {
    const index = JSON.parse(readFileSync(attachments.path));
    for (const { path: name, sha256 } of index.attachments) files.push({ name, sha256 });
    files.push({ name: 'browser-attachments.json', sha256: attachments.sha256 });
  }
  writeFileSync(
    path,
    JSON.stringify(
      {
        candidate,
        command,
        runner,
        elapsedMs: Math.round(performance.now() - runStarted),
        output,
        project,
        files: [...new Map(files.map((file) => [file.name, file])).values()],
        ...(attachments && { attachmentIndex: { path: 'browser-attachments.json', sha256: attachments.sha256 } }),
        results,
        passed,
        failure,
        firstUnexpectedResponse: firstUnexpectedResponse(
          logs.responses,
          logs.unexpected.flatMap(({ errors }) => errors)
        ),
        limitations: [
          'Execution is injected and deterministic. This proves real browser, HTTP, service and persistence behavior without running models or external publication.',
        ],
      },
      null,
      2
    )
  );
  console.log('Flow browser evidence ' + output);
}
