import { preservationUI } from './preservation-ui.js';
import { chatMatch } from './chat-match.mjs';
import './issue-links.js';
import { renderDecisions } from './decision-ui.js';
import { createMarkdownEditor } from './markdown-editor-ui.js';
import { reorderedBlocks } from './flow-order.mjs';
import { focusMergeTimingEvent, mergeTimingReport, renderMergeTiming } from './merge-timing-ui.mjs';
import { mergeRepairMenu } from './merge-repair-history-ui.mjs';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const view = window.timeyView;
  const startup = window.factoryIssueStartup;
  const inboxFiltersKey = 'factory.inbox.filters';
  function readInboxFilters() {
    try {
      return JSON.parse(localStorage.getItem(inboxFiltersKey)) ?? {};
    } catch {
      return {};
    }
  }
  function readFileFolder(root, path) {
    const selector = `[data-file-root="${CSS.escape(root)}"][data-file-path="${CSS.escape(path)}"]`;
    const label = document.querySelector(selector)?.textContent;
    return { root, path, name: label || path.split('/').at(-1) || root.replace('system-', '') };
  }

  function readDestination() {
    const params = new URL(location.href).searchParams;
    const issue = window.issueLinks.id(params.get('issue'));
    const root = params.get('fileRoot');
    const path = params.get('filePath') || '';
    return {
      issue,
      block: issue && params.get('block'),
      folder: !issue && !root ? params.get('folder') : null,
      fileFolder: !issue && root ? readFileFolder(root, path) : null,
      projectTab: params.get('projectTab'),
    };
  }

  const initialDestination = readDestination();
  const savedInboxFilters = readInboxFilters();
  const progressTabs = { commentary: 'Codex commentary', 'full-output': 'Full output' };
  const savedProgressTab = view.read('block-progress-tab', 'commentary');
  const state = {
    index: { issues: [], folders: [], catalog: [] },
    view: null,
    issueId: initialDestination.issue,
    folder: initialDestination.folder,
    fileFolder: initialDestination.fileFolder,
    requestedBlock: initialDestination.block,
    issueUnavailable: false,
    blockId: null,
    deleteBlockId: null,
    graphScrollIntent: null,
    graphScrollAnchor: null,
    sidebarWidth: null,
    inspectorWidth: null,
    tab: 'details',
    progressTab: Object.hasOwn(progressTabs, savedProgressTab) ? savedProgressTab : 'commentary',
    showBlockErrorOutput: false,
    badgeFilter: Object.hasOwn(window.issueGroupUI.badgeLabels, savedInboxFilters.badge) ? savedInboxFilters.badge : '',
    attentionFirst: savedInboxFilters.attentionFirst === true,
    annotationSaving: false,
    annotationSubmissions: new Map(),
    draggedIssueId: null,
    collapsedFolders: new Set(view.read('flow-collapsed-folders', [])),
    expandedGitHubFolders: new Set(view.read('flow-expanded-github-folders', [])),

    collapsedCollections: new Set(view.read('flow-collapsed-collections', ['closed-issues', 'archived-issues'])),
    archivedIssues: null,
    collapsedSearchFolders: new Set(),
    collapsedSearchCollections: new Set(),
    drafts: new Map(Object.entries(view.read('flow-drafts', {}))),
    repoFiles: new Map(),
    loading: false,
    sidebarReading: false,
    sidebarRefreshQueued: false,
    sidebarReadAt: 0,
    sidebarRevision: 0,
    pending: false,
    updatingBranch: null,
    newActionsPaused: false,
    sequence: 0,
    controller: null,
    error: '',
    connectionError: '',
    captureId: null,
    captureNote: null,
    toastTimer: null,
    storeSelection: null,
    storageMove: null,
  };
  const markdownEditor = createMarkdownEditor({ request: json, post, onError: showError });
  window.addEventListener('factory-open-markdown', ({ detail }) => void markdownEditor.open(detail));
  window.addEventListener('factory-workspace-changed', () => markdownEditor.close());
  const issueStoreUI = window.createIssueStoreUI({ request: json, post, changed: () => load(true) });
  const issueOwnershipUI = window.createIssueOwnershipUI({
    request: json,
    post,
    changed: () => load(true),
    openSettings: () => setIssueTab('settings'),
  });
  const excludedWorkChildren = new Map();
  const kinds = {
    request: { icon: '💬', color: '#aaa49b', description: 'The goal and the evidence that will show it is done.' },
    sharpen: { icon: '◇', color: '#c6b66b', description: 'Refine the request and agree on what to do.' },
    grill: { icon: '◇', color: '#c6b66b', description: 'Resolve questions before the next step.' },
    understand: { icon: '⌕', color: '#a39bc3', description: 'Read the code and understand its behavior.' },
    repro: { icon: '↺', color: '#c69a62', description: 'Reproduce the problem and retain the result.' },
    design: { icon: '◇', color: '#aaa0ca', description: 'Explore and choose an implementation.' },
    work: { icon: '⌘', color: '#76b78d', description: 'Make the change with your chosen skill.' },
    tdd: { icon: '⊡', color: '#76b78d', description: 'Drive implementation with a failing test.' },
    edit: { icon: '✎', color: '#76b78d', description: 'Choose the edits to apply.' },
    prototype: { icon: '▱', color: '#76b78d', description: 'Build a prototype and gather feedback.' },
    sol: { icon: '↻', color: '#76b78d', description: 'Run a bounded Sol review loop.' },
    benchmark: { icon: '▥', color: '#c69a62', description: 'Measure the behavior and retain the proof.' },
    verify: { icon: '✓', color: '#c69a62', description: 'Check the result against your verification intent.' },
    publish: { icon: '↥', color: '#7c9acb', description: 'Push the verified branch and publish its pull request.' },
    merge: { icon: '⑂', color: '#7c9acb', description: 'Merge the issue into its target branch.' },
    'update-branch': { icon: '⑂', color: '#7c9acb', description: 'Bring starting branch changes into the issue.' },
    retro: { icon: '↶', color: '#aaa0ca', description: 'Record lessons and suggested follow-up work.' },
    close: { icon: '⊙', color: '#999999', description: 'Record the decision to close this issue.' },
    'delete-worktree': {
      icon: '⌫',
      color: '#999999',
      description: 'Remove the issue checkout after reviewing its records.',
    },
  };
  const runningStatuses = new Set(['running', 'starting', 'stopping', 'in-progress']);
  function emptyFolderSelection() {
    return {
      issueIds: new Set(),
      selection: null,
      scan: null,
      group: null,
      view: 'open',
      query: '',
      matches: null,
      bulk: null,
      bulkResults: null,
    };
  }
  let folderSelection = emptyFolderSelection();
  let folderDeletionReview;
  let inspectedFile = null;
  let inspectorRender;
  let folderConfig = null;
  let strategyFolder = null;
  let githubSnapshots = {};
  let githubFolderBasis;
  let refreshingGitHub = false;
  const githubIssues = window.createGitHubIssuesUI({
    $,
    post,
    escape,
    workflowActivity(folder, number) {
      const url = window.issueGroupUI.githubIssueUrl(githubRepository(folder), number).toLowerCase();
      return window.issueActivityNode(url).outerHTML;
    },
    localFolders: () => state.index.folders.filter((folder) => !githubRepository(folder)),
    reload: async () => {
      await load(true);
      await readGitHubSnapshots();
    },
    notify: toast,
    renderButtons: renderFolderButtons,
    selectionChanged() {
      folderSelection = { ...emptyFolderSelection(), view: $('folder-issue-view').value };
      renderFolderBulk();
      $('folder-group-form').hidden = true;
    },
    showWorkflow: (issue) =>
      navigateWorkspace({ issue, chat: issueTabFromLocation(issue) === 'chat' ? 'issue' : null }, { replace: true }),
    updated: (folder, snapshot) => installGitHubSnapshots({ ...githubSnapshots, [folder]: snapshot }),
  });

  function installGitHubSnapshots(snapshots) {
    githubSnapshots = snapshots;
    githubIssues.updateSnapshots(snapshots);
    window.dispatchEvent(new CustomEvent('factory-github-issues', { detail: snapshots }));
    renderSidebar();
  }

  async function readGitHubSnapshots() {
    const previous = githubSnapshots;
    try {
      const { folders } = await post('github-issues', { action: 'view-all' });
      if (previous === githubSnapshots) installGitHubSnapshots(folders);
    } catch (error) {
      toast(error.message);
    }
  }

  async function refreshGitHubSnapshots() {
    if (refreshingGitHub) return;
    refreshingGitHub = true;
    renderSidebar();
    try {
      const { folders, errors } = await post('github-issues', { action: 'refresh-all' });
      installGitHubSnapshots(folders);
      if (errors.length) toast(errors.join('\n'));
    } catch (error) {
      toast(error.message);
    } finally {
      refreshingGitHub = false;
      renderSidebar();
    }
  }

  function observeGitHubFolders() {
    const repositories = state.index.githubIssueFolders ?? {};
    const basis = JSON.stringify(repositories);
    if (basis === githubFolderBasis) return;
    githubFolderBasis = basis;
    if (Object.keys(repositories).length) void readGitHubSnapshots();
  }

  function githubRepository(folder) {
    if (!folder) return;
    const repositories = state.index.githubIssueFolders || {};
    if (Object.hasOwn(repositories, folder)) return repositories[folder];
    if (folderConfig?.folder?.name === folder) return folderConfig.folder.githubRepository;
  }

  const folderSettingsUI = window.createFolderSettingsUI({
    container: $('folder-settings-panel'),
    omitFields: ['selection_strategy'],
    request: json,
    notify: toast,
    changed: (data) => {
      folderConfig = data;
      strategyFolder = null;
      if (state.fileFolder && data.folder?.name && data.kind !== 'plain') state.folder = data.folder.name;
      renderFolderWorkspace();
      void loadFolderStrategies();
      void load(true);
    },
  });
  const composerDock = window.createChatComposerDock({
    request: json,
    post,
    openConversation: openComposerConversation,
  });
  const projectSettingsUI = window.createProjectSettingsUI({
    markdownEditor,
    visibilityChanged: composerDock.moveTo,
    request: json,
    changed: issueStoreUI.createProfileReload(state, load),
  });

  const appButton = $('project-app');
  const appStatus = $('project-app-status');
  const stopApp = $('project-app-stop');
  function showAppState(result) {
    stopApp.hidden = !result.managed;
  }
  function readAppState() {
    return json('/api/project-app')
      .then(showAppState)
      .catch(() => {});
  }
  window.addEventListener('factory-app-started', readAppState);
  void (startup ? startup.ready.then(readAppState) : readAppState());
  appButton.addEventListener('click', async () => {
    if (appButton.disabled) return;
    const tab = window.open('about:blank', '_blank');
    if (!tab) {
      appStatus.textContent = 'Allow pop-ups to open the app.';
      return;
    }
    tab.opener = null;
    appButton.disabled = true;
    appStatus.textContent = 'Starting app…';
    try {
      const result = await post('project-app', { action: 'start' });
      appStatus.textContent = '';
      appStatus.title = '';
      appButton.textContent = 'App';
      showAppState(result);
      if (result.missing) {
        tab.close();
        projectSettingsUI.open('app');
      } else if (!tab.closed) {
        tab.location.replace(result.url);
      }
    } catch (failure) {
      tab.close();
      appStatus.textContent = failure.message.split('\n')[0];
      appStatus.title = failure.message;
      appButton.textContent = 'Retry App';
    } finally {
      appButton.disabled = false;
    }
  });
  stopApp.addEventListener('click', async () => {
    try {
      showAppState(await post('project-app', { action: 'stop' }));
      appButton.textContent = 'App';
      appStatus.textContent = 'App stopped.';
    } catch (failure) {
      appStatus.textContent = failure.message;
    }
  });

  function folderLocation() {
    return state.fileFolder ? { root: state.fileFolder.root, path: state.fileFolder.path } : { folder: state.folder };
  }

  function escape(value) {
    return String(value ?? '').replace(
      /[&<>"']/g,
      (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]
    );
  }

  function words(value) {
    return String(value ?? '')
      .replaceAll('-', ' ')
      .replaceAll('_', ' ');
  }

  function blockStyle(kind) {
    const fallback = kinds[kind] || { icon: '□', color: '#999999', description: 'An explicit step in this issue.' };
    const colors = { neutral: '#aaa49b', yellow: '#c6b66b', orange: '#c69a62', green: '#76b78d', blue: '#7c9acb' };
    const entry = state.index.catalog.find((item) => item.id === kind);
    return entry
      ? {
          icon: kinds[entry.kind]?.icon || fallback.icon,
          color: colors[entry.color] || fallback.color,
          description: entry.description,
        }
      : fallback;
  }

  function latest(block) {
    const attempt = block?.attempts?.at(-1);
    return attempt?.supersededByPR ? null : attempt || null;
  }

  function observedDeliveryReceipt(block, snapshot = state.view) {
    if (!['publish', 'merge'].includes(block?.kind)) return;
    const { issue, flow } = snapshot;
    if (issue.ownership || issue.localOwner) return;
    return flow.merged;
  }

  function recoveredDelivery(block, snapshot) {
    if (latest(block)?.status === 'completed') return;
    return observedDeliveryReceipt(block, snapshot);
  }

  function displayedAttempt(block) {
    return recoveredDelivery(block) ? null : latest(block);
  }

  function status(block, snapshot) {
    if (recoveredDelivery(block, snapshot)) return 'completed';
    const attempt = latest(block);
    if (attempt?.invalidatedAt && !runningStatuses.has(attempt.status) && attempt.status !== 'uncertain')
      return 'invalidated';
    return attempt?.status || blockDefaultStatus(block);
  }

  function blockDefaultStatus(block) {
    if (block?.historicallyCompleted) return 'completed';
    return block?.suggested ? 'suggested' : 'ready';
  }

  const closureBlockKinds = new Set(['close', 'retro', 'cleanup']);

  function routeComplete(blocks, snapshot) {
    if (!blocks.length) return false;
    const closureStart = blocks.findIndex((block) => closureBlockKinds.has(block.kind));
    const routeBlocks = closureStart < 0 ? blocks : blocks.slice(0, closureStart);
    return routeBlocks.every(
      (block) =>
        status(block, snapshot) === 'completed' ||
        (block.kind === 'request' && Boolean(block.data?.fields) && !latest(block))
    );
  }

  function playbackAction(snapshot = state.view) {
    const { issue, autoplay, runRequest, grouping, closurePreview, flow, databaseWait } = snapshot ?? {};
    const blocks = flow?.blocks || [];
    const location = issue?.location;
    const closed = [location, issue?.status].includes('closed');
    const playing = ['playing', 'waiting'].includes(autoplay?.mode);
    if (databaseWait) return 'pause';
    if (issue?.disconnected) return 'hidden';
    if (playing || runRequest?.state === 'queued') return 'pause';
    if ([!issue, location === 'archive', issue?.batchDeliveryPending, grouping?.master].some(Boolean)) return 'hidden';
    const canPlay = !closed && !issue.readOnly;
    if (canPlay && needsBlockPause(snapshot)) return 'pause';
    if (!closed && issue.github && closurePreview?.resolved) return 'close';
    if (routeComplete(blocks, snapshot)) return closed || flow.routeType === 'investigation' ? 'archive' : 'close';
    if (!canPlay) return 'hidden';
    return blocks.some((block) => routeWasStarted(block, flow.reopen)) ? 'resume' : 'start';
  }

  function needsBlockPause(snapshot) {
    if (snapshot.autoplay?.userPaused) return false;
    return snapshot.flow?.blocks.some((block) => runningStatuses.has(status(block, snapshot)));
  }

  function routeWasStarted(block, reopen) {
    return reopen ? block.attempts.some(({ reopenId }) => reopenId === reopen.id) : Boolean(block.attempts?.length);
  }

  function isRunning(block) {
    return runningStatuses.has(status(block));
  }

  function blockWorking(block) {
    const attempt = latest(block);
    const awaitingAgent = state.view?.agentApprovals?.some((request) => request.blockId === block.id);
    return (
      isRunning(block) && !attempt?.inputRequestedAt && !attempt?.input && !blockHumanInput(block) && !awaitingAgent
    );
  }

  function issueWorking() {
    const blocks = state.view?.flow?.blocks || [];
    const repairing = ['running', 'stopping'].includes(state.view?.branchRepair?.status);
    const updating = Boolean(state.issueId) && state.updatingBranch === state.issueId;
    return blocks.some(blockWorking) || repairing || updating;
  }

  function blockerRetryProgress() {
    const block = state.view?.flow?.blocks.find(blockWorking);
    const blocker = block && latest(block)?.retryingBlocker;
    return blocker && { label: 'Retrying blocker', text: blocker.name };
  }

  function statusText(value, attempt) {
    if (value === 'blocked' && attempt?.result?.humanInput) return 'Needs your input';
    return value === 'blocked' && attempt?.result?.completed?.length ? 'Needs retry' : words(value);
  }

  function blockHumanInput(block) {
    return block && state.view?.humanInput?.blockId === block.id ? state.view.humanInput : null;
  }

  function statusIcon(value, glyph) {
    const normalized = String(value || 'new').replaceAll('_', '-');
    const icons = {
      running: '◌',
      'in-progress': '◌',
      invalidated: '○',
      ready: '○',
      completed: '✓',
      succeeded: '✓',
      success: '✓',
      failed: '!',
      blocked: '⊘',
      merged: '⑂',
      'need-input': '?',
      uncertain: '?',
      'ready-to-merge': '⑂',
      closed: '●',
      archived: '▣',
      waiting: '◇',
      'needs-input': '◇',
      'need-input': '◇',
      'ready-to-merge': '⑂',
      stopped: 'Ⅱ',
      paused: 'Ⅱ',
    };
    return `<span class="status-icon ${escape(normalized)}" title="${escape(words(normalized))}" aria-label="${escape(words(normalized))}">${glyph ?? icons[normalized] ?? '○'}</span>`;
  }

  const executionStatuses = {
    disconnected: { label: 'Interrupted · review ownership', icon: 'hourglass' },
    implemented: { label: 'Implemented', icon: 'check' },
    delivered: { label: 'Delivered', icon: 'ribbon' },
    'waiting-database': { label: 'Waiting for database', icon: 'hourglass' },
    'waiting-dependency': { label: 'Queued', icon: 'hourglass' },
    'waiting-run': { label: 'Waiting for Run slot', icon: 'hourglass' },
    'waiting-merge': { label: 'Waiting for Merge slot', icon: 'hourglass' },
    'implemented-waiting-merge': { label: 'Waiting for Merge slot', icon: 'hourglass' },
    working: { label: 'Working', icon: 'hourglass' },
    merging: { label: 'Delivery in progress', icon: 'hourglass' },
  };
  const executionIcons = {
    check: '<path d="m3.5 8 3 3 6-6"/>',
    ribbon: '<circle cx="8" cy="6" r="4.25"/><path d="m6 6 1.4 1.4L10 4.8M5.2 9.2 4.2 14l3.8-1.6 3.8 1.6-1-4.8"/>',
    hourglass: '<path d="M4 2h8M4 14h8M5 2v2.2L8 8l3 3.8V14M11 2v2.2L8 8l-3 3.8V14"/>',
  };

  function activityDetails(activity) {
    const { detail, resources, pr, pendingChecks, position, freshness } = activity;
    return [
      detail,
      pr && 'PR #' + (pr.number ?? pr),
      pendingChecks?.join(', '),
      position && 'Position ' + position,
      resources?.join(', '),
      freshness === 'unconfirmed' && activity.code !== freshness && 'Unconfirmed',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  function activityTime({ startedAt }) {
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start)) return '';
    return ` <span data-activity-elapsed data-timer-start="${start}">${elapsedLabel(Date.now() - start)}</span>`;
  }

  function activityLink({ blocker, blockers, trackingIssueId, label }) {
    if (blockers) {
      const links = blockers.map((item) => activityLink({ blocker: item, label: '#' + item.number }));
      return 'Waiting for ' + new Intl.ListFormat('en').format(links);
    }
    const id = blocker?.id || trackingIssueId;
    if (!id) return escape(label);
    const attribute = blocker ? 'data-activity-blocker' : 'data-activity-tracker';
    return `<a ${attribute} href="/?issue=${encodeURIComponent(id)}">${escape(label)}</a>`;
  }

  function activityMarkup(activity) {
    if (!activity) return '';
    const details = activityDetails(activity);
    const more = details ? `<span class="muted"> · ${escape(details)}</span>` : '';
    return `<span data-activity="${escape(activity.code)}">${activityLink(activity)}${activityTime(activity)}${more}</span>`;
  }

  function executionStatusMarkup(issue, descriptionId) {
    const activity = issue?.activity;
    const status = issue?.executionStatus;
    const indicator = executionStatuses[status];
    if (!activity && !indicator) return '';

    const code = activity?.code || status;
    const label = activity ? [activity.label, activityDetails(activity)].filter(Boolean).join(' · ') : indicator.label;
    const description = descriptionId
      ? `<span id="${escape(descriptionId)}" role="tooltip" data-activity="${escape(code)}">${escape(label)}${activity ? activityTime(activity) : ''}</span>`
      : activityMarkup(activity) || escape(indicator.label);
    if (activity?.trackingIssueId) {
      const child = sequentialChildBlock(issue, progressMaster(issue));
      if (child) return activeSpinner(child, activity.label) + description;
    }
    if (!indicator) return activityIcon(issue, activity) + description;
    return `<span class="status-icon ${escape(code)}" data-execution-status="${escape(status || code)}" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${executionIcons[indicator.icon]}</svg></span>${description}`;
  }

  function activityIcon(issue, activity) {
    const code = activity.code === 'input' ? 'needs-input' : activity.code;
    const glyph = { failed: '×', blocked: '⊘', paused: 'Ⅱ', 'needs-input': '◇', closed: '●', stopped: 'Ⅱ' };
    if (Object.hasOwn(glyph, code)) return statusIcon(code, glyph[code]);
    const style = issue.activeBlock || code === 'running' ? ' active-spinner' : '';
    return `<span class="status-icon${style}" style="--spinner-color:var(--yellow)" data-execution-status="${escape(code)}" aria-hidden="true">${style ? '' : '○'}</span>`;
  }

  const activityIssues = new Map();
  const activitySignatures = new WeakMap();
  function updateActivityNode(node) {
    const issue = activityIssues.get(node.dataset.activityIssue);
    const signature = JSON.stringify(issue?.activity);
    if (activitySignatures.has(node) && activitySignatures.get(node) === signature) return;
    const activity = issue?.activity;
    const duplicate = activity?.detail && activity.detail === node.dataset.waitDetail;
    const markup = activityMarkup(duplicate ? { ...activity, detail: undefined } : activity);
    node.innerHTML = markup ? ' · ' + markup : '';
    activitySignatures.set(node, signature);
  }

  window.issueActivityNode = (issueId, waitDetail) => {
    const node = document.createElement('span');
    node.dataset.activityIssue = issueId;
    if (waitDetail) node.dataset.waitDetail = waitDetail;
    updateActivityNode(node);
    return node;
  };

  function date(value) {
    if (!value) return '';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime())
      ? String(value)
      : parsed.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function activeBlock() {
    if (state.view?.masterRun?.child) return null;
    return state.view?.flow?.blocks?.find((block) => block.id === state.blockId) || null;
  }

  function draftKey() {
    return `${state.issueId}/${state.blockId ?? state.requestedBlock}`;
  }

  function draft() {
    return state.drafts.get(draftKey()) || {};
  }

  function persistDrafts() {
    view.write('flow-drafts', Object.fromEntries(state.drafts));
  }

  function setDraft(name, value) {
    state.drafts.set(draftKey(), { ...draft(), [name]: value });
    persistDrafts();
    const note = $('draft-note');
    if (note) {
      note.textContent = 'Unsaved changes';
      note.className = 'draft-note';
    }
  }

  function showError(message) {
    state.error = String(message || 'The operation could not finish.');
    renderErrors();
  }

  function unavailableMessage() {
    const reference = window.issueLinks.reference(state.issueId);
    return /^\d+$/.test(reference)
      ? 'Issue #' + reference + ' not found'
      : 'This issue is unavailable. Use Back or choose a saved issue.';
  }

  function renderErrors() {
    const waiting = serverControlUI.isWaitingForServer();
    const storage = state.index?.storeStatus || state.view?.storeStatus;
    const message = waiting
      ? 'Waiting for server…'
      : state.error ||
        (state.issueUnavailable ? unavailableMessage() : '') ||
        (missingFolder() ? 'This folder is unavailable. Use Back or choose a saved folder.' : '') ||
        state.connectionError ||
        (storeUnavailable() && storage?.phase !== 'refreshing'
          ? [
              'Shared storage is unavailable. Browse cached history and keep local drafts; shared changes and new runs are paused.',
              storage.postgresExplanation,
            ]
              .filter(Boolean)
              .join(' ')
          : '');
    if (document.documentElement.dataset.projectIssueRequestEmbed === 'true') {
      $('request-embed-error').hidden = !message;
      view.text($('request-embed-error-message'), message);
      return;
    }
    $('error-banner').hidden = !message;
    view.text($('error-message'), message);
    $('dismiss-error').hidden = waiting || storeUnavailable() || state.issueUnavailable || missingFolder();
  }

  function storeUnavailable() {
    return Boolean((state.index?.storeStatus || state.view?.storeStatus)?.unavailable);
  }

  function localStoreControl(action) {
    if (state.view?.databaseWait && action === 'pause') return true;
    return state.view?.issue?.localOwner && ['stop', 'pause'].includes(action);
  }

  function applyStoreAvailability() {
    if (!storeUnavailable()) return;
    document
      .querySelectorAll(
        '[data-action], [data-add-kind], #capture-submit, #export-flow-submit, #folder-form button[type="submit"], #rename-issue, #move-starting-branch, #starting-branch, #target-update-menu, #merge-state-menu, #issue-input-continue, #run-block, #inspector-body button[type="submit"]'
      )
      .forEach((button) => {
        if (!localStoreControl(button.dataset.action)) button.disabled = true;
      });
    document
      .querySelectorAll(
        '#issue-flow-picker, #issue-settings-form, #issue-store-form, #rename-issue-form, #issue-master, #issue-sub-issues, #issue-attach-form, #issue-grouping, [data-skill-picker]'
      )
      .forEach((element) => {
        element.inert = true;
      });
    document.querySelectorAll('#inspector-body input, #inspector-body select').forEach((field) => {
      field.disabled = true;
    });
    $('issue-playback').disabled ||= !localStoreControl(playbackAction());
    $('worktree-menu').querySelector('option[value="update"]').disabled = true;
    updateIssueDecisionControls(true);
  }

  function toast(message) {
    clearTimeout(state.toastTimer);
    $('toast').textContent = message;
    $('toast').hidden = false;
    state.toastTimer = setTimeout(() => {
      $('toast').hidden = true;
    }, 3500);
  }

  async function json(url, options = {}) {
    const response = await fetch(url, { cache: 'no-store', ...options });
    let result;
    try {
      result = await response.json();
    } catch {
      options.signal?.throwIfAborted();
      throw new Error(`Factory could not read the server response (${response.status}).`);
    }
    if (!response.ok) {
      throw Object.assign(new Error(result.error || result.message || `The request failed (${response.status}).`), {
        status: response.status,
      });
    }
    if (result && url.startsWith('/api/flow')) window.issueLinks.observe(result);
    return result;
  }

  async function waitForFlowResponse(request, timeout, signal) {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Factory response timed out.', 'TimeoutError')),
      timeout
    );
    try {
      return await request(signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  function post(path, value, signal) {
    return json('/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-factory-action': 'manual' },
      body: JSON.stringify(value),
      signal,
    });
  }

  function postFlowAction(input) {
    // Proposal deletion may scan retained evidence across stores before it can confirm.
    if (['delete-pending-issue', 'discard-work'].includes(input.action)) return post('flow-action', input);
    return waitForFlowResponse((signal) => post('flow-action', input, signal), 30_000);
  }

  window.createInvestigationFollowupsUI({
    request: post,
    folders: () => state.index.issueFolders || [],
    changed: () => load(true),
  });

  let selectedInvestigation = initialDestination.projectTab === 'investigate' ? initialDestination.issue : null;
  const projectHome = window.createProjectHomeUI({
    composerDock,
    request: json,
    post,
    navigateHome: (projectTab, conversation) =>
      navigateWorkspace({
        projectTab,
        conversation,
        issue: projectTab === 'investigate' ? selectedInvestigation : null,
      }),
    navigateIssue: selectIssue,
    navigateInvestigation: (issue) => navigateWorkspace({ projectTab: 'investigate', issue }),
    nightIndex: () => ({
      ...state.index,
      newActionsPaused: state.newActionsPaused,
      statusIcon,
      issueLink,
      activityMarkup,
    }),
    changed: () => load(true),
  });
  const issueTabs = [...$('issue-tabs').querySelectorAll('[data-issue-tab]')];
  let issueTab = issueTabFromLocation(initialDestination.issue);
  let issueExpanded = false;
  let discussIssue = null;
  let issueDiscuss = null;

  function issueTabFromLocation(issue) {
    return issue && new URL(location.href).searchParams.get('chat') === 'issue' ? 'chat' : 'flow';
  }

  function fixerConversationFromUrl(url = new URL(location.href)) {
    const conversation = url.searchParams.get('conversation');
    return url.searchParams.get('chat') === 'issue' && conversation?.startsWith('fixer-') ? conversation : null;
  }

  function destroyIssueDiscuss() {
    issueDiscuss?.setVisible(false);
    issueDiscuss?.destroy();
    issueDiscuss = null;
    // Keep callbacks for an outgoing conversation attached to its own DOM.
    const host = $('issue-discuss');
    const fresh = host.cloneNode(false);
    host.replaceWith(fresh);
  }

  function renderIssueChatLinks(id, fixer, session) {
    const nav = $('issue-related-chats');
    const links = fixer
      ? [{ title: 'Issue chat' }]
      : (session?.fixerChats || []).map(({ id, title }) => ({ conversation: id, title }));
    nav.hidden = !links.length;
    window.timeyView.render(
      nav,
      links
        .map(({ conversation, title }) => {
          const query = new URLSearchParams({ issue: id, chat: 'issue' });
          if (conversation) query.set('conversation', conversation);
          return `<a class="small-button" href="/?${escape(query.toString())}">${escape(title)}</a>`;
        })
        .join(''),
      'issue-related-chats:' + id
    );
    $('issue-chat-lock').hidden = fixer || !session?.flowLocked;
  }

  async function showLocalFixerLinks(id, key) {
    const chats = await json('/api/chat-index').catch(() => []);
    if (discussIssue !== key) return;
    const fixerChats = chats.filter((chat) => chat.kind === 'fixer' && chat.owner === id);
    renderIssueChatLinks(id, null, { fixerChats });
  }

  async function mountIssueDiscuss(id, key, fixer) {
    const error = $('issue-discuss-error');
    error.hidden = true;
    try {
      const conversation = fixer ?? (await post('issue-discuss-action', { issueId: id, action: 'create' })).selected.id;
      if (discussIssue !== key || issueDiscuss) return;
      issueDiscuss = window.createProjectDiscussUI({
        ...window.workspaceDiscussion({ kind: 'issue', ownerId: id }, json, post),
        rootId: 'issue-discuss',
        idPrefix: 'issue-',
        dock: fixer ? undefined : composerDock,
        workspaceChat: fixer ? undefined : { kind: 'issue', ownerId: id, context: state.view.issue.title },
        initialConversation: conversation,
        onSession: (session) => {
          if (discussIssue === key) renderIssueChatLinks(id, fixer, session);
        },
        ...(fixer && {
          exactConversation: fixer,
          readOnly: true,
          conversationChanged: ({ title }) => {
            const heading = $('issue-fixer-title');
            heading.hidden = false;
            heading.textContent = title;
          },
        }),
      });
      await issueDiscuss.setVisible(true);
      if (discussIssue === key) revealIssueChat();
    } catch (failure) {
      if (discussIssue !== key) return;
      error.hidden = false;
      error.textContent = failure.message;
      if (!fixer) await showLocalFixerLinks(id, key);
    }
  }

  let folderDiscussOpen = false;
  let folderDiscuss;
  let mountedFolder;

  function configuredFolder() {
    return state.index.folderSettings?.find(({ name }) => name === state.folder);
  }

  function setFolderDiscuss(open) {
    folderDiscussOpen = open;
    renderFolderDiscuss();
  }

  async function mountFolderDiscuss(owner, token) {
    const workspaceChat = { kind: 'folder', ownerId: owner.id };
    const options = window.workspaceDiscussion(workspaceChat, json, post);
    try {
      const result = await options.post('', { action: 'create' });
      if (mountedFolder !== token) return;
      folderDiscuss = window.createProjectDiscussUI({
        ...options,
        rootId: 'folder-discuss',
        idPrefix: 'folder-',
        workspaceChat,
        dock: composerDock,
        initialConversation: result.selected.id,
      });
      await folderDiscuss.setVisible(true);
    } catch (failure) {
      if (mountedFolder !== token) return;
      const error = $('folder-discuss-error');
      error.textContent = failure.message;
      error.hidden = false;
    }
  }

  function renderFolderDiscuss() {
    const owner = configuredFolder();
    const open = Boolean(folderDiscussOpen && owner);
    const toggle = $('folder-discuss-toggle');
    toggle.hidden = !owner;
    toggle.setAttribute('aria-pressed', String(open));
    toggle.title = open ? 'Show folder' : 'Open folder chat';
    toggle.setAttribute('aria-label', toggle.title);
    $('folder-discuss-panel').hidden = !open;
    $('folder-workspace').toggleAttribute('data-folder-discuss-open', open);
    if (mountedFolder?.id === (open ? owner.id : undefined)) return;
    void folderDiscuss?.setVisible(false);
    folderDiscuss?.destroy();
    folderDiscuss = null;
    const host = $('folder-discuss');
    host.replaceWith(host.cloneNode(false));
    $('folder-discuss-error').hidden = true;
    mountedFolder = open ? { id: owner.id } : null;
    if (open) void mountFolderDiscuss(owner, mountedFolder);
  }

  $('folder-discuss-toggle').addEventListener('click', () => setFolderDiscuss(!folderDiscussOpen));

  function openComposerConversation(entry) {
    projectSettingsUI.returnToWorkspace(() => selectComposerConversation(entry));
  }

  function selectComposerConversation({ kind, ownerId, conversationId, messageId }) {
    if (kind === 'project') {
      navigateWorkspace({ projectTab: 'discuss', conversation: conversationId });
      return projectHome.openDiscussion(conversationId, messageId);
    }
    if (kind === 'issue') {
      if (state.issueId !== ownerId) selectIssue(ownerId);
      return setIssueTab('chat');
    }
    if (kind === 'folder') {
      const owner = state.index.folderSettings?.find(({ id }) => id === ownerId);
      if (!owner) return toast('This folder is unavailable.');
      if (state.folder !== owner.name) selectFolder(owner.name);
      return setFolderDiscuss(true);
    }
    navigateWorkspace({ projectTab: 'night' });
    return projectHome.openNightDiscussion(ownerId, conversationId);
  }

  function renderIssueAreaSize() {
    const expanded = Boolean(state.view?.issue && issueExpanded);
    $('app').toggleAttribute('data-issue-expanded', expanded);
    const button = $('issue-expand');
    button.setAttribute('aria-pressed', String(expanded));
    button.setAttribute('aria-label', expanded ? 'Collapse issue area' : 'Expand issue area');
    button.textContent = expanded ? '⤡' : '⤢';
  }

  function renderIssueTabs(issue) {
    $('issue-tab-bar').hidden = !issue;
    $('issue-tab-flow').textContent = state.view?.masterRun?.child ? 'Request' : 'Flow';
    $('issue-tab-settings').hidden = !state.view?.issueSettings;
    $('issue-tab-investigation-settings').hidden = !showsInvestigationSettings();
    if (issueTabs.find((button) => button.dataset.issueTab === issueTab)?.hidden) issueTab = 'flow';
    for (const button of issueTabs) {
      const selected = button.dataset.issueTab === issueTab;
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    if (issue) $('graph-region').hidden = issueTab !== 'flow';
    $('issue-errors-panel').hidden = !issue || issueTab !== 'errors';
    $('issue-discuss-panel').hidden = !issue || issueTab !== 'chat';
    $('issue-annotations').hidden = !issue || issueTab !== 'annotations';
    $('issue-settings').hidden = !issue || issueTab !== 'settings';
    $('issue-investigation-settings').hidden = !issue || issueTab !== 'investigation-settings';
    renderIssueAreaSize();
    renderIssueDiscuss(issueTab === 'chat' ? issue?.id : null);
  }

  function showsInvestigationSettings() {
    return (
      state.view?.flow?.routeType === 'investigation' &&
      !state.view.masterRun?.child &&
      document.documentElement.dataset.projectIssueRequestEmbed !== 'true'
    );
  }

  function renderIssueDiscuss(id) {
    const fixer = fixerConversationFromUrl();
    const key = id ? JSON.stringify([id, fixer]) : null;
    $('issue-discuss-panel').hidden = !id;
    $('reopen-feedback').hidden = !state.view?.flow?.reopen || state.view?.issue?.status === 'closed' || Boolean(fixer);
    renderDecisions($('issue-decisions'), id && !fixer ? state.view : null, action, escape);
    if (key === discussIssue) return;
    destroyIssueDiscuss();
    $('issue-fixer-title').hidden = true;
    $('issue-related-chats').hidden = true;
    $('issue-chat-lock').hidden = true;
    $('reopen-feedback').open = false;
    $('reopen-feedback-form').reset();
    discussIssue = key;
    if (id) void mountIssueDiscuss(id, key, fixer);
  }

  function revealIssueChat() {
    const panel = $('issue-discuss-panel');
    if (panel.hidden) return;
    const main = panel.closest('.flow-main');
    const visible = main.getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    const distance = Math.min(bounds.top - visible.top, bounds.bottom - visible.bottom);
    if (distance > 0) main.scrollTop += distance;
  }

  function setIssueTab(tab) {
    const url = new URL(location.href);
    if (tab === 'chat') {
      url.searchParams.set('chat', 'issue');
    } else if (url.searchParams.get('chat') === 'issue') {
      if (fixerConversationFromUrl(url)) url.searchParams.delete('conversation');
      url.searchParams.delete('chat');
    }
    history.replaceState({ ...history.state, issueTab: tab, issuePane: 'issue' }, '', url);
    issueTab = tab;
    render();
    if (tab === 'chat') revealIssueChat();
  }

  for (const button of issueTabs) button.addEventListener('click', () => setIssueTab(button.dataset.issueTab));
  $('issue-tabs').addEventListener('keydown', (event) => {
    const available = issueTabs.filter((button) => !button.hidden);
    const index = available.indexOf(event.target);
    const next = {
      ArrowLeft: (index + available.length - 1) % available.length,
      ArrowRight: (index + 1) % available.length,
      Home: 0,
      End: available.length - 1,
    }[event.key];
    if (index < 0 || !Number.isInteger(next)) return;
    event.preventDefault();
    const button = available[next];
    setIssueTab(button.dataset.issueTab);
    button.focus();
  });
  $('issue-expand').addEventListener('click', () => {
    issueExpanded = !issueExpanded;
    renderIssueAreaSize();
  });

  const folderChatToggle = $('folder-chat-toggle');
  const folderChatDivider = $('folder-chat-divider');
  let folderChat = null;

  function closeFolderChat() {
    folderChat.ui?.setVisible(false);
    folderChat.ui?.destroy();
    const host = $('folder-chat');
    host.replaceWith(host.cloneNode(false));
    folderChat = null;
  }

  function renderFolderChat(available) {
    if (folderChat && (!available || folderChat.query !== new URLSearchParams(folderLocation()).toString()))
      closeFolderChat();
    const open = Boolean(folderChat);
    folderChatToggle.hidden = !available;
    folderChatToggle.setAttribute('aria-expanded', String(open));
    $('folder-workspace').toggleAttribute('data-chat-open', open);
    folderChatDivider.hidden = !open;
    $('folder-chat-panel').hidden = !open;
  }

  async function mountFolderChat(chat, location) {
    const error = $('folder-chat-error');
    error.hidden = true;
    try {
      const { selected } = await post('folder-discuss-action', { ...location, action: 'create' });
      if (folderChat !== chat) return;
      chat.ui = window.createProjectDiscussUI({
        rootId: 'folder-chat',
        idPrefix: 'folder-chat-',
        fixedConversation: true,
        request: (path) =>
          path === '/api/project-discuss' || path.startsWith('/api/project-discuss?')
            ? json('/api/folder-discuss?' + chat.query)
            : json(path),
        post: (_path, input) => post('folder-discuss-action', { ...input, ...location, conversationId: selected.id }),
      });
      const draft = $('folder-chat-discuss-draft');
      draft.setAttribute('aria-label', 'Message about ' + $('folder-workspace-title').textContent);
      draft.placeholder = 'Ask about this folder, or type / to choose a skill…';
      await chat.ui.setVisible(true);
    } catch (failure) {
      if (folderChat !== chat) return;
      error.textContent = failure.message;
      error.hidden = false;
    }
  }

  function setFolderSplit(value) {
    const percent = Math.round(Math.max(20, Math.min(80, value)));
    $('folder-split').style.setProperty('--folder-contents-share', String(percent / 100));
    folderChatDivider.setAttribute('aria-valuenow', String(percent));
  }

  folderChatToggle.addEventListener('click', () => {
    if (folderChat) {
      closeFolderChat();
      renderFolderChat(true);
      return;
    }
    const location = folderLocation();
    folderChat = { query: new URLSearchParams(location).toString(), ui: null };
    setFolderSplit(50);
    renderFolderChat(true);
    void mountFolderChat(folderChat, location);
  });

  folderChatDivider.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    folderChatDivider.focus({ preventScroll: true });
    folderChatDivider.setPointerCapture(event.pointerId);
  });
  folderChatDivider.addEventListener('pointermove', (event) => {
    if (!folderChatDivider.hasPointerCapture(event.pointerId)) return;
    const { top, height } = $('folder-split').getBoundingClientRect();
    const dividerHeight = folderChatDivider.offsetHeight;
    setFolderSplit(((event.clientY - top - dividerHeight / 2) / (height - dividerHeight)) * 100);
  });
  folderChatDivider.addEventListener('keydown', (event) => {
    const value = Number(folderChatDivider.getAttribute('aria-valuenow'));
    const sizes = { ArrowUp: value - 5, ArrowDown: value + 5, Home: 20, End: 80 };
    if (!Object.hasOwn(sizes, event.key)) return;
    event.preventDefault();
    setFolderSplit(sizes[event.key]);
  });

  const investigationUI = window.createInvestigationIssueUI({ request: json, post, changed: () => load(true) });
  const investigationControls = window.createInvestigationFlowControls({
    request: json,
    post,
    changed: () => load(true),
    archive: archiveIssueWithUiState,
    settingsSaved: () => toast('Investigation settings saved.'),
  });

  function investigationActions(block) {
    if (block?.kind !== 'understand' || status(block) !== 'completed') return '';
    return `<section class="detail-section"><div class="section-label">Findings</div><p class="detail-copy">Turn these findings into concrete work.</p><button class="small-button" data-investigation-followups="${escape(block.id)}" data-source-issue="${escape(state.issueId)}"${state.newActionsPaused ? ' disabled' : ''}>Create follow-up issues</button></section>`;
  }

  function restoreBlock() {
    const { flow, issue } = state.view;
    const blocks = flow.blocks;
    const request = blocks.find((block) => block.kind === 'request');
    if (document.documentElement.dataset.projectIssueRequestEmbed === 'true') {
      state.blockId = request?.id || null;
      state.tab = 'details';
      return;
    }
    state.deleteBlockId = null;
    const saved = view.read('flow-selection:' + state.issueId, {});
    const requested = blocks.find((block) => block.id === state.requestedBlock);
    const missing = state.requestedBlock && !requested;
    if (missing) {
      const url = new URL(location.href);
      url.searchParams.delete('block');
      history.replaceState(history.state, '', url);
      state.requestedBlock = null;
    }
    const attempted = blocks
      .filter((block) => latest(block))
      .sort((a, b) =>
        String(latest(b).endedAt || latest(b).startedAt || '').localeCompare(
          String(latest(a).endedAt || latest(a).startedAt || '')
        )
      );
    const selected = requested || blocks.find((block) => isRunning(block)) || attempted[0] || request || blocks[0];
    state.blockId = selected?.id || null;
    if (selected?.id === saved.blockId && ['details', 'conversation', 'artifacts'].includes(saved.tab))
      state.tab = saved.tab;
    state.graphScrollIntent = requested
      ? { nodeId: requested.id, mode: 'center' }
      : issue.status === 'closed'
        ? { nodeId: '__destination', mode: 'end' }
        : attempted.length === 0
          ? { nodeId: '__base', mode: 'start' }
          : { nodeId: state.blockId, mode: 'center' };
  }

  function applyView(result, { issueUnavailable = false, selectedOnly = false } = {}) {
    startup?.activateStyles();
    finishInitialPreview();
    const issues = selectedOnly ? withSelectedRow(state.index.issues, result) : (result.issues ?? state.index.issues);
    const folders = selectedOnly
      ? [...new Set([...state.index.folders, ...result.folders])]
      : (result.folders ?? state.index.folders);
    state.index = { ...state.index, ...result, issues, folders };
    if (!selectedOnly) {
      state.sidebarReadAt = Date.now();
      state.sidebarRevision++;
    }
    state.issueUnavailable = issueUnavailable;
    if (issueUnavailable) {
      recentSelections.delete(state.issueId);
      state.view = null;
      state.blockId = null;
    } else if (result.flow && result.issue && result.issue.id === state.issueId) {
      state.view = rememberSelection(result);
      if (!activeBlock()) restoreBlock();
    }
    if (result.error) state.error = result.error;
    render();
    confirmObservedClose(result);
  }

  const recentSelections = new Map();

  function rememberSelection(result) {
    const id = result.issue.id;
    recentSelections.delete(id);
    if (result.catalogRevision && !result.storeStatus?.unavailable && !result.error) {
      recentSelections.set(id, { result, at: Date.now() });
      if (recentSelections.size > 8) recentSelections.delete(recentSelections.keys().next().value);
    }
    return result;
  }

  function restoreSelection(id) {
    const saved = recentSelections.get(id);
    if (!saved || Date.now() - saved.at >= 60_000 || state.connectionError || state.index.storeStatus?.unavailable)
      return null;
    const { result } = saved;
    const row = state.index.issues.find((item) => item.id === id);
    const previous = result.issues?.find((item) => item.id === id);
    if (
      !row ||
      !previous ||
      row.readOnly !== previous.readOnly ||
      row.masterId !== previous.masterId ||
      row.storeId !== previous.storeId ||
      result.catalogRevision !== state.index.catalogRevision ||
      JSON.stringify(previous.activity) !== JSON.stringify(row.activity) ||
      row.flowRevision !== result.flow.revision ||
      row.updated !== result.issue.updated ||
      row.title !== result.issue.title ||
      row.state !== result.issue.state
    )
      return null;
    return result;
  }

  function withSelectedRow(issues, selection) {
    const id = selection?.issue?.id;
    if (!id) return issues;
    const row = selection.issues?.find((issue) => issue.id === id);
    if (!row) return issues.filter((issue) => issue.id !== id);
    if (issues.some((issue) => issue.id === id)) return issues.map((issue) => (issue.id === id ? row : issue));
    return [row, ...issues];
  }

  async function refreshSidebar(force) {
    if (state.sidebarReading) {
      state.sidebarRefreshQueued ||= force;
      return;
    }
    if (!force && Date.now() - state.sidebarReadAt < 60_000) return;
    state.sidebarReading = true;
    state.sidebarReadAt = Date.now();
    const revision = state.sidebarRevision;
    try {
      const { issues, folders, githubIssueFolders, projectGitHubRepository, queueEntries, sharedGroups, mergeOrder } =
        await waitForFlowResponse((signal) => json('/api/flow?view=sidebar', { signal }), 15_000);
      if (
        state.sidebarRefreshQueued ||
        !state.issueId ||
        state.sidebarRevision !== revision ||
        serverControlUI.isWaitingForServer()
      )
        return;
      state.index.issues = withSelectedRow(issues, state.view);
      state.index.folders = folders;
      state.index.githubIssueFolders = githubIssueFolders;
      state.index.projectGitHubRepository = projectGitHubRepository;
      state.index.queueEntries = queueEntries;
      state.index.sharedGroups = sharedGroups;
      state.index.mergeOrder = mergeOrder;
      render();
    } catch {
      return;
    } finally {
      state.sidebarReading = false;
      if (state.sidebarRefreshQueued) {
        state.sidebarRefreshQueued = false;
        if (state.issueId && !serverControlUI.isWaitingForServer()) void refreshSidebar(true);
      }
    }
  }

  let knownCatalog;
  async function readFlowSnapshot(issue, refresh, signal) {
    if (/^\d+$/.test(issue)) return { result: await json('/api/flow', { signal }), issueUnavailable: true };
    const query = new URLSearchParams();
    if (issue) query.set('issue', issue);
    if (refresh) query.set('refresh', 'true');
    const requestOnly = document.documentElement.dataset.projectIssueRequestEmbed === 'true';
    const selectedOnly = Boolean(issue && !requestOnly);
    if (requestOnly) query.set('view', 'request');
    else if (selectedOnly) query.set('view', 'selected');
    const cached = knownCatalog;
    if (cached) query.set('catalogRevision', cached.revision);
    const read = async () => {
      const params = query.toString();
      const result = await json(params ? '/api/flow?' + params : '/api/flow', { signal });
      if (cached && result.catalogRevision === cached.revision) result.catalog = cached.entries;
      else if (result.catalogRevision && result.catalog)
        knownCatalog = { revision: result.catalogRevision, entries: result.catalog };
      return result;
    };
    try {
      return { result: await read(), issueUnavailable: false, selectedOnly };
    } catch (error) {
      if (!issue || ![400, 404].includes(error.status) || !/no longer exists|valid saved issue/i.test(error.message))
        throw error;
      query.delete('issue');
      if (selectedOnly) query.delete('view');
      return { result: await read(), issueUnavailable: true };
    }
  }

  async function load(force = false, remote = false, { refreshIndex = force } = {}) {
    if (serverControlUI.isWaitingForServer()) return;
    if (!force && (state.pending || state.loading)) return;
    if (force) state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    const sequence = ++state.sequence;
    const selected = state.issueId;
    state.loading = true;
    try {
      const { result, issueUnavailable, selectedOnly } = await waitForFlowResponse(
        (signal) => readFlowSnapshot(selected, remote, signal),
        15_000,
        controller.signal
      );
      if (sequence !== state.sequence || selected !== state.issueId || serverControlUI.isWaitingForServer()) return;
      const recovering = Boolean(state.connectionError);
      state.connectionError = '';
      $('connection-status').className = 'connection';
      $('connection-status').innerHTML = '<span class="connection-dot"></span> Live · Watching for changes';
      $('connection-status').title = result.storeStatus?.checkedAt
        ? `Shared data last checked ${date(result.storeStatus.checkedAt)}`
        : '';
      const { observedAt, remoteObservedAt, remoteAttemptedAt, ...environment } = result.environment || {};
      const { checkedAt, ...storeStatus } = result.storeStatus || {};
      const fingerprint = JSON.stringify({
        ...result,
        environment,
        storeStatus,
      });
      if (force || recovering || state.snapshotFingerprint !== fingerprint) {
        state.snapshotFingerprint = fingerprint;
        applyView(result, { issueUnavailable, selectedOnly });
        void refreshIssueStore();
      }
      if (selectedOnly) void refreshSidebar(refreshIndex);
      if (result.environment?.checkoutPending)
        setTimeout(() => {
          if (sequence === state.sequence) queueUpdate();
        }, 1500);
    } catch (error) {
      if (error.name === 'AbortError' || sequence !== state.sequence || serverControlUI.isWaitingForServer()) return;
      state.connectionError = `Unable to refresh. ${error.message} The last saved view remains visible.`;
      $('connection-status').className = 'connection offline';
      $('connection-status').innerHTML = '<span class="connection-dot"></span> Reconnecting · Activity unconfirmed';
      renderErrors();
      if (selected && document.documentElement.dataset.projectIssueRequestEmbed !== 'true') void refreshSidebar(false);
    } finally {
      if (sequence === state.sequence) {
        state.loading = false;
      }
    }
  }

  async function loadRepoFiles(issueId) {
    if (state.repoFiles.has(issueId)) return;
    const result = await json(`/api/flow-files?issue=${encodeURIComponent(issueId)}`);
    state.repoFiles.set(issueId, result.files || []);
    if (state.issueId !== issueId) return;
    document.querySelectorAll('input[list^="repo-files-"]').forEach((field) => {
      const list = field.list;
      if (!list) return;
      list.replaceChildren(
        ...(result.files || []).map((path) => {
          const option = document.createElement('option');
          option.value = path;
          return option;
        })
      );
    });
  }

  function showActionFailure(name, message) {
    if (name === 'delete-pending-issue') showError('Permanent Delete failed. ' + message);
    else if (state.view?.lastBlockingError?.message !== message) showError(message);
  }

  async function action(name, fields = {}, options = {}) {
    if (state.pending) return null;
    if (storeUnavailable() && !localStoreControl(name)) {
      renderErrors();
      return null;
    }
    if (!options.global && state.view?.issue?.readOnly && !state.view.issue.readOnlyActions.includes(name)) {
      showError(state.view.issue.readOnlyReason);
      return null;
    }
    const selected = state.issueId;
    const revision = actionRevision(options);
    if (['folder-attach', 'folder-group-create'].includes(name) && !(await confirmGrouping(name, fields))) return null;
    if (!options.global && (!selected || revision == null)) {
      showError('Choose a loaded issue before changing its flow.');
      return null;
    }
    state.controller?.abort();
    state.sequence += 1;
    state.loading = false;
    recentSelections.delete(selected);
    state.pending = true;
    try {
      state.error = '';
      renderErrors();
      if (!options.global) $('issue-results').hidden = true;
      setBusy(true);
      const input = {
        action: name,
        ...(options.global ? {} : { issueId: selected, revision }),
        ...fields,
      };
      const result = await submitFlowAction(input, options.snapshot ?? state.view);
      if (selected === state.issueId && result.flow?.issueId === selected) applyView(result);
      if (name === 'update-worktree' && result.humanInput?.kind === 'branch-conflict')
        $('branch-repair-dialog').close();
      return result;
    } catch (error) {
      const timedOut = error.name === 'TimeoutError';
      const message = timedOut
        ? options.timeoutMessage ||
          'Factory did not confirm the action in time. Check the current issue before retrying.'
        : error.message;
      if (options.errorId) {
        $(options.errorId).textContent = message;
        $(options.errorId).hidden = false;
      }
      if (!options.global && selected === state.issueId) await load(true, timedOut);
      showActionFailure(name, message);
      return null;
    } finally {
      state.pending = false;
      setBusy(false);
    }
  }

  function actionRevision(options) {
    return state.view?.flow?.revision ?? options.previewRevision;
  }

  function setBusy(busy) {
    $('pause-current-block').disabled = busy;
    $('inspect-github-claim').disabled = busy;
    $('kill-boss-batch').disabled = busy || Boolean(state.view?.issue?.localOwner);
    document.querySelectorAll('[data-remove-boss-batch-issue]').forEach((button) => {
      button.disabled = busy;
    });
    branchRepairUI.update(state.view);
    $('folder-workspace').inert = busy;
    const frozenIssue = Boolean(state.view?.issue?.readOnly);
    document.querySelectorAll('[data-open-palette]').forEach((button) => {
      button.disabled = busy || frozenIssue;
    });
    document.querySelectorAll('[data-skill-picker]').forEach((picker) => {
      picker.inert = frozenIssue;
    });
    $('issue-flow-picker').inert = frozenIssue;
    $('issue-settings-form').inert = frozenIssue;
    $('rename-issue-form').inert = frozenIssue;
    const nameEditingDisabled = busy || frozenIssue;
    $('rename-issue').disabled = nameEditingDisabled;
    $('issue-nickname-form').inert = nameEditingDisabled;
    $('edit-issue-nickname').disabled = nameEditingDisabled;
    $('issue-grouping').inert = busy;
    $('issue-master').inert = busy;
    $('issue-sub-issues').inert = busy;
    $('issue-attach-form').inert = busy;
    const attached = Boolean(state.view?.grouping?.master);
    const frozen = Boolean(state.view?.issue?.readOnly);
    document
      .querySelectorAll(
        '[data-action], [data-add-kind], #capture-submit, #export-flow-submit, #folder-form button[type="submit"]'
      )
      .forEach((button) => {
        const runsBlock = ['start', 'continue'].includes(button.dataset.action);
        button.disabled =
          busy ||
          (frozen &&
            (button.dataset.addKind ||
              (button.dataset.action && !state.view.issue.readOnlyActions.includes(button.dataset.action)))) ||
          (attached && Boolean(button.dataset.action) && !['comment', 'folder'].includes(button.dataset.action)) ||
          (runsBlock && operationPaused(activeBlock())) ||
          (button.id === 'delete-block' && Boolean(blockDeletionReason(activeBlock())));
      });
    document
      .querySelectorAll('#inspector-body input, #inspector-body select, #inspector-body textarea')
      .forEach((field) => {
        const closureSetting = ['retro-setting', 'auto-close-setting', 'issue-folder-locked'].includes(field.id);
        const locked =
          busy ||
          frozen ||
          (attached && Boolean(field.closest('#request-form, #block-form, [data-block-model-row]'))) ||
          (field.name === 'model' && Boolean(state.view?.blockModels?.[activeBlock()?.id]?.locked)) ||
          (closureSetting && state.view?.issue?.status === 'closed');
        const promptText = field.matches('textarea[name="prompt"]');
        field.disabled = locked && !promptText;
        if (promptText) field.readOnly = locked;
      });
    document.querySelectorAll('#inspector-body button[type="submit"]').forEach((button) => {
      button.disabled = busy || frozen;
    });
    const runBlock = $('run-block');
    runBlock.disabled =
      busy ||
      (runBlock.dataset.action !== 'stop' &&
        (operationPaused(activeBlock()) || state.view?.flow?.blocks.some(isRunning))) ||
      status(activeBlock()) === 'stopping';
    setIssueInputAvailability(busy, attached);
    updatePlaybackAvailability(busy);
    $('close-publish').disabled = busy;
    $('move-starting-branch').disabled = busy || frozen;
    const startingBranch = $('starting-branch');
    if (startingBranch)
      startingBranch.disabled = busy || !state.view?.startingPointEditable || !state.view.branches?.length;
    const branchBusy = busy || frozen || Boolean(state.view?.flow?.blocks.some(isRunning));
    $('target-update-menu').disabled = branchBusy;
    $('worktree-menu').querySelector('option[value="update"]').disabled =
      branchBusy || Boolean(state.view?.flow?.bossContribution);
    $('worktree-menu').disabled = busy || state.view?.environment?.worktreeExists !== true;
    $('merge-state-menu').disabled = busy || frozen || Boolean(state.view?.flow?.blocks.some(isRunning));
    updateIssueDecisionControls(busy);
    $('issue-store-form').inert = busy || Boolean(state.storageMove);
    applyStoreAvailability();
  }

  function updateIssueDecisionControls(busy) {
    const issue = state.view?.issue;
    const closed = issue?.status === 'closed';
    const pending = issue?.state === 'needs-approval';
    const killedBatch = Boolean(issue?.batchTermination?.at);
    $('worktree-hint').hidden = pending;
    for (const id of ['approve-issue', 'delete-pending-issue']) {
      $(id).hidden = !pending;
      $(id).disabled = busy;
    }
    const deleteIssue = $('delete-issue');
    deleteIssue.textContent = killedBatch ? 'Cleanup and Delete' : 'Delete issue';
    deleteIssue.hidden = issue?.location !== 'open' || closed || pending;
    deleteIssue.disabled = busy || Boolean(issue?.readOnly && !killedBatch);
    const routeAction = playbackAction();
    $('close-with-reason').hidden =
      !issue ||
      state.view?.flow?.routeType === 'investigation' ||
      closed ||
      pending ||
      killedBatch ||
      issue.batchDeliveryPending ||
      Boolean(state.view?.grouping?.master) ||
      routeAction === 'close';
    $('close-with-reason').disabled = busy;
    document.querySelectorAll('[data-close-issue], [data-review-acceptance]').forEach((button) => {
      button.disabled = busy || Boolean(state.view?.closureBusy) || state.view?.flow?.blocks.some(isRunning);
    });
    $('reopen-issue').hidden = !closed;
    $('reopen-issue').disabled = busy || Boolean(state.view?.closureBusy);
    $('issue-archive-menu').hidden = !closed;
    $('issue-archive-menu').disabled = busy;
    $('open-issue-report').hidden = !issue;
    const archived = issue?.location === 'archive';
    for (const option of $('issue-archive-menu').options)
      if (['archive', 'reveal'].includes(option.value)) option.hidden = archived;
    $('issue-archive-menu').options[0].textContent = archived ? 'Archived issue' : 'Archive';
    const closing = awaitingClosure();
    $('retry-closure').hidden = !closing;
    $('retry-closure').disabled = busy;
    $('skip-retro').hidden = !closing || !closureNeedsRetro(closing);
    $('skip-retro').disabled = busy;
  }

  function awaitingClosure() {
    const closing = state.view?.flow?.closing;
    if (state.view?.issue?.status !== 'closed' || !closing || closing.complete || state.view.closureBusy) return null;
    return closing;
  }

  function closureNeedsRetro(closing) {
    return closing.retro && !closing.filedRetro && !closing.skipRetro;
  }

  function rewindingIssue(issue) {
    return issue?.ownership?.attemptId?.startsWith('discard-work:');
  }

  function playbackStartBlocker({ issue, autoplay, flow, storeStatus } = {}) {
    if (!autoplay) return 'Restart the Timey server to start or resume this issue';
    if (rewindingIssue(issue)) return 'Wait for rewind to finish.';
    if (flow?.discarding) return 'Finish rewind before starting or resuming this issue.';
    if (storeUnavailable() || storeStatus?.unavailable) return 'Shared storage is unavailable.';
    if (issue?.github?.state === 'closed') return 'Reopen this issue on GitHub to start or resume it';
    if (state.newActionsPaused) return 'Play Factory to start or resume this issue';
  }

  function updatePlaybackAvailability(busy) {
    const button = $('issue-playback');
    const playback = state.view?.autoplay;
    const mode = playbackAction();
    const issue = state.view?.issue;
    const starting = ['start', 'resume'].includes(mode);
    const routeAction = ['start', 'resume', 'pause'].includes(mode);
    const showArchive = mode === 'archive';
    const pending = rewindingIssue(issue);
    const startBlocker = starting && playbackStartBlocker(state.view);
    button.hidden = mode === 'hidden' || Boolean(issue?.batchTermination?.at);
    const issueState = playbackIssueState();
    const indicator = $('closed-issue-indicator');
    const indicatorLabel = issueState ? 'Issue ' + issueState : '';
    indicator.hidden = !issueState || showArchive || (issueState === 'blocked' && mode !== 'hidden');
    indicator.innerHTML = issueState ? statusIcon(issueState) : '';
    indicator.setAttribute('aria-label', indicatorLabel);
    indicator.title = indicatorLabel;
    button.disabled = busy || !playback || (routeAction && pending) || Boolean(startBlocker);
    const unavailableAction = mode === 'close' ? 'close' : mode === 'archive' ? 'archive' : 'start or resume';
    button.title = !playback ? `Restart the Timey server to ${unavailableAction} this issue` : startBlocker || '';
    if (mode === 'pause') button.title = 'Pause the issue after its current block finishes.';
    if (starting && state.view?.flow.blocks.some((item) => latest(item)?.pauseRequestedAt && isRunning(item)))
      button.disabled = true;
    updateRewindAvailability(mode, busy);
  }

  function updateRewindAvailability(mode, busy) {
    const { autoplay, issue, flow } = state.view ?? {};
    const discard = $('discard-issue-work');
    discard.hidden = mode !== 'resume' || autoplay?.mode !== 'paused' || issue?.state === 'needs-approval';
    discard.disabled = busy || state.newActionsPaused || storeUnavailable();
    discard.title = flow?.discarding ? 'Finish rewind' : 'Rewind';
    if (flow?.discarding) $('issue-playback').disabled = true;
  }

  function selectIssue(id) {
    navigateWorkspace({ issue: id });
  }

  function createFolderIssue(folder) {
    if (!githubRepository(folder)) return openCapture(folder);
    selectFolder(folder);
    githubIssues.openDraft();
  }

  function selectFolder(folder) {
    navigateWorkspace({ folder });
  }

  window.addEventListener('factory-open-issue-folder', (event) => selectFolder(event.detail));

  window.addEventListener('factory-open-file-folder', (event) => navigateWorkspace({ fileFolder: event.detail }));
  window.addEventListener('factory-file-folder-ready', (event) => {
    if (state.fileFolder?.root !== event.detail.root || state.fileFolder.path !== event.detail.path) return;
    state.fileFolder = event.detail;
    renderFolderWorkspace();
    renderWorkspaceTitle();
  });

  function sidebarCollapsedFolders() {
    return state.badgeFilter ? state.collapsedSearchFolders : state.collapsedFolders;
  }

  function collapsedCollections() {
    return state.badgeFilter ? state.collapsedSearchCollections : state.collapsedCollections;
  }

  function renderIssuePane() {
    const app = $('app');
    if (state.issueId && !projectHome.isInvestigating() && !document.documentElement.dataset.projectIssueRequestEmbed) {
      const selected = state.requestedBlock ? 'block' : 'issue';
      app.dataset.pane =
        state.view?.masterRun?.child || state.issueUnavailable ? 'issue' : (history.state?.issuePane ?? selected);
    } else if (new URL(location.href).searchParams.get('sidebar') === 'issues') app.dataset.pane = 'issues';
    else delete app.dataset.pane;
  }

  function activateInspector(event) {
    if (event?.target === $('inspector-resizer')) return;
    if ($('app').dataset.pane !== 'issue' || !state.blockId) return;
    history.replaceState({ ...history.state, issuePane: 'block' }, '', location.href);
    renderIssuePane();
  }

  document.querySelector('.inspector').addEventListener('focusin', activateInspector);
  document.querySelector('.inspector').addEventListener('pointerdown', activateInspector);

  $('show-issues').addEventListener('click', () => navigateWorkspace({ sidebar: 'issues' }));
  $('back-to-issues').addEventListener('click', () => {
    if (history.state?.fromPane === 'issues') history.back();
    else navigateWorkspace({ sidebar: 'issues' }, { replace: true });
  });
  $('back-to-issue').addEventListener('click', () => {
    if (history.state?.fromPane === 'issue' && state.requestedBlock) return history.back();
    const url = new URL(location.href);
    url.searchParams.delete('block');
    history.replaceState({ ...history.state, issuePane: 'issue' }, '', url);
    restoreWorkspace();
  });

  function navigateWorkspace({ issue, block, folder, fileFolder, projectTab, conversation, chat, sidebar }, options) {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({
      issue: window.issueLinks.reference(issue),
      sidebar,
      block,
      folder,
      githubIssue: null,
      report: null,
      fileRoot: fileFolder?.root,
      filePath: fileFolder?.path,
      projectTab: projectTab === 'home' ? null : projectTab,
      chat,
    })) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    if (conversation) url.searchParams.set('conversation', conversation);
    else if (chat === 'issue') url.searchParams.delete('conversation');
    if (url.href === location.href) {
      if (issue && !block && $('app').dataset.pane === 'block') setIssueTab('flow');
      return;
    }
    if (options?.replace) history.replaceState(null, '', url);
    else if (['tests', 'metrics', 'automate', 'reports'].includes(projectTab)) {
      history.replaceState({ ...history.state, homeScroll: $('project-home').scrollTop }, '', location.href);
      history.pushState({ fromWorkspace: true }, '', url);
    } else {
      const pane = $('app').dataset.pane;
      const fromPane = pane === 'issues' || (block && issue === state.issueId) ? pane : null;
      history.pushState({ fromPane }, '', url);
    }
    restoreWorkspace(options);
  }

  function hasInteractivePreview(issue) {
    const graph = $('graph');
    return issue && issue === state.issueId && !state.view && graph.dataset.initialIssue === issue && !graph.inert;
  }

  function restoreWorkspace({ reveal = false } = {}) {
    state.showBlockErrorOutput = false;
    markdownEditor.close();
    const { issue, block, folder, fileFolder, projectTab } = readDestination();
    if (hasInteractivePreview(issue)) {
      state.requestedBlock = block;
      renderIssuePane();
      renderInspector();
      return;
    }
    finishInitialPreview();
    if (projectTab === 'investigate') selectedInvestigation = issue;
    projectHome.selectTab(projectTab);
    if (history.state?.fromWorkspace || history.state?.homeScroll != null)
      $('project-home').scrollTop = history.state.homeScroll ?? 0;
    if (issue && issue === state.issueId && state.view) {
      const requestedTab = history.state?.issueTab ?? issueTabFromLocation(issue);
      if (history.state?.issueTab || issueTab === 'chat' || requestedTab === 'chat') issueTab = requestedTab;
      if (block !== state.requestedBlock) {
        state.requestedBlock = block;
        state.deleteBlockId = null;
        if (block || !activeBlock()) restoreBlock();
      }
      if (reveal) state.graphScrollIntent = { nodeId: block, mode: 'reveal' };
      render();
      return;
    }
    if (!issue && !folder && !fileFolder && projectHome.isVisible()) {
      render();
      return;
    }
    folderDiscussOpen = false;
    state.folder = folder;
    state.fileFolder = fileFolder;
    folderSelection = emptyFolderSelection();
    folderConfig = null;
    strategyFolder = null;
    folderSettingsUI.setLocation(null);
    $('folder-scan-form').reset();
    $('folder-search-form').reset();
    $('folder-issue-view').value = 'open';
    state.issueId = issue;
    issueTab = history.state?.issueTab ?? issueTabFromLocation(issue);
    state.blockId = null;
    state.requestedBlock = block;
    state.issueUnavailable = false;
    state.tab = 'details';
    state.deleteBlockId = null;
    state.graphScrollIntent = null;
    state.graphScrollAnchor = null;
    state.view = restoreSelection(issue);
    if (state.view) restoreBlock();
    state.error = '';
    window.dispatchEvent(new CustomEvent('factory-workspace-changed'));
    render();
    void load(true, false, { refreshIndex: !state.index.issues.length });
  }

  window.addEventListener('popstate', restoreWorkspace);
  document.querySelector('.brand').addEventListener('click', (event) => {
    if (!view.isPlainClick(event)) return;
    event.preventDefault();
    navigateWorkspace({});
  });

  function selectBlock(id, { armDeletion = false } = {}) {
    if (state.requestedBlock === id) {
      activateInspector();
      restoreWorkspace({ reveal: true });
    } else
      navigateWorkspace(
        { issue: state.issueId, block: id, projectTab: projectHome.isInvestigating() ? 'investigate' : null },
        { reveal: true }
      );
    if (armDeletion && state.view && $('graph').getClientRects().length) state.deleteBlockId = state.blockId;
  }

  function issueRowStatus(issue) {
    if (issue.status === 'merged') return 'completed';
    if (['closed', 'resolved'].includes(issue.status)) return issue.status;
    if (issue.paused) return 'paused';
    if (issue.humanInput) return 'needs-input';
    return (issue.waitingForApproval ? null : issue.flowOutcome) || issue.status;
  }

  function runWaitMarkup(issueId, wait, prefix = 'Queued · ') {
    const links = (wait.dependencies ?? []).map(
      ({ id, title }) =>
        `<a data-prerequisite="${escape(id)}" href="?issue=${encodeURIComponent(id)}">${escape(title || id)}</a>`
    );
    return `<span data-run-wait="${escape(issueId)}">${prefix}${escape(wait.reason)} ${links.join(', ')}</span>`;
  }

  function backlogBadge(issue, queued) {
    return queued && issue?.state === 'backlog' ? '<span class="issue-badge">Backlog</span>' : '';
  }

  function sidebarRunWait(issue, row) {
    if (!issue?.runWait) return row;
    return `<div>${row}${runWaitMarkup(issue.id, issue.runWait)}</div>`;
  }

  const queueToggle = $('factory-queue-toggle');
  let queueCompact = view.read('flow-queue-compact', false);
  queueToggle.addEventListener('click', () => {
    queueCompact = !queueCompact;
    view.write('flow-queue-compact', queueCompact);
    renderQueueHeader();
  });

  function queueDescription(issue) {
    const batch = issue.queueBatch?.name;
    if (!queueCompact) return batch;
    const wait = issue.runWait;
    const dependencies = wait?.dependencies?.map(({ title, id }) => title || id).join(', ');
    return [issue.nickname, wait && [wait.reason, dependencies].filter(Boolean).join(' '), batch]
      .filter(Boolean)
      .join('\n');
  }

  function queueBlocker(issue) {
    const blocker = issue.activity?.blocker;
    if (!blocker || issue.runWait?.dependencies) return '';
    return `<a data-activity-blocker href="/?issue=${encodeURIComponent(blocker.id)}">#${escape(blocker.number)} ↗</a>`;
  }

  function mergeAttributes(group) {
    return group ? ` data-merge-issue="${escape(group.issue)}" data-merge-state="${escape(group.state)}"` : '';
  }

  function mergeReason(group) {
    return group ? `<span data-merge-reason>${escape(group.reason)}</span>` : '';
  }

  function queueIssueTile(issue, position, slotLabel, merge) {
    const number = issue.issueNumber == null ? '—' : '#' + issue.issueNumber;
    const status =
      merge?.state === 'recovering'
        ? 'Recovering'
        : issue.activity?.label ||
          slotLabel ||
          (issue.bossBatchKilled
            ? 'Killed'
            : executionStatuses[issue.executionStatus]?.label || words(issueRowStatus(issue)));
    const label = position === 'M' ? 'Currently merging' : 'Waiting for Merge slot ' + position?.slice(1);
    const indicator = position ? ` title="${label}" role="img" aria-label="${label}"` : '';
    const source = issue.github ? '&nbsp;' + window.issueGroupUI.sourceIcon('github') : '';
    const batch = issue.queueBatch;
    const activity = issue.activity;
    const details = [
      queueDescription(issue),
      activity?.label,
      activity && activityDetails(activity),
      position && label,
      slotLabel,
    ]
      .filter(Boolean)
      .join('\n');
    const marker = activity ? ` data-activity="${escape(activity.code)}"` : '';
    const resource = position ? `<small data-queue-position${indicator}>${position}</small>` : '';
    const blocker = queueBlocker(issue);
    const description = 'factory-queue-details-' + escape(issue.id);
    const attributes = details ? ` aria-describedby="${description}"` : '';
    const style = batch?.color ? ` style="--queue-batch-outline: ${escape(batch.color)}"` : '';
    return `<li data-view-key="${escape(issue.id)}"${mergeAttributes(merge)}><a data-queue-issue="${escape(issue.id)}" href="/?issue=${encodeURIComponent(issue.id)}"${attributes}${style}>
      <span data-queue-status${marker}>${escape(status.replace(/^./, (letter) => letter.toUpperCase()))}</span>${resource}
      <span data-queue-title><span data-queue-number>${escape(number)}</span><span><strong data-queue-nickname>${escape(issue.nickname)}</strong>${source}</span></span>
      </a>${mergeReason(merge)}${blocker}${issue.runWait?.dependencies ? runWaitMarkup(issue.id, issue.runWait, '') : ''}${details ? `<span id="${description}" hidden>${escape(details)}${activity ? activityTime(activity) : ''}</span>` : ''}</li>`;
  }

  function groupNumber(issue) {
    return issue?.issueNumber == null ? (issue?.nickname ?? '—') : '#' + issue.issueNumber;
  }

  function sharedMember(group, issue) {
    const lead = issue.id === group.leader;
    const number = escape(groupNumber(issue));
    const description = 'shared-member-' + escape(group.id) + '-' + escape(issue.id);
    const badge = lead ? '<b>Lead</b>' : '';
    const resume =
      lead && group.resume
        ? `<button type="button" data-shared-resume="${escape(group.id)}">Resume ${number}</button>`
        : '';
    return `<a data-queue-issue="${escape(issue.id)}" href="/?issue=${encodeURIComponent(issue.id)}" aria-describedby="${description}">${badge}<span data-queue-number>${number}</span></a><span id="${description}" hidden>${escape(issue.title)}</span>${resume}`;
  }

  function groupAction(group, rows) {
    if (!group.affected) return '';
    const block = group.block ? '&block=' + encodeURIComponent(group.block) : '';
    const issue = '/?issue=' + encodeURIComponent(group.affected) + block;
    const url = (group.label === 'Review PR' && group.pr?.url) || issue;
    const reason = group.reason ? `<details><summary>Why?</summary>${escape(group.reason)}</details>` : '';
    return `<a href="${escape(url)}">${escape(group.label)} ${escape(groupNumber(rows.get(group.affected)))}</a>${reason}`;
  }

  function sharedTile(group, rows, merge) {
    const members = group.members.map((id) => rows.get(id)).filter(Boolean);
    if (!members.length) return '';
    const display =
      merge?.state === 'recovering'
        ? { ...group, resume: undefined, affected: undefined, status: 'Recovering' }
        : group;
    const links = members.map((issue) => sharedMember(display, issue)).join('');
    const pr = group.pr ? `<a href="${escape(group.pr.url)}">PR #${escape(group.pr.pr)}</a>` : '';
    const excluded = (group.excluded ?? [])
      .map(
        (id) =>
          `<a href="/?issue=${encodeURIComponent(id)}">Conflict · ${escape(groupNumber(rows.get(id)))} excluded</a>`
      )
      .join('');
    return `<li data-view-key="shared-${escape(group.id)}" data-shared-group="${escape(group.id)}"${mergeAttributes(merge)}><div>${links}${pr}</div><div><span data-queue-status>${escape(display.status)}</span>${groupAction(display, rows)}${excluded}</div>${mergeReason(merge)}</li>`;
  }

  async function resumeShared(event) {
    const button = event.target.closest('[data-shared-resume]');
    if (!button) return;
    const group = state.index.sharedGroups.find((item) => item.id === button.dataset.sharedResume);
    if (!group?.resume) return;
    await action('play', group.resume, { global: true });
    await refreshSidebar(true);
  }

  function orderedQueueTiles(shared, rows, groups) {
    let waiting = 0;
    const order = new Map();
    for (const group of state.index.mergeOrder ?? []) {
      const position = group.state === 'waiting' ? 'M' + ++waiting : undefined;
      order.set(group.issue, { ...group, position });
    }
    const tiles = new Map();
    for (const group of shared) tiles.set(group.leader, sharedTile(group, rows, order.get(group.leader)));
    for (const [status, issues] of Object.entries(groups)) {
      for (const issue of issues) {
        const merge = order.get(issue.id);
        const position = queuePosition(status, merge, () => ++waiting);
        const label = status === 'holding' ? 'Waiting to merge' : undefined;
        tiles.set(issue.id, queueIssueTile(issue, position, label, merge));
      }
    }
    const eligible = [...order.values()].filter((group) => !['paused', 'blocked'].includes(group.state));
    const ids = new Set([...eligible.map((group) => group.issue), ...tiles.keys()]);
    return Array.from(ids, (id) => tiles.get(id)).filter(Boolean);
  }

  function queuePosition(status, merge, next) {
    if (status === 'merging') return 'M';
    if (status === 'waiting-merge') return merge?.position ?? 'M' + next();
  }

  function renderQueueHeader() {
    const queued = state.index.queueEntries ?? [];
    const visible = new Map(state.index.issues.filter(({ status }) => status !== 'closed').map((row) => [row.id, row]));
    const groups = { merging: [], holding: [], 'waiting-merge': [], running: [], queued: [], paused: [] };
    const shared = state.index.sharedGroups ?? [];
    const grouped = new Set(shared.flatMap((group) => group.members));
    const rows = new Map(state.index.issues.map((row) => [row.id, row]));
    for (const [id, group] of queued) {
      if (grouped.has(id)) continue;
      const issue = visible.get(id);
      if (issue) groups[group].push(issue);
    }
    const tiles = orderedQueueTiles(shared, rows, groups);
    $('factory-queue-row').hidden = !tiles.length;
    $('factory-queue-row').toggleAttribute('data-queue-compact', queueCompact);
    queueToggle.title = queueCompact ? 'Expand queue' : 'Compact queue';
    queueToggle.setAttribute('aria-label', queueToggle.title);
    queueToggle.setAttribute('aria-expanded', String(!queueCompact));
    queueToggle.textContent = queueCompact ? '⤢' : '⤡';
    view.render(queueStrip, tiles.join(''));
    layoutQueue();
  }

  function layoutQueue() {
    for (const item of queueStrip.children) {
      item.style.translate = '';
      item.removeAttribute('data-queue-turn');
    }
    if (queueCompact && queueStrip.childElementCount) wrapQueueRows(queueStrip);
    updateQueueTooltip();
  }

  function wrapQueueRows(strip) {
    const bounds = strip.getBoundingClientRect();
    const items = Array.from(strip.children, (item) => ({ item, rect: item.getBoundingClientRect() }));
    const rows = Map.groupBy(items, ({ rect }) => rect.top);
    const right = bounds.right - (items[0].rect.left - bounds.left);
    for (const [rowIndex, row] of [...rows.values()].entries()) {
      const reverse = rowIndex % 2 === 1;
      const last = row.at(-1);
      const final = last === items.at(-1);
      if (row.length === 1 && !final) {
        last.item.setAttribute('data-queue-turn', '');
        continue;
      }
      const extra = final ? 0 : (right - last.rect.right) / (row.length - 1);
      row.forEach(({ item, rect }, index) => {
        const shift = reverse ? bounds.left + bounds.right - rect.right - rect.left - index * extra : index * extra;
        item.style.translate = shift + 'px';
      });
    }
  }

  function bindQueueHeader(strip, tooltip) {
    let hovered, focused, dismissed;
    let followFocus = false;
    function currentTile() {
      const pointed = hovered?.isConnected ? hovered : null;
      return followFocus ? (focused ?? pointed) : (pointed ?? focused);
    }
    function update() {
      const tile = currentTile();
      const description = tile?.isConnected && $(tile.getAttribute('aria-describedby'));
      tooltip.hidden = !description || dismissed === tile;
      if (tooltip.hidden) return;
      const tileBounds = tile.getBoundingClientRect();
      const stripBounds = strip.getBoundingClientRect();
      tooltip.hidden = tileBounds.right <= stripBounds.left || tileBounds.left >= stripBounds.right;
      if (tooltip.hidden) return;
      tooltip.textContent = description.textContent;
      tooltip.style.left =
        Math.min(Math.max(stripBounds.left, tileBounds.left), innerWidth - tooltip.offsetWidth - 6) + 'px';
      tooltip.style.top = tileBounds.bottom + 5 + 'px';
    }
    function issueTile(target) {
      return target instanceof Element && strip.contains(target) ? target.closest('[data-queue-issue]') : null;
    }
    function hover(target) {
      const tile = issueTile(target);
      if (tile === hovered) return;
      hovered = tile;
      followFocus = false;
      dismissed = null;
      update();
    }
    strip.addEventListener('pointerover', ({ target }) => hover(target));
    strip.addEventListener('pointerout', ({ relatedTarget }) => hover(relatedTarget));
    strip.addEventListener('focusin', ({ target }) => {
      focused = issueTile(target);
      followFocus = true;
      dismissed = null;
      update();
    });
    strip.addEventListener('focusout', ({ relatedTarget }) => {
      focused = issueTile(relatedTarget);
      update();
    });
    strip.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || tooltip.hidden) return;
      dismissed = currentTile();
      update();
    });
    strip.addEventListener('click', (event) => {
      const tile = issueTile(event.target);
      if (!tile || !view.isPlainClick(event)) return;
      event.preventDefault();
      selectIssue(tile.dataset.queueIssue);
    });
    return update;
  }

  const queueStrip = $('factory-queue-strip');
  queueStrip.addEventListener('click', resumeShared);
  const updateQueueTooltip = bindQueueHeader(queueStrip, $('factory-queue-tooltip'));
  new ResizeObserver(layoutQueue).observe(queueStrip);

  function progressMaster(issue) {
    return state.index.issues?.find(({ id }) => id === issue.masterId);
  }

  function progressExplanation(issue, master) {
    if (!issue.progressTrackingId || issue.progressTrackingId === master.id)
      return 'Progress is tracked on the master issue';
    const tracker = state.index.issues.find(({ id }) => id === issue.progressTrackingId) || {
      id: issue.progressTrackingId,
    };
    return 'Progress is tracked on ' + issueLabel(tracker);
  }

  function progressLock(issue, master) {
    const explanation = escape(progressExplanation(issue, master));
    return `<button type="button" class="icon-button" data-progress-lock="${escape(issue.id)}" data-progress-master="${escape(master.id)}" title="${explanation}" aria-label="${explanation}">🔒</button>`;
  }

  function issueProgress(issue, master = progressMaster(issue)) {
    if (master && !master.subIssueOrder) return progressLock(issue, master) + activityMarkup(issue.activity);
    const block = sequentialChildBlock(issue, master) || issue.activeBlock;
    return (block ? activeSpinner(block, issue.activity?.label) : '') + activityMarkup(issue.activity);
  }

  function issueStatusIndicator(issue, master, descriptionId) {
    const execution = executionStatusMarkup(issue, descriptionId);
    if (execution) return { icon: execution, descriptionId };
    if (master && !master.subIssueOrder) return { icon: '' };
    const status = issueRowStatus(issue);
    const progress = issueProgress(issue, master);
    if (progress) return { icon: progress };
    if (status === 'running') return { icon: activeSpinner({ kind: 'issue' }) };
    return { icon: statusIcon(status, status === 'failed' ? '×' : undefined) };
  }

  function sequentialChildBlock(issue, master) {
    const block = master?.activeBlock;
    return block?.sequentialChildId === issue.id ? block : null;
  }

  function issueIndexRow(issue) {
    return state.index.issues?.find(({ id }) => id === issue.id) || issue;
  }

  function issueInputLabel(issue) {
    return issue.humanInput ? '<span class="issue-input-label">Needs your input</span>' : '';
  }

  $('issue-night-run').addEventListener('click', () => navigateWorkspace({ projectTab: 'night' }));

  $('app').addEventListener('click', async (event) => {
    const lock = event.target.closest('[data-progress-lock]');
    if (!lock) return;
    const master = state.index.issues.find(({ id }) => id === lock.dataset.progressMaster);
    if (!master || !window.confirm('Remove sub-issue from master?')) return;
    const result = await action(
      'folder-detach',
      {
        issueId: master.id,
        revision: master.flowRevision,
        subIssueId: lock.dataset.progressLock,
        requireIdleMaster: true,
      },
      { global: true }
    );
    if (result) await load(true);
  });

  function sidebarIssueList({ id, label, content, hidden, placeholder = '' }) {
    const listId = escape(id);
    return `<div data-sidebar-list-region${hidden ? ' hidden' : ''}>
      <div id="${listId}" class="folder-items" data-sidebar-list data-view-scroll style="${window.sidebarListResize.listStyle(id)}">${content || placeholder}</div>
      <button type="button" class="small-button" data-sidebar-list-more aria-controls="${listId}" hidden>Show more…</button>
      <div data-sidebar-list-grip role="separator" tabindex="0" aria-orientation="horizontal" aria-controls="${listId}" aria-label="Resize ${escape(label)}" aria-valuemax="520" aria-valuenow="260" title="Drag to resize this list, or press Up and Down" hidden></div>
    </div>`;
  }

  function sidebarScrollToggle(id, label) {
    const name = `Scroll within ${escape(label)}`;
    return `<button type="button" class="icon-button" data-sidebar-list-toggle aria-controls="${escape(id)}" aria-label="${name}" title="${name}"></button>`;
  }

  function isProjectDiscussion() {
    return !state.issueId && !state.folder && !state.fileFolder && $('project-home').dataset.projectTab === 'discuss';
  }

  function issueFolderActions() {
    return `<div class="sidebar-folder-row issue-folder-actions" role="group" aria-label="Issue folder actions">
      <button class="small-button" type="button" id="new-folder" data-create-issue-source="factory">New folder</button>
      <button class="small-button" type="button" id="new-github-folder" data-create-issue-source="github">New GitHub folder</button>
    </div>`;
  }

  function sidebarIssueShortcuts(row, destination) {
    const chat = '?' + new URLSearchParams({ ...destination, chat: 'issue' });
    return `<div data-sidebar-issue-shortcuts>${row}<div data-sidebar-issue-actions>
      <a class="icon-button" href="${escape(chat)}" data-sidebar-issue-chat title="Chat" aria-label="Chat"><span aria-hidden="true">🗨︎</span></a>
      <button class="icon-button" type="button" data-sidebar-issue-play title="Start or resume issue" aria-label="Play"><span aria-hidden="true">▶</span></button>
      </div></div>`;
  }

  function acceptanceLine(acceptance) {
    if (!acceptance) return '';
    const { label, reason, action } = acceptance;
    return `<small data-acceptance="${escape(acceptance.state)}" title="${escape(reason + ' · ' + action)}">${escape(label)}</small>`;
  }

  function sidebarIssueLink({
    href,
    title,
    label = title,
    status,
    github,
    extra = '',
    className = '',
    attributes = '',
  }) {
    const { icon, descriptionId } = status;
    const nameId = `${descriptionId}-name`;
    const description = descriptionId
      ? `aria-labelledby="${escape(nameId)}" aria-describedby="${escape(descriptionId)}"`
      : `title="${escape(title)}"`;
    const text = escape(label);
    const name = github
      ? text.replace(
          /\S+$/,
          (word) =>
            `<span style="display:inline-block;max-width:100%">${word}&nbsp;${window.issueGroupUI.sourceIcon('github')}</span>`
        )
      : text;
    return `<a href="${escape(href)}" class="issue-row${className}" ${description}${attributes}>${icon}<span class="issue-name"${descriptionId ? ` id="${escape(nameId)}"` : ''}><span class="issue-title-text">${name}</span> ${extra}</span></a>`;
  }

  function sidebarIssueDragAttributes(issue) {
    const id = escape(issue.id);
    const draggable = issue.bossBatchAssignable || (issue.status !== 'closed' && !issue.readOnly && !issue.activeBlock);
    return ` data-issue="${id}"${issue.isMaster ? ` data-issue-master-drop="${id}"` : ''}${issue.bossBatchDrop ? ` data-issue-boss-batch-drop="${id}"` : ''} draggable="${Boolean(draggable)}"`;
  }

  function renderSidebar() {
    if (state.draggedIssueId) return;
    void updateProjectActions();
    observeGitHubFolders();
    renderSearchResults();
    const matches = (issue) => !state.badgeFilter || issue.badges?.includes(state.badgeFilter);
    const issues = (state.index.issues || []).filter(matches);
    const filtering = state.badgeFilter;
    const folders = [
      ...new Set([...(state.index.folders || []), ...issues.map((issue) => issue.folder).filter(Boolean)]),
    ];
    const { issueGroups, issueBadges } = window.issueGroupUI;
    const row = (issue, collectionId, subIssue, shortcuts) => {
      const master = progressMaster(issue);
      const locked = master && !master.subIssueOrder;
      const selected = issue.id === state.issueId;
      const dragSelection = sidebarDrag.isSelected(issue.id) ? ' data-drag-selected' : '';
      const row = sidebarIssueLink({
        href: `?issue=${encodeURIComponent(issue.id)}`,
        title: issue.title,
        label: issue.issueNumber ? `#${issue.issueNumber} - ${issue.title}` : issue.title,
        status: issueStatusIndicator(issue, master, `${collectionId}-status-${issue.id}`),
        github: issue.github,
        extra:
          backlogBadge(issue, issue.runWait) +
          issueBadges(issue, true) +
          issueInputLabel(issue) +
          acceptanceLine(issue.acceptance),
        className: selected ? ' selected' : '',
        attributes:
          sidebarIssueDragAttributes(issue) +
          ` data-issue-folder="${escape(issue.folder || '')}"${dragSelection}` +
          (subIssue ? ' data-sub-issue' : '') +
          (selected ? ' aria-current="page"' : ''),
      });
      const content = locked
        ? `<div class="sidebar-folder-row" data-sidebar-issue-with-lock="${subIssue ? 'child' : 'standalone'}">${progressLock(issue, master)}${row}</div>`
        : row;
      return sidebarRunWait(issue, shortcuts ? sidebarIssueShortcuts(content, { issue: issue.id }) : content);
    };
    const rows = (items, collectionId, shortcuts = false) =>
      issueGroups(items, state.attentionFirst)
        .map(
          ({ issue, children }) =>
            row(issue, collectionId, false, shortcuts) +
            children.map((child) => row(child, collectionId, true, shortcuts)).join('')
        )
        .join('');

    const groups = folders
      .map((folder) => {
        if (githubRepository(folder)) return githubSidebarFolder(folder, filtering);
        const children = issues
          .filter((issue) => issue.folder === folder && issue.status !== 'closed')
          .sort((a, b) => (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0) || b.id.localeCompare(a.id));
        if (filtering && children.length === 0) return '';
        const collapsed = sidebarCollapsedFolders().has(folder);
        const active = children.find((issue) => issue.activeBlock);
        const name = escape(folder);
        const selected = state.folder === folder;
        const id = 'sidebar-folder-' + encodeURIComponent(folder);
        const list = sidebarIssueList({ id, label: folder, content: rows(children, id, true), hidden: collapsed });
        return `<section class="issue-folder" data-view-key="${escape(id)}"><div class="sidebar-folder-row" data-issue-folder-drop="${name}"><button class="icon-button folder-disclosure" type="button" data-toggle-folder="${name}" aria-label="${collapsed ? 'Expand' : 'Collapse'} ${name}" aria-expanded="${!collapsed}"></button><a href="?folder=${encodeURIComponent(folder)}" class="folder-toggle" data-folder="${name}"${selected ? ' aria-current="page"' : ''}>${active ? activeSpinner(active.activeBlock) : ''}<span class="issue-folder-name">${name}</span><span class="folder-count">${children.length}</span></a>${sidebarScrollToggle(id, folder)}<button class="icon-button sidebar-folder-create" data-create-folder-issue="${name}" aria-label="Create issue in ${name}" title="Create issue in ${name}">＋</button></div>${list}</section>`;
      })
      .join('');
    const closed = issues.filter((issue) => issue.status === 'closed');
    $('inbox-count').textContent = issues.length - closed.length;
    $('migrate-issue-folders').hidden = !(state.index.legacyFolders || []).length;
    const archive = (state.archivedIssues || []).filter(matches);
    const empty = '<p class="sidebar-empty">No matching issues.</p>';
    const collection = (id, name, content, { count, placeholder = empty } = {}) => {
      const listId = id + '-list';
      const list = sidebarIssueList({ id: listId, label: name, content, placeholder });
      const badge = count == null ? '' : `<span class="folder-count">${count}</span>`;
      return `<details id="${id}" class="issue-folder" data-collection data-view-controlled-open${!collapsedCollections().has(id) ? ' open' : ''}><summary class="folder-toggle folder-disclosure" aria-label="${name}">${name}${badge}${sidebarScrollToggle(listId, name)}</summary>${list}</details>`;
    };
    const statusCollections = [
      { id: 'in-progress-issues', name: 'In progress', matches: (issue) => issue.status === 'running' },
      {
        id: 'blocked-status-issues',
        name: 'Blocked',
        matches: (issue) =>
          issue.state !== 'needs-approval' &&
          issue.status !== 'running' &&
          (['blocked', 'need-input'].includes(issue.status) || issue.waitingForApproval),
      },
    ].map(({ id, name, matches }) => {
      const members = issues.filter((issue) => !issue.paused && issue.status !== 'closed' && matches(issue));
      return collection(id, name, rows(members, id), { count: members.length });
    });
    const sidebar = document.createElement('template');
    sidebar.innerHTML =
      statusCollections.join('') +
      issueFolderActions() +
      `<div id="open-issues">${groups || empty}</div>` +
      collection('closed-issues', 'Closed', rows(closed, 'closed-issues')) +
      collection('archived-issues', 'Archived', rows(archive, 'archived-issues'), {
        placeholder: state.archivedIssues ? empty : '<p class="sidebar-empty">Open Archived to load its reports.</p>',
      });
    window.sidebarListResize.prepare(sidebar.content);
    const column = $('issue-list').closest('.sidebar-content');
    const top = column.scrollTop;
    view.render($('issue-list'), sidebar.content, 'flow-sidebar:' + state.index.project);
    column.scrollTop = top;
  }

  function githubSidebarFolder(folder, filtering) {
    const issues = filtering ? [] : (githubSnapshots[folder]?.issues ?? []);
    const name = escape(folder);
    const selected = state.folder === folder ? ' aria-current="page"' : '';
    const repository = githubRepository(folder);
    const id = 'sidebar-folder-' + encodeURIComponent(folder);
    const expanded = state.expandedGitHubFolders.has(folder);
    const content = expanded
      ? issues
          .map((issue) => {
            const destination = { folder, githubIssue: issue.number };
            const href = '?' + new URLSearchParams(destination);
            const issueUrl = window.issueGroupUI.githubIssueUrl(repository, issue.number);
            const workflow = activityIssues.get(issueUrl.toLowerCase());
            const current = workflow && workflow.id === state.issueId;
            const master = workflow && progressMaster(workflow);
            const status = workflow
              ? issueStatusIndicator(workflow, master, `${id}-status-${issue.number}`)
              : { icon: statusIcon(issue.state === 'closed' ? 'closed' : 'open') };
            const row = sidebarIssueLink({
              href,
              title: issue.title,
              label: `#${issue.number} ${issue.title}`,
              status,
              github: true,
              extra: workflow
                ? window.issueGroupUI.issueBadges(workflow, true) +
                  issueInputLabel(workflow) +
                  acceptanceLine(workflow.acceptance)
                : '',
              className: current ? ' selected' : '',
              attributes:
                ' data-sidebar-github-issue' +
                (current ? ' aria-current="page"' : '') +
                (workflow?.bossBatchAssignable
                  ? ` data-boss-batch-drag-issue="${escape(workflow.id)}" draggable="true"`
                  : ''),
            });
            const content =
              master && !master.subIssueOrder
                ? `<div class="sidebar-folder-row">${progressLock(workflow, master)}${row}</div>`
                : row;
            return sidebarRunWait(workflow, sidebarIssueShortcuts(content, destination));
          })
          .join('')
      : '';
    const list = sidebarIssueList({
      id,
      label: folder,
      content,
      hidden: !expanded,
      placeholder: '<p class="sidebar-empty">No saved issues.</p>',
    });
    const refresh = `<button class="icon-button" type="button" data-refresh-github-sidebar aria-label="Refresh all GitHub folders" title="Refresh all GitHub folders"${refreshingGitHub ? ' disabled' : ''}>↻</button>`;
    return `<section class="issue-folder" data-view-key="${escape(id)}"><div class="sidebar-folder-row" data-issue-folder-drop="${name}"><button class="icon-button folder-disclosure" type="button" data-toggle-github-folder="${name}" aria-label="${expanded ? 'Collapse' : 'Expand'} ${name}" aria-expanded="${expanded}" aria-controls="${escape(id)}"></button><a href="?folder=${encodeURIComponent(folder)}" class="folder-toggle" data-folder="${name}"${selected} aria-label="${name}"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" role="img" aria-label="GitHub folder" focusable="false"><use href="#github-mark"></use></svg><em class="issue-folder-name" title="${name}">${name}</em></a>${sidebarScrollToggle(id, folder)}${refresh}<button class="icon-button sidebar-folder-create" type="button" data-create-folder-issue="${name}" aria-label="Create GitHub issue in ${name}" title="Create GitHub issue in ${name}">＋</button></div>${list}</section>`;
  }

  function isSidebarIssueDraggable(issue) {
    return issue.status !== 'closed' && !issue.readOnly && !issue.activeBlock;
  }

  function canMoveSidebarIssue(id, target, issues = state.index.issues) {
    if (githubIssues.isGitHubRow(id)) return !target?.issueBossBatchDrop && githubIssues.canDrop(target);
    const issue = issues.find((row) => row.id === id);
    if (state.pending || !issue) return false;
    if (target?.issueBossBatchDrop) return Boolean(issue.bossBatchAssignable && target.issueBossBatchDrop !== id);
    if (!target && issue.bossBatchAssignable) return true;
    if (issue.readOnly) return false;
    if (issue.activeBlock && (!issue.groupingStarted || (target && !target.issueMasterDrop))) return false;
    if (!target) return true;
    const folder = target.issueFolderDrop;
    if (folder && githubRepository(folder)) return !issue.folderLocked;
    if (issue.status === 'closed') return false;
    if (target.issueNightDrop !== undefined) return projectHome.canAddNightIssue(issue.id);
    if (target.issueMasterDrop) return canAttachSidebarIssue(issue, target.issueMasterDrop, issues);
    return (
      Boolean(folder) && (issue.masterId || issue.folder !== folder) && (!issue.folderLocked || issue.folder === folder)
    );
  }

  function canAttachSidebarIssue(issue, masterId, issues = state.index.issues) {
    const master = issues.find((row) => row.id === masterId);
    return (
      master?.isMaster &&
      master.id !== issue.id &&
      master.id !== issue.masterId &&
      !master.readOnly &&
      !master.activeBlock &&
      !issue.isMaster &&
      master.folder === issue.folder
    );
  }

  function canMoveSidebarIssueGroup(ids, target, issues = state.index.issues) {
    if (!target.issueFolderDrop && !target.issueMasterDrop) return false;
    return ids.every((id) => {
      const issue = issues.find((row) => row.id === id);
      return issue && isSidebarIssueDraggable(issue) && canMoveSidebarIssue(id, target, issues);
    });
  }

  async function moveSidebarIssue(issueId, target) {
    if (!canMoveSidebarIssue(issueId, target)) return;
    if (target.issueBossBatchDrop) return changeBossBatchMembership('add', target.issueBossBatchDrop, issueId);
    const folder = target.issueFolderDrop;
    if (githubIssues.isGitHubRow(issueId)) return githubIssues.moveRow(issueId, folder);
    if (folder && githubRepository(folder)) {
      const issueIds = folderSelection.issueIds.has(issueId) ? [...folderSelection.issueIds] : [issueId];
      return githubIssues.reviewMove({ folder, issueIds });
    }
    if (target.issueNightDrop !== undefined) return projectHome.addNightIssue(issueId);
    const result = await applySidebarIssueMove(issueId, target, state.index.issues);
    if (!result) return;
    const master = result.issues.find((row) => row.id === target.issueMasterDrop);
    await refreshSidebarIssueMove(folder);
    toast(master ? `Attached issue to ${master.title}.` : `Moved issue to ${folder}.`);
  }

  function applySidebarIssueMove(issueId, target, issues) {
    const folder = target.issueFolderDrop;
    const issue = issues.find((row) => row.id === issueId);
    const master = issues.find((row) => row.id === target.issueMasterDrop);
    const source = issues.find((row) => row.id === issue.masterId);
    if (source) {
      return action(
        'move-grouped-issue',
        {
          issueId: source.id,
          subIssueId: issue.id,
          revision: source.flowRevision,
          folder,
          destinationMaster: master?.id,
          destinationRevision: master?.flowRevision,
        },
        { global: true }
      );
    }
    if (master) {
      return action(
        'folder-attach',
        {
          issueId: master.id,
          subIssueId: issue.id,
          revision: master.flowRevision,
        },
        { global: true }
      );
    }
    return action('folder', { issueId, revision: issue.flowRevision, folder }, { global: true });
  }

  async function changeBossBatchMembership(action, batchIssueId, issueId) {
    if (state.pending) return;
    state.pending = true;
    setBusy(true);
    try {
      await post('boss-batch-membership', {
        action,
        batchIssueId,
        issueId,
        ...(action === 'remove' && { confirmed: true }),
      });
      toast(action === 'add' ? 'Issue added to Boss batch.' : 'Issue removed from Boss batch. Progress was kept.');
    } catch (error) {
      showError(error.message);
    } finally {
      state.pending = false;
      setBusy(false);
      await load(true);
    }
  }

  function refreshSidebarIssueMove(folder) {
    if (folder) sidebarCollapsedFolders().delete(folder);
    return load(true);
  }

  async function moveSidebarIssueGroup(ids, target) {
    const folder = target.issueFolderDrop;
    if (folder && githubRepository(folder)) return githubIssues.reviewMove({ folder, issueIds: ids });
    const moved = [];
    let issues = state.index.issues;
    for (const id of ids) {
      if (!canMoveSidebarIssueGroup([id], target, issues)) break;
      const result = await applySidebarIssueMove(id, target, issues);
      if (!result) break;
      moved.push(id);
      issues = result.issues;
    }
    if (moved.length) await refreshSidebarIssueMove(folder);
    if (moved.length === ids.length) {
      const master = issues.find((row) => row.id === target.issueMasterDrop);
      const count = ids.length === 1 ? 'issue' : `${ids.length} issues`;
      toast(master ? `Attached ${count} to ${master.title}.` : `Moved ${count} to ${folder}.`);
    }
    return moved;
  }

  const sidebarDrag = window.createIssueFolderDrag({
    list: $('app'),
    sidebar: $('issue-list'),
    review: $('github-issue-move-review'),
    canMove: canMoveSidebarIssue,
    canMoveGroup: canMoveSidebarIssueGroup,
    move: moveSidebarIssue,
    moveGroup: moveSidebarIssueGroup,
    dragging: (id) => {
      state.draggedIssueId = id;
    },
  });

  $('delete-sidebar-folder').addEventListener('click', async () => {
    if (state.pending) return;
    const selected = folderLocation();
    state.pending = true;
    $('delete-sidebar-folder').disabled = true;
    try {
      const preview = await json('/api/folder-delete-preview?' + new URLSearchParams(selected));
      if (!preview.canDelete) return toast(preview.reason);
      const installed = preview.installed ? '\nThese installed files are used by Factory.' : '';
      if (!confirm(`Move “${preview.name}” and all its contents to Trash?${installed}`)) return;
      await post('folder-delete', { ...selected, basis: preview.basis });
      window.dispatchEvent(new CustomEvent('factory-folder-deleted', { detail: selected }));
      navigateWorkspace({});
      toast('Moved folder to Trash.');
    } catch (error) {
      showError(error.message);
    } finally {
      state.pending = false;
      $('delete-sidebar-folder').disabled = false;
      void load(true);
    }
  });

  async function loadArchive() {
    try {
      const { issues } = await json('/api/issue-storage?location=archive');
      state.archivedIssues = issues.map((issue) => ({ ...issue, status: 'closed' }));
      renderSidebar();
      renderIncludedIssues(state.view?.issue?.includedIssues);
    } catch (error) {
      toast(error.message);
    }
  }

  window.addEventListener('factory-archive-updated', loadArchive);

  $('issue-list').addEventListener('click', (event) => {
    if (event.target.closest('[data-sidebar-list-toggle]')) return;
    const githubFolder = event.target.closest('[data-toggle-github-folder]');
    if (githubFolder) {
      const folder = githubFolder.dataset.toggleGithubFolder;
      if (!state.expandedGitHubFolders.delete(folder)) state.expandedGitHubFolders.add(folder);
      view.write('flow-expanded-github-folders', [...state.expandedGitHubFolders]);
      renderSidebar();
      $('issue-list')
        .querySelector(`[data-toggle-github-folder="${CSS.escape(folder)}"]`)
        ?.focus();
      return;
    }
    const create = event.target.closest('[data-create-issue-source]');
    if (create) return openIssueFolderDialog(create.dataset.createIssueSource);
    const collection = event.target.closest('summary')?.parentElement;
    if (!collection?.hasAttribute('data-collection')) return;
    if (collection.open) collapsedCollections().add(collection.id);
    else {
      collapsedCollections().delete(collection.id);
      if (collection.id === 'archived-issues') void loadArchive();
    }
    view.write('flow-collapsed-collections', [...state.collapsedCollections]);
  });

  function issueLabel(issue) {
    return `${issue.issueNumber == null ? '' : `#${issue.issueNumber} `}${issue.title ?? issue.id}`;
  }

  function issueLink(issue, indicator) {
    const label = escape(issueLabel(issue));
    const id = indicator?.descriptionId;
    const description = id ? ` aria-label="${label}" aria-describedby="${escape(id)}"` : '';
    return `<a href="?issue=${encodeURIComponent(issue.id)}" data-open-folder-issue="${escape(issue.id)}" data-issue="${escape(issue.id)}" draggable="true"${description}>${id ? indicator.icon + ' ' : ''}${label}</a>`;
  }

  const folderMarkup = new WeakMap();

  function updateFolderMarkup(element, html) {
    if (folderMarkup.get(element) === html) return;
    const field = element.contains(document.activeElement) ? document.activeElement : null;
    view.render(element, html, 'folder:' + state.folder + ':' + element.id);
    folderMarkup.set(element, html);
    if (field?.id) $(field.id)?.focus({ preventScroll: true });
  }

  function folderIssueRow(issue, reason, field, children = '') {
    const check = `<input type="checkbox" name="${field}" value="${escape(issue.id)}" id="${field}-${escape(issue.id)}"${field === 'member' ? (folderSelection.issueIds.has(issue.id) ? ' checked' : '') : ' checked'} aria-label="Select ${escape(issueLabel(issue))}" />`;
    const master = progressMaster(issue);
    const lock = master && !master.subIssueOrder ? progressLock(issue, master) : '';
    const indicator = issueStatusIndicator(issue, master, `folder-${field}-status-${issue.id}`);
    const status = indicator.descriptionId ? '' : indicator.icon;
    return `<li>${check}<div>${lock}${status} ${issueLink(issue, indicator)} ${window.issueGroupUI.issueBadges(issue)}${reason ? `<p>${escape(reason)}</p>` : ''}${children}</div></li>`;
  }

  function folderMemberRows(members, reasons) {
    return window.issueGroupUI
      .issueGroups(members)
      .map(({ issue, children }) =>
        folderIssueRow(
          issue,
          folderIssueStatus(issue, reasons.get(issue.id)),
          'member',
          children.length
            ? `<ul class="folder-issues" data-folder-sub-issues aria-label="Sub-issues">${children.map((child) => folderIssueRow(child, folderIssueStatus(child, reasons.get(child.id)), 'member')).join('')}</ul>`
            : ''
        )
      )
      .join('');
  }

  function folderIssueStatus(issue, reason) {
    return [reason, issue.masterId ? 'Sub-issue' : '', issue.folderLocked ? 'Folder moves restricted' : '']
      .filter(Boolean)
      .join(' · ');
  }

  function folderRun() {
    const runs = state.index.folderRuns || {};
    return Object.hasOwn(runs, state.folder) ? runs[state.folder] : null;
  }

  function renderFolderRun() {
    const report = $('folder-night-report');
    const run = folderRun();
    report.hidden = !run;
    updateFolderMarkup(
      report,
      run
        ? `<h2>Overnight report</h2><p>${escape(words(run.status))} · ${escape(run.finishLine)}</p><ul class="folder-run-results">${run.issues.map((issue) => overnightIssue(issue, run.status)).join('')}</ul>${run.status === 'running' ? '<button class="small-button" type="button" data-folder-command="stop-night">Stop overnight run</button>' : ''}`
        : ''
    );
  }

  function overnightIssue(issue, runStatus) {
    const { status, summary, failedCheck, nextAction, pr, url } = issue;
    const activity = ['running', 'stopping'].includes(runStatus) && issueIndexRow(issue).activity;
    return `<li>${issueLink(issue)} · ${activityMarkup(activity) || escape(words(status))}
      ${summary ? `<p>${escape(summary)}</p>` : ''}
      ${failedCheck ? `<p>Failed check: ${escape(failedCheck)}</p>` : ''}
      ${nextAction ? `<p>${escape(nextAction)}</p>` : ''}
      ${url ? prLink({ url, number: pr }) : ''}</li>`;
  }

  function placeFolderActions(repository) {
    const target = $(repository ? 'github-folder-actions' : 'local-folder-actions');
    if ($('folder-actions').parentElement === target) return;
    const previews = [$('folder-bulk-preview'), $('folder-bulk-results'), $('folder-selection-summary')];
    target.append($('folder-actions'));
    if (repository) target.append(...previews, $('folder-group-form'));
    else {
      $('folder-member-list').before(...previews);
      $('folder-member-list').after($('folder-group-form'));
    }
  }

  function renderGitHubButtons({ count, total, pending }) {
    const closed = folderSelection.view === 'closed';
    const busy = pending || state.pending || state.newActionsPaused;
    const check = $('folder-select-all');
    check.checked = total > 0 && count === total;
    check.indeterminate = count > 0 && count < total;
    check.disabled = !total || pending;
    $('folder-selection-summary').textContent = count ? count + ' selected' : '';
    $('folder-group-reason').hidden = true;
    const bulk = document.querySelector('[data-folder-command="bulk"]');
    bulk.textContent = check.indeterminate ? 'Start selected (' + count + ')' : 'Start all';
    bulk.disabled = busy || closed || !count;
    document.querySelector('[data-folder-command="delete"]').disabled = busy || !count;
    const target = $('github-master-folder');
    $('github-master-target').hidden = closed || count < 2;
    const previous = target.value || state.index.defaultFolder;
    const folders = state.index.folders.filter((folder) => !githubRepository(folder));
    updateFolderMarkup(target, folders.map((folder) => '<option>' + escape(folder) + '</option>').join(''));
    if (folders.includes(previous)) target.value = previous;
    document.querySelector('[data-folder-command="group"]').disabled = busy || closed || count < 2 || !target.value;
  }

  function renderFolderButtons() {
    const github = githubIssues.selection();
    if (github) return renderGitHubButtons(github);
    $('github-master-target').hidden = true;
    const selected = state.index.issues.filter((issue) => folderSelection.issueIds.has(issue.id));
    const count = selected.length;
    $('folder-selection-summary').textContent = count ? `${count} selected` : '';
    const enable = (command, allowed) => {
      document.querySelector(`[data-folder-command="${command}"]`).disabled = !allowed;
    };
    const mayGroup =
      folderSelection.view === 'open' &&
      selected.every((issue) => (issue.groupEligible ?? issue.folderEligible) || issue.groupingStarted) &&
      selected.every((issue) => !issue.masterId);
    const mixed = new Set(selected.map(({ type }) => type === 'investigation')).size > 1;
    const groupReason = $('folder-group-reason');
    groupReason.hidden = folderSelection.view !== 'open' || !mixed;
    groupReason.textContent = groupReason.hidden
      ? ''
      : 'A master cannot mix investigative and non-investigative sub-issues.';
    enable('group', count >= 2 && mayGroup && !mixed);
    const visible = folderMembers();
    const selectedVisible = visible.filter((issue) => folderSelection.issueIds.has(issue.id)).length;
    const all = visible.length > 0 && selectedVisible === visible.length;
    const checkbox = $('folder-select-all');
    checkbox.checked = all;
    checkbox.indeterminate = selectedVisible > 0 && !all;
    checkbox.disabled = !visible.length;
    const bulk = document.querySelector('[data-folder-command="bulk"]');
    const verb = folderSelection.view === 'closed' ? 'Archive' : 'Start';
    bulk.textContent = all || !selectedVisible ? `${verb} all` : `${verb} selected (${selectedVisible})`;
    bulk.disabled = !selectedVisible || state.pending || (folderSelection.view === 'open' && state.newActionsPaused);
    enable('delete', selected.some(folderIssueInView) && !state.pending && !state.newActionsPaused);
    document.querySelector('[data-folder-command="recommend"]').disabled = folderSelection.view !== 'open';
    $('folder-scan-form').hidden = folderSelection.view !== 'open';
    $('folder-scan-review').querySelector('button[type="submit"]').disabled = !document.querySelector(
      '#folder-scan-list input:checked'
    );
  }

  function folderIssueInView(issue) {
    return issue.folder === state.folder && (issue.status === 'closed') === (folderSelection.view === 'closed');
  }

  function folderMembers() {
    const query = folderSelection.query.toLowerCase();
    return state.index.issues.filter(
      (issue) =>
        folderIssueInView(issue) &&
        (folderSelection.matches
          ? folderSelection.matches.has(issue.id)
          : `${issue.title} ${issue.issueNumber || ''}`.toLowerCase().includes(query))
    );
  }

  function renderFolderDeletionBlocked(blocked, labels) {
    const section = $('folder-delete-blocked');
    section.hidden = !blocked.length;
    section.querySelector('ul').innerHTML = blocked
      .map(
        ({ id, reason }) =>
          `<li><details><summary>${escape(labels.get(id) || id)}</summary><p>${escape(reason)}</p></details></li>`
      )
      .join('');
  }

  function reviewFolderDeletion() {
    const selection = folderSelection;
    const issues = state.index.issues.filter((issue) => selection.issueIds.has(issue.id) && folderIssueInView(issue));
    return reviewIssueDeletion(issues, selection);
  }

  async function reviewIssueDeletion(issues, selection) {
    const selected = issues.map(({ id }) => ({ id, location: 'open' }));
    if (!selected.length) return;
    const dialog = $('folder-delete-issues');
    const status = $('folder-delete-status');
    const eligible = $('folder-delete-eligible');
    const confirm = $('folder-delete-confirm');
    const dismiss = $('folder-delete-dismiss');
    const review = (folderDeletionReview = Symbol());
    const entries = new Map(issues.map((issue) => [issue.id, issue]));
    const labels = new Map(issues.map((issue) => [issue.id, issueLabel(issue)]));
    $('folder-delete-issues-heading').textContent =
      selection && githubIssues.selection()
        ? 'Delete Factory workflows only · GitHub issues will remain'
        : selection
          ? 'Permanently delete selected issues'
          : 'Permanently delete issue';
    status.textContent = 'Checking the selected issues…';
    eligible.hidden = true;
    confirm.hidden = true;
    confirm.onclick = null;
    dismiss.textContent = 'Cancel';
    renderFolderDeletionBlocked([], labels);
    dialog.showModal();
    try {
      const preview = await post('project-issue-deletion', { action: 'preview', partial: true, selected });
      if (!dialog.open || review !== folderDeletionReview) return;
      for (const { id, title } of preview.issues) labels.set(id, issueLabel({ ...entries.get(id), title }));
      const rewindsIssue = preview.issues.some(({ rewind, killedBossBatch }) => rewind && !killedBossBatch);
      const rewindsBatch = preview.issues.some(({ rewind, killedBossBatch }) => rewind && killedBossBatch);
      status.textContent = preview.issues.length
        ? 'This permanently deletes the listed issues and any evidence Factory verifies is no longer referenced.' +
          (rewindsIssue ? ' Review the listed Rewind actions before deleting.' : '') +
          (rewindsBatch
            ? ' Review the listed batch Rewind actions before deleting. Factory keeps member issues and integration branches needed by retained contributions.'
            : '')
        : 'None of the selected issues can be deleted.';
      eligible.querySelector('ul').innerHTML = preview.issues
        .map(
          ({ id, masterTitle, rewind, summary }) =>
            `<li>${escape(labels.get(id))}${rewind ? ' · Rewind before deletion<pre>' + escape(summary) + '</pre>' : ''}${masterTitle ? ` · Removed from ${escape(masterTitle)}` : ''}</li>`
        )
        .join('');
      eligible.hidden = confirm.hidden = !preview.issues.length;
      renderFolderDeletionBlocked(preview.blocked, labels);
      confirm.onclick = () => {
        if (selection ? selection !== folderSelection : state.issueId !== selected[0].id) {
          status.textContent = 'The current view changed. Review the selection before deleting.';
          confirm.hidden = true;
          return;
        }
        confirm.onclick = null;
        const confirmed = preview.issues.map(({ id, basis, masterId }) => ({ id, location: 'open', basis, masterId }));
        void applyIssueDeletion(selection, confirmed, preview.blocked, labels);
      };
    } catch (error) {
      if (dialog.open && review === folderDeletionReview)
        status.textContent = 'Permanent Delete review failed. ' + error.message;
    }
  }

  async function applyIssueDeletion(selection, selected, blocked, labels) {
    const dialog = $('folder-delete-issues');
    const status = $('folder-delete-status');
    const dismiss = $('folder-delete-dismiss');
    $('folder-delete-confirm').hidden = true;
    $('folder-delete-eligible').hidden = true;
    dismiss.disabled = true;
    status.textContent = 'Accepting deletion request…';
    try {
      const {
        accepted,
        actionId,
        reason,
        blocked: rejected,
      } = await post('project-issue-deletion', {
        action: 'delete',
        partial: true,
        background: true,
        selected,
      });
      if (!accepted.length) {
        status.textContent = reason
          ? 'Permanent Delete could not start. ' + reason
          : 'None of the selected issues can be deleted.';
        renderFolderDeletionBlocked([...blocked, ...rejected], labels);
        return;
      }
      const pending = new Set(accepted);
      for (const id of pending) selection?.issueIds.delete(id);
      if (selection === folderSelection && githubIssues.selection()) githubIssues.selectNumbers([]);
      state.sidebarRevision++;
      state.index.issues = state.index.issues.filter(({ id }) => !pending.has(id));
      dialog.close();
      if (pending.has(state.issueId)) selectIssue(null);
      else {
        render();
        void load(true);
      }
      toast('Deletion started. See Actions for progress.');
      void window.followDeletion(actionId, labels, requestServerControl, () => load(true));
    } catch (error) {
      status.textContent = 'Permanent Delete could not start. ' + error.message;
    } finally {
      dismiss.disabled = false;
      if (dialog.open) {
        dismiss.textContent = 'Dismiss';
        dismiss.focus();
      }
    }
  }

  function renderFolderBulk() {
    const preview = folderSelection.bulk;
    const verb = folderSelection.view === 'closed' ? 'Archive' : 'Start';
    $('folder-bulk-preview').hidden = !preview;
    updateFolderMarkup(
      $('folder-bulk-preview'),
      preview
        ? `<h2>Review ${verb.toLowerCase()}</h2><ul>${(preview.issues || []).map((issue) => `<li>${issueLink(issue)}${issue.reason ? `<p>${escape(issue.reason)}</p>` : ''}</li>`).join('')}</ul><div class="folder-controls"><button type="button" class="primary-button" data-folder-command="run-bulk">${verb} selected issues</button><button type="button" class="small-button" data-folder-command="cancel-bulk">Cancel</button></div>`
        : ''
    );
    const results = folderSelection.bulkResults;
    $('folder-bulk-results').hidden = !results;
    updateFolderMarkup(
      $('folder-bulk-results'),
      results
        ? `<h2>Action results</h2><ul>${results
            .map((result) => {
              const issue = state.index.issues.find(({ id }) => id === result.id) || { id: result.id };
              return `<li>${issueLink(issue)} · ${escape(result.status)}${result.error ? `<p>${escape(result.error)}</p>` : ''}</li>`;
            })
            .join('')}</ul>`
        : ''
    );
  }

  async function previewFolderBulk(issueIds) {
    const preview = await folderAction('folder-bulk-preview', {
      folder: state.folder,
      view: folderSelection.view,
      issueIds:
        issueIds ??
        folderMembers()
          .filter((issue) => folderSelection.issueIds.has(issue.id))
          .map(({ id }) => id),
    });
    if (!preview) return;
    folderSelection.bulk = preview;
    folderSelection.bulkResults = null;
    renderFolderWorkspace();
  }

  async function runFolderBulk() {
    if (!folderSelection.bulk) return;
    const result = await folderAction('folder-bulk-run', { previewId: folderSelection.bulk.id });
    if (!result) return;
    if (githubIssues.selection()) githubIssues.selectNumbers([]);
    folderSelection.bulkResults = result.results;
    folderSelection.bulk = null;
    folderSelection.issueIds.clear();
    await load(true);
    renderFolderWorkspace();
  }

  async function searchFolderAI() {
    const query = $('folder-search-query').value.trim();
    if (!query) return;
    const selection = folderSelection;
    $('folder-search-status').hidden = false;
    $('folder-search-status').textContent = 'Searching all issues in this view…';
    const result = await folderAction('folder-ai-search', { folder: state.folder, view: selection.view, query });
    if (!result || selection !== folderSelection) return;
    selection.matches = new Map((result.matches || []).map(({ id, reason }) => [id, reason]));
    selection.query = '';
    $('folder-search-status').textContent = `${selection.matches.size} matching issues. Selection unchanged.`;
    renderFolderWorkspace();
  }

  async function loadFolderStrategies() {
    const folder = state.folder;
    if (!folder || githubRepository(folder) || folderConfig?.kind === 'broken' || strategyFolder === folder) return;
    strategyFolder = folder;
    try {
      const result = await json('/api/folder-strategies?' + new URLSearchParams({ folder }));
      if (state.folder !== folder) return;
      const select = $('folder-selection-strategy');
      select.innerHTML = result.strategies
        .map(({ id, name }) => `<option value="${escape(id)}">${escape(name)}</option>`)
        .join('');
      select.value = result.selected;
    } catch (error) {
      strategyFolder = null;
      showError(error.message);
    }
  }

  async function changeFolderStrategy(copy) {
    if (!state.folder || state.pending) return;
    try {
      const result = await post('folder-strategies', {
        folder: state.folder,
        action: copy ? 'copy' : 'select',
        strategy: $('folder-selection-strategy').value,
        revision: folderConfig?.revision,
      });
      strategyFolder = null;
      if (result.strategies) {
        $('folder-selection-strategy').innerHTML = result.strategies
          .map(({ id, name }) => `<option value="${escape(id)}">${escape(name)}</option>`)
          .join('');
        $('folder-selection-strategy').value = result.selected;
      }
      await folderSettingsUI.refresh();
      toast(copy ? 'Selection strategy copied to your user folder.' : 'Selection strategy saved.');
    } catch (error) {
      showError(error.message);
    }
  }

  function renderIssueSettings() {
    const view = state.view;
    if (!view) return;
    const settings = view.issueSettings;
    if (!settings) return;
    issueOwnershipUI.render(view.issue, view.storeStatus?.unavailable).catch((error) => showError(error.message));
    const fields = settings.fields || [];
    const values = settings.values || {};
    $('issue-settings-form').querySelector('button[type="submit"]').disabled = Boolean(settings.frozen);
    $('issue-settings').title = settings.frozen ? 'Settings are retained for the started run.' : '';
    updateFolderMarkup(
      $('issue-settings-fields'),
      fields
        .filter(({ key }) => ['branch', 'skill', 'model', 'effort'].includes(key))
        .map((field) =>
          window.factorySettingField(
            field,
            {
              raw: settings.overrides?.[field.key] || 'default',
              value: values[field.key],
              source: settings.sources?.[field.key],
            },
            'issue-setting',
            settings.frozen
          )
        )
        .join('')
    );
    window.factoryAgentOptions($('issue-settings-fields'));
  }

  function missingFolder() {
    return state.folder && !state.fileFolder && state.index.project && !state.index.folders.includes(state.folder);
  }

  function renderFolderWorkspace() {
    const workspace = $('folder-workspace');
    const selected = Boolean(state.folder || state.fileFolder);
    const missing = missingFolder();
    workspace.hidden = !selected;
    workspace.closest('.workspace').classList.toggle('folder-open', selected);
    workspace.closest('.workspace').querySelector('.inspector').hidden = selected;
    $('graph-scroll').hidden = selected || Boolean(state.view?.masterRun?.child);
    $('graph-region').hidden = selected;
    const repository = !missing && githubRepository(state.folder);
    placeFolderActions(repository);
    githubIssues.setFolder(state.folder, repository);
    $('issue-folder-content').hidden = !state.folder || missing || Boolean(repository);
    renderFolderDiscuss();
    renderFolderChat(selected && !missing);
    if (!selected) return;
    const title = $('folder-workspace-title');
    title.textContent = folderConfig?.folder?.label || state.fileFolder?.name || state.folder;
    title.toggleAttribute('data-github-backed', Boolean(repository));
    if (missing) return;
    folderSettingsUI.setLocation(folderLocation());
    if (repository) {
      $('folder-group-form').hidden = !folderSelection.group;
      renderFolderBulk();
      renderFolderButtons();
      return;
    }
    $('issue-folder-content').hidden = !state.folder || folderConfig?.kind === 'plain';
    if (!state.folder || folderConfig?.kind === 'plain') return;
    const { issues, folders } = state.index;
    const members = folderMembers();
    const reasons = new Map(
      folderSelection.matches || folderSelection.selection?.candidates.map(({ id, reason }) => [id, reason])
    );
    updateFolderMarkup(
      $('folder-member-list'),
      folderMemberRows(members, reasons) || '<li class="muted">No issues in this folder.</li>'
    );
    const source = $('folder-scan-source');
    const lastSource = source.value;
    updateFolderMarkup(
      source,
      '<option value="">All open issues</option>' +
        folders
          .filter((folder) => folder !== state.folder)
          .map((folder) => `<option value="${escape(folder)}">${escape(folder)}</option>`)
          .join('')
    );
    source.value = [...source.options].some((option) => option.value === lastSource) ? lastSource : '';
    const scan = folderSelection.scan;
    $('folder-scan-review').hidden = !scan;
    updateFolderMarkup(
      $('folder-scan-list'),
      (scan?.candidates || [])
        .map(({ id, reason }) => folderIssueRow(issues.find((issue) => issue.id === id) || { id }, reason, 'candidate'))
        .join('')
    );
    $('folder-group-form').hidden = !folderSelection.group;
    renderFolderBulk();
    renderFolderRun();
    renderFolderButtons();
  }

  function renderAttachChoice() {
    const form = $('issue-attach-form');
    const choice = $('issue-attach-choice');
    const candidate = state.index.issues.find(({ id }) => id === choice.value);
    const investigative = state.view?.grouping?.investigative;
    const incompatible = candidate && (candidate.type === 'investigation') !== investigative;
    const reason = $('issue-attach-reason');
    reason.hidden = !incompatible;
    reason.textContent = !incompatible
      ? ''
      : investigative
        ? 'Investigation masters accept only investigative sub-issues.'
        : 'Non-investigation masters accept only non-investigative sub-issues.';
    const attach = form.querySelector('button');
    attach.textContent = candidate?.state === 'needs-approval' ? 'Approve and attach' : 'Attach sub-issue';
    attach.disabled = form.hidden || !candidate || incompatible;
  }

  function renderIssueAttachment(grouping) {
    const form = $('issue-attach-form');
    const choice = $('issue-attach-choice');
    const detached = new Set(grouping?.detachedChildren?.map(({ id }) => id));
    const candidates = grouping?.canAttach
      ? state.index.issues.filter(
          (issue) =>
            issue.folder === state.view.flow.folder &&
            (issue.groupEligible || (issue.groupingStarted && !issue.masterId)) &&
            !detached.has(issue.id)
        )
      : [];
    form.hidden = !candidates.length;
    const selected = form.dataset.issue === state.issueId ? choice.value : '';
    form.dataset.issue = state.issueId || '';
    updateFolderMarkup(
      choice,
      '<option value="">Choose an issue</option>' +
        candidates.map((issue) => `<option value="${escape(issue.id)}">${escape(issueLabel(issue))}</option>`).join('')
    );
    choice.value = candidates.some(({ id }) => id === selected) ? selected : '';
    renderAttachChoice();
  }

  function masterSection(title, body) {
    if (activeBlock()?.kind !== 'merge') return `<h2>${title}</h2>${body}`;
    return `<details data-preserve="${escape(state.issueId)}-${title}"><summary>${title}</summary>${body}</details>`;
  }

  const preservation = preservationUI({ $, escape, postFlowAction, action, selectIssue, load, showError });
  function renderIssueGrouping() {
    preservation.issue(state.view?.issue ?? {}, state.view?.flow?.pendingGroupingCleanup);
    const panel = $('issue-grouping');
    const grouping = state.view?.grouping;
    const masterDrop = document.querySelector('.flow-main');
    if (state.view?.issue?.isMaster) masterDrop.dataset.issueMasterDrop = state.view.issue.id;
    else delete masterDrop.dataset.issueMasterDrop;
    renderIssueAttachment(grouping);
    const { master, children, reasoning, formerMasters, detachedChildren, canReattach, canReorder } = grouping || {};
    const masterRow = $('issue-master');
    masterRow.hidden = !master;
    updateFolderMarkup(
      masterRow,
      master
        ? `<span>Master issue: ${issueLink(master)}</span><button class="small-button" type="button" id="remove-issue-master"${master.canDetach ? '' : ' disabled'}>Remove</button>`
        : ''
    );
    const subIssues = $('issue-sub-issues');
    subIssues.hidden = !children?.length;
    updateFolderMarkup(
      subIssues,
      (children || [])
        .map(
          (child) =>
            `<li data-ordered-child="${escape(child.id)}" draggable="${Boolean(canReorder)}">${issueProgress(issueIndexRow(child))}${issueLink(child)}<button class="icon-button sub-issue-remove" type="button" data-detach-action="folder-detach" data-detach-sub-issue="${escape(child.id)}" aria-label="Remove ${escape(issueLabel(child))}"${child.canDetach ? '' : ' disabled'}>×</button></li>`
        )
        .join('')
    );
    panel.hidden = !children?.length && !formerMasters?.length && !detachedChildren?.length;
    const groupReasons = new Map(reasoning?.map(({ id, reason }) => [id, reason]));
    const html = [];
    for (const formerMaster of formerMasters || [])
      html.push(`<p>Earlier work and evidence in ${issueLink(formerMaster)}</p>`);
    if (children?.length) {
      html.push(
        masterSection(
          'Sub-issue proof',
          `<ul class="folder-run-results">${children
            .map((child) => renderSubIssue(child, groupReasons.get(child.id)))
            .join('')}</ul>`
        )
      );
    }
    if (detachedChildren?.length) {
      html.push(
        `<details><summary>Detached sub-issues</summary><ul class="folder-run-results">${detachedChildren
          .map(
            (child) =>
              `<li>${issueLink(child)} ${canReattach ? `<button class="small-button" type="button" data-reattach-sub-issue="${escape(child.id)}">Attach again</button>` : ''}</li>`
          )
          .join('')}</ul></details>`
      );
    }
    updateFolderMarkup(panel, html.join(''));
  }

  function renderMasterRun() {
    const panel = $('master-run-progress');
    const run = state.view?.masterRun;
    panel.hidden = !run;
    if (!run) return;
    renderMasterDelivery(run);
    const message = run.masterId ? 'No updates tagged for this sub-issue.' : 'No commentary yet.';
    $('master-run-feed').hidden = !run.commentary;
    if (!run.commentary) return;
    const content = run.commentary.length
      ? `<ol class="master-run-commentary" id="master-run-commentary">${run.commentary.map(masterCommentaryEntry).join('')}</ol>`
      : `<p class="muted" id="master-run-empty">${message}</p>`;
    updateFolderMarkup(
      $('master-run-feed'),
      masterSection('Codex progress', `<div role="log" aria-label="Codex commentary">${content}</div>`)
    );
  }

  function renderAttachedIssueSummary(child) {
    const summary = $('attached-issue-summary');
    summary.hidden = !child;
    if (!child) return;
    const { wording, requestedProof, proof, requirements } = child;
    const verdict = { passed: 'Passed', failed: 'Unmet' }[proof?.status];
    const checks = requirements.map(
      ({ check, status, reason }) =>
        `<li><strong>${status === 'satisfied' ? 'Satisfied' : 'Outstanding'}</strong> · ${escape(check)}${reason ? ` · ${escape(reason)}` : ''}</li>`
    );
    updateFolderMarkup(
      summary,
      `<h2>Request</h2><p>${escape(wording ?? '')}</p>
        ${requestedProof ? `<h3>Requested proof</h3><p>${escape(requestedProof)}</p>` : ''}
        <h3>Proof status</h3>
        ${verdict ? `<p><strong>${verdict}</strong>${proof.observation ? ` · ${escape(proof.observation)}` : ''}</p>` : ''}
        ${checks.length ? `<ul>${checks.join('')}</ul>` : verdict ? '' : '<p>Pending</p>'}`
    );
  }

  function renderMasterDelivery({ masterId, status, activity }) {
    const delivery = $('master-run-delivery');
    delivery.hidden = !masterId;
    if (!masterId) return;
    const master = issueIndexRow({ id: masterId });
    const summary = delivery.querySelector('[data-master-delivery]');
    const fallback = executionStatuses[status]?.label || words(status).replace(/^./, (letter) => letter.toUpperCase());
    view.render(summary, activityMarkup(activity || master.activity) || escape(fallback));
    delivery.querySelector(':scope > a').href = '/?issue=' + encodeURIComponent(masterId) + '#master-run-progress';
  }

  function masterCommentaryEntry({ kind, label, text }) {
    const heading = label || (kind === 'progress' ? '' : kind);
    return `<li data-codex-commentary>${heading ? `<strong>${escape(heading)}</strong> ` : ''}${escape(text)}</li>`;
  }

  const subIssueList = $('issue-sub-issues');
  let draggedChild;
  subIssueList.addEventListener('dragstart', (event) => {
    const row = event.target.closest('[data-ordered-child][draggable="true"]');
    if (!row) return;
    draggedChild = row.dataset.orderedChild;
    event.dataTransfer.setData('text/plain', draggedChild);
    event.stopPropagation();
  });
  subIssueList.addEventListener('dragend', () => {
    draggedChild = null;
  });
  subIssueList.addEventListener('dragover', (event) => {
    if (draggedChild && event.target.closest('[data-ordered-child][draggable="true"]')) event.preventDefault();
  });
  subIssueList.addEventListener('drop', (event) => {
    const row = event.target.closest('[data-ordered-child][draggable="true"]');
    if (!row || !draggedChild || row.dataset.orderedChild === draggedChild) return;
    event.preventDefault();
    event.stopPropagation();
    const ids = state.view.grouping.children.map(({ id }) => id);
    const target = ids.indexOf(row.dataset.orderedChild);
    ids.splice(ids.indexOf(draggedChild), 1);
    ids.splice(target, 0, draggedChild);
    draggedChild = null;
    void action('folder-reorder', { issueIds: ids });
  });

  function renderSubIssue(child, reason) {
    const { requestedProof, proof, nextAction, canDetach, requirements = [] } = child;
    const liveProof = requirements
      .map(
        ({ check, status, reason }) =>
          `<p>${status === 'satisfied' ? 'Satisfied' : 'Outstanding proof'}: ${escape(check)}${reason ? ` · ${escape(reason)}` : ''}</p>`
      )
      .join('');
    const blocked = child.badges?.includes('blocked');
    const detachAction = blocked ? 'folder-detach-blocked' : 'folder-detach';
    const detachLabel = blocked
      ? 'Detach blocked child'
      : proof?.status === 'failed'
        ? 'Detach and fix separately'
        : 'Detach';
    return `<li data-group-child="${escape(child.id)}">${issueProgress(issueIndexRow(child))}${issueLink(child)} ${window.issueGroupUI.issueBadges(child)}${reason ? `<p>${escape(reason)}</p>` : ''}${requestedProof ? `<p>Requested proof: ${escape(requestedProof)}</p>` : ''}${proof ? `<p>${proof.status === 'passed' ? 'Passed' : 'Unmet'}: ${escape(proof.observation)}</p>` : ''}${liveProof}${nextAction ? `<p>${escape(nextAction)}</p>` : ''}<div class="folder-controls">${proof?.status === 'failed' ? '<button class="small-button" type="button" data-group-play>Continue on the master</button>' : ''}${(blocked ? child.canDetachBlocked : canDetach) ? `<button class="icon-button sub-issue-remove" type="button" data-detach-action="${detachAction}" data-detach-sub-issue="${escape(child.id)}" aria-label="${escape(detachLabel + ' ' + issueLabel(child))}" title="${escape(detachLabel)}">×</button>` : ''}</div></li>`;
  }

  const annotationTitles = {
    comment: 'Comment',
    reference: 'Reference',
    'contains-sub-issue': 'Contains sub-issue',
    dependency: 'Depends on',
    'review-hold': 'Retains for review',
    'factory-version': 'Requires Factory version',
  };
  const versionStatusLabels = {
    available: 'Available on this runner',
    'restart-or-deploy': 'Restart or deployment required',
    unknown: 'Availability unknown',
  };
  const issueTargetKinds = new Set(['dependency', 'review-hold']);
  const annotationIssue = (id) => state.index.issues.find((issue) => issue.id === id) || { id };

  function requirementMarkup({ requiredVersion, runtime }) {
    const status = runtime
      ? `<p>Running revision <code>${escape(runtime.revision || 'Unknown')}</code> · ${escape(versionStatusLabels[runtime.status])}</p>`
      : '';
    return `<strong>Requires Factory version</strong> <code>${escape(requiredVersion)}</code>${status}`;
  }

  function restartRequirement(required) {
    return required ? '<p>Requires Factory restart after merge</p>' : '';
  }

  function annotationRow(annotation, attachment) {
    const { id, author, type, label, createdAt, relatedIssueId, targetIssueId, cleared } = annotation;
    const title = type === 'label' ? window.issueGroupUI.badgeLabels[label] : annotationTitles[type];
    const byline = (actor, at) =>
      `${escape(actor.kind)} ${escape(actor.id)} · <time datetime="${escape(at)}" title="${escape(at)}">${escape(date(at))}</time>`;
    const body = type === 'comment' ? annotation.text : annotation.note;
    const linkedId = targetIssueId || relatedIssueId;
    const linkLabel = type === 'dependency' ? 'Prerequisite' : targetIssueId ? 'Target issue' : 'Related issue';
    const heading = type === 'factory-version' ? requirementMarkup(annotation) : `<strong>${escape(title)}</strong>`;
    const action = type === 'review-hold' ? 'Release review hold' : 'Clear';
    const clearButton =
      type === 'contains-sub-issue'
        ? ''
        : `<button class="small-button" type="button" data-clear-annotation="${escape(id)}">${action}</button>`;
    return `<li data-annotation-id="${escape(id)}">${heading}${restartRequirement(annotation.requireRestart)} <span>${byline(author, createdAt)}</span>${body ? `<p>${escape(body)}</p>` : ''}${linkedId ? `<p>${linkLabel} ${issueLink(annotationIssue(linkedId))}</p>` : ''}${cleared ? `<p>Cleared by ${byline(cleared.by, cleared.at)}</p>` : clearButton}${attachment ? `<ul aria-label="Factory version requirement">${annotationRow(attachment)}</ul>` : ''}</li>`;
  }

  function incomingReferenceRow({ id, issueId, title, issueNumber, type, note, requirement, requireRestart }) {
    const source = issueLink({ id: issueId, title, issueNumber });
    const heading = type === 'dependency' ? 'Dependent' : annotationTitles[type];
    return `<li data-incoming-reference="${escape(id)}"><strong>${escape(heading)}</strong> from ${source}${restartRequirement(requireRestart)}${note ? `<p>${escape(note)}</p>` : ''}${requirement ? `<div>${requirementMarkup(requirement)}</div>` : ''}</li>`;
  }

  function syncAnnotationForm() {
    const form = $('issue-annotation-form');
    const kind = form.elements.kind.value;
    const version = kind === 'factory-version';
    const targetsIssue = issueTargetKinds.has(kind);
    const textLabels = {
      comment: 'Comment',
      'review-hold': 'Review attempt or evidence (optional)',
      'factory-version': 'Version tag or commit',
    };
    $('issue-annotation-text-label').textContent = textLabels[kind] || 'Note (optional)';
    $('issue-annotation-related-label').textContent = targetsIssue
      ? 'Target issue number or ID'
      : 'Related issue ID (optional)';
    $('issue-annotation-restart-field').hidden = kind !== 'dependency';
    form.elements.requireRestart.disabled = kind !== 'dependency';
    $('issue-annotation-related-field').hidden = version;
    $('issue-annotation-dependency-field').hidden = !version;
    form.elements.content.required = kind === 'comment' || version;
    form.elements.relatedIssueId.disabled = version;
    form.elements.relatedIssueId.required = targetsIssue;
    form.elements.dependencyId.disabled = !version;
    form.elements.dependencyId.required = version;
  }

  function annotationDependencies(active) {
    const attachments = new Map(
      active.filter(({ type }) => type === 'factory-version').map((record) => [record.dependencyId, record])
    );
    const choices = active
      .filter(({ type, id }) => type === 'dependency' && !attachments.has(id))
      .map(
        ({ id, targetIssueId }) =>
          `<option value="${escape(id)}">${escape(issueLabel(annotationIssue(targetIssueId)))}</option>`
      );
    const prompt = choices.length ? 'Choose a dependency' : 'No dependency without a version requirement';
    updateFolderMarkup(
      $('issue-annotation-form').elements.dependencyId,
      `<option value="">${prompt}</option>` + choices.join('')
    );
    return attachments;
  }

  function renderIssueAnnotations(issue) {
    const panel = $('issue-annotations');
    if (panel.dataset.issue !== (issue?.id || '')) {
      panel.dataset.issue = issue?.id || '';
      $('issue-annotation-history').open = false;
      $('issue-annotation-error').hidden = true;
      $('issue-annotation-form').reset();
      syncAnnotationForm();
    }
    const annotations = state.view?.annotations || [];
    const active = annotations.filter(({ cleared }) => !cleared);
    const attachments = annotationDependencies(active);
    const history = annotations.filter(({ cleared }) => cleared);
    const investigate = issue?.badges?.includes('investigate') && !active.some(({ label }) => label === 'investigate');
    const warning = state.view?.annotationsWarning;
    $('issue-annotation-warning').hidden = !warning;
    $('issue-annotation-warning').textContent = warning || '';
    const incoming = state.view?.incomingReferences || [];
    $('incoming-issue-references').hidden = !incoming.length;
    updateFolderMarkup($('incoming-issue-reference-list'), incoming.map(incomingReferenceRow).join(''));
    $('issue-annotation-history').hidden = !history.length;
    updateFolderMarkup(
      $('active-issue-annotations'),
      (investigate ? '<li data-annotation-label="investigate"><strong>Investigate</strong></li>' : '') +
        active
          .filter(({ type }) => type !== 'factory-version')
          .map((record) => annotationRow(record, attachments.get(record.id)))
          .join('')
    );
    updateFolderMarkup($('cleared-issue-annotations'), history.map((record) => annotationRow(record)).join(''));
    $('issue-annotation-fields').disabled = state.annotationSaving;
    $('active-issue-annotations').inert = state.annotationSaving;
  }

  async function saveAnnotation(fields) {
    const issueId = state.view?.issue?.id;
    if (!issueId || state.annotationSaving) return;
    state.annotationSaving = true;
    $('issue-annotation-error').hidden = true;
    renderIssueAnnotations(state.view.issue);
    const isAdd = fields.action === 'add';
    const submission = JSON.stringify([issueId, fields]);
    try {
      if (isAdd && !state.annotationSubmissions.has(submission)) {
        state.annotationSubmissions.set(submission, crypto.randomUUID());
      }
      const annotationId = isAdd ? state.annotationSubmissions.get(submission) : fields.annotationId;
      await post('issue-annotation', { ...fields, issueId, annotationId });
      state.annotationSubmissions.delete(submission);
      if (state.issueId === issueId && isAdd) {
        $('issue-annotation-form').elements.content.value = '';
        $('issue-annotation-form').elements.relatedIssueId.value = '';
        $('issue-annotation-form').elements.requireRestart.checked = false;
      }
      await load(true);
    } catch (error) {
      if (state.issueId === issueId) {
        $('issue-annotation-error').textContent = error.message;
        $('issue-annotation-error').hidden = false;
      }
    } finally {
      state.annotationSaving = false;
      renderIssueAnnotations(state.view?.issue);
    }
  }

  async function folderAction(name, fields = {}, options = {}) {
    const selection = folderSelection;
    const result = await action(name, fields, { ...options, global: true });
    return selection === folderSelection ? result : null;
  }

  function updateFolderSelection(ids) {
    folderSelection.issueIds = new Set(ids);
    folderSelection.group = null;
    folderSelection.bulk = null;
    renderFolderWorkspace();
  }

  async function recommendFolderIssues() {
    const selection = await folderAction('folder-selection', {
      folder: state.folder,
      strategy: $('folder-selection-strategy').value,
    });
    if (!selection) return;
    folderSelection.selection = selection;
    updateFolderSelection(selection.candidates.map(({ id }) => id));
    if (!selection.candidates.length) toast('No issues fit this selection strategy.');
  }

  async function previewFolderGroup() {
    const preview = await folderAction('folder-group-preview', {
      folder: githubIssues.selection() ? $('github-master-folder').value : state.folder,
      acrossFolders: Boolean(githubIssues.selection()),
      issueIds: [...folderSelection.issueIds],
      selectionId: folderSelection.selection?.id,
      strategy: githubIssues.selection() ? undefined : $('folder-selection-strategy').value,
    });
    if (!preview) return;
    folderSelection.group = { ...preview, requestId: crypto.randomUUID() };
    $('folder-group-error').hidden = true;
    $('folder-master-wording').value = preview.wording;
    $('folder-stacked-master').checked = false;
    $('folder-stacked-master').disabled = !preview.stackedAvailable;
    $('folder-stacked-option').hidden = !preview.stackedAvailable;
    preservation.preview(preview.preservation);
    renderFolderWorkspace();
    $('folder-master-wording').focus();
  }

  async function createFolderMaster(event) {
    event.preventDefault();
    const preview = folderSelection.group;
    if (!preview || state.pending) return;
    $('folder-group-error').hidden = true;
    $('folder-group-status').hidden = false;
    try {
      const result = await folderAction(
        'folder-group-create',
        {
          previewId: preview.id,
          workMode: preservation.workMode(),
          wording: $('folder-master-wording').value,
          requestId: preview.requestId,
          mode: $('folder-stacked-master').checked ? 'stacked' : 'master',
        },
        {
          errorId: 'folder-group-error',
          timeoutMessage: 'Factory did not confirm creation in time. Retry from this form to reuse the same request.',
        }
      );
      if (result) selectIssue(result.issue.id);
      else if (preview === folderSelection.group && !$('folder-group-error').hidden && preview.preservation)
        await preservation.failure(preview.rewinds[0].issueId);
    } finally {
      $('folder-group-status').hidden = true;
    }
  }

  async function scanForFolderIssues(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const autoApprove = fields.has('autoApprove');
    form.elements.autoApprove.checked = false;
    const result = await folderAction('folder-scan', {
      folder: state.folder,
      strategy: $('folder-selection-strategy').value,
      sourceFolder: fields.get('source') || null,
      autoApprove,
    });
    if (!result) return;
    folderSelection.scan = !autoApprove && result.candidates.length ? result : null;
    folderMarkup.delete($('folder-scan-list'));
    renderFolderWorkspace();
    if (autoApprove) await folderMoveComplete(result);
    else if (!folderSelection.scan) toast('No matching issues to move.');
  }

  async function folderMoveComplete(result) {
    const moved = result.moved || 0;
    toast(moved === 1 ? 'Moved one issue.' : `Moved ${moved} issues.`);
    await load(true);
  }

  async function moveReviewedIssues(event) {
    event.preventDefault();
    const scan = folderSelection.scan;
    if (!scan) return;
    const result = await folderAction('folder-move', {
      folder: state.folder,
      scanId: scan.id,
      issueIds: new FormData(event.currentTarget).getAll('candidate'),
    });
    if (!result) return;
    closeFolderPreview('scan');
    await folderMoveComplete(result);
  }

  async function stopFolderNight() {
    if (await folderAction('folder-night-stop', { folder: state.folder })) await load(true);
  }

  function closeFolderPreview(key) {
    folderSelection[key] = null;
    renderFolderWorkspace();
  }

  function reviewGitHubDeletion() {
    const repository = githubRepository(state.folder);
    const urls = new Set(
      githubIssues
        .selectedNumbers()
        .map((number) => window.issueGroupUI.githubIssueUrl(repository, number).toLowerCase())
    );
    const issues = state.index.issues.filter(
      (issue) => issue.folder === state.folder && issue.github && urls.has(issue.github.url.toLowerCase())
    );
    if (!issues.length) return toast('No Factory workflows to delete. GitHub issues will remain.');
    folderSelection.issueIds = new Set(issues.map((issue) => issue.id));
    return reviewIssueDeletion(issues, folderSelection);
  }

  function reviewGitHubSelection(command) {
    if (command === 'delete') return reviewGitHubDeletion();
    return githubIssues.prepareWorkflows((issues) => {
      folderSelection.issueIds = new Set(issues.map((issue) => issue.id));
      if (command === 'bulk') return previewFolderBulk([...folderSelection.issueIds]);
      return previewFolderGroup();
    });
  }

  const folderCommands = {
    recommend: recommendFolderIssues,
    group: previewFolderGroup,
    'plan-night': () => projectHome.planNightFolder(state.folder),
    'stop-night': stopFolderNight,
    'cancel-group': () => closeFolderPreview('group'),
    'cancel-scan': () => closeFolderPreview('scan'),
    bulk: previewFolderBulk,
    delete: reviewFolderDeletion,
    'run-bulk': runFolderBulk,
    'cancel-bulk': () => closeFolderPreview('bulk'),
  };

  function activeSpinner(block, label = `Running ${words(block.kind)}`) {
    const color = blockStyle(block.definition ?? block.kind).color;
    return `<span class="status-icon active-spinner" style="--spinner-color:${color}" aria-label="${escape(label)}" title="${escape(label)}"></span>`;
  }

  async function updateProjectActions(actionsChanged = false) {
    const name = $('project-name');
    const button = $('project-actions');
    const project = state.index.project;
    name.textContent =
      state.index.projectName ||
      (typeof project === 'string'
        ? project.split('/').filter(Boolean).at(-1) || project
        : project?.name || 'Local workspace');
    name.title = typeof project === 'string' ? project : project?.path || '';
    try {
      const status = await requestServerControl('server-status');
      document.body.toggleAttribute(
        'data-restart-pending',
        Boolean(status.restartPhase || status.autoRestart?.phase === 'pending')
      );
      serverControlUI.show(status, requestServerControl, actionsChanged);
    } catch {
      button.textContent = 'Actions unavailable';
      button.disabled = true;
    }
  }

  function requestServerControl(operation, data) {
    return json(
      '/api/' + operation,
      data === undefined
        ? undefined
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-factory-action': 'manual' },
            body: JSON.stringify(data),
          }
    );
  }

  const branchRepairUI = window.createBranchRepairUI({
    button: $('fix-branch'),
    action,
    isBusy: () => state.pending,
  });

  function renderObservationWarning(environment, chips) {
    const error = environment.error || environment.remoteError;
    if (!error) return;
    const message = environment.remoteRetryAt
      ? 'GitHub rate limit · Retrying ' + date(environment.remoteRetryAt)
      : 'Check failed · Refresh to retry';
    chips.push(`<span class="environment-chip warning" title="${escape(error)}">${escape(message)}</span>`);
  }

  function renderEnvironment() {
    branchRepairUI.update(state.view);
    window.timeyActivity.sync($('issue-activity'), Boolean(state.view?.issue) && issueWorking());
    const environment = state.view?.environment;
    $('environment').hidden = !environment;
    $('issue-environment-actions').hidden = !environment;
    if (!environment) return;
    renderWorktreeHint(environment.worktreeExists);
    const mergeMenu = $('merge-state-menu');
    mergeMenu.hidden = !environment.merge;
    mergeMenu.title = environment.merge?.conflicts.join(', ') || 'A local merge is awaiting completion.';
    const chips = [];
    if (environment.checkoutPending) chips.push('<span class="environment-chip">Checking Git…</span>');
    if (environment.branch)
      chips.push(`<span class="environment-chip" title="Current issue branch">⑂ ${escape(environment.branch)}</span>`);
    if (environment.dirty === true) chips.push('<span class="environment-chip warning">● Uncommitted changes</span>');
    renderTargetUpdate(environment);
    if (environment.ahead > 0) chips.push(`<span class="environment-chip">↑ ${escape(environment.ahead)} ahead</span>`);
    renderPullRequestMenus(state.view.destination);
    if (environment.remoteObservedAt)
      chips.push(
        `<span class="environment-chip" title="Saved GitHub observation. Use Refresh to check again.">GitHub checked ${escape(date(environment.remoteObservedAt))}</span>`
      );
    renderObservationWarning(environment, chips);
    $('environment-status').innerHTML = chips.join('');
    $('environment').title = environment.observedAt ? `Git observed ${date(environment.observedAt)}` : '';
  }

  function renderPullRequestMenus({ pr, contributionPRs = [] } = {}) {
    const region = $('issue-pr-menus');
    const basis = JSON.stringify([state.view.issue?.id, pr, contributionPRs]);
    if (region.dataset.basis === basis) return;
    region.dataset.basis = basis;
    region.replaceChildren(
      ...[pullRequestMenu(pr), ...contributionPRs.map((contribution) => pullRequestMenu(contribution, true))].filter(
        Boolean
      )
    );
  }

  function pullRequestMenu(pr, contribution = false) {
    const url = safeUrl(pr?.url);
    if (!url) return;
    const menu = $('pull-request-menu').content.firstElementChild.cloneNode(true);
    const label = menu.querySelector('summary');
    const open = menu.querySelector('[data-pr-open]');
    const review = menu.querySelector('[data-pr-review]');
    label.textContent = contribution ? contributionPullRequestLabel(pr) : 'PR#' + pr.number;
    label.title = pr.title?.trim() || label.textContent;
    open.href = url;
    const files = new URL(url);
    files.pathname = files.pathname.replace(/\/$/, '') + '/files';
    files.search = '';
    files.hash = '';
    review.href = files.href;
    if (contribution) {
      review.textContent = 'View files';
      renderPullRequestIssues(menu, pr.issues);
    } else {
      menu.id = 'issue-pr-menu';
      label.id = 'issue-pr-label';
      open.id = 'issue-pr-link';
      review.id = 'issue-pr-review';
      review.title = 'Review and approve on GitHub';
    }
    menu.addEventListener('click', (event) => {
      followFolderLink(event);
      if (event.target.closest('a')) menu.open = false;
    });
    return menu;
  }

  function contributionPullRequestLabel({ number, issues }) {
    const numbers = issues.map((issue) => issue.issueNumber).filter((value) => value != null);
    const pr = `PR #${number}`;
    if (!numbers.length) return pr;
    const prefix = numbers.length === 1 ? 'Issue' : 'Issues';
    return `${prefix} ${numbers.map((value) => `#${value}`).join(', ')} ${pr}`;
  }

  function renderPullRequestIssues(menu, issues) {
    const list = menu.querySelector('[data-pr-issues]');
    list.hidden = !issues.length;
    list.innerHTML = issues.map((issue) => `<li>${issueLink(issue)}</li>`).join('');
    menu.querySelector('[data-pr-issues-empty]').hidden = Boolean(issues.length);
  }

  function renderTargetUpdate(environment) {
    const menu = $('target-update-menu');
    const label = `Starting branch ahead by ${environment.startingBranchBehind}`;
    const updating = state.updatingBranch === state.issueId;
    $('target-update-progress').hidden = !updating;
    menu.hidden = updating || !(environment.startingBranchBehind > 0);
    menu.options[0].textContent = '↙ ' + label;
    menu.setAttribute('aria-label', label);
    menu.options[1].disabled = environment.worktreeExists !== true;
  }

  function renderWorktreeHint(exists) {
    const text = {
      true: 'Manage this issue’s worktree.',
      false: 'This issue’s worktree has been deleted.',
      null: 'No worktree has been created for this issue.',
    }[exists];
    $('worktree-hint').title = text;
    $('worktree-menu').title = text;
  }

  function safeUrl(value) {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  function prLink(pr) {
    const url = safeUrl(pr?.url);
    return url
      ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">PR #${escape(pr.number)} ↗</a>`
      : '';
  }

  function finishingPause(block) {
    return state.view?.issue?.localOwner && latest(block)?.pauseRequestedAt && status(block) === 'stopped';
  }

  function operationPaused(block) {
    if (finishingPause(block)) return true;
    const destination = state.view?.destination;
    return (
      state.view?.issue?.github?.state === 'closed' ||
      (['publish', 'merge'].includes(block?.kind) &&
        Boolean(destination?.proposedBranch || state.view?.environment?.checkoutPending)) ||
      (block?.kind === 'publish' && Boolean(destination?.pr?.mergedAt))
    );
  }

  const destinationChecks = new Map();

  function destinationFollowLabel() {
    if (state.view.issueSettings?.frozen) return 'Uses saved run target';
    if (state.view.issueSettings?.overrides?.branch) return 'Uses issue target override';
    return state.view.flow.resolvedBranch ? 'Follows folder default' : 'Follows starting branch';
  }

  function destinationNode() {
    const { branch, follows, locked, pr, proposedBranch } = state.view.destination || {};
    const check = destinationChecks.get(state.issueId);
    const unavailable = branch && check?.branches && !check.branches.includes(branch);
    const display = branch ? `⑂ ${escape(branch)}` : 'Choose a destination';
    return `<div class="graph-terminal destination" data-node="__destination">
      <span class="terminal-label">Destination</span>
      ${
        locked
          ? `<span class="terminal-branch">${display}</span>`
          : `<button type="button" class="small-button" data-destination-open aria-label="Choose destination branch">${display}</button>`
      }
      <span class="terminal-note">${locked ? 'Locked to the PR' : follows ? destinationFollowLabel() : ''} ${prLink(pr)}</span>
      ${!locked && unavailable ? '<span class="terminal-note">Branch unavailable</span>' : ''}
      ${!locked && check?.branchesUnavailable ? '<span class="terminal-note">Couldn’t check branches</span>' : ''}
      ${
        proposedBranch
          ? `<span class="terminal-note">GitHub base changed to ${escape(proposedBranch)}</span>
        <button type="button" class="small-button" data-accept-base="${escape(proposedBranch)}">Accept GitHub base</button>`
          : ''
      }
    </div>`;
  }

  async function loadDestinationBranches() {
    const dialog = $('destination-dialog');
    const issueId = state.issueId;
    const result = await action('destination-branches');
    if (!dialog.open || issueId !== state.issueId) return;
    $('destination-storage').hidden = true;
    if (result) destinationChecks.set(issueId, result);
    renderGraph();
    const branches = result?.branches;
    const destination = state.view.destination;
    const unavailable = branches && destination.branch && !branches.includes(destination.branch);
    $('destination-message').textContent = !branches
      ? 'Couldn’t check branches.'
      : unavailable
        ? `Branch unavailable: ${destination.branch}. Choose another destination.`
        : '';
    $('destination-choices').hidden = !branches;
    $('retry-branches').hidden = Boolean(branches);
    $('save-destination').hidden = !branches;
    if (!branches) return;
    $('destination-branch').replaceChildren(
      new Option(state.view.destination.follows ? 'Follow starting branch' : 'Use issue target setting', ''),
      ...(unavailable && !destination.follows
        ? [new Option(destination.branch + ' (unavailable)', destination.branch)]
        : []),
      ...branches.map((branch) => new Option(`${state.view.flow.target.remote}/${branch}`, branch))
    );
    $('destination-branch').value = destination.follows ? '' : destination.branch;
    if (unavailable && !destination.follows) $('destination-branch').selectedOptions[0].disabled = true;
    await loadDestinationStorage(dialog, issueId);
  }

  async function loadDestinationStorage(dialog, issueId) {
    const select = $('destination-issue-store');
    const store = await issueStoreUI.fill(select, { issueId }).catch(() => null);
    if (!store || !dialog.open || issueId !== state.issueId) return;
    select.dataset.saved = store.selected;
    select.required = false;
    $('destination-store-source').textContent = issueStoreUI.savedLabel(store);
    $('destination-storage').hidden = false;
  }

  function elapsedLabel(milliseconds) {
    const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
    const remainder = String(seconds % 60).padStart(2, '0');
    return hours ? `${hours}:${minutes}:${remainder}` : `${minutes}:${remainder}`;
  }

  function savedWorkTime(attempt) {
    const start = Date.parse(attempt.startedAt);
    const end = Date.parse(attempt.inputRequestedAt ?? attempt.endedAt ?? attempt.lastActiveAt);
    return Number.isFinite(end - start) ? Math.max(0, end - start) : 0;
  }

  function blockTiming(block, attempt, currentStatus) {
    if (!attempt) return '';
    if (blockHumanInput(block)) return 'Needs your input';
    if (attempt.inputRequestedAt || attempt.input) return 'Needs input';
    if (mergeApproval(block)) return 'Needs approval';
    const start = Date.parse(attempt.startedAt);
    if (isRunning(block) && Number.isFinite(start)) {
      const now = Date.now();
      const stepStart = Date.parse(attempt.stepStartedAt ?? attempt.startedAt);
      return `<span data-timer-start="${start}" style="font-variant-numeric:tabular-nums" title="Time on this attempt">${elapsedLabel(now - start)}</span><span aria-hidden="true">·</span><span data-timer-start="${stepStart}" style="font-variant-numeric:tabular-nums" title="Time on the current command or step">${elapsedLabel(now - stepStart)}</span>`;
    }
    const label = {
      completed: 'Finished in',
      succeeded: 'Finished in',
      success: 'Finished in',
      failed: 'Failed after',
      blocked: 'Failed after',
      stopped: 'Stopped after',
      uncertain: 'Disconnected after',
    }[currentStatus];
    const end = Date.parse(attempt.endedAt ?? attempt.lastActiveAt);
    return label && Number.isFinite(end - start) ? `${label} ${elapsedLabel(savedWorkTime(attempt))}` : '';
  }

  function updateBlockTimers() {
    if (document.hidden || state.connectionError) return;
    const now = Date.now();
    for (const timer of document.querySelectorAll('#graph [data-timer-start], [data-activity-elapsed]')) {
      const text = elapsedLabel(now - Number(timer.dataset.timerStart));
      if (timer.textContent !== text) timer.textContent = text;
    }
    if (!$('factory-queue-tooltip').hidden) updateQueueTooltip();
  }

  function attemptFeedback(attempt) {
    if (attempt?.status === 'running' && !attempt.inputRequestedAt && !attempt.input) return attempt.feedback;
  }

  function blockDescription(block, style) {
    const receipt = recoveredDelivery(block);
    if (receipt) return recoveredDeliveryDescription(block, receipt);
    const attempt = latest(block);
    if (blockHumanInput(block)) return blockHumanInput(block).message;
    const feedback = attemptFeedback(attempt);
    if (isRunning(block) && feedback) return feedback;
    if (isRunning(block) && attempt && !block.readOnly && !attempt.inputRequestedAt)
      return attempt.step || 'Preparing this block.';
    return attempt?.summary || block.prompt || blockContent(block)?.description || style.description;
  }

  function recoveredDeliveryDescription(block, receipt) {
    return block.kind === 'publish'
      ? 'GitHub confirms PR #' + receipt.pr + ' was published.'
      : 'Merged externally. GitHub confirms PR #' + receipt.pr + ' merged into ' + receipt.branch + '.';
  }

  function acceptanceSummary(block) {
    const { acceptance, historicalAttempt } = state.view.issue;
    if (block.kind === 'close') return acceptance;
    if (block.id === historicalAttempt?.blockId)
      return { state: 'delivered', label: 'Delivered', reason: 'Previous attempt blocked · View history' };
  }

  function cardContents(block, style) {
    const attempt = displayedAttempt(block);
    const currentStatus = status(block);
    const hasEvidence = attempt?.evidence?.length || 0;
    const summary = acceptanceSummary(block);
    const description = summary?.reason || blockDescription(block, style);
    const badge = summary ? ` data-acceptance="${escape(summary.state)}"` : '';
    const timing =
      state.view?.databaseWait?.blockId === block.id
        ? 'Waiting for database'
        : escape(summary?.label || '') || blockTiming(block, attempt, currentStatus);
    const parts = {
      status: `<span class="block-topline"><span class="block-icon" aria-hidden="true">${style.icon}</span>${escape(words(block.kind))}<span class="block-status${isRunning(block) && !attempt?.inputRequestedAt ? ' running' : ''}"${badge}>${timing || escape(statusText(currentStatus, attempt))}</span></span>`,
      title: `<span class="block-label">${escape(block.label || words(block.kind))}</span>`,
      description: `<span class="block-description">${escape(description)}</span>`,
      footer: `<span class="block-bottomline"><span data-skill-picker="${escape(block.id)}" title="Choose this block’s skill">${escape(block.effectiveSkill || block.skill || 'Choose a skill')} ▾</span><span>${hasEvidence ? `${hasEvidence} evidence` : attempt ? `Attempt ${block.attempts.length}` : block.lane > 0 ? `Lane ${block.lane + 1}` : 'View details ↗'}</span></span>`,
    };
    return (
      '<span class="block-port top"></span>' + Object.values(parts).join('') + '<span class="block-port bottom"></span>'
    );
  }

  function openSkillDraftDialog(skill) {
    const form = $('markdown-skill-form');
    form.reset();
    form.dataset.skill = skill || '';
    form.elements.namedItem('name').value = skill ? skill.slice(0, 59).replace(/[^a-z0-9-]/g, '-') + '-copy' : '';
    $('markdown-skill-title').textContent = skill ? 'Save as user skill' : 'Add user skill';
    $('markdown-skill-error').hidden = true;
    $('markdown-skill-dialog').showModal();
  }

  $('markdown-skill-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('[type="submit"]');
    const error = $('markdown-skill-error');
    error.hidden = true;
    submit.disabled = true;
    try {
      const result = await post('sidebar-files-action', {
        action: 'draft-skill',
        name: form.elements.namedItem('name').value,
        skill: form.dataset.skill,
      });
      $('markdown-skill-dialog').close();
      markdownEditor.create({ root: 'user', path: result.path }, result.text, 'skill');
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });

  async function openDefinitionMarkdown(blockId, extension) {
    const result = await action('open-block-extension', { blockId, editor: true, extension });
    if (!result?.markdown) return;
    await markdownEditor.open(result.markdown.file);
  }

  async function openBlockSkillPicker(blockId) {
    const block = state.view?.flow.blocks.find((item) => item.id === blockId);
    if (!block || block.readOnly || isRunning(block)) return;
    const definition = state.index.catalog.find((item) => item.id === (block.definition ?? block.kind));
    const issueId = state.issueId;
    const dialog = document.createElement('dialog');
    dialog.innerHTML =
      '<h2>Block skill</h2><label class="field">Skill<select aria-label="Block skill"></select></label><p>Selecting a skill saves it to this block. Use Add skill… to edit this block’s Markdown skill list.</p><form method="dialog"><button>Close</button></form>';
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    const picker = window.createSkillSelect(dialog.querySelector('select'), {
      hideMissing: true,
      onAdd: async () => {
        if (state.issueId !== issueId) return dialog.close();
        dialog.close();
        await openDefinitionMarkdown(blockId, true);
      },
      onCreate: () => {
        dialog.close();
        openSkillDraftDialog();
      },
      onCopy: (skill) => {
        dialog.close();
        openSkillDraftDialog(skill);
      },
      onChange: async (skill) => {
        if (state.issueId !== issueId) return dialog.close();
        if (await action('update', { blockId, changes: { skill: skill === 'none' ? null : skill } })) dialog.close();
      },
      onSetup: async (names) => {
        try {
          const missing = names.filter((name) => !available.skills.some((skill) => skill.name === name));
          const result = await post('project-discuss-action', { action: 'create', requestId: crypto.randomUUID() });
          await post('project-discuss-action', {
            action: 'send',
            conversationId: result.selected.id,
            clientId: crypto.randomUUID(),
            text:
              'Install these missing block skills for this project: ' +
              missing.join(', ') +
              '. Declared skill sources: ' +
              JSON.stringify(definition?.skillSources || {}) +
              '. Read user/skills/requirements.json for additional sources. Preserve existing custom skills and verify discovery.',
            settings: { clarificationSkill: 'none', skills: ['skill-installer'] },
            attachments: [],
          });
          toast('Skill installation requested in Project Discuss.');
          dialog.close();
        } catch (error) {
          showError(error.message);
        }
      },
    });
    const selected = block.effectiveSkill || block.skill || 'none';
    function updateSkills(projectSkills = []) {
      const names = new Set([...(definition?.skills || []), ...projectSkills]);
      picker.update(
        [
          ...[...names]
            .sort((a, b) => a.localeCompare(b))
            .map((name) => ({ kind: 'skill', name, label: name, skill: name })),
          { kind: 'value', name: 'none', label: 'No skill' },
        ],
        selected
      );
    }
    updateSkills();
    dialog.querySelector('select').disabled = true;
    dialog.showModal();
    let available;
    try {
      available = await json('/api/project-discuss-skills');
      updateSkills(available.userSkills);
      picker.discovered(available.skills);
      dialog.querySelector('select').disabled = false;
    } catch (error) {
      showError(error.message);
    }
  }

  function canReorder(block) {
    const { issue, flow, grouping } = state.view;
    return (
      block.kind !== 'request' &&
      !block.readOnly &&
      !block.suggested &&
      !state.pending &&
      !state.newActionsPaused &&
      !storeUnavailable() &&
      !issue.readOnly &&
      issue.state !== 'needs-approval' &&
      !['archive', 'closed'].includes(issue.location) &&
      !grouping?.master &&
      (!flow.closing || flow.closing.complete) &&
      !flow.blocks.some(isRunning)
    );
  }

  let mergeHistory;

  function mergeHistoryKey() {
    const flow = state.view?.flow;
    return flow && state.issueId + ':' + flow.revision;
  }

  function mergeHistoryForBlock(block) {
    const history = mergeHistory?.key === mergeHistoryKey() ? mergeHistory : undefined;
    return {
      attempts: history?.blocks?.[block.id] ?? (history?.blocks || !block.attempts.length ? [] : undefined),
      error: history?.error,
    };
  }

  async function loadMergeHistory(panel, retry = false) {
    const key = mergeHistoryKey();
    const issueId = state.issueId;
    if (!key || (!retry && mergeHistory?.key === key)) return;
    if (mergeHistory?.pending && mergeHistory.issueId === issueId) return;
    if (!panel.querySelector('[role="status"]')) return;
    const request = { key, issueId, pending: true };
    mergeHistory = request;
    if (retry) renderGraph();
    try {
      request.blocks = await json('/api/merge-repair-history?issue=' + encodeURIComponent(issueId));
    } catch {
      request.error = true;
    }
    request.pending = false;
    if (mergeHistory === request && state.issueId === issueId) renderGraph();
  }

  $('graph').addEventListener(
    'toggle',
    (event) => {
      if (event.newState === 'open' && event.target.hasAttribute('data-merge-repair-history'))
        void loadMergeHistory(event.target);
    },
    true
  );

  function blockCard(block) {
    const style = blockStyle(block.definition ?? block.kind);
    const entry = blockContent(block);
    const source = entry ? ` data-ui-source="${escape(entry.id)}"` : '';
    const grip = canReorder(block)
      ? '<span data-block-grip title="Drag to reorder or press Alt+Up or Alt+Down" aria-hidden="true">⠿</span>'
      : '';
    const card = `<button class="block-card${state.blockId === block.id ? ' selected' : ''}${block.suggested ? ' suggested' : ''}" style="--block-color:${style.color}" data-block="${escape(block.id)}"${source} data-node="${escape(block.id)}" aria-pressed="${state.blockId === block.id}">${grip}${cardContents(block, style)}</button>`;
    if (block.kind !== 'merge') return card;
    return mergeRepairMenu(block.id, card, mergeHistoryForBlock(block), escape, safeUrl);
  }

  function manualClosePrompt() {
    const { flow, issue, grouping, closureBusy } = state.view;
    if (
      flow.autoClose ||
      flow.routeType === 'investigation' ||
      issue.status === 'closed' ||
      issue.state === 'needs-approval' ||
      issue.batchDeliveryPending ||
      ['closed', 'archive'].includes(issue.location) ||
      grouping?.master ||
      closureBusy ||
      (flow.closing && !flow.closing.complete)
    )
      return '';
    return '<div class="graph-terminal graph-manual-close"><p class="terminal-note">Closing is manual. The issue stays open until you confirm Close.</p><button type="button" class="small-button" data-close-issue>Close issue…</button></div>';
  }

  function graphRow(row) {
    const prompt = row.some((block) => block.kind === 'close') ? manualClosePrompt() : '';
    return `${prompt}<div class="graph-row"${row.length > 1 ? ' data-graph-multiple-blocks' : ''}>${row.map(blockCard).join('')}</div>`;
  }

  let blockDrag;
  function projection() {
    const flow = state.view?.flow;
    return blockDrag?.issueId === state.issueId && blockDrag?.revision === flow?.revision ? blockDrag : null;
  }

  function finishInitialPreview() {
    const graph = $('graph');
    if (!graph.dataset.initialIssue) return;
    delete graph.dataset.initialIssue;
    graph.inert = false;
    $('issue-heading').inert = false;
  }

  function renderGraph() {
    const flow = state.view?.flow;
    const attached = state.view?.masterRun?.child;
    renderAttachedIssueSummary(attached);
    if (!flow && state.issueId && !state.issueUnavailable && issueTab === 'flow') {
      const issue = state.index.issues.find(({ id }) => id === state.issueId);
      if (issue) {
        window.factoryFlowGraph.renderPreview({ issue, flow: issue.flowPreview }, { selectable: true });
        return;
      }
    }
    $('graph').hidden = !flow || Boolean(attached);
    $('workspace-empty').hidden = !!flow;
    if (!flow || attached) return;
    if (document.activeElement === $('starting-branch') && $('graph').dataset.issue === state.issueId) return;
    const preview = projection();
    const blocks = preview?.blocks || flow.blocks;
    const layers = window.factoryFlowGraph.graphLayers(blocks);
    const destination = destinationNode();
    const baseNode = startingPointNode(flow);
    $('graph').classList.toggle(
      'closed',
      state.view.issue.location === 'closed' || state.view.issue.state === 'closed'
    );
    view.render(
      $('graph'),
      `<svg class="graph-lines" aria-hidden="true"></svg>${baseNode}${layers.map(graphRow).join('')}<button class="graph-add" data-open-palette aria-label="Add a step" title="Add a step">＋</button>${destination}`,
      'flow-graph:' + state.issueId
    );
    $('graph').dataset.issue = state.issueId;
    const historyPanel = $('graph').querySelector('[data-merge-repair-history]:popover-open');
    if (historyPanel) void loadMergeHistory(historyPanel);
    $('graph').toggleAttribute('data-reorder-preview', Boolean(preview?.blocks));
    $('graph')
      .querySelector(`[data-block="${CSS.escape(preview?.blockId || '')}"]`)
      ?.toggleAttribute('data-reorder-source', Boolean(preview?.blocks));
    requestAnimationFrame(layoutGraph);
  }

  function layoutGraph() {
    if (!$('graph-scroll').clientHeight) return;
    drawConnections();
    const intent = state.graphScrollIntent;
    if (!intent) return;
    state.graphScrollIntent = null;
    state.graphScrollAnchor = ['center', 'end'].includes(intent.mode) ? intent : null;
    scrollToBlock(intent);
  }

  function startingPointNode(flow) {
    if (flow.bossContribution) {
      const { branch, base } = flow.bossContribution;
      return `<div class="graph-terminal base" data-node="__base">
        <span class="terminal-label">Starting point</span>
        <span class="starting-branch-label">Boss batch</span>
        <span class="terminal-branch">${escape(branch)}</span>
        <span class="terminal-note starting-commit" title="${escape(base)}">Base ${escape(base.slice(0, 12))}</span>
        ${flow.workspace?.branch ? `<span class="terminal-note">${escape(flow.workspace.branch)}</span>` : ''}
      </div>`;
    }
    const target = flow.target || {};
    const branch = target.branch || 'Target branch';
    const branches = state.view.branches || [];
    const point = targetData().startingPoint;
    const fixedBase = flow.workspace?.base || target.base;
    const selectedRef =
      point?.ref ||
      (fixedBase ? '' : branches.find((item) => item.ref === `refs/remotes/${target.remote}/${branch}`)?.ref) ||
      (fixedBase ? '' : branches.find((item) => item.ref === `refs/heads/${branch}`)?.ref) ||
      '';
    const selectedBranch = branches.find((item) => item.ref === selectedRef);
    const pinnedCommit = point?.commit || fixedBase;
    const selectedLabel = point?.name || target.branch || 'Saved starting point';
    const options = branches.map((item) => {
      const selected = item.ref === selectedRef;
      const commit = selected && pinnedCommit ? pinnedCommit : item.commit;
      return `<option value="${escape(item.ref)}"${selected ? ' selected' : ''}>${escape(item.name)} · ${escape(commit?.slice(0, 8))}</option>`;
    });
    if (!selectedBranch)
      options.unshift(
        `<option value="${escape(selectedRef)}" selected>${escape(pinnedCommit ? `${selectedLabel} · ${pinnedCommit.slice(0, 8)}` : 'Choose a branch')}${point && !selectedBranch ? ' (unavailable)' : ''}</option>`
      );
    const startingNote = startingBranchNote(state.view, branches);
    return `<div class="graph-terminal base" data-node="__base"><span class="terminal-label">Starting point</span><label class="starting-branch-label" for="starting-branch">Starting branch</label><select id="starting-branch" aria-describedby="starting-branch-note" title="Change the starting branch for this issue">${options.join('')}</select>${pinnedCommit ? `<span class="terminal-note starting-commit" title="${escape(pinnedCommit)}">Base ${escape(pinnedCommit.slice(0, 12))}</span>` : ''}${flow.workspace?.branch ? `<span class="terminal-note">${escape(flow.workspace.branch)}</span>` : ''}<span class="terminal-note" id="starting-branch-note">${escape(startingNote)}</span></div>`;
  }

  function startingBranchNote(view, branches) {
    if (view.branchCatalogError) return view.branchCatalogError;
    if (!branches.length) return 'No Git branches are available.';
    if (view.destination?.locked) return 'The issue already has a pull request.';
    if (!view.startingPointEditable) return 'Available for idle, unpublished issues with an available worktree.';
    return view.environment?.worktreeExists
      ? 'Choose a branch to move the saved issue work onto it.'
      : 'Choose a branch for this issue.';
  }

  function drawConnections() {
    window.factoryFlowGraph.drawConnections($('graph'), projection()?.blocks || state.view?.flow?.blocks);
  }

  function graphNode(nodeId) {
    return $('graph').querySelector(`[data-node="${CSS.escape(nodeId)}"]`);
  }

  function graphAlignmentOffset(mode, card, bounds, height) {
    if (mode === 'start') return card.top - bounds.top;
    if (mode === 'end') return card.bottom - bounds.top - height;
    return card.top + card.height / 2 - bounds.top - height / 2;
  }

  function scrollToBlock({ nodeId, mode }) {
    const node = graphNode(nodeId);
    if (!node) return;
    const scroll = $('graph-scroll');
    const bounds = scroll.getBoundingClientRect();
    const card = node.getBoundingClientRect();
    if (mode !== 'reveal') {
      scroll.scrollBy({
        top: graphAlignmentOffset(mode, card, bounds, scroll.clientHeight),
        left: card.left + card.width / 2 - bounds.left - scroll.clientWidth / 2,
        behavior: 'instant',
      });
      return;
    }
    const reveal = (start, end, visibleStart, visibleEnd) => {
      if (start >= visibleStart && end <= visibleEnd) return 0;
      if (start < visibleStart && end > visibleEnd) return 0;
      return start < visibleStart ? start - visibleStart : end - visibleEnd;
    };
    scroll.scrollBy({
      top: reveal(card.top, card.bottom, bounds.top, bounds.top + scroll.clientHeight),
      left: reveal(card.left, card.right, bounds.left, bounds.left + scroll.clientWidth),
      behavior: 'instant',
    });
  }

  function formField(name, label, value, placeholder = '', rows = 2) {
    return `<label class="field">${escape(label)}<textarea data-field="${escape(name)}" name="${escape(name)}" rows="${rows}" placeholder="${escape(placeholder)}">${escape(value)}</textarea></label>`;
  }

  function targetData() {
    const flow = state.view?.flow;
    return {
      delivery: flow
        ? { ...flow.target, branch: state.view.destination ? state.view.destination.branch : flow.target.branch }
        : null,
      startingPoint: flow?.startingPoint,
    };
  }

  function displayValue(value) {
    if (value === undefined || value === null) return '';
    return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
  }

  function typedInput(name, detail, value) {
    const fieldName = escape(name);
    const fieldValue = value ?? '';
    const type = detail.type || 'text';
    if (type === 'long text')
      return `<textarea name="${fieldName}" data-field="${fieldName}" rows="3">${escape(displayValue(fieldValue))}</textarea>`;
    if (type === 'choice')
      return `<select name="${fieldName}" data-field="${fieldName}"><option value="">Choose…</option>${(
        detail.options || []
      )
        .map(
          (option) =>
            `<option value="${escape(option)}"${String(fieldValue) === option ? ' selected' : ''}>${escape(option)}</option>`
        )
        .join('')}</select>`;
    if (type === 'boolean')
      return `<input type="checkbox" name="${fieldName}" data-field="${fieldName}" value="true"${fieldValue === true || fieldValue === 'true' ? ' checked' : ''} />`;
    if (type === 'filename') {
      const listId = 'repo-files-' + fieldName;
      const paths = state.repoFiles.get(state.issueId) || [];
      const selected = String(fieldValue || '');
      return `<input type="text" name="${fieldName}" data-field="${fieldName}" list="${escape(listId)}" value="${escape(selected)}" placeholder="Choose a file from this repository" /><datalist id="${escape(listId)}">${[
        ...(selected && !paths.includes(selected) ? [selected] : []),
        ...paths,
      ]
        .map((path) => `<option value="${escape(path)}"></option>`)
        .join('')}</datalist>`;
    }
    if (type === 'number')
      return `<input type="number" name="${fieldName}" data-field="${fieldName}" value="${escape(displayValue(fieldValue))}" />`;
    if (type === 'url')
      return `<input type="url" name="${fieldName}" data-field="${fieldName}" value="${escape(displayValue(fieldValue))}" />`;
    return `<input type="text" name="${fieldName}" data-field="${fieldName}" value="${escape(displayValue(fieldValue))}" />`;
  }

  function readonlyInput(name, detail, value, openFile = null) {
    const fieldName = escape(name);
    const fieldValue = value ?? '';
    const type = detail.type || 'text';
    if (detail.kind === 'file' || type === 'filename') {
      const path = detail.kind === 'file' || type === 'filename' ? (fieldValue?.path ?? fieldValue) : fieldValue;
      if (!path) return '<span class="inline-empty">Not produced yet</span>';
      const button = openFile
        ? `<button class="small-button" type="button" data-open-file="${escape(openFile)}">Inspect ↗</button>`
        : detail.kind === 'file'
          ? `<button class="small-button" type="button" data-open-file="${escape(path)}">Inspect ↗</button>`
          : detail.fileAvailable
            ? `<button class="small-button" type="button" data-open-flow-file="${escape(path)}">Inspect ↗</button>`
            : '';
      return `<div class="readonly-file"><input type="text" readonly value="${escape(displayValue(path))}" />${button}</div>`;
    }
    if (type === 'long text')
      return fieldValue === ''
        ? '<span class="inline-empty">Not produced yet</span>'
        : `<textarea readonly rows="3">${escape(displayValue(fieldValue))}</textarea>`;
    if (type === 'boolean')
      return `<input type="checkbox" disabled${fieldValue === true || fieldValue === 'true' ? ' checked' : ''} />`;
    if (type === 'choice') {
      const options = detail.options || [];
      const selected = String(fieldValue);
      return `<select disabled><option value=""${fieldValue === '' ? ' selected' : ''}>${fieldValue === '' ? 'Not produced yet' : 'Choose…'}</option>${options
        .map(
          (option) =>
            `<option value="${escape(option)}"${option === selected ? ' selected' : ''}>${escape(option)}</option>`
        )
        .join('')}</select>`;
    }
    if (type === 'url') {
      let href = '';
      try {
        const parsed = new URL(String(fieldValue));
        if (['http:', 'https:'].includes(parsed.protocol)) href = parsed.href;
      } catch {}
      return `<div class="readonly-file"><input type="url" readonly value="${escape(displayValue(fieldValue))}" placeholder="Not produced yet" />${href ? `<a class="small-button" href="${escape(href)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : ''}</div>`;
    }
    return `<input type="${type === 'number' ? 'number' : 'text'}" readonly value="${escape(displayValue(fieldValue))}" placeholder="Not produced yet" />`;
  }

  function outputsSection(block) {
    const outputs = block.outputs || [];
    return `<section class="detail-section"><div class="section-label">Outputs</div>${
      outputs.length
        ? outputs
            .map(
              (output) =>
                `<label class="field"><span>${escape(output.label)}</span><div data-ai-text data-ai-key="output-${escape(state.issueId)}-${escape(block.id)}-${escape(output.key)}" data-ai-source="${escape(displayValue(output.value))}">${readonlyInput(output.key, output, output.value)}</div></label>`
            )
            .join('')
        : '<p class="inline-empty">This block declares no outputs.</p>'
    }</section>`;
  }

  const investigationRunSelection = new Map();
  const investigationRunKey = (block) => state.issueId + '/' + block.id;
  function inquiryRunOptions(block) {
    if (!['understand', 'investigate'].includes(block.kind)) return [];
    return block.attempts.filter(
      (attempt) => attempt.status === 'completed' && attempt.investigation?.mode !== 'discussion'
    );
  }
  function investigationSourcePicker(block) {
    if (!['generate-report', 'create-issues'].includes(block.kind)) return '';
    const selected = investigationRunSelection.get(investigationRunKey(block));
    const runs = state.view.flow.blocks.concat(state.view.flow.retiredBlocks || []).flatMap(inquiryRunOptions);
    return `<label class="field">Source investigation run<select data-investigation-source="${escape(block.id)}"><option value="">Latest current completed run</option>${runs.map((attempt, index) => `<option value="${escape(attempt.id)}"${selected === attempt.id ? ' selected' : ''}>Run ${index + 1} · ${escape(date(attempt.startedAt))}</option>`).join('')}</select><small>Choose retained findings for the next output run.</small></label>`;
  }
  document.addEventListener('change', (event) => {
    if (!event.target.hasAttribute('data-investigation-source')) return;
    investigationRunSelection.set(state.issueId + '/' + event.target.dataset.investigationSource, event.target.value);
  });
  function investigationRunInput(block) {
    return { investigationRunId: investigationRunSelection.get(investigationRunKey(block)) || undefined };
  }

  const mergeHiddenDetails = ['title', 'type', 'request.type', 'goal', 'requestedProof', 'knownFacts', 'delivery'];

  function declaredDetails(block, editable = false) {
    const hidden = block.kind === 'merge' ? mergeHiddenDetails : [];
    const fields = (block.details || []).filter((detail) => !detail.derived && !hidden.includes(detail.key));
    if (!fields.length) return '';
    const request = fields.find((detail) => detail.requestId)?.requestId;
    return `<section class="detail-section"><div class="section-label">Inputs${request ? `<button type="button" class="small-button" data-block="${escape(request)}">Open Request</button>` : ''}</div>${fields
      .map((detail) => {
        const { key, label, value, candidates, selected } = detail;
        if (!editable || detail.fixed)
          return `<label class="field"><span>${escape(label)}</span>${readonlyInput(key, detail, value)}</label>`;
        const mode = draft()['mode-' + key] ?? detail.mode;
        const current = draft()['link-' + key] ?? selected;
        const choices = (candidates || [])
          .map(
            (item) =>
              `<option value="${escape(item.blockId)}"${current === item.blockId ? ' selected' : ''}>${escape(item.address + '.' + item.output)}</option>`
          )
          .join('');
        const modeControl = `<select name="mode-${escape(key)}" data-field="mode-${escape(key)}" aria-label="${escape(label + ' mode')}"><option value="manual"${mode === 'manual' ? ' selected' : ''}>Manual</option><option value="source"${mode === 'source' ? ' selected' : ''}${candidates?.length ? '' : ' disabled'}>Source</option></select>`;
        const control =
          mode === 'source'
            ? candidates?.length > 1
              ? `<select name="link-${escape(key)}" data-field="link-${escape(key)}" aria-label="${escape(label + ' source')}"><option value="">Choose a source</option>${choices}</select>${readonlyInput(key, detail, value)}`
              : candidates?.length === 1
                ? `<small>${escape(candidates[0].address + '.' + candidates[0].output)}</small>${readonlyInput(key, detail, value)}`
                : '<span class="inline-empty">No matching upstream output is available.</span>'
            : typedInput('input-' + key, detail, draft()['input-' + key] ?? value ?? '');
        return `<div class="field"><span>${escape(label)}</span>${modeControl}${control}</div>`;
      })
      .join('')}</section>`;
  }

  function definitionActions(block) {
    const definition = state.index.catalog.find((entry) => entry.id === (block.definition ?? block.kind));
    const path = definition?.content;
    return `<div class="block-actions definition-actions"><button class="small-button" type="button" data-action="refresh-definition" aria-label="Refresh block definition" title="Refresh block definition">🪄</button>${path?.bundled || path?.override ? `<details class="block-markdown-menu" data-preserve="block-markdown-menu"><summary class="small-button">.md</summary><div class="issue-flow-options"><button class="small-button" type="button" data-action="edit-definition-markdown">Open Markdown</button><button class="small-button" type="button" data-action="reveal-definition">Reveal Markdown in Finder</button><button class="small-button" type="button" data-action="open-block-extension">Open extension</button>${path.extension ? '<button class="small-button" type="button" data-action="reveal-block-extension">Reveal user extension in Finder</button>' : ''}</div></details>` : ''}</div>`;
  }

  function retiredHistory() {
    const blocks = (state.view.flow.retiredBlocks || []).filter((block) => block.attempts.length);
    if (!blocks.length) return '';
    return `<section class="detail-section"><details><summary>Blocks from earlier routes</summary>${blocks
      .map(
        (block) =>
          `<h3>${escape(block.label)}</h3>${block.attempts.map((attempt, index) => attemptCard(attempt, index)).join('')}`
      )
      .join('')}</details></section>`;
  }

  function saveRow() {
    const dirty = Object.keys(draft()).length > 0;
    return `<div class="save-row"><span id="draft-note" class="${dirty ? 'draft-note' : 'saved-note'}">${dirty ? 'Unsaved changes' : 'Saved locally'}</span><button type="submit" class="small-button" data-action="save"${state.pending ? ' disabled' : ''}>Save changes</button></div>`;
  }

  function requestDetails(block) {
    const flow = state.view.flow;
    const values = { ...block.data, ...draft() };
    const last = latest(block);
    const folders = [...new Set([...(state.index.folders || []), ...(flow.folder ? [flow.folder] : [])])].filter(
      (folder) => !githubRepository(folder)
    );
    const definition = state.index.catalog.find((entry) => entry.id === (block.definition ?? block.kind));
    const open = state.view.issue.status !== 'closed';
    const disabled = open ? '' : ' disabled';
    const suggestedType = flow.bossBatch ? 'boss-batch' : values.fields?.type || flow.routeType;
    const selectedType = values.confirmedType || '';
    const types = flow.bossBatch
      ? { 'boss-batch': 'Boss Batch' }
      : { bug: 'Bug', feature: 'Feature', investigation: 'Investigation' };
    const type = `<label class="field">Issue type<select name="confirmedType" data-field="confirmedType"${disabled}><option value="">Suggested type (${escape(types[suggestedType])})</option>${Object.entries(
      types
    )
      .map(
        ([option, label]) => `<option value="${option}"${selectedType === option ? ' selected' : ''}>${label}</option>`
      )
      .join('')}</select></label>`;
    const work = flow.blocks.find(({ kind }) => kind === 'work');
    let next = '';
    if (last?.status === 'completed' && values.fields && open) {
      if (values.fields.openQuestions && work)
        next = '<p class="muted">Choose Investigation if an open question changes the scope or proof.</p>';
      else if (work)
        next = `<button class="small-button" type="button" data-block="${escape(work.id)}">Review Work</button>`;
    }
    const settings = `<label><input type="checkbox" id="retro-setting"${values.runRetro ? ' checked' : ''}${disabled}> Run a retro</label>${state.view.issue.state === 'needs-approval' ? '' : `<label><input type="checkbox" id="auto-close-setting"${flow.autoClose ? ' checked' : ''}${disabled}> Close as Fixed and remove the worktree after Factory Merge</label>`}`;
    const fixedInputs = (block.details ?? [])
      .filter(({ input, fixed }) => input && fixed)
      .map(
        (detail) =>
          `<label class="field">${escape(detail.label)}${readonlyInput(detail.key, detail, detail.value)}</label>`
      )
      .join('');
    return `<section class="detail-section"><div class="section-label">Inputs</div><form id="request-form">${formField('wording', 'Your words', values.wording, 'The original request.', 4)}${type}${formField('expectedBehavior', 'Expected behavior (optional)', values.expectedBehavior, 'What should happen?')}${formField('observableCheck', 'Observable check (optional)', values.observableCheck, 'What action and result would demonstrate the change?')}${saveRow()}</form>${fixedInputs}${settings}</section>${requestMergeBranch()}${next}${outputsSection(block)}${definition?.prompt ? `<details class="detail-section system-prompt" data-preserve="system-prompt"><summary>System prompt</summary><div class="prompt-preview">${escape(definition.prompt)}</div></details>` : ''}${
      last
        ? `<section class="detail-section">${attemptCard(last, block.attempts.length - 1)}${
            block.attempts.length > 1
              ? `<details class="attempt-history" data-preserve="attempt-history"><summary>Earlier requests</summary>${block.attempts
                  .slice(0, -1)
                  .map((attempt, index) => attemptCard(attempt, index))
                  .join('')}</details>`
              : ''
          }</section>`
        : ''
    }${retiredHistory()}<section class="detail-section"><div class="section-label">Organization</div><form id="issue-folder-form"><label class="field">Folder<select id="issue-folder" name="folder" data-field="folder" required>${folders.map((folder) => `<option value="${escape(folder)}"${(values.folder ?? flow.folder) === folder ? ' selected' : ''}${flow.folderLocked && folder !== flow.folder ? ' disabled' : ''}>${escape(folder)}</option>`).join('')}</select></label><button type="submit" class="small-button" data-action="folder">Move issue</button></form><label class="folder-check"><input id="issue-folder-locked" type="checkbox"${flow.folderLocked ? ' checked' : ''} /> Prevent moves into folders</label></section>`;
  }

  function requestMergeBranch() {
    const { branch, follows, locked, pr } = state.view.destination || {};
    const check = destinationChecks.get(state.issueId);
    const unavailable = branch && check?.branches && !check.branches.includes(branch);
    const display = branch ? `⑂ ${escape(branch)}` : 'Choose merge branch';
    return `<section class="detail-section"><div class="section-label">Merge branch</div><div class="request-merge-branch">${locked ? `<span>${display}</span>` : `<button type="button" class="small-button" data-destination-open data-destination-label="Merge branch" aria-label="Choose merge branch">${display}</button>`}<small>${locked ? 'Locked to the pull request' : follows ? destinationFollowLabel() : ''} ${prLink(pr)}</small>${!locked && unavailable ? '<small>Branch unavailable</small>' : ''}${!locked && check?.branchesUnavailable ? '<small>Couldn’t check branches</small>' : ''}</div></section>`;
  }

  function skillOptions(block, selected) {
    const catalog = state.index.catalog.find((entry) => entry.id === (block.definition ?? block.kind));
    const skills = catalog?.skills || [];
    return skills
      .map(
        (skill) => `<option value="${escape(skill)}"${skill === selected ? ' selected' : ''}>${escape(skill)}</option>`
      )
      .join('');
  }

  function systemPromptEditor(block, values, locked) {
    const catalog = state.index.catalog.find((entry) => entry.id === (block.definition ?? block.kind));
    const skills = catalog?.skills || [];
    const mode = draft()['prompt-mode'] || (skills.includes(values.skill) ? 'skill' : 'text');
    const field =
      mode === 'skill'
        ? `<label class="field"><span>Allowed skill</span><select name="skill" data-field="skill"${locked}>${skillOptions(block, values.skill)}</select></label>`
        : formField('prompt', 'Prompt text', values.prompt, blockStyle(block.definition ?? block.kind).description, 4);
    return `<details class="system-prompt" data-preserve="system-prompt"><summary>System prompt <span class="muted-inline">${mode === 'skill' ? 'Skill' : 'Text'}</span></summary>${skills.length ? `<label class="field"><span>Use</span><select name="prompt-mode" data-field="prompt-mode"${locked}><option value="text"${mode === 'text' ? ' selected' : ''}>Text</option><option value="skill"${mode === 'skill' ? ' selected' : ''}>Allowed skill</option></select></label>` : ''}${field}${block.effectiveSkill && block.effectiveSkill !== block.skill ? `<small>Uses inherited issue skill: ${escape(block.effectiveSkill)}</small>` : ''}${skills.length ? '<small>Only skills listed in this block type’s Markdown are available.</small>' : ''}</details>`;
  }

  function attemptEvidence(attempt, merge) {
    return (state.view?.artifacts || [])
      .filter(
        (artifact) =>
          artifact.attemptId === attempt.id &&
          (!merge || artifact.commandError || artifact.label === 'Merge repair result')
      )
      .map((artifact) => {
        const { commandError } = artifact;
        if (!commandError)
          return `<button class="evidence-link" data-open-file="${escape(artifact.path)}" data-artifact-id="${escape(artifact.id)}"><span aria-hidden="true">▤</span><span>${escape(artifact.label)}</span></button>`;
        const url =
          '/api/flow-command-log?issue=' +
          encodeURIComponent(state.issueId) +
          '&artifact=' +
          encodeURIComponent(artifact.id);
        return `<section class="command-error" aria-label="${escape(artifact.label)}">${commandError.explanation ? `<p class="detail-copy">${escape(commandError.explanation)}</p>` : ''}${commandError.original ? `<pre class="attempt-output">${escape(commandError.original)}</pre>` : ''}<a class="evidence-link" href="${escape(url)}" target="_blank" rel="noopener">Open full log</a></section>`;
      })
      .join('');
  }

  function attemptResult({ id, closureId, result }, summary) {
    if (closureId && result?.groupProof) return window.renderSavedClosureProof(result.groupProof, state.issueId, id);
    if (!result) return '';
    const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    if (text === summary) return '';
    return `<pre class="attempt-output" data-ai-text data-ai-key="result-${escape(id)}" data-ai-source="${escape(text)}">${escape(text)}</pre>`;
  }

  function attemptCard(attempt, index, merge = false) {
    const summary =
      attemptFeedback(attempt) ||
      attempt.summary ||
      (runningStatuses.has(attempt.status)
        ? 'This block is running. Its output will appear here.'
        : 'No summary was recorded.');
    const verification = attempt.verificationOrigin;
    const originLink = verification
      ? `<p class="progress-meta">Live verification · <a href="#attempt-${escape(verification.attemptId)}" data-verification-origin>Open originating investigation</a></p>`
      : '';
    const mergeRepairSettings = (attempt.details || []).filter(({ key }) => key === 'mergeRepairSettings');
    const detailBlock = merge
      ? mergeRepairSettings.length
        ? `<details data-preserve="merge-repair-settings-${escape(attempt.id)}"><summary>Merge repair worker settings</summary><pre class="attempt-output">${escape(
            JSON.stringify(
              mergeRepairSettings.map(({ value }) => value),
              null,
              2
            )
          )}</pre></details>`
        : ''
      : attempt.details?.length
        ? `<details data-preserve="details-${escape(attempt.id)}"><summary>Details used</summary><pre class="attempt-output">${escape(JSON.stringify(attempt.details, null, 2))}</pre></details>`
        : '';
    return `<div class="block-progress" id="attempt-${escape(attempt.id)}" data-attempt-id="${escape(attempt.id)}">${originLink}<div class="progress-heading"><span>${statusIcon(attempt.status)} ${escape(statusText(attempt.status, attempt))}${attempt.invalidatedAt ? ' · Invalidated' : ''}</span><span class="progress-meta">Attempt ${index + 1} ${escape(window.factoryConnectionLabel?.(attempt.executionConnection) || '')}</span></div><p class="detail-copy" data-ai-text data-ai-key="summary-${escape(attempt.id)}" data-ai-source="${escape(summary)}">${escape(summary)}</p>${attempt.result?.pr ? prLink({ number: attempt.result.pr, url: attempt.result.url }) : ''}<p class="progress-meta" style="margin-top:9px">${escape(date(attempt.startedAt))}${attempt.modelSettings?.model ? ` · ${attempt.modelSettings.conditional ? 'Repair model (if needed)' : 'Model'}: ${escape(attempt.modelSettings.model)}` : ''}${attempt.endedAt ? ` · ended ${escape(date(attempt.endedAt))}` : ''}</p>${attempt.output ? `<pre class="attempt-output" data-ai-text data-ai-key="live-${escape(attempt.id)}" data-ai-source="${escape(attempt.output)}">${escape(attempt.output)}</pre>` : ''}${attemptResult(attempt, summary)}${detailBlock}${attempt.systemPrompt ? `<details data-preserve="prompt-${escape(attempt.id)}"><summary>System prompt used</summary><pre class="attempt-output">${escape(attempt.systemPrompt)}</pre></details>` : ''}${attemptEvidence(attempt, merge)}</div>`;
  }

  function comments(block) {
    const entries = block.comments || [];
    return `<section class="detail-section"><div class="section-label">${block.kind === 'prototype' ? 'Prototype feedback' : 'Block notes'}</div>${entries.length ? `<div class="timeline">${entries.map((comment) => `<article class="message"><div class="message-meta"><span class="message-author">You</span><time>${escape(date(comment.at))}</time></div><p class="message-body">${escape(comment.text)}</p></article>`).join('')}</div>` : '<p class="inline-empty">No comments yet.</p>'}${commentForm(block)}</section>`;
  }

  function commentForm(block) {
    return `<form class="comment-composer" id="comment-form"><label class="field">${block.kind === 'prototype' ? 'What should change?' : 'Add a note'}<textarea name="comment" data-field="comment" rows="3" placeholder="Add context for this block…" required>${escape(draft().comment || '')}</textarea></label><button class="small-button" type="submit" data-action="comment"${state.pending ? ' disabled' : ''}>Save comment</button></form>`;
  }

  function editChecklist(block, changes) {
    if (block.kind !== 'edit') return '';
    const edits = changes.edits || block.edits || [];
    return `<section class="detail-section"><div class="section-label">Edits to apply</div>${edits.map((edit) => `<label class="check-row"><input type="checkbox" data-edit="${escape(edit.id)}"${edit.enabled !== false ? ' checked' : ''} /><span>${escape(edit.text)}</span></label>`).join('') || '<p class="inline-empty">Add an edit below. Checked edits will be included when this block runs.</p>'}<div class="edit-add"><input id="new-edit" data-field="newEdit" placeholder="Describe an edit…" aria-label="New edit" value="${escape(changes.newEdit || '')}" /><button type="button" class="small-button" data-add-edit>Add</button></div></section>`;
  }

  let blockContents = new Map();

  function blockContent(block) {
    return block?.readOnly ? undefined : blockContents.get(block?.definition ?? block?.kind);
  }

  document.addEventListener('factory-ui-sources', (event) => {
    const previous = blockContents;
    blockContents = new Map(
      event.detail.filter((entry) => entry.document).map((entry) => [entry.id.split('/').at(-1), entry])
    );
    if ($('graph').dataset.issue !== state.issueId) return;
    for (const block of state.view?.flow?.blocks ?? []) {
      const key = block.definition ?? block.kind;
      const entry = blockContent(block);
      if (entry?.description === previous.get(key)?.description && entry?.id === previous.get(key)?.id) continue;
      const element = $('graph').querySelector(`[data-block="${CSS.escape(block.id)}"]`);
      if (!element) continue;
      if (entry) element.dataset.uiSource = entry.id;
      else element.removeAttribute('data-ui-source');
      element.querySelector('.block-description').textContent = blockDescription(block, blockStyle(key));
    }
  });

  function cleanupResults(attempt) {
    return (attempt?.result?.results || [])
      .map((item) => {
        const retry =
          ['failed', 'preserved'].includes(item.status) && !state.view.closureBusy
            ? `<button class="small-button" type="button" data-cleanup-retry="${escape(item.id)}">Retry</button>`
            : '';
        return `<p>${escape(item.name || item.kind || 'Resource')} · ${escape(item.reason)} ${retry}</p>`;
      })
      .join('');
  }

  function closureRetryLabel(kind, attempt) {
    if (kind === 'retro') return attempt?.status === 'completed' ? 'Continue closure' : 'Retry Retro';
    return attempt ? 'Retry Cleanup' : 'Run Cleanup';
  }

  function closureRecoveryControls(block, attempt) {
    const closing = awaitingClosure();
    if (!closing) return '';
    const pendingRetro = closureNeedsRetro(closing);
    if (block.kind === 'retro' && !pendingRetro) return '';
    const disabled = state.pending || storeUnavailable() ? ' disabled' : '';
    const retry =
      block.kind === 'cleanup' && pendingRetro
        ? ''
        : `<button class="small-button" type="button" data-closure-action="retry-closure"${disabled}>${closureRetryLabel(block.kind, attempt)}</button>`;
    const skip = pendingRetro
      ? `<button class="small-button" type="button" data-closure-action="skip-retro"${disabled}>Continue to Cleanup</button>`
      : '';
    return `<div class="block-actions">${retry}${skip}</div>`;
  }

  function historicalIssueLink(id) {
    const issue = state.index.issues.find((entry) => entry.id === id);
    return `<li><a href="/?issue=${encodeURIComponent(id)}">${escape(issue?.title || 'Open saved issue')}</a></li>`;
  }
  function historicalOutputProgress(block) {
    const ids = block.historicalCompletion.issueIds || [];
    return `<p class="detail-copy">Completed by an earlier investigation run.</p><ul>${ids.map(historicalIssueLink).join('')}</ul>`;
  }
  const agentQuestionDrafts = new Map();
  const questionDraftKey = (request, id) => `${state.issueId}/${request.attemptId}/${request.requestId}/${id}`;
  document.addEventListener('input', (event) => {
    if (event.target.dataset.agentQuestionKey)
      agentQuestionDrafts.set(event.target.dataset.agentQuestionKey, event.target.value);
  });
  function agentApprovalCard(request) {
    const questions = request.params.questions || [];
    const content = questions.length
      ? questions
          .map((question) => {
            const key = questionDraftKey(request, question.id);
            const options = (question.options || []).map(({ label }) => label).join(', ');
            return `<label class="field">${escape(question.question)}<input data-agent-question="${escape(question.id)}" data-agent-question-key="${escape(key)}" value="${escape(agentQuestionDrafts.get(key) || '')}" placeholder="${escape(options)}" /><small>You can also enter your own answer.</small></label>`;
          })
          .join('') + '<button class="small-button" data-action="agent-answer">Send answers</button>'
      : `<pre class="attempt-output">${escape(request.params.command)}\n${escape(request.params.reason)}</pre>${request.options.map((option) => `<button class="small-button" data-action="agent-answer" data-decision="${escape(option.id)}">${escape(option.label)}</button>`).join('')}`;
    return `<section class="detail-section" data-agent-approval="${escape(request.requestId)}" data-attempt-id="${escape(request.attemptId)}"><p>Agent input required</p>${content}</section>`;
  }
  function blockProgress(block, last, attempts, published) {
    if (last) return attemptCard(last, attempts.length - 1, block.kind === 'merge');
    const receipt = recoveredDelivery(block);
    if (receipt)
      return `<p>${escape(recoveredDeliveryDescription(block, receipt))} ${prLink({ url: receipt.url, number: receipt.pr })}</p>`;
    if (block.historicallyCompleted) return historicalOutputProgress(block);
    return `<p class="inline-empty">${published ? `PR #${escape(published)} has been published. Run Merge to check it.` : 'This block has not run yet. Review its inputs before starting.'}</p>`;
  }

  function blockCommentary(attempt) {
    const updates = (attempt.chatActivity || []).filter((entry) => entry.commentary);
    const summary = !runningStatuses.has(attempt.status) && attempt.summary;
    const feedback = !updates.length && attemptFeedback(attempt);
    const messages = updates.map(
      ({ id, text }) => `<p class="detail-copy" data-view-key="${escape(id)}">${escape(text)}</p>`
    );
    if (feedback) messages.push(`<p class="detail-copy">${escape(feedback)}</p>`);
    return (
      (summary ? `<p class="detail-copy" data-progress-summary>${escape(summary)}</p>` : '') +
      `<div role="log" aria-label="Commentary updates">${messages.join('') || (summary ? '' : '<p class="inline-empty">No Codex commentary yet.</p>')}</div>`
    );
  }

  function blockProgressSection(block, last, attempts) {
    const output = blockProgress(block, last, attempts, attempts.at(-1)?.supersededByPR);
    const previous = last ? attempts.slice(0, -1) : attempts;
    const tab = state.showBlockErrorOutput ? 'full-output' : state.progressTab;
    const tabs = Object.entries(progressTabs).map(
      ([id, label]) =>
        `<button type="button" role="tab" id="progress-tab-${id}" aria-controls="progress-panel-${id}" aria-selected="${id === tab}" tabindex="${id === tab ? 0 : -1}" data-progress-tab="${id}">${label}</button>`
    );
    const history = previous.length
      ? `<details class="attempt-history" data-preserve="attempt-history"><summary>${previous.length} earlier ${previous.length === 1 ? 'attempt' : 'attempts'}</summary>${previous.map((attempt, index) => attemptCard(attempt, index, block.kind === 'merge')).join('')}</details>`
      : '';
    const panel = (id, content) =>
      `<div role="tabpanel" id="progress-panel-${id}" aria-labelledby="progress-tab-${id}" tabindex="0"${id === tab ? '' : ' hidden'}>${content}</div>`;
    return `<section class="detail-section"><div class="section-label">${isRunning(block) ? 'Current progress' : 'Progress'}<span data-ui-value="Status comes from the saved block.">${escape(statusText(status(block), last))}</span></div><div class="inspector-tabs" role="tablist" aria-label="Progress">${tabs.join('')}</div>${panel('commentary', last ? blockCommentary(last) : tab === 'commentary' ? output : '')}${panel('full-output', (last || tab === 'full-output' ? output : '') + history)}</section>`;
  }

  function mergeProofSummary(block, attempt) {
    if (block.kind !== 'merge' || recoveredDelivery(block)) return '';
    const count = (state.view.artifacts || []).filter(
      (artifact) => artifact.blockId === block.id && artifact.attemptId === attempt?.id
    ).length;
    return `<section class="detail-section" aria-label="Merge proof"><p>${count} proof ${count === 1 ? 'artifact' : 'artifacts'} from the latest run. <a href="#tab-artifacts" data-open-merge-artifacts>Open Artifacts</a></p>${window.renderDeliveryLogs(attempt?.result?.deliveryVerification, state.issueId)}</section>`;
  }

  function blockSettings(block, values) {
    if (block.kind === 'merge' && state.view?.flow.bossBatch) return '';
    const lanes = [0, 1, 2, 3].map(
      (lane) =>
        `<option value="${lane}"${Number(values.lane || 0) === lane ? ' selected' : ''}>${lane === 0 ? 'Main lane' : `Parallel lane ${lane + 1}`}</option>`
    );
    const iterations =
      block.kind === 'sol'
        ? `<label class="field">Iterations<input type="number" name="iterations" data-field="iterations" min="1" max="20" value="${escape(values.iterations || 1)}" /></label>`
        : '';
    return `<section class="detail-section" data-view-key="block-settings"><div class="section-label">Block settings</div><label class="field">Name<input name="label" data-field="label" value="${escape(values.label || '')}" /></label><div class="field-row"><label class="field">Parallel lane<select name="lane" data-field="lane">${lanes.join('')}</select></label>${iterations}</div></section>`;
  }

  function blockDetails(block) {
    if (state.view.flow.request)
      return '<section class="detail-section"><p class="detail-copy">Restart the Factory server to edit this flow. Your saved issue is available.</p></section>';
    if (block.readOnly)
      return `<section class="detail-section"><p class="detail-copy">This operation started through the existing issue controls. Check Server actions before starting a new Flow block.</p>${block.attempts.map((attempt, index) => attemptCard(attempt, index)).join('')}</section>`;
    if (block.kind === 'request')
      return (
        window.factoryBlockModel(state.view.blockModels?.[block.id], block.model || '', definitionActions(block)) +
        requestDetails(block)
      );
    const changes = draft();
    const values = { ...block, ...changes };
    const attempts = block.attempts || [];
    const last = displayedAttempt(block);
    const permissions = (state.view.agentApprovals || []).filter((request) => request.blockId === block.id);
    if (['retro', 'cleanup'].includes(block.kind))
      return `${window.factoryBlockModel(state.view.blockModels?.[block.id])}<section class="detail-section">${last ? attemptCard(last, attempts.length - 1) : '<p>This block runs during Close.</p>'}${closureRecoveryControls(block, last)}${block.kind === 'cleanup' ? cleanupResults(last) : ''}${
        attempts.length > 1
          ? `<details><summary>Earlier attempts</summary>${attempts
              .slice(0, -1)
              .map((attempt, index) => attemptCard(attempt, index))
              .join('')}</details>`
          : ''
      }</section>`;
    const locked = state.pending ? ' disabled' : '';
    const sections = {
      settings: `<form id="block-form">${window.factoryBlockModel(state.view.blockModels?.[block.id], values.model || '', definitionActions(block))}${investigationSourcePicker(block)}${declaredDetails(block, true)}${outputsSection(block)}${systemPromptEditor(block, values, locked)}${editChecklist(block, changes)}${blockSettings(block, values)}${saveRow()}</form>`,
      progress: blockProgressSection(block, last, attempts),
      notes: comments(block),
    };
    return (
      permissions
        .filter((request) => !request.scope)
        .map(agentApprovalCard)
        .join('') +
      investigationActions(block) +
      mergeProofSummary(block, last) +
      workScopePicker(block) +
      Object.values(sections).join('')
    );
  }

  function groupWorkChildren(block) {
    if (!['work', 'tdd', 'edit'].includes(block.kind)) return [];
    if (!state.view) return previewControls(block)?.workChildren ?? [];
    const { grouping } = state.view;
    if (grouping?.sequential || grouping?.stacked) return [];
    return grouping?.children ?? [];
  }

  function workScopePicker(block) {
    const children = groupWorkChildren(block);
    if (!children.length || isRunning(block) || state.view?.issue.readOnly) return '';
    const excluded = excludedWorkChildren.get(draftKey());
    return `<section class="detail-section" data-view-key="work-scope" aria-label="Work scope"><div class="section-label">Sub-issues for this run</div>${children
      .map(
        (child) =>
          `<label class="check-row"><input type="checkbox" data-work-child="${escape(child.id)}"${excluded?.has(child.id) ? '' : ' checked'} />${escape(issueLabel(child))}</label>`
      )
      .join('')}</section>`;
  }

  function selectedWorkChildren(block) {
    const children = groupWorkChildren(block);
    const excluded = excludedWorkChildren.get(draftKey());
    if (!excluded?.size || !children.length) return;
    return children.filter(({ id }) => !excluded.has(id)).map(({ id }) => id);
  }

  $('inspector-body').addEventListener('keydown', (event) => {
    const button = event.target.closest('[data-progress-tab]');
    if (!button) return;
    const keys = { ArrowLeft: true, ArrowRight: true, Home: true, End: true };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    const tabs = button.parentElement.querySelectorAll('[data-progress-tab]');
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs[button === tabs[0] ? 1 : 0];
    next.click();
    next.focus();
  });

  $('inspector-body').addEventListener('click', (event) => {
    const progressTab = event.target.closest('[data-progress-tab]');
    if (progressTab) {
      state.progressTab = progressTab.dataset.progressTab;
      state.showBlockErrorOutput = false;
      view.write('block-progress-tab', state.progressTab);
      renderInspector();
      return;
    }
    if (!event.target.closest('[data-open-merge-artifacts]')) return;
    event.preventDefault();
    $('tab-artifacts').click();
    $('tab-artifacts').focus({ preventScroll: true });
  });

  $('inspector-body').addEventListener('change', (event) => {
    const id = event.target.dataset.workChild;
    if (!id) return;
    const key = draftKey();
    const excluded = excludedWorkChildren.get(key) || new Set();
    if (event.target.checked) excluded.delete(id);
    else excluded.add(id);
    excludedWorkChildren.set(key, excluded);
  });

  function conversationMessage(message, renderMessage) {
    const producer = state.view.flow.blocks.find((entry) => entry.id === message.blockId);
    const chat = window.timeyChatProgress;
    return (
      chat.milestones(message.progress, message.id) +
      renderMessage({
        id: message.id,
        at: message.at,
        user: message.actor === 'human',
        label: message.role || message.actor,
        meta: producer?.label,
        content: `<p class="message-body">${escape(message.body)}</p>`,
        aiSource: message.body,
        aiKey: 'flow-conversation-' + message.id,
        copySource: message.body,
        tail: chat.commands(message.progress?.commands, message.id + '-reply'),
      })
    );
  }

  function renderConversation(block) {
    const { conversation: messages = [], conversationProgress, humanInput, lastBlockingError } = state.view || {};
    const chat = window.timeyChatProgress;
    const notice = humanInput ? humanInput.message || 'Needs your input' : lastBlockingError?.message;
    const activity =
      chat.milestones(conversationProgress, 'flow-live') +
      (notice ? `<p class="chat-milestone" role="alert">${escape(notice)}</p>` : '') +
      chat.live({ ...conversationProgress, ...blockerRetryProgress() }, issueWorking());
    const history = conversationHistory(messages, activity);
    return `<p class="conversation-context">This issue's conversation shows notes and responses from its blocks.</p>${history}${block ? commentForm(block) : ''}`;
  }

  function conversationHistory(messages, activity) {
    if (!messages.length && !activity)
      return '<p class="inline-empty">No conversation entries yet. Starting a block will retain its activity here.</p>';
    const renderMessage = window.createChatMessageRenderer();
    return `<div class="timeline" data-chat-history>${messages.map((message) => conversationMessage(message, renderMessage)).join('')}${activity}</div>`;
  }

  function renderArtifacts(block, artifacts) {
    if (!block) return '<p class="inline-empty">Select a block to see its artifacts.</p>';
    const cards = (attempt) =>
      Object.entries(attempt.artifacts?.values || {})
        .map(
          ([key, value]) =>
            `<article class="artifact"><h3>${escape(key)}</h3><pre class="detail-value">${escape(displayValue(value))}</pre></article>`
        )
        .join('') +
      artifacts
        .filter((artifact) => artifact.attemptId === attempt.id)
        .map(
          (artifact) =>
            `<article class="artifact"><div class="artifact-header"><h3>${escape(artifact.label)}</h3></div><p class="artifact-path">${escape(artifact.path)}</p><div class="artifact-actions"><button class="small-button" data-open-file="${escape(artifact.path)}" data-artifact-id="${escape(artifact.id)}">Inspect ↗</button><button class="small-button danger-button" data-delete-artifact="${escape(artifact.id)}"${state.pending ? ' disabled' : ''}>Delete</button></div></article>`
        )
        .join('');
    const attempts = block.attempts;
    const current = attempts.length ? cards(attempts.at(-1)) : '';
    const previous = attempts
      .slice(0, -1)
      .map((attempt, index) => {
        const saved = cards(attempt);
        return saved
          ? `<details class="attempt-history" data-artifact-run="${escape(attempt.id)}"><summary>Previous artifacts · Run ${index + 1}</summary>${saved}</details>`
          : '';
      })
      .reverse()
      .join('');
    return (
      investigationActions(block) +
      (current || '<p class="inline-empty">No artifacts from the latest run.</p>') +
      previous
    );
  }

  function renderBlockRunControl(block) {
    const runButton = $('run-block');
    if (state.view?.databaseWait && !isRunning(block)) {
      runButton.hidden = true;
      return;
    }
    const running = isRunning(block);
    const recovering = block?.attempts.some(
      (attempt) => !attempt.reconciledAt && ['running', 'stopping', 'uncertain'].includes(attempt.status)
    );
    const retrying = ['blocked', 'failed', 'stopped'].includes(status(block));
    const continuing = recovering || retrying;
    runButton.hidden =
      !block ||
      Boolean(state.view.issue.batchTermination?.at) ||
      block.readOnly ||
      Boolean(state.view.issue.readOnly && !running) ||
      Boolean(state.view.grouping?.master) ||
      Boolean(state.view.flow.request) ||
      (state.view.issue.state === 'needs-approval' && block.kind === 'close') ||
      (!running && ['retro', 'cleanup'].includes(block.kind)) ||
      (block.kind === 'close' && state.view.issue.status === 'closed');
    runButton.dataset.action = running ? 'stop' : continuing ? 'continue' : 'start';
    runButton.textContent = running
      ? '■ Stop'
      : recovering
        ? 'Recover'
        : mergeApproval(block)
          ? 'Approve merge'
          : blockHumanInput(block)
            ? 'Continue'
            : retrying
              ? 'Retry'
              : '▷ Run';
    if (status(block) === 'stopped' && latest(block)?.pauseRequestedAt) runButton.textContent = 'Resume block';
    runButton.classList.toggle('danger-button', running);
  }

  function blockDeletionReason(block) {
    if (!block) return 'Select a block.';
    if (state.view?.issue?.readOnly) return 'This merged issue is read-only.';
    if (block.kind === 'request') return 'Request is required for the issue flow.';
    if (block.readOnly) return 'Manage this operation from its original controls.';
    const closing = state.view?.flow.closing;
    if (closing && !closing.complete) return 'Finish the closure sequence before deleting blocks.';
    if (isRunning(block) || status(block) === 'uncertain') return 'Stop or reconcile the block before deleting it.';
    return '';
  }

  function renderBlockDeletion(block) {
    const button = $('delete-block');
    button.hidden = !block;
    button.title = blockDeletionReason(block) || 'Delete block';
  }

  let inspectorBottom = 0;
  const inspectorSize = new ResizeObserver(() => followInspectorResize($('inspector-body')));

  function followInspectorResize(body) {
    if (Math.abs(body.scrollTop - inspectorBottom) < 2 && !view.captureSelection(body)) {
      body.scrollTop = body.scrollHeight;
    }
    inspectorBottom = body.scrollHeight - body.clientHeight;
  }

  function observeInspectorHistory(body, conversation) {
    inspectorSize.disconnect();
    if (!conversation) return;
    inspectorBottom = body.scrollHeight - body.clientHeight;
    inspectorSize.observe(body);
    for (const child of body.children) inspectorSize.observe(child);
  }

  function renderInspectorContent(body, html, scope) {
    const conversation = state.tab === 'conversation';
    const follow =
      conversation && (inspectorRender?.scope !== scope || view.follows(body, view.captureSelection(body)));
    body.toggleAttribute('data-chat-scroll', conversation);
    const field = body.querySelector('[data-view-key=block-settings] :focus, .system-prompt :focus');
    const bounds = field?.getBoundingClientRect();
    const pane = field && body.getBoundingClientRect();
    const wasVisible = bounds && bounds.bottom > pane.top && bounds.top < pane.bottom;
    view.render(body, html, scope);
    if (wasVisible && field === document.activeElement) field.scrollIntoView({ block: 'nearest' });
    if (follow && !view.dragging(body)) body.scrollTop = body.scrollHeight;
    observeInspectorHistory(body, conversation);
  }

  function previewSelection() {
    if (!hasInteractivePreview(state.issueId)) return;
    const graph = $('graph');
    const preview = state.index.issues.find(({ id }) => id === state.issueId)?.flowPreview;
    const block = preview?.blocks.find(({ id }) => id === state.requestedBlock);
    for (const card of graph.querySelectorAll('[data-block]')) {
      const selected = card.dataset.block === block?.id;
      card.setAttribute('aria-pressed', String(selected));
      card.classList.toggle('selected', selected);
    }
    return block;
  }

  function previewControls(block) {
    if (!block || state.view || state.connectionError || storeUnavailable()) return;
    const row = state.index.issues.find(({ id }) => id === state.issueId);
    const preview = row?.flowPreview;
    if (
      !preview?.editable ||
      row.readOnly ||
      row.github?.state === 'closed' ||
      row.flowRevision !== preview.revision ||
      block.readOnly ||
      closureBlockKinds.has(block.kind)
    )
      return;
    return {
      run: previewRunAction(block),
      revision: preview.revision,
      nativeRecovery: preview.nativeRecovery,
      workChildren: preview.workChildren,
    };
  }

  function previewRunAction(block) {
    if (['publish', 'merge', 'delete-worktree'].includes(block.kind)) return;
    const attempt = latest(block);
    if (attempt?.status === 'uncertain') return;
    return ['failed', 'blocked', 'stopped'].includes(status(block)) ? 'continue' : 'start';
  }

  function renderPreviewRun(block) {
    const action = previewControls(block)?.run;
    if (!action) return;
    const button = $('run-block');
    button.hidden = false;
    button.dataset.action = action;
    button.textContent = action === 'continue' ? 'Retry' : '▷ Run';
  }

  function previewForm(block) {
    if (!previewControls(block) || block.kind === 'request') return '';
    const values = { ...block, ...draft() };
    const prompt = systemPromptEditor(block, values, state.pending ? ' disabled' : '');
    return `<form id="block-form">${prompt}${blockSettings(block, values)}${saveRow()}</form>`;
  }

  function previewDetails(block, style) {
    if (!block)
      return '<div class="inspector-empty"><span aria-hidden="true">↖</span><p>Select an issue and a block to inspect its intent, progress and evidence.</p></div>';
    const attempt = latest(block);
    const progress = attempt?.invalidatedAt ? 'invalidated' : attempt?.status || blockDefaultStatus(block);
    return `<section class="detail-section"><div class="section-label">${escape(words(progress))}</div><p class="detail-copy">${escape(style.description)}</p></section>${workScopePicker(block)}${previewForm(block)}`;
  }

  function renderInspector() {
    const attached = Boolean(state.view?.masterRun?.child);
    $('inspector-title').hidden = attached;
    $('inspector-tabs').hidden = attached || !state.view;
    $('inspector-body').hidden = attached;
    if (attached) return;
    const current = activeBlock();
    const block = current || previewSelection();
    const style = blockStyle(block?.definition ?? block?.kind);
    $('inspector-title').style.setProperty('--block-color', style.color);
    $('inspector-symbol').textContent = block ? style.icon : '◇';
    $('inspector-block-name').textContent = block?.label || 'Select a block';
    renderBlockRunControl(current);
    renderPreviewRun(block);
    renderBlockDeletion(current);
    setBusy(state.pending);
    const artifacts = (state.view?.artifacts || []).filter((artifact) => artifact.blockId === block?.id);
    $('artifact-count').textContent = artifacts.length || '';
    for (const button of document.querySelectorAll('[role="tab"][data-tab]'))
      button.setAttribute('aria-selected', String(button.dataset.tab === state.tab));
    const body = $('inspector-body');
    body.setAttribute('aria-labelledby', `tab-${state.tab}`);
    const scope = JSON.stringify([state.issueId, block?.id, state.tab]);
    const html = !state.view
      ? previewDetails(block, style)
      : state.tab === 'artifacts'
        ? renderArtifacts(block, artifacts)
        : state.tab === 'conversation'
          ? renderConversation(block)
          : block
            ? blockDetails(block)
            : '<p class="inline-empty">Add a block to begin this issue.</p>';
    if (inspectorRender?.scope === scope && inspectorRender.html === html) return;
    renderInspectorContent(body, html, scope);
    if (current) view.write('flow-selection:' + state.issueId, { blockId: state.blockId, tab: state.tab });
    inspectorRender = { scope, html };
  }

  function playbackIssueState() {
    const issue = state.view?.issue;
    if (issue?.location === 'archive') return 'archived';
    if (issue?.location === 'closed' || issue?.status === 'closed') return 'closed';
    if (['blocked', 'need-input'].includes(issue?.status) || state.view?.humanInput) return 'blocked';
    return '';
  }

  function renderBlockPause(blocks) {
    const button = $('pause-current-block');
    const block = blocks.find((item) => ['work', 'merge'].includes(item.kind) && status(item) === 'running');
    const attempt = latest(block);
    button.hidden = !state.view?.issue?.localOwner || !attempt || Boolean(attempt.pauseRequestedAt);
    if (button.hidden) return;
    button.textContent = block.kind === 'merge' ? 'Pause Merge' : 'Pause Work';
    button.title =
      'Interrupt this attempt and keep its progress. A merge already sent to GitHub must finish confirming.';
    button.dataset.block = block.id;
    button.dataset.attempt = attempt.id;
  }

  function renderPlaybackButton(mode) {
    const labels = { start: 'Start', resume: 'Resume', pause: 'Pause', close: 'Close', archive: 'Archive' };
    const issueState = playbackIssueState();
    $('issue-playback').dataset.playbackMode = mode;
    $('issue-playback').innerHTML =
      (mode === 'archive' || issueState === 'blocked'
        ? statusIcon(mode === 'archive' ? 'closed' : issueState) + ' '
        : '') + (labels[mode] || 'Start');
    $('issue-playback').setAttribute('aria-label', (labels[mode] || 'Start') + ' issue');
  }

  function playbackSpinner(blocks, playback) {
    const selected = state.view?.issue;
    const row = selected && issueIndexRow(selected);
    const progress = row?.masterId && issueProgress(row);
    if (progress) return progress;
    return independentPlaybackSpinner(blocks, playback);
  }

  function independentPlaybackSpinner(blocks, playback) {
    if (playback?.userPaused || state.view?.humanInput || playback?.mode === 'waiting') return '';
    return issueWorking() ? activeSpinner(blocks.find(blockWorking) || { kind: 'issue' }) : '';
  }

  function pausedPlaybackLabel(blocks) {
    const current = blocks.find(isRunning);
    if (!current) return 'Paused';
    return latest(current)?.pauseRequestedAt ? 'Pausing…' : 'Pausing after this block';
  }

  function databaseWaitLabel({ databaseWait, issue }) {
    if (databaseWait.warning || issue.executionStatus !== 'waiting-database') return databaseWait.message;
    return 'Retrying automatically';
  }

  function renderPlaybackStatus(blocks, playback) {
    const run = state.view?.runRequest;
    if (state.view?.databaseWait) {
      $('stop-queued-run').hidden = true;
      $('playback-status').textContent = databaseWaitLabel(state.view);
      return;
    }
    if (state.view?.issue?.disconnected && !state.view.issue.activity) {
      $('stop-queued-run').hidden = true;
      $('playback-status').textContent = 'Interrupted. Review ownership before releasing the claim.';
      return;
    }
    $('stop-queued-run').hidden =
      run?.state !== 'queued' || Boolean(state.view?.issue?.ownership || state.view?.issue?.disconnected);
    const activity = state.view?.issue?.activity;
    if (activity) {
      const dependencies = run?.dependencies ? runWaitMarkup(state.issueId, run) : '';
      const row = issueIndexRow(state.view.issue);
      const master = progressMaster(row);
      const lock = master && !master.subIssueOrder ? progressLock(row, master) : '';
      view.render($('playback-status'), lock + activityMarkup(activity) + dependencies);
      return;
    }
    if (run?.state === 'queued' && !playback?.userPaused) {
      view.render($('playback-status'), runWaitMarkup(state.issueId, run));
      return;
    }
    const retry = blockerRetryProgress();
    const status = playback?.userPaused
      ? pausedPlaybackLabel(blocks)
      : run?.reason || [retry?.label, retry?.text].filter(Boolean).join(' · ');
    $('playback-status').innerHTML = status ? escape(status) : playbackSpinner(blocks, playback);
  }

  function renderPlayback(blocks) {
    const playback = state.view?.autoplay;
    const mode = playbackAction();
    const waiting = blocks.find((block) => playback?.mode === 'waiting' && playback.blockId === block.id);
    renderPlaybackButton(mode);
    renderBlockPause(blocks);
    const waitingButton = $('waiting-block');
    waitingButton.hidden = !waiting;
    waitingButton.textContent = waiting ? waiting.label + ' needs confirmation' : '';
    waitingButton.dataset.block = waiting?.id || '';
    const input = state.view?.agentApprovals?.[0]?.scope ? null : state.view?.humanInput;
    renderPlaybackStatus(blocks, playback);
    const blocker = state.view?.lastBlockingError;
    const reason = playback?.reason;
    const result = [
      input?.message || (reason === blocker?.message ? '' : reason),
      ...(state.view?.openBrowserReplayWarnings ?? []),
    ]
      .filter(Boolean)
      .join(' ');
    $('issue-results').hidden = !state.view?.issue || !result;
    $('issue-results-title').textContent = input ? playbackInputTitle(blocks, input) : 'Results';
    $('issue-results').classList.toggle('needs-input', Boolean(input));
    $('issue-results-message').textContent = result;
    $('issue-input-actions').hidden = !input;
    renderIssueInput(input);
    const url = safeUrl(input?.url);
    $('issue-input-link').hidden = !url;
    $('issue-input-link').href = url || '';
    $('issue-input-link').textContent = input?.actionLabel || 'Review PR';
  }

  function renderIssueInput(input) {
    const token = input?.kind === 'branch-conflict' ? input.token : '';
    const field = $('issue-conflict-answer');
    $('issue-conflict-decision').hidden = !token;
    if (token && field.dataset.token !== token) {
      field.dataset.token = token;
      field.value = '';
    }
    const button = $('issue-input-continue');
    button.textContent =
      {
        agent: 'Open request',
        'branch-conflict': 'Record decision and continue',
      }[input?.kind] ?? 'Continue';
  }

  function setIssueInputAvailability(busy, attached) {
    const input = state.view?.humanInput;
    const block = state.view?.flow?.blocks.find(({ id }) => id === input?.blockId);
    $('issue-input-continue').disabled =
      busy ||
      (!block && input?.kind !== 'branch-conflict') ||
      (input?.kind !== 'agent' &&
        (state.newActionsPaused || attached || operationPaused(block) || state.view.flow.blocks.some(isRunning)));
  }

  function playbackInputTitle(blocks, input) {
    const child = latest(blocks.find(({ id }) => id === input.blockId))?.sequentialChild;
    return child ? 'Needs your input · ' + child.title : 'Needs your input';
  }

  let permissionReview;

  function currentPermissions() {
    const issue = state.view?.issue;
    if (!issue || issue.id !== state.issueId || issue.readOnly || ['closed', 'archive'].includes(issue.location))
      return [];
    const commands = (state.view.agentApprovals || []).filter(({ scope, blockId, attemptId }) => {
      const block = state.view.flow.blocks.find(({ id }) => id === blockId);
      return scope && latest(block)?.id === attemptId && status(block) === 'running';
    });
    return [...commands, ...(state.view.liveVerificationReviews || []).filter(({ scope }) => scope)];
  }

  function liveVerificationScopeMarkup({ scope, declined }) {
    const { reason, repository, branch, target, targetHead, candidate, advance } = scope;
    const rows = [
      ['GitHub repository', repository],
      ['Disposable source branch', branch],
      ['Protected test target', target],
      ['Target revision', targetHead],
      ['Candidate revision', candidate.head],
      ['Candidate tree', candidate.tree],
      ['Advance pull request', '#' + advance.number + ' · ' + advance.branch + ' · ' + advance.head],
    ];
    return `<p class="permission-reason">${escape(reason)}</p>
      ${declined ? '<p>Permission was declined. The live check is still blocked.</p>' : ''}
      ${rows.map(([label, value]) => `<p><strong>${label}</strong> <code>${escape(value)}</code></p>`).join('')}
      <p><strong>Requested writes</strong></p><ul>
        <li>Create the disposable source branch at the candidate revision.</li>
        <li>Open a pull request from that branch to the protected test target.</li>
        <li>Merge the reviewed advance pull request after the candidate passes required checks.</li>
        <li>Attempt the stale merge. After GitHub rejects it, update the source from the advanced target, recheck it and merge the verification pull request.</li>
      </ul><p>Allow once authorizes this live verification. GitHub may run branch checks and apply the repository’s automatic branch deletion setting after a merge.</p>`;
  }

  function permissionScopeMarkup(request) {
    if (request.scope.operation) return liveVerificationScopeMarkup(request);
    const { command, cwd, reason } = request.scope;
    return `<p class="permission-reason">${escape(reason || 'The command requires permission to run.')}</p>
      <p>Allow once lets this block continue with the operation below.</p>
      ${cwd ? `<p><strong>Working directory</strong> <code>${escape(cwd)}</code></p>` : ''}
      <p><strong>Requested command</strong></p><pre class="attempt-output">${escape(command)}</pre>`;
  }

  function reviewedPermissionIsCurrent() {
    return (
      permissionReview?.issueId === state.issueId &&
      currentPermissions().some(
        ({ attemptId, blockId, requestId, scope }) =>
          attemptId === permissionReview.attemptId &&
          blockId === permissionReview.blockId &&
          requestId === permissionReview.requestId &&
          scope.token === permissionReview.scope.token
      )
    );
  }

  function updatePermissionReview() {
    if (!$('permission-review-dialog').open) return;
    const current = reviewedPermissionIsCurrent();
    $('permission-review-approve').disabled = state.pending || !current;
    if (!current) {
      $('permission-review-error').textContent =
        'This request changed. Close this review and open the current request.';
      $('permission-review-error').hidden = false;
    }
  }

  $('issue-permission-review').addEventListener('click', () => {
    const [request] = currentPermissions();
    if (!request || state.pending) return;
    permissionReview = { ...request, issueId: state.issueId };
    $('permission-review-scope').innerHTML = permissionScopeMarkup(request);
    $('permission-review-error').hidden = true;
    $('permission-review-dialog').showModal();
    updatePermissionReview();
  });
  async function submitPermission(approved) {
    if (state.pending || !reviewedPermissionIsCurrent()) return;
    const { blockId, attemptId, requestId, scope } = permissionReview;
    $('permission-review-approve').disabled = true;
    const options = { errorId: 'permission-review-error' };
    const result = scope.operation
      ? await action(
          'decide-live-verification',
          {
            blockId,
            attemptId,
            permissionToken: scope.token,
            decision: approved ? 'allow-once' : 'decline',
          },
          options
        )
      : await action(
          'agent-answer',
          {
            blockId,
            attemptId,
            requestId,
            response: { decision: scope.decision, permissionToken: scope.token },
          },
          options
        );
    if (result) {
      $('permission-review-dialog').close();
      if (scope.operation && approved) await load(true);
    }
    updatePermissionReview();
  }
  $('permission-review-approve').addEventListener('click', () => submitPermission(true));
  $('permission-review-decline').addEventListener('click', (event) => {
    if (!permissionReview?.scope.operation || !reviewedPermissionIsCurrent()) return;
    event.preventDefault();
    void submitPermission(false);
  });

  $('inspector-body').addEventListener('click', (event) => {
    const link = event.target.closest('[data-verification-origin]');
    if (!link) return;
    const attempt = document.getElementById(link.hash.slice(1));
    if (!attempt) return;
    event.preventDefault();
    const history = attempt.closest('details.attempt-history');
    if (history) history.open = true;
    attempt.scrollIntoView({ block: 'center' });
  });

  let displayedIssueError;

  function renderIssueErrorHistory() {
    const history = state.view?.issueErrorHistory || { errors: [], unresolvedCount: 0 };
    const errors = history.errors || [];
    const badge = $('issue-error-badge');
    badge.hidden = history.unresolvedCount < 1;
    badge.textContent = badge.hidden ? '' : String(history.unresolvedCount);
    if (!badge.hidden) badge.setAttribute('aria-label', `${history.unresolvedCount} unresolved errors`);
    else badge.removeAttribute('aria-label');
    $('issue-errors-empty').hidden = errors.length > 0;
    updateFolderMarkup(
      $('issue-error-list'),
      errors
        .map((error) => {
          const outcome = error.resolution?.status || 'unresolved';
          const status = { fixed: 'Fixed', handled: 'Handled', resolved: 'Resolved' }[outcome] || 'Unresolved';
          const occurred = date(error.at) || 'Time unknown';
          const resolution = error.resolution
            ? `<p>${escape(status)} ${date(error.resolution.at) || 'time unknown'} · ${escape(error.resolution.method || 'Method unknown')}</p>`
            : '';
          const block = state.view?.flow?.blocks.find(({ id }) => id === error.blockId);
          const open = block
            ? `<button type="button" class="small-button" data-error-block="${escape(block.id)}">Open block details</button>`
            : '';
          return `<li class="issue-results" data-view-key="${escape(error.id)}">
            <header><h2>${escape(error.blockLabel || words(error.operation) || 'Issue')}</h2><span data-error-status="${escape(outcome)}">${escape(status)}</span></header>
            <p class="muted">${escape(occurred)}${error.model ? ` · ${escape(error.model)}` : ''}</p>
            <p>${escape(error.message)}</p>
            ${resolution}
            ${open}
          </li>`;
        })
        .join(''),
      'issue-error-list:' + (state.view?.issue.id || '')
    );
  }

  function issueWorkReadOnly(issue) {
    return issue?.readOnly || ['closed', 'archive'].includes(issue?.location);
  }

  const dismissedRecentErrors = new Map();

  function failureKey(error) {
    return error && (error.id || JSON.stringify([error.at, error.operation, error.blockId]));
  }

  function dismissedFailure(issueId) {
    try {
      return dismissedRecentErrors.get(issueId) ?? localStorage.getItem('factory.dismissedError.' + issueId);
    } catch {
      return dismissedRecentErrors.get(issueId);
    }
  }

  function dismissFailure(issueId, key) {
    try {
      localStorage.setItem('factory.dismissedError.' + issueId, key);
      dismissedRecentErrors.delete(issueId);
    } catch {
      dismissedRecentErrors.set(issueId, key);
    }
    const recent = $('most-recent-error');
    if (state.view?.issue?.id === issueId && recent.dataset.errorKey === key) recent.hidden = true;
  }

  async function submitFlowAction(input, snapshot) {
    const previous = failureKey(snapshot?.issueErrorHistory?.latest);
    const proposal = snapshot?.issue;
    if (
      proposal?.reportBasis &&
      proposal.id === input.issueId &&
      ['play', 'start', 'continue', 'run-request', 'confirm-publish'].includes(input.action)
    )
      input = { ...input, reportBasis: proposal.reportBasis };
    const result = await postFlowAction(input);
    if (result.error) throw new Error(result.error);
    const started = result.accepted ?? (input.action === 'play' && result.flow?.issueId === input.issueId);
    if (started && previous && snapshot.issue.id === input.issueId) dismissFailure(input.issueId, previous);
    return result;
  }

  function renderRecentIssueError(issue, archived) {
    const { latest, latestStart } = state.view?.issueErrorHistory || {};
    const key = failureKey(latest);
    const recent = $('most-recent-error');
    const activity = issue?.activity;
    const recovering =
      latest?.attemptId &&
      (latest.attemptId === state.view?.databaseWait?.attemptId ||
        (latest.attemptId === activity?.attemptId && ['branch-update', 'retry-work'].includes(activity.code)));
    recent.hidden = recovering || archived || !latest || latestStart > latest.at || dismissedFailure(issue?.id) === key;
    recent.dataset.errorKey = key || '';
    $('recent-error-message').textContent = latest?.message || '';
  }

  $('dismiss-recent-error').addEventListener('click', () => {
    dismissFailure(state.view.issue.id, $('most-recent-error').dataset.errorKey);
    $('issue-tabs').querySelector('[aria-selected="true"]')?.focus();
  });

  function renderBlockingError() {
    const issue = state.view?.issue;
    const [permission] = currentPermissions();
    const unavailable = state.view?.liveVerificationReviews?.find(({ error }) => error);
    const archived = issueWorkReadOnly(issue);
    renderIssueErrorHistory();
    renderRecentIssueError(issue, archived);
    const error = permission
      ? {
          blockId: permission.blockId,
          blockLabel: state.view.flow.blocks.find(({ id }) => id === permission.blockId)?.label,
        }
      : unavailable && !archived
        ? { ...unavailable, message: unavailable.error }
        : null;
    displayedIssueError = error;
    $('issue-blocker').hidden = !error;
    $('issue-blocker-message').hidden = Boolean(permission);
    $('issue-blocker-message').textContent = error?.message || '';
    $('issue-blocker-context').textContent = error
      ? [error.childTitle, error.blockLabel || error.operation || 'Issue', error.model, date(error.at)]
          .filter(Boolean)
          .join(' · ')
      : '';
    $('issue-blocker-open').hidden = !error?.blockId;
    $('issue-permission').hidden = !permission;
    $('issue-permission-review').hidden = !permission;
    updateFolderMarkup($('issue-permission-scope'), permission ? permissionScopeMarkup(permission) : '');
    updatePermissionReview();
    const release = $('release-issue-claim');
    const precedingAction = $(permission ? 'issue-permission-review' : 'waiting-block');
    if (release.previousElementSibling !== precedingAction) precedingAction.after(release);
  }
  function openIssueBlockError(blockId) {
    if (!blockId) return;
    state.tab = 'details';
    issueExpanded = false;
    setIssueTab('flow');
    selectBlock(blockId);
    state.showBlockErrorOutput = true;
    renderInspector();
    $('inspector-body')
      .querySelector('[data-block-model-error], [name="model"], .block-progress')
      ?.scrollIntoView({ block: 'center' });
  }
  $('issue-error-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-error-block]');
    if (button) openIssueBlockError(button.dataset.errorBlock);
  });
  $('issue-blocker-open').addEventListener('click', () => openIssueBlockError(displayedIssueError?.blockId));
  function renderIssueTimestamps(issue) {
    const timestamps = $('issue-timestamps');
    timestamps.hidden = !issue;
    timestamps.innerHTML = [
      ['Created', issue?.created],
      ['Updated', issue?.updated],
    ]
      .map(([label, at]) =>
        at
          ? `${label} <time datetime="${escape(at)}">${escape(new Date(at).toLocaleString())}</time>`
          : `${label} unavailable`
      )
      .join(' · ');
  }

  function renderFooterVisibility(showHome) {
    document
      .querySelector('.flow-footer')
      .classList.toggle(
        'discuss-hidden',
        showHome && ['discuss', 'reports'].includes($('project-home').dataset.projectTab)
      );
  }

  function renderWorkspaceTitle() {
    const issue = state.view?.issue || state.index.issues.find(({ id }) => id === state.issueId);
    if (issue && !state.issueUnavailable) {
      const name = issue.nickname || issue.title;
      document.title = issue.issueNumber == null ? name : `#${issue.issueNumber} - ${name}`;
      return;
    }
    if (!state.issueId && $('project-home').dataset.projectTab === 'discuss') {
      document.title = projectHome.discussionTitle() || projectHome.title();
      return;
    }
    const title = state.issueUnavailable
      ? 'Issue unavailable'
      : state.issueId
        ? 'Issue'
        : missingFolder()
          ? 'Folder unavailable'
          : folderConfig?.folder?.label || state.fileFolder?.name || state.folder || projectHome.title();
    document.title = title + ' · Factory';
  }

  function renderInvestigateWorkspace(issue) {
    const investigating = projectHome.isInvestigating();
    const app = $('app');
    if (investigating) {
      app.dataset.investigateView = issue ? 'selected' : 'empty';
      app.setAttribute('role', 'tabpanel');
      app.setAttribute('aria-label', 'Investigate');
    } else {
      delete app.dataset.investigateView;
      app.removeAttribute('role');
      app.removeAttribute('aria-label');
    }
    projectHome.setInvestigationSelection(state.issueId, issue?.title);
  }

  function renderProjectWorkspace() {
    const showHome = !projectHome.isInvestigating() && !state.issueId && !state.folder && !state.fileFolder;
    projectHome.setVisible(showHome);
    renderWorkspaceTitle();
    renderFooterVisibility(showHome);
    $('app').dataset.homeView = showHome ? 'open' : 'closed';
    if (showHome) {
      $('graph-scroll').hidden = true;
      $('graph-region').hidden = true;
      document.querySelector('.inspector').hidden = true;
    }
  }

  function renderSubtitle(execution, details) {
    $('issue-subtitle-summary').textContent = execution && details ? ' · ' + details : details;
  }

  function updateIssueActivities() {
    activityIssues.clear();
    for (const issue of state.index.issues) {
      activityIssues.set(issue.id, issue);
      if (issue.github) activityIssues.set(issue.github.url.toLowerCase(), issue);
    }
    document.querySelectorAll('[data-activity-issue]').forEach(updateActivityNode);
  }

  function renderAcceptance(issue) {
    const banner = $('acceptance-banner');
    banner.hidden = !issue?.acceptance;
    if (banner.hidden) return;
    const { state: assessment, label, reason, action } = issue.acceptance;
    banner.dataset.acceptance = assessment;
    const history = issue.historicalAttempt
      ? '<div data-acceptance-history>Previous attempt blocked · <button type="button" data-merge-history>Merge history</button></div>'
      : '';
    view.render(
      banner,
      `<div><strong id="acceptance-label">${escape(label)}</strong>
      <div>${escape(reason)}</div>${history}</div>
      <button class="primary-button" type="button" data-review-acceptance aria-haspopup="dialog">${escape(action)}</button>`
    );
  }

  $('acceptance-banner').addEventListener('click', (event) => {
    if (event.target.closest('[data-review-acceptance]')) return openClosure('fixed');
    if (!event.target.closest('[data-merge-history]')) return;
    const { blockId, attemptId } = state.view.issue.historicalAttempt;
    openIssueBlockError(blockId);
    const attempt = $('attempt-' + attemptId);
    const history = attempt?.closest('.attempt-history');
    if (history) history.open = true;
    attempt?.scrollIntoView({ block: 'center' });
  });

  function renderIssueActivity(issue) {
    renderAcceptance(issue);
    const blocks = state.view?.flow?.blocks || [];
    const running = blocks.find((block) => isRunning(block));
    const completed = blocks.filter((block) => ['completed', 'succeeded', 'success'].includes(status(block))).length;
    const execution = executionStatusMarkup(issue);
    $('issue-execution-status').hidden = !execution;
    view.render($('issue-execution-status'), execution);
    const issueStatus = execution ? '' : issueHeadingStatus(issue);
    const summary = issue ? issueStatus + closureLabel(issue) : '';
    const attached = Boolean(state.view?.masterRun?.child);
    const details =
      issue && !attached
        ? [summary, completed && `${completed} completed`, !execution && running && `${running.label} running`]
            .filter(Boolean)
            .join(' · ')
        : summary;
    renderSubtitle(execution, details);
    renderPlayback(blocks);
    renderSharedQueue();
    $('flow-footer-label').parentElement.hidden = attached;
    if (running && issue?.activity) view.render($('flow-footer-label'), activityMarkup(issue.activity));
    else
      $('flow-footer-label').textContent = running
        ? `${running.label} is running`
        : state.view
          ? 'Saved flow'
          : 'Changes are saved locally';
  }

  function render() {
    renderIssuePane();
    updateIssueActivities();
    renderQueueHeader();
    renderSidebar();
    renderFolderWorkspace();
    const issue = state.view?.issue;
    $('issue-heading').hidden = !issue;
    projectHome.showIssueReleases(issue?.id);
    $('issue-type-label').textContent = issue
      ? words(
          state.view.flow.blocks.find((block) => block.kind === 'request')?.data?.fields?.type ||
            state.view.flow.routeType ||
            state.view.flow.type ||
            'Issue'
        ) + ' ·'
      : '';
    const issueNumber = $('issue-number');
    issueNumber.hidden = issue?.issueNumber == null;
    issueNumber.textContent = issueNumber.hidden ? '' : `#${issue.issueNumber}`;
    renderGitHubStatus(issue?.github);
    $('rename-issue').textContent = issue?.title || '';
    $('issue-master-badge').hidden = !issue?.isMaster;
    $('issue-night-run').hidden = !issue?.isMaster;
    const badges = issue?.badges?.filter((badge) => badge !== 'master-issue');
    updateFolderMarkup(
      $('issue-heading-badges'),
      backlogBadge(issue, state.view?.runRequest?.state === 'queued') +
        window.issueGroupUI.issueBadges({ badges, incomingReferenceCount: issue?.incomingReferenceCount })
    );
    renderIssueAnnotations(issue);
    renderBlockingError();
    renderMergedIssueNotice(issue);
    renderBossBatch(issue);
    renderIncludedIssues(issue?.includedIssues);
    resetIssueNameEditors(issue?.id);
    renderFlowPicker();
    renderIssueSettings();
    renderIssueActivity(issue);
    renderEnvironment();
    renderMasterRun();
    renderIssueGrouping();
    renderGraph();
    renderIssueTimestamps(issue);
    renderInvestigateWorkspace(issue);
    renderProjectWorkspace();
    renderIssueTabs(issue);
    checkOpenPublication();
    renderInspector();
    renderErrors();
    setBusy(state.pending);
    renderInvestigationPage();
  }

  function renderGitHubStatus(github) {
    const githubLink = $('open-issue-on-github');
    githubLink.hidden = !github;
    $('inspect-github-claim').hidden = !github;
    if (github) githubLink.href = github.url;
    else githubLink.removeAttribute('href');
    const githubStatus = $('github-workflow-status');
    const remoteStatus = github?.status || (github?.state === 'closed' ? 'Closed' : '');
    githubStatus.hidden = !remoteStatus;
    githubStatus.textContent = remoteStatus ? `GitHub status · ${remoteStatus}` : '';
  }

  function issueHeadingStatus(issue) {
    if (issue?.status === 'resolved') return 'Resolved';
    if (state.view?.humanInput) return 'Needs your input';
    return issue?.bossBatch?.status || words(issue?.status || 'new');
  }

  function renderBossBatch(issue) {
    const batch = issue?.bossBatch;
    const termination = issue?.batchTermination;
    $('kill-boss-batch').hidden = !termination || Boolean(termination.at);
    $('boss-batch-termination').hidden = !termination?.at;
    $('boss-batch-carryover-wait').hidden =
      !termination?.carriedIssueIds?.length || Boolean(termination.successorIssueId);
    const successor = $('boss-batch-successor');
    successor.hidden = !termination?.successorIssueId;
    if (termination?.successorIssueId) successor.href = '/?issue=' + encodeURIComponent(termination.successorIssueId);
    $('rework-boss-contribution').hidden = !issue?.canReworkBossContribution || issue.status === 'closed';
    const link = $('issue-boss-batch');
    link.hidden = !batch?.status || !batch.issue;
    if (link.hidden) return;
    link.textContent = batch.status + ' · Boss batch' + (batch.number ? ' #' + batch.number : '');
    if (batch.issueReady || batch.number) link.href = '/?issue=' + encodeURIComponent(batch.issue);
    else link.removeAttribute('href');
  }

  function includedIssueRow(issue, removableIds) {
    const row = issueIndexRow(issue);
    const current = row.status ? row : state.archivedIssues?.find(({ id }) => id === issue.id);
    const indicator =
      current && issueStatusIndicator(current, progressMaster(current), `included-issue-status-${issue.id}`);
    const icon = indicator && !indicator.descriptionId ? indicator.icon : '';
    const label = escape(`Remove ${issueLabel(issue)} from batch`);
    const remove = removableIds.has(issue.id)
      ? `<button class="icon-button sub-issue-remove" type="button" data-remove-boss-batch-issue="${escape(issue.id)}" aria-label="${label}" title="${label}"${state.pending ? ' disabled' : ''}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/></svg></button>`
      : '';
    return `<li><div>${icon}${issueLink(issue, indicator)}${current ? issueInputLabel(current) : ''}</div>${remove}</li>`;
  }

  function renderIncludedIssues(issues) {
    const batch = state.view?.issue;
    const membership = batch?.batchMembership;
    const assigned = membership?.assignedIssues ?? [];
    const removableIds = new Set([
      ...(membership?.removableIssueIds ?? []),
      ...Object.keys(membership?.successorCarryoverRemovals ?? {}),
    ]);
    const section = $('included-issues');
    section.hidden = issues === undefined && !membership;
    if (membership?.canAdd) section.dataset.issueBossBatchDrop = batch.id;
    else delete section.dataset.issueBossBatchDrop;
    const pending = new Set(membership?.pendingCarryoverIssueIds);
    const historical = batch?.batchTermination?.at ? (issues ?? []).filter(({ id }) => !pending.has(id)) : [];
    const included = batch?.batchTermination?.at ? (issues ?? []).filter(({ id }) => pending.has(id)) : (issues ?? []);
    const historyOnly = historical.length > 0 && !included.length;
    section.setAttribute('aria-labelledby', historyOnly ? 'previously-included-issues-title' : 'included-issues-title');
    $('included-issues-title').hidden = historyOnly;
    $('included-issues-list').hidden = historyOnly;
    $('previously-included-issues').hidden = !historical.length;
    renderBatchIssueRows('included-issues-list', included, removableIds);
    renderBatchIssueRows('previously-included-issues-list', historical, removableIds);
    $('assigned-batch-issues').hidden = !assigned.length;
    renderBatchIssueRows('assigned-batch-issues-list', assigned, removableIds);
    const status = $('included-issues-status');
    status.hidden = Boolean(issues?.length);
    status.textContent = issues === null ? 'Recorded membership is unavailable.' : 'No included issues.';
  }

  function renderBatchIssueRows(listId, issues, removableIds) {
    updateFolderMarkup($(listId), issues.map((issue) => includedIssueRow(issue, removableIds)).join(''));
  }

  function renderMergedIssueNotice(issue) {
    const awaitingClose =
      !issue?.acceptance && issue?.readOnly && issue.status !== 'closed' && !issue.batchTermination?.at;
    const batchNotice = ['Deferred', 'Removed from batch'].includes(issue?.bossBatch?.status)
      ? issue.bossBatch.reason
      : null;
    $('merged-issue-notice').hidden = !awaitingClose && !batchNotice;
    $('merged-issue-notice').textContent =
      batchNotice ||
      (awaitingClose
        ? issue.batchDeliveryPending
          ? issue.readOnlyReason
          : `${issue.status === 'resolved' ? 'Resolved' : 'Merged'}. This issue is read-only. Close it when ready.`
        : '');
  }

  function renderInvestigationPage() {
    if (document.documentElement.dataset.projectIssueRequestEmbed === 'true') return;
    const view = state.view?.masterRun?.child ? null : state.view;
    investigationControls.render(view, issueTab === 'investigation-settings');
    const investigation = state.view?.flow?.routeType === 'investigation';
    investigationUI.show(null);
    $('app').dataset.investigation = 'closed';
    if (investigation) {
      $('issue-type-label').textContent = 'Investigation ·';
      const format = state.view.issue.reusable ? 'Reusable' : 'One-time';
      renderSubtitle(!$('issue-execution-status').hidden, format);
    }
  }

  function renderSharedQueue() {
    const queue = state.view?.sharedQueue;
    const checkpoint = queue?.checkpoint;
    const warning = state.index.sharedQueueWarning;
    const unpublishedProposal = state.view?.issue?.state === 'needs-approval' && !queue?.published;
    const awaitingMerge = unpublishedProposal
      ? 'Merge the proposal’s queue PR before approving this issue.'
      : 'Issue update awaits merge of the queue PR.';
    const message =
      checkpoint?.error ||
      (checkpoint?.status === 'review' ? awaitingMerge : '') ||
      warning ||
      (queue?.claimed && !queue.local ? 'Another runner owns this issue.' : '');
    const review = $('shared-queue-review');
    const url = safeUrl(checkpoint?.url);
    review.hidden = checkpoint?.status !== 'review' || !url;
    if (url) review.href = url;
    const button = $('shared-queue-action');
    const route = ['failed', 'preparing', 'review'].includes(checkpoint?.status)
      ? 'retry'
      : queue?.canPublishDraft
        ? 'publish-draft'
        : '';
    button.hidden = !route;
    button.textContent =
      route === 'retry'
        ? checkpoint?.status === 'review'
          ? 'Refresh queue PR'
          : 'Retry report publication'
        : 'Publish report update';
    button.onclick = async () => {
      button.disabled = true;
      try {
        const result = await post('shared-queue-' + route, { issueId: state.issueId });
        if (result?.error) showError(result.error);
        await load(true);
      } catch (error) {
        showError(error.message);
      } finally {
        button.disabled = false;
      }
    };
    $('shared-queue-status').hidden = !message && button.hidden && review.hidden;
    $('shared-queue-message').textContent = message;
  }

  function closureLabel(issue) {
    return issue.status === 'closed' && issue.closure ? ` · ${issue.closure.label}` : '';
  }

  function renderFlowPicker() {
    const definitions = state.view?.flowDefinitions;
    $('issue-flow-picker').hidden = !definitions || Boolean(state.view?.masterRun?.child);
    $('issue-flow-tools').hidden = !definitions;
    if (!definitions) return;
    const current = state.view.flow.definition.id;
    $('issue-flow-name').textContent = definitions.current;
    $('rebuild-flow').dataset.updated = String(definitions.updated);
    $('rebuild-flow').title = definitions.updated
      ? 'Rebuild from the changed Markdown'
      : 'Rebuild from the linked Markdown';
    const selectors = definitions.available.map(
      ({ id, name, user }) =>
        `<button class="small-button" type="button" data-action="select-flow" data-flow-id="${escape(id)}"${id === current ? ' aria-current="true"' : ''}>${id === current ? '✓ ' : ''}${user ? `<i>${escape(name)}</i>` : escape(name)}</button>`
    );
    const options = [];
    if (definitions.file)
      options.push(
        '<button class="small-button" type="button" data-action="edit-flow-markdown">Open Markdown</button>'
      );
    if (definitions.reveal)
      options.push('<button class="small-button" type="button" data-action="reveal-flow">Reveal in Finder</button>');
    options.push(
      '<button class="small-button" type="button" data-action="open-export-flow">Save as user flow</button>',
      `<div class="issue-flow-selectors" role="group" aria-label="Flows for this issue type">${selectors.join('')}</div>`
    );
    for (const error of definitions.errors) options.push(`<span>${escape(error)}</span>`);
    const html = options.join('');
    const list = $('issue-flow-options');
    if (list.dataset.html !== html) {
      list.innerHTML = html;
      list.dataset.html = html;
    }
  }

  async function flowDefinitionAction(button) {
    const name = button.dataset.action;
    $('issue-flow-picker').open = false;
    if (name === 'edit-flow-markdown') return markdownEditor.open(state.view.flowDefinitions.file);
    if (name === 'open-export-flow') {
      const { current, exportSuggestion } = state.view.flowDefinitions;
      $('export-flow-form').elements.namedItem('name').value = current;
      $('export-flow-id').value = exportSuggestion.flowId;
      $('export-flow-path').dataset.directory = exportSuggestion.directory;
      renderExportFlowPath();
      $('export-flow-error').hidden = true;
      $('export-flow-dialog').showModal();
      return;
    }
    const result = await action(name, name === 'select-flow' ? { flowId: button.dataset.flowId } : {});
    if (result && name === 'rebuild-flow') toast('Flow rebuilt.');
  }

  function renderExportFlowPath() {
    const path = $('export-flow-path');
    path.textContent = path.dataset.directory + '/' + ($('export-flow-id').value || 'flow-name') + '.md';
  }

  function captureFields() {
    return {
      requestId: state.captureId,
      description: $('capture-description').value,
      type: $('capture-type').value || undefined,
      folder: $('capture-folder').value,
      storageProfile: $('capture-issue-store').value,
      needsApproval: $('capture-needs-approval').checked,
      runRetro: $('capture-retro').checked,
      note: state.captureNote,
    };
  }

  const captureKey = () => 'factory-capture:' + JSON.stringify(state.index.project);
  window.addEventListener('pagehide', () => {
    if ($('capture-dialog').open) sessionStorage.setItem(captureKey(), JSON.stringify(captureFields()));
  });

  function restoreCapture() {
    const saved = sessionStorage.getItem(captureKey());
    if (!saved) return;
    sessionStorage.removeItem(captureKey());
    const draft = JSON.parse(saved);
    void openCapture(draft.folder, draft);
  }

  async function openCapture(folder, draft) {
    if (draft) {
      state.captureNote = draft.note;
      state.captureId = draft.requestId;
      $('capture-description').value = draft.description;
      $('capture-type').value = draft.type || '';
      $('capture-retro').checked = !!draft.runRetro;
      $('capture-needs-approval').checked = !!draft.needsApproval;
    }
    if (!state.index.folders.length) await load(true);
    const selected =
      typeof folder === 'string'
        ? folder
        : state.folder ||
          (typeof state.index.defaultFolder === 'string'
            ? state.index.defaultFolder
            : state.index.defaultFolder?.name) ||
          '';
    const options = state.index.folders.filter((name) => !githubRepository(name));
    $('capture-folder').innerHTML =
      '<option value="" disabled>Choose a folder</option>' +
      options.map((name) => `<option value="${escape(name)}">${escape(name)}</option>`).join('');
    $('capture-folder').value = options.includes(selected) ? selected : '';
    $('capture-error').textContent = !selected ? state.index.defaultFolderError || '' : '';
    $('capture-error').hidden = !$('capture-error').textContent;
    $('capture-dialog').showModal();
    void loadCaptureStore(draft?.storageProfile);
    if (!$('capture-folder').value) $('capture-folder').focus();
    else $('capture-description').focus();
  }

  async function loadCaptureStore(savedProfile) {
    const submit = $('capture-submit');
    submit.disabled = true;
    try {
      await issueStoreUI.fill($('capture-issue-store'), { folder: $('capture-folder').value });
      if (savedProfile) $('capture-issue-store').value = savedProfile;
      submit.disabled = !$('capture-issue-store').value;
    } catch (error) {
      $('capture-error').textContent = error.message;
      $('capture-error').hidden = false;
    }
  }

  async function refreshIssueStore(force = false) {
    const id = state.issueId;
    if (!id || (!force && state.storeSelection === id)) return;
    if (state.storeSelection !== id) {
      $('issue-store-error').textContent = '';
      $('issue-store-error').hidden = true;
    }
    state.storeSelection = id;
    try {
      const data = await issueStoreUI.fill($('issue-store'), { issueId: id });
      if (id !== state.issueId) return;
      $('issue-store').dataset.saved = data.selected;
      $('issue-store-source').textContent = issueStoreUI.savedLabel(data);
      const pendingMove = data.pendingMigrations?.find(
        (item) => item.kind === 'move-issue' && item.issueIds.includes(id)
      );
      $('resume-issue-store').hidden = !pendingMove;
      $('resume-issue-store').dataset.operation = pendingMove?.operationId || '';
      if (state.storageMove !== id) $('issue-store-progress').textContent = '';
    } catch (error) {
      if (id !== state.issueId) return;
      state.storeSelection = null;
      $('issue-store-error').textContent = error.message;
      $('issue-store-error').hidden = false;
    }
  }

  async function moveIssueStore(storeId) {
    const issueId = state.issueId;
    const options = await issueStoreUI.read({ issueId, migrationStorageProfile: storeId });
    if (issueId !== state.issueId) return false;
    const issueIds = options.moveGroup?.issueIds || [issueId];
    const subject =
      issueIds.length > 1
        ? options.moveGroup?.masterId
          ? `the master issue and its ${issueIds.length - 1} attached sub-issues (${issueIds.length} issues)`
          : `${issueIds.length} issues in the pending storage move`
        : 'this issue';
    const storeName = (id) => options.stores.find((store) => store.id === id)?.label || id;
    const target = options.targetStorage;
    if (!target) throw Error('Choose a valid Issue storage profile.');
    if (
      issueIds.length > 1 &&
      !confirm(
        `Move ${subject}? Issue records: ${storeName(target.storeId)}. Artifacts: ${storeName(target.artifactStoreId)}. Existing history and references are retained.`
      )
    )
      return false;
    await issueStoreUI.move(issueId, storeId, { issueIds, expectedStorage: target });
    if (issueId === state.issueId) {
      await refreshIssueStore(true);
      toast('Issue storage profile saved.');
    }
    return true;
  }

  function openPalette() {
    if (!state.view) return;
    $('block-palette').innerHTML =
      (state.index.catalog || [])
        .filter((kind) => !['request', 'cleanup', 'verify'].includes(kind.kind))
        .map((kind) => {
          const style = blockStyle(kind.id);
          return `<button class="palette-item" style="--block-color:${style.color}" data-add-kind="${escape(kind.id)}"${state.pending ? ' disabled' : ''}><strong><span class="block-icon" aria-hidden="true">${style.icon}</span>${escape(kind.label)}</strong><small>${escape(kind.description || style.description)}</small></button>`;
        })
        .join('') ||
      '<p class="inline-empty">The block catalog is unavailable. Refresh the workspace to try again.</p>';
    const errors = state.index.catalogErrors || [];
    $('block-palette-error').textContent = errors.join('\n');
    $('block-palette-error').hidden = !errors.length;
    $('palette-dialog').showModal();
  }

  async function addBlock(kind) {
    const selected = activeBlock();
    const result = await action('add', {
      kind,
      ...(selected && !selected.suggested && kind !== 'update-branch' ? { afterId: selected.id } : {}),
    });
    if (!result) return;
    $('palette-dialog').close();
    toast('Block added. Choose its skill and start it when ready.');
    await load(true);
  }

  async function saveRequest(event) {
    event.preventDefault();
    const key = draftKey();
    const values = new FormData(event.target);
    const wording = String(values.get('wording') || '');
    toast(state.view.flow.bossBatch ? 'Saving the Boss Batch request…' : 'Clarifying the request…');
    const result = await action('request', {
      wording,
      type: values.get('confirmedType'),
      expectedBehavior: values.get('expectedBehavior'),
      observableCheck: values.get('observableCheck'),
      background: true,
    });
    if (!result) return;
    state.drafts.delete(key);
    persistDrafts();
    renderInspector();
    if (result.accepted) await load(true);
  }

  function blockSkillChanges(values, promptMode) {
    if (!Object.hasOwn(draft(), 'skill') && !Object.hasOwn(draft(), 'prompt-mode')) return {};
    return { skill: promptMode === 'skill' ? values.get('skill') || null : null };
  }

  function confirmBlockProviderChange(block, changes) {
    if (changes.model === undefined) return false;
    const model = state.view.blockModels?.[block.id];
    const selected = changes.model || model.defaultModel || '';
    const agent = selected.startsWith('google:antigravity/')
      ? 'antigravity'
      : selected.includes(':')
        ? selected.split(':')[0]
        : 'codex';
    if (!model.conversationAgent || model.conversationAgent === agent) return false;
    return confirm(
      'Changing agents starts a fresh conversation with a handoff summary and preserves the original history. Continue?'
    )
      ? true
      : null;
  }
  function blockDetailChanges(form, values, block) {
    const changes = { inputs: {}, links: {} };
    for (const detail of (block.details || []).filter((item) => item.input && !item.fixed)) {
      const mode = values.get('mode-' + detail.key) || detail.mode;
      if (mode === 'manual') {
        const field = form.elements.namedItem('input-' + detail.key);
        if (!field) continue;
        let value = field.type === 'checkbox' ? field.checked : field.value;
        if (detail.type === 'number' && value !== '') value = Number(value);
        changes.inputs[detail.key] = value;
      } else {
        const selected = values.get('link-' + detail.key) || detail.selected;
        if (detail.candidates?.length > 1 && !selected) {
          showError(`Choose a source for ${detail.label}, or switch it to Manual.`);
          return null;
        }
        if (selected) changes.links[detail.key] = selected;
      }
    }
    return changes;
  }
  function promptChanges(values) {
    const promptMode = values.get('prompt-mode') || 'text';
    return {
      prompt: promptMode === 'text' ? String(values.get('prompt') || '') : '',
      ...blockSkillChanges(values, promptMode),
    };
  }

  function previewChanges(form) {
    const { comment, prompt, skill, 'prompt-mode': mode, ...changes } = draft();
    if (prompt !== undefined || skill !== undefined || mode !== undefined)
      Object.assign(changes, promptChanges(new FormData(form)));
    return changes;
  }

  async function savePreview(form) {
    const block = previewSelection();
    const controls = previewControls(block);
    if (!controls || block.kind === 'request') return;
    const key = draftKey();
    const changes = previewChanges(form);
    if (Object.keys(changes).some((field) => !['label', 'lane', 'iterations', 'prompt', 'skill'].includes(field)))
      return showError('Wait for full details to save the rest of your draft.');
    if (!Object.keys(changes).length) return;
    const result = await action('update', { blockId: block.id, changes }, { previewRevision: controls.revision });
    if (result) await finishBlockSave(key);
  }

  async function saveBlock(event) {
    event.preventDefault();
    const block = activeBlock();
    if (!block) return savePreview(event.target);
    const key = draftKey();
    const values = new FormData(event.target);
    let changes = promptChanges(values);
    if (values.has('label')) changes.label = String(values.get('label') || '');
    if (values.has('lane')) changes.lane = Number(values.get('lane') || 0);
    if (values.has('model')) changes.model = String(values.get('model') || '');
    const details = blockDetailChanges(event.target, values, block);
    if (!details) return;
    Object.assign(changes, details);
    if (block.kind === 'sol') changes.iterations = Number(values.get('iterations') || 1);
    if (block.kind === 'edit') changes.edits = draft().edits || block.edits || [];
    if (Object.hasOwn(draft(), 'model') && Object.keys(draft()).every((key) => ['model', 'comment'].includes(key)))
      changes = { model: changes.model };
    const handoff = confirmBlockProviderChange(block, changes);
    if (handoff === null) return;
    const result = await action('update', {
      blockId: block.id,
      changes,
      ...(handoff ? { confirmedModelHandoff: true } : {}),
    });
    if (!result) return;
    await finishBlockSave(key);
  }

  async function finishBlockSave(key) {
    const comment = state.drafts.get(key)?.comment;
    state.drafts.delete(key);
    if (comment) state.drafts.set(key, { comment });
    persistDrafts();
    toast('Block settings saved.');
    await load(true);
  }

  let publishReview;

  function publicationBasis(blockId) {
    const block = state.view?.flow?.blocks.find((entry) => entry.id === blockId);
    const request = state.view?.flow?.blocks.find((entry) => entry.kind === 'request');
    return JSON.stringify([
      state.view?.issue?.title,
      state.view?.destination?.branch,
      state.view?.destination?.proposedBranch,
      state.view?.environment?.head,
      state.view?.environment?.dirty,
      request?.data?.editId,
      ...['goal', 'requestedProof', 'wording'].map(
        (key) => block?.details?.find((detail) => detail.key === key)?.value
      ),
    ]);
  }

  function checkOpenPublication() {
    const review = publishReview;
    if (
      review &&
      $('publish-dialog').open &&
      review.preview &&
      !state.pending &&
      review.issueId === state.issueId &&
      review.basis !== publicationBasis(review.blockId)
    )
      void reviewPublication();
  }

  function openPublication(block, continuing, branchConflictAnswer) {
    publishReview = { issueId: state.issueId, blockId: block.id, continuing, branchConflictAnswer };
    $('publish-dialog').showModal();
    return reviewPublication();
  }

  async function reviewPublication(confirming = false) {
    const review = publishReview;
    if (!review || review.issueId !== state.issueId || state.pending) return;
    const token = review.preview?.token;
    const basis = publicationBasis(review.blockId);
    review.preview = null;
    $('confirm-publish').hidden = true;
    $('publish-error').hidden = true;
    $('publish-preview').textContent = 'Checking the issue commit and GitHub destination…';
    const result = await action(
      confirming ? 'confirm-publish' : 'preview-publish',
      {
        blockId: review.blockId,
        previewToken: token,
        continue: review.continuing,
        branchConflictAnswer: confirming ? review.branchConflictAnswer : undefined,
      },
      { errorId: 'publish-error' }
    );
    if (publishReview !== review || !$('publish-dialog').open) {
      if (result?.accepted) await load(true);
      return;
    }
    if (result?.accepted) {
      review.confirmed = true;
      $('publish-dialog').close();
      await load(true);
      return;
    }
    if (result?.previewChanged) {
      await load(true);
      return reviewPublication();
    }
    const preview = result?.publication;
    review.preview = preview;
    review.basis = basis;
    if (!preview) {
      $('publish-preview').replaceChildren();
      return;
    }
    const changed =
      confirming && preview.token !== token && preview.status === 'confirm'
        ? '<p>The publication changed. Review the updated preview.</p>'
        : '';
    renderPublicationPreview(preview, changed);
  }

  function renderPublicationPreview(preview, changed) {
    let contents;
    if (preview.status === 'blocked') {
      contents = `<p>${escape(preview.message)}</p>`;
      contents += noChangesCloseOffer(preview);
    } else if (preview.pendingMerge) {
      contents = `<p>Resolve the pending merge from ${escape(preview.target)} into ${escape(preview.branch)}. Review the updated commit before publishing.</p>`;
    } else if (preview.status === 'current') {
      contents = '<p>PR is up to date.</p>';
    } else {
      contents = `<p><strong>${escape(preview.title)}</strong></p>
        <p>${escape(preview.branch)} → ${escape(preview.target)}</p>
        ${
          preview.pr
            ? `<ul>${preview.rename ? `<li>Title changes from “${escape(preview.previousTitle)}” to “${escape(preview.title)}”.</li>` : ''}
              ${preview.push ? `<li>Commit changes from <code>${escape(preview.previousHead)}</code> to <code>${escape(preview.head)}</code>.</li>` : ''}</ul>`
            : `<p>Issue commit <code>${escape(preview.head)}</code></p>
              <h3>PR description</h3><pre id="publish-description" class="detail-value"></pre>`
        }`;
    }
    $('publish-preview').innerHTML = changed + contents + (preview.pr ? `<p>${prLink(preview.pr)}</p>` : '');
    const description = $('publish-description');
    if (description) description.textContent = preview.body;
    const canConfirm = preview.status === 'confirm' || preview.status === 'current';
    $('confirm-publish').hidden = !canConfirm;
    $('confirm-publish').textContent = preview.pendingMerge
      ? 'Resolve conflicts'
      : preview.status === 'current'
        ? 'Confirm current PR'
        : preview.pr
          ? 'Update PR'
          : 'Publish PR';
    $('close-publish').textContent = canConfirm ? 'Cancel' : 'Close';
  }

  function noChangesCloseOffer(preview) {
    return preview.suggestedResolution === 'cannot-reproduce'
      ? '<button class="small-button" type="button" data-close-no-changes>Close as Cannot Reproduce…</button>'
      : '';
  }

  $('publish-preview').addEventListener('click', (event) => {
    if (!event.target.closest('[data-close-no-changes]')) return;
    const flowRevision = publishReview.preview.flowRevision;
    $('publish-dialog').close();
    openClosure('cannot-reproduce', flowRevision);
  });

  function closeRename(restoreFocus = false) {
    $('rename-issue-form').hidden = true;
    $('issue-title').parentElement.hidden = false;
    delete $('rename-issue-form').dataset.issue;
    if (restoreFocus) $('rename-issue').focus();
  }

  function resetIssueNameEditors(issueId) {
    if ($('rename-issue-form').dataset.issue !== issueId) closeRename();
    if ($('issue-nickname-form').dataset.issue !== issueId) closeIssueNickname();
  }

  function mergeApproval(block) {
    if (block?.kind !== 'merge' || status(block) !== 'blocked') return null;
    const definition = state.index.catalog.find((item) => item.id === (block.definition ?? block.kind));
    return definition?.mergeWorkflow?.policy === 'automatic' ? null : latest(block)?.result?.mergeConfirmation;
  }

  async function startBlock(name, block, branchConflictAnswer) {
    const controls = previewControls(block);
    const nativeRecovery =
      name === 'continue' &&
      (controls
        ? controls.nativeRecovery
        : /^(anthropic|google):/.test(state.view?.issueSettings?.values?.model || ''));
    if (
      nativeRecovery &&
      !confirm(
        'Inspect completed file changes, command results, and retained output before continuing. Confirm that you reviewed the partial work and the original agent has stopped.'
      )
    )
      return;
    const unsaved = Object.keys(draft()).filter((key) => !['comment', 'newEdit'].includes(key));
    if (unsaved.length) {
      showError('Save your block settings before starting. Your draft is still here.');
      return;
    }
    if (!state.view) {
      if (controls?.run !== name) return;
      return submitBlock(name, block, nativeRecovery, {}, controls.revision);
    }
    if (block.kind === 'delete-worktree') {
      const expected = await confirmWorktreeDeletion();
      if (expected) return submitBlock(name, block, nativeRecovery, { confirmed: true, expected });
      if (state.view?.autoplay?.blockId === block.id) await action('cancel-confirmation', { blockId: block.id });
      return;
    }
    const approval = mergeApproval(block);
    if (block.kind === 'close') return openClosure();
    const confirmations = {
      merge:
        approval &&
        `Merge PR #${approval.pr} into ${approval.branch}?\n\nPR commit: ${approval.head}\nTarget revision: ${approval.target}`,
      close: `Close "${state.view.issue.title}"? This records your decision to end this issue.`,
    };
    if (block.kind === 'publish') return openPublication(block, name === 'continue', branchConflictAnswer);
    const confirmed = Boolean(confirmations[block.kind]);
    if (confirmed && !confirm(confirmations[block.kind])) {
      if (state.view.autoplay?.blockId === block.id) await action('cancel-confirmation', { blockId: block.id });
      return;
    }
    return submitBlock(name, block, nativeRecovery, {
      ...(branchConflictAnswer && { branchConflictAnswer }),
      ...(confirmed ? { confirmed: true } : {}),
      ...(approval ? { mergeToken: approval.token } : {}),
    });
  }

  async function submitBlock(name, block, nativeRecovery, confirmations, previewRevision) {
    const workIssueIds = selectedWorkChildren(block);
    if (workIssueIds?.length === 0) return showError('Select at least one sub-issue to work on.');
    const result = await action(
      block.kind === 'request' ? 'run-request' : name,
      {
        blockId: block.id,
        confirmedAgentRecovery: nativeRecovery,
        ...investigationRunInput(block),
        ...(workIssueIds && { workIssueIds }),
        ...confirmations,
      },
      { previewRevision }
    );
    if (result) await load(true);
  }

  async function confirmWorktreeDeletion() {
    const issueId = state.issueId;
    const expected = await action('delete-worktree');
    if (!expected || state.issueId !== issueId) return;
    const { snapshot, branch, revision, path } = expected;
    const details =
      path +
      '\nKeep local branch ' +
      branch +
      ' at ' +
      revision +
      '.\nRemote branches and pull requests stay unchanged.';
    if (snapshot.reason) {
      alert(['Worktree preserved.', details, snapshot.reason, ...snapshot.protectedFiles].join('\n'));
      return;
    }
    if (confirm('Delete this worktree?\n\n' + details)) return expected;
  }

  async function deleteWorktree() {
    const expected = await confirmWorktreeDeletion();
    if (expected && (await action('delete-worktree', { expected }))) toast('Worktree deleted.');
  }

  async function blockAction(button) {
    const block = activeBlock() || (button.id === 'run-block' && previewSelection());
    if (!block) return;
    const name = button.dataset.action;
    if (name === 'agent-answer') {
      const card = button.closest('[data-agent-approval]');
      const inputs = [...card.querySelectorAll('[data-agent-question]')];
      const response = inputs.length
        ? { answers: Object.fromEntries(inputs.map((input) => [input.dataset.agentQuestion, input.value])) }
        : { decision: button.dataset.decision };
      const result = await action(name, {
        blockId: block.id,
        requestId: card.dataset.agentApproval,
        attemptId: card.dataset.attemptId,
        response,
      });
      if (result) for (const input of inputs) agentQuestionDrafts.delete(input.dataset.agentQuestionKey);
      return result;
    }
    if (['start', 'continue'].includes(name)) return startBlock(name, block);
    if (name === 'open-block-extension' || name === 'edit-definition-markdown')
      return openDefinitionMarkdown(block.id, name === 'open-block-extension');
    if (name === 'reveal-block-extension') return action('reveal-definition', { blockId: block.id, extension: true });
    if (['refresh-definition', 'reveal-definition'].includes(name)) {
      await action(name, { blockId: block.id });
      return;
    }
    if (
      name === 'remove' &&
      !confirm(`Remove the "${block.label}" block from this flow? Its completed work may still exist in the checkout.`)
    )
      return;
    if (!['remove', 'stop'].includes(name)) return;
    const result = await action(name, { blockId: block.id });
    if (result && name === 'remove') state.deleteBlockId = null;
    if (result) await load(true);
  }

  async function postComment(event) {
    event.preventDefault();
    const block = activeBlock();
    const text = String(new FormData(event.target).get('comment') || '').trim();
    if (!text || !block) return;
    const key = draftKey();
    const result = await action('comment', { blockId: block.id, text });
    if (!result) return;
    const saved = state.drafts.get(key) || {};
    delete saved.comment;
    state.drafts.set(key, saved);
    persistDrafts();
    toast('Comment saved.');
    await load(true);
  }

  async function inspectFile(path, artifactId, flowFile = false, eventId) {
    if (/\.md$/i.test(path)) {
      const issue = state.issueId;
      if (!artifactId && !flowFile && path.startsWith('user/'))
        return markdownEditor.open({ root: 'user', path: path.slice('user/'.length) });
      const location = {
        issue,
        path,
        ...(artifactId ? { artifact: artifactId } : !flowFile ? { evidence: 'project' } : {}),
      };
      return markdownEditor.open(location, async () => {
        const query = new URLSearchParams(location);
        const result = await json('/api/' + (flowFile ? 'flow-file?' : 'shown-file?') + query);
        return { text: result.content ?? result.file?.content ?? '', writable: false };
      });
    }
    const file = { artifactId, issueId: state.issueId, raw: '', restatement: null, request: null };
    inspectedFile = file;
    $('file-title').textContent = path;
    $('file-content').textContent = 'Reading artifact…';
    $('file-content').hidden = false;
    $('file-merge-timing').hidden = true;
    $('file-show-json-control').hidden = true;
    $('file-show-json').checked = false;
    $('file-restate').checked = false;
    $('file-restate').disabled = true;
    $('file-restate-control').hidden = !artifactId;
    if (!$('file-dialog').open) $('file-dialog').showModal();
    try {
      const result = await json(
        flowFile
          ? `/api/flow-file?issue=${encodeURIComponent(file.issueId)}&path=${encodeURIComponent(path)}`
          : `/api/shown-file?path=${encodeURIComponent(path)}${artifactId ? `&issue=${encodeURIComponent(file.issueId)}&artifact=${encodeURIComponent(artifactId)}` : ''}`
      );
      if (result.error) throw new Error(result.error);
      if (inspectedFile !== file) return;
      file.raw = result.content ?? result.file?.content ?? '';
      $('file-content').textContent = file.raw || 'This artifact is empty.';
      $('file-restate').disabled = !file.raw.trim();
      inspectMergeTiming(file, eventId, result.mergeTiming);
    } catch (error) {
      if (inspectedFile === file) $('file-content').textContent = error.message;
    }
  }

  function inspectMergeTiming(file, eventId, outcomeTiming) {
    const artifacts = state.view?.artifacts ?? [];
    const artifact = artifacts.find(({ id }) => id === file.artifactId);
    if (artifact?.label !== 'Merge timing') return;
    const report =
      mergeTimingReport(outcomeTiming, artifact.attemptId) ?? mergeTimingReport(file.raw, artifact.attemptId);
    if (!report) return;
    $('file-merge-timing').innerHTML = renderMergeTiming(report, artifacts, escape);
    $('file-merge-timing').hidden = false;
    $('file-title').textContent = artifact.label;
    $('file-content').hidden = true;
    $('file-restate-control').hidden = true;
    $('file-show-json-control').hidden = false;
    if (eventId) focusMergeTimingEvent(report, eventId, document);
  }

  async function restateFile() {
    const file = inspectedFile;
    if (!file) return;
    const toggle = $('file-restate');
    const output = $('file-content');
    if (!toggle.checked) {
      output.textContent = file.raw;
      return;
    }
    if (file.restatement !== null) {
      output.textContent = file.restatement;
      return;
    }
    output.textContent = 'Restating in plain language…';
    file.request ||= json('/api/flow-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-factory-action': 'manual' },
      body: JSON.stringify({ action: 'restate-artifact', issueId: file.issueId, artifactId: file.artifactId }),
    });
    try {
      const result = await file.request;
      file.restatement = result.restatement;
      if (inspectedFile === file && toggle.checked) output.textContent = file.restatement;
    } catch (error) {
      if (inspectedFile === file && toggle.checked) output.textContent = error.message;
    } finally {
      file.request = null;
    }
  }

  async function deleteArtifact(id) {
    const artifact = state.view?.artifacts?.find((item) => item.id === id);
    if (!artifact) return;
    if (!confirm(`Permanently delete this artifact?\n\n${artifact.path}\n\nThis cannot be undone.`)) return;
    const result = await action('delete-artifact', { artifactId: id, confirmed: true });
    if (result) {
      toast('Artifact deleted.');
      await load(true);
    }
  }

  function columnLayout() {
    const width = window.innerWidth;
    if (width <= 540) return { sidebar: { min: 100, max: Math.max(100, Math.min(220, width - 230)), initial: 124 } };
    if (width <= 930) return { sidebar: { min: 160, max: Math.min(360, width - 300), initial: 190 } };
    return {
      sidebar: { min: 180, max: width <= 1180 ? 420 : 520, initial: width <= 1180 ? 205 : width >= 1650 ? 264 : 242 },
      inspector: { min: 280, max: 680, initial: width <= 1180 ? 335 : width >= 1650 ? 435 : 390 },
      available: document.body.clientWidth - (width <= 1180 ? 310 : width >= 1650 ? 460 : 380),
    };
  }

  function columnBounds(name, layout = columnLayout()) {
    const bounds = layout[name];
    if (!layout.inspector) return bounds;
    const other = name === 'sidebar' ? 'inspector' : 'sidebar';
    return {
      ...bounds,
      max: Math.min(bounds.max, layout.available - document.querySelector(`.${other}`).getBoundingClientRect().width),
    };
  }

  function applyColumnWidth(name, width, bounds) {
    const { min, max, initial } = bounds;
    const value = Math.round(Math.max(min, Math.min(max, width ?? initial)));
    const layout = name === 'sidebar' ? document.body : $('app');
    layout.style.setProperty(`--${name}-width`, `${value}px`);
    return value;
  }

  function updateColumnHandles() {
    const layout = columnLayout();
    for (const name of ['sidebar', 'inspector']) {
      if (!layout[name]) continue;
      const { min, max } = columnBounds(name, layout);
      const value = Math.round(document.querySelector(`.${name}`).getBoundingClientRect().width);
      const handle = $(`${name}-resizer`);
      handle.setAttribute('aria-valuemin', min);
      handle.setAttribute('aria-valuemax', Math.floor(max));
      handle.setAttribute('aria-valuenow', value);
      handle.setAttribute('aria-valuetext', `${value} pixels`);
    }
  }

  function resizeColumns() {
    const layout = columnLayout();
    const sidebar = applyColumnWidth('sidebar', state.sidebarWidth, {
      ...layout.sidebar,
      max: layout.inspector
        ? Math.min(layout.sidebar.max, layout.available - layout.inspector.min)
        : layout.sidebar.max,
    });
    if (layout.inspector) {
      applyColumnWidth('inspector', state.inspectorWidth, {
        ...layout.inspector,
        max: Math.min(layout.inspector.max, layout.available - sidebar),
      });
    }
    updateColumnHandles();
  }

  function resizeColumn(name, width) {
    const value = applyColumnWidth(name, width, columnBounds(name));
    state[`${name}Width`] = value;
    updateColumnHandles();
    return value;
  }

  for (const [name, direction] of [
    ['sidebar', 1],
    ['inspector', -1],
  ]) {
    const resizer = $(`${name}-resizer`);
    const key = `factory-flow-${name}-width`;
    let drag = null;
    try {
      const saved = Number(localStorage.getItem(key));
      if (saved > 0 && Number.isFinite(saved)) state[`${name}Width`] = saved;
    } catch {}
    const saveWidth = () => {
      try {
        localStorage.setItem(key, String(state[`${name}Width`]));
      } catch {}
    };
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !columnLayout()[name]) return;
      event.preventDefault();
      drag = {
        pointerId: event.pointerId,
        x: event.clientX,
        width: document.querySelector(`.${name}`).getBoundingClientRect().width,
      };
      resizer.setPointerCapture(event.pointerId);
      $('app').classList.add('resizing');
      resizer.focus({ preventScroll: true });
    });
    resizer.addEventListener('pointermove', (event) => {
      if (drag?.pointerId !== event.pointerId) return;
      resizeColumn(name, drag.width + direction * (event.clientX - drag.x));
    });
    const finishResize = (event) => {
      if (drag?.pointerId !== event.pointerId) return;
      drag = null;
      $('app').classList.remove('resizing');
      saveWidth();
    };
    resizer.addEventListener('pointerup', finishResize);
    resizer.addEventListener('pointercancel', finishResize);
    resizer.addEventListener('lostpointercapture', finishResize);
    resizer.addEventListener('keydown', (event) => {
      if (!columnLayout()[name]) return;
      const { min, max } = columnBounds(name);
      const width = document.querySelector(`.${name}`).getBoundingClientRect().width;
      const next = { ArrowLeft: width - 16 * direction, ArrowRight: width + 16 * direction, Home: min, End: max }[
        event.key
      ];
      if (next === undefined) return;
      event.preventDefault();
      resizeColumn(name, next);
      saveWidth();
    });
  }
  resizeColumns();

  function followFolderLink(event) {
    const link = event.target.closest('[data-open-folder-issue]');
    if (!link || !view.isPlainClick(event)) return false;
    event.preventDefault();
    selectIssue(link.dataset.openFolderIssue);
    return true;
  }

  async function useSidebarIssueShortcut(link, playButton) {
    const destination = new URL(link.href).searchParams;
    let issueId = window.issueLinks.id(destination.get('issue'));
    const page = location.href;
    if (playButton) {
      if (state.pending) return;
      playButton.disabled = true;
    }
    try {
      if (!issueId) {
        const result = await post('github-issues', {
          action: 'open-workflow',
          folder: destination.get('folder'),
          number: Number(destination.get('githubIssue')),
        });
        issueId = result.issueId;
      }
      if (!playButton) {
        if (page !== location.href) return;
        if (link.hasAttribute('data-sidebar-github-issue')) return selectIssue(issueId);
        navigateWorkspace({ issue: issueId, chat: 'issue' });
        return;
      }
      const { result } = await readFlowSnapshot(issueId);
      if (result.issue?.id !== issueId) return showError('This issue is unavailable.');
      if (await playIssueRoute(result, playbackAction(result))) void load(true);
    } catch (error) {
      showError(error.message);
    } finally {
      if (playButton) playButton.disabled = false;
    }
  }

  $('issue-list').addEventListener('click', (event) => {
    const chat = event.target.closest('[data-sidebar-issue-chat]');
    if (chat && view.isPlainClick(event)) {
      event.preventDefault();
      return void useSidebarIssueShortcut(chat);
    }
    const play = event.target.closest('[data-sidebar-issue-play]');
    if (play && !play.disabled)
      return void useSidebarIssueShortcut(play.parentElement.querySelector('[data-sidebar-issue-chat]'), play);
    const githubLink = event.target.closest('[data-sidebar-github-issue]');
    if (githubLink && view.isPlainClick(event)) {
      event.preventDefault();
      return void useSidebarIssueShortcut(githubLink);
    }
    const link = event.target.closest('a[data-issue], a[data-folder]');
    if (link && view.isPlainClick(event)) {
      event.preventDefault();
      if (link.dataset.folder) selectFolder(link.dataset.folder);
      else selectIssue(link.dataset.issue);
      return;
    }
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.hasAttribute('data-refresh-github-sidebar')) return void refreshGitHubSnapshots();
    if (!button.dataset.toggleFolder) return;
    const folder = button.dataset.toggleFolder;
    const collapsedFolders = sidebarCollapsedFolders();
    const expanded = collapsedFolders.delete(folder);
    if (!expanded) collapsedFolders.add(folder);
    if (!state.badgeFilter) view.write('flow-collapsed-folders', [...collapsedFolders]);
    button.setAttribute('aria-expanded', String(expanded));
    button.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${folder}`);
    button.closest('.issue-folder').querySelector('[data-sidebar-list-region]').hidden = !expanded;
  });

  $('folder-workspace').addEventListener('click', (event) => {
    if (followFolderLink(event)) return;
    const button = event.target.closest('[data-folder-command]');
    if (!button || button.disabled) return;
    const command = button.dataset.folderCommand;
    if (githubIssues.selection() && ['bulk', 'group', 'delete'].includes(command))
      return void reviewGitHubSelection(command);
    if (Object.hasOwn(folderCommands, command)) void folderCommands[command]();
  });

  $('issue-master').addEventListener('click', (event) => {
    if (followFolderLink(event)) return;
    if (!event.target.closest('#remove-issue-master') || !state.view?.grouping?.master?.canDetach) return;
    const master = state.view.grouping.master;
    void action('folder-detach', {
      subIssueId: state.issueId,
      masterId: master.id,
      masterRevision: master.revision,
    });
  });

  function handleIssueGroupingClick(event) {
    if (followFolderLink(event)) return;
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.dataset.detachSubIssue)
      return void action(button.dataset.detachAction, { subIssueId: button.dataset.detachSubIssue });
    if (button.dataset.reattachSubIssue)
      return void action('folder-reattach', { subIssueId: button.dataset.reattachSubIssue });
    if (button.hasAttribute('data-group-play') && state.view?.autoplay?.mode === 'paused') $('issue-playback').click();
  }

  $('issue-sub-issues').addEventListener('click', handleIssueGroupingClick);
  $('included-issues').addEventListener('click', (event) => {
    if (followFolderLink(event)) return;
    const button = event.target.closest('[data-remove-boss-batch-issue]');
    if (!button || state.pending) return;
    const batch = state.view?.issue;
    const issueId = button.dataset.removeBossBatchIssue;
    const membership = batch?.batchMembership;
    const successor = membership?.successorCarryoverRemovals?.[issueId];
    if (!successor && !membership?.removableIssueIds.includes(issueId)) return;
    const issue = [...(batch.includedIssues ?? []), ...(membership.assignedIssues ?? [])].find(
      ({ id }) => id === issueId
    );
    if (!issue) return;
    const from = successor ? `pending carryover in ${issueLabel(successor)}` : 'this Boss batch';
    if (!confirm(`Remove ${issueLabel(issue)} from ${from}? The issue and its progress will be kept.`)) return;
    void changeBossBatchMembership('remove', successor?.id ?? batch.id, issueId);
  });
  $('issue-grouping').addEventListener('click', handleIssueGroupingClick);
  $('issue-attach-choice').addEventListener('change', renderAttachChoice);
  $('issue-attach-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void action('folder-attach', { subIssueId: $('issue-attach-choice').value });
  });

  $('issue-annotations').addEventListener('click', (event) => {
    if (followFolderLink(event)) return;
    const annotationId = event.target.closest('[data-clear-annotation]')?.dataset.clearAnnotation;
    if (annotationId) void saveAnnotation({ action: 'clear', annotationId });
  });
  $('issue-annotation-form').addEventListener('change', syncAnnotationForm);
  $('issue-annotation-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const { kind, content, relatedIssueId, dependencyId, requireRestart } = Object.fromEntries(
      new FormData(event.currentTarget)
    );
    if (kind === 'factory-version') {
      void saveAnnotation({ action: 'add', type: kind, requiredVersion: content.trim(), dependencyId });
      return;
    }
    if (issueTargetKinds.has(kind)) {
      void saveAnnotation({
        action: 'add',
        type: kind,
        targetIssueId: relatedIssueId.trim(),
        ...(requireRestart && { requireRestart: true }),
        ...(content.trim() && { note: content }),
      });
      return;
    }
    const data =
      kind === 'comment'
        ? { type: 'comment', text: content }
        : { type: 'label', label: kind, ...(content.trim() && { note: content }) };
    void saveAnnotation({
      action: 'add',
      ...data,
      ...(relatedIssueId.trim() && { relatedIssueId: relatedIssueId.trim() }),
    });
  });

  document.addEventListener(
    'click',
    () => {
      state.deleteBlockId = null;
    },
    true
  );

  document.addEventListener('click', (event) => {
    const skillPicker = event.target.closest('[data-skill-picker]');
    if (skillPicker) return void openBlockSkillPicker(skillPicker.dataset.skillPicker);
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.hasAttribute('data-close-issue')) return openClosure();
    if (button.hasAttribute('data-merge-repair-retry'))
      return void loadMergeHistory(button.closest('[data-merge-repair-history]'), true);
    if (button.hasAttribute('data-destination-open')) {
      $('destination-heading').textContent = button.dataset.destinationLabel || 'Destination branch';
      $('destination-message').textContent = 'Checking branches…';
      for (const id of ['retry-branches', 'destination-choices', 'destination-storage', 'save-destination'])
        $(id).hidden = true;
      $('destination-dialog').showModal();
      return void loadDestinationBranches();
    }
    if (button.dataset.acceptBase) {
      return void action('accept-pr-base', { branch: button.dataset.acceptBase });
    }
    if (button.dataset.cleanupRetry) return void action('retry-closure', { resourceId: button.dataset.cleanupRetry });
    if (button.dataset.closureAction) return runClosureRecovery(button.dataset.closureAction);
    if (button.dataset.createFolderIssue) return createFolderIssue(button.dataset.createFolderIssue);
    if (button.dataset.issue) return selectIssue(button.dataset.issue);
    if (button.dataset.block) return selectBlock(button.dataset.block, { armDeletion: $('graph').contains(button) });
    if (button.dataset.tab) {
      state.tab = button.dataset.tab;
      renderInspector();
      return;
    }
    if (button.dataset.closeDialog) return $(button.dataset.closeDialog).close();
    if (button.hasAttribute('data-open-palette')) return openPalette();
    if (button.dataset.addKind) return void addBlock(button.dataset.addKind);
    if (button.dataset.openFile)
      return void inspectFile(button.dataset.openFile, button.dataset.artifactId, false, button.dataset.timingEvent);
    if (button.dataset.openFlowFile) return void inspectFile(button.dataset.openFlowFile, null, true);
    if (button.dataset.deleteArtifact) return void deleteArtifact(button.dataset.deleteArtifact);
    if (button.hasAttribute('data-add-edit')) {
      const text = $('new-edit').value.trim();
      if (!text) return;
      setDraft('edits', [
        ...(draft().edits || activeBlock()?.edits || []),
        { id: crypto.randomUUID(), text, enabled: true },
      ]);
      setDraft('newEdit', '');
      renderInspector();
      return;
    }
    if (
      ['select-flow', 'rebuild-flow', 'reveal-flow', 'edit-flow-markdown', 'open-export-flow'].includes(
        button.dataset.action
      )
    )
      return void flowDefinitionAction(button);
    if (button.dataset.action && !['save', 'comment', 'folder'].includes(button.dataset.action))
      void blockAction(button);
  });

  document.addEventListener('input', (event) => {
    const field = event.target;
    if (!field.dataset.field || field.dataset.field === 'model') return;
    setDraft(
      field.dataset.field,
      field.type === 'checkbox'
        ? field.checked
        : ['iterations', 'lane'].includes(field.dataset.field)
          ? Number(field.value)
          : field.value
    );
  });

  document.addEventListener('focusin', (event) => {
    const field = event.target;
    if (
      !field.dataset.field?.startsWith('input-') ||
      !activeBlock()?.details?.some(
        (detail) => detail.key === field.dataset.field.slice(6) && detail.type === 'filename'
      )
    )
      return;
    void loadRepoFiles(state.issueId).catch((error) => showError(`Unable to list repository files. ${error.message}`));
  });

  $('file-restate').addEventListener('change', () => void restateFile());
  $('file-show-json').addEventListener('change', (event) => {
    $('file-content').hidden = !event.target.checked;
  });
  $('file-merge-timing').addEventListener('click', (event) => {
    const link = event.target.closest('[data-timing-row]');
    if (!link) return;
    event.preventDefault();
    $(link.dataset.timingRow)?.focus();
  });
  $('file-dialog').addEventListener('close', () => {
    inspectedFile = null;
  });

  async function updateBranch(branchConflictAnswer) {
    const issueId = state.issueId;
    state.updatingBranch = issueId;
    renderEnvironment();
    try {
      const result = await action('update-worktree', branchConflictAnswer && { branchConflictAnswer });
      if (result?.branchUpdateSummary && state.issueId === issueId) toast(result.branchUpdateSummary);
    } finally {
      state.updatingBranch = null;
      renderEnvironment();
      void load(true);
    }
  }

  $('merge-state-menu').addEventListener('change', async (event) => {
    const operation = event.target.value;
    event.target.value = '';
    if (operation === 'abort' && (await action('abort-merge', { merge: state.view.environment.merge }))) {
      toast('Merge aborted. Saved issue commits are preserved.');
    }
  });

  $('target-update-menu').addEventListener('change', async (event) => {
    const menu = event.target;
    const operation = menu.value;
    menu.value = '';
    if (operation === 'update') return updateBranch();
    if (operation === 'add' && (await action('add', { kind: 'update-branch' }))) toast('Update Branch block added.');
  });

  document.addEventListener('change', async (event) => {
    const field = event.target;
    if (['retro-setting', 'auto-close-setting'].includes(field.id)) {
      if (!(await action(field.id, { enabled: field.checked }))) field.checked = !field.checked;
      return;
    }
    if (field.dataset.field === 'model' && activeBlock()?.kind === 'request') {
      const block = activeBlock();
      const model = state.view.blockModels[block.id];
      const result = await action('update', { blockId: block.id, changes: { model: field.value } });
      if (!result) field.value = model.selected;
      return;
    }
    if (field.dataset.field?.startsWith('mode-') || ['prompt-mode', 'model'].includes(field.dataset.field)) {
      setDraft(field.dataset.field, field.value);
      renderInspector();
      return;
    }
    if (field.id === 'worktree-menu') {
      const operation = field.value;
      field.value = '';
      if (operation === 'open' || operation === 'terminal') {
        const terminal = operation === 'terminal';
        if (await action('open-worktree', { terminal }))
          toast(terminal ? 'Opened Terminal in the worktree.' : 'Opened the worktree in Finder.');
      } else if (operation === 'update') {
        await updateBranch();
      } else if (operation === 'delete') {
        await deleteWorktree();
      }
      return;
    }
    if (field.id === 'starting-branch') {
      const ref = field.value;
      field.blur();
      if (state.view.environment?.worktreeExists) {
        field.value = field.querySelector('option[selected]')?.value ?? '';
        openStartingBranchMove(ref);
      } else void action('starting-point', { ref }).then(() => load(true));
      return;
    }
    if (field.dataset.edit) {
      const edits = draft().edits || activeBlock()?.edits || [];
      setDraft(
        'edits',
        edits.map((edit) => (edit.id === field.dataset.edit ? { ...edit, enabled: field.checked } : edit))
      );
    }
  });

  document.addEventListener('focusout', (event) => {
    if (event.target.id !== 'starting-branch') return;
    setTimeout(() => {
      renderGraph();
      setBusy(state.pending);
    }, 0);
  });

  document.addEventListener('submit', (event) => {
    if (event.target.id === 'request-form') return void saveRequest(event);
    if (event.target.id === 'block-form') return void saveBlock(event);
    if (event.target.id === 'comment-form') return void postComment(event);
    if (event.target.id === 'issue-folder-form') {
      event.preventDefault();
      const key = draftKey();
      void action('folder', { folder: new FormData(event.target).get('folder') }).then((result) => {
        if (!result) return;
        const saved = state.drafts.get(key) || {};
        delete saved.folder;
        state.drafts.set(key, saved);
        persistDrafts();
        return load(true);
      });
    }
  });

  $('open-sidebar-folder').addEventListener('click', async () => {
    try {
      await post('folder-settings', { ...folderLocation(), action: 'open' });
    } catch (error) {
      showError(error.message);
    }
  });
  $('folder-issue-view').addEventListener('change', (event) => {
    if (githubIssues.selection()) return githubIssues.selectNumbers([]);
    folderSelection = { ...emptyFolderSelection(), view: event.target.value };
    $('folder-search-form').reset();
    $('folder-search-status').hidden = true;
    renderFolderWorkspace();
  });
  $('folder-delete-issues').addEventListener('cancel', (event) => {
    if ($('folder-delete-dismiss').disabled) event.preventDefault();
  });
  $('folder-select-all').addEventListener('change', (event) => {
    if (githubIssues.selection()) return githubIssues.selectAll(event.target.checked);
    const ids = new Set(folderSelection.issueIds);
    for (const issue of folderMembers()) {
      if (event.target.checked) ids.add(issue.id);
      else ids.delete(issue.id);
    }
    updateFolderSelection(ids);
  });
  $('folder-search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    folderSelection.query = $('folder-search-query').value.trim();
    folderSelection.matches = null;
    folderSelection.bulk = null;
    $('folder-search-status').hidden = true;
    renderFolderWorkspace();
  });
  $('folder-search-query').addEventListener('input', (event) => {
    if (event.target.value) return;
    folderSelection.query = '';
    folderSelection.matches = null;
    $('folder-search-status').hidden = true;
    renderFolderWorkspace();
  });
  $('folder-ai-search').addEventListener('click', () => void searchFolderAI());
  $('folder-selection-strategy').addEventListener('change', () => void changeFolderStrategy(false));
  $('copy-folder-strategy').addEventListener('click', () => void changeFolderStrategy(true));
  $('issue-settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const result = await action(
      'issue-settings',
      { changes: Object.fromEntries(new FormData(event.target)) },
      { errorId: 'issue-settings-error' }
    );
    if (result) {
      $('issue-settings-error').hidden = true;
      toast('Issue settings saved.');
      await load(true);
    }
  });

  $('folder-member-list').addEventListener('change', (event) => {
    const { value, checked } = event.target;
    const ids = new Set(folderSelection.issueIds);
    if (checked) ids.add(value);
    else ids.delete(value);
    updateFolderSelection(ids);
  });
  $('folder-scan-list').addEventListener('change', renderFolderButtons);
  $('folder-scan-form').addEventListener('submit', (event) => void scanForFolderIssues(event));
  $('folder-scan-review').addEventListener('submit', (event) => void moveReviewedIssues(event));
  $('github-master-folder').addEventListener('change', () => closeFolderPreview('group'));
  $('folder-group-form').addEventListener('submit', (event) => void createFolderMaster(event));
  document.addEventListener('change', async (event) => {
    const field = event.target;
    if (field.id !== 'issue-folder-locked') return;
    const locked = field.checked;
    if (!(await action('folder-lock', { locked })) && field.isConnected) field.checked = !locked;
  });

  window.openFlowCapture = openCapture;
  $('new-issue').addEventListener('click', openCapture);
  $('rename-issue').addEventListener('click', () => {
    const form = $('rename-issue-form');
    const { id, title } = state.view.issue;
    form.dataset.issue = id;
    form.dataset.title = title;
    $('issue-title').parentElement.hidden = true;
    form.hidden = false;
    $('rename-issue-title').value = title;
    $('rename-issue-title').focus();
    $('rename-issue-title').select();
  });
  $('cancel-rename').addEventListener('click', () => closeRename(true));
  $('rename-issue-form').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeRename(true);
    }
  });
  $('rename-issue-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const title = $('rename-issue-title').value;
    if (await action('rename-issue', { title, previousTitle: event.currentTarget.dataset.title })) closeRename(true);
  });
  function closeIssueNickname() {
    const form = $('issue-nickname-form');
    form.hidden = true;
    delete form.dataset.issue;
  }
  $('edit-issue-nickname').addEventListener('click', () => {
    const form = $('issue-nickname-form');
    const { id, nickname, customNickname } = state.view.issue;
    form.dataset.issue = id;
    form.dataset.previousNickname = customNickname ?? '';
    form.hidden = false;
    const input = $('issue-nickname-input');
    input.value = customNickname ?? '';
    input.placeholder = nickname;
    input.select();
  });
  $('cancel-issue-nickname').addEventListener('click', closeIssueNickname);
  $('issue-nickname-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const nickname = $('issue-nickname-input').value;
    const previousNickname = event.currentTarget.dataset.previousNickname || null;
    if (await action('edit-issue-nickname', { nickname, previousNickname })) closeIssueNickname();
  });
  $('retry-branches').addEventListener('click', loadDestinationBranches);
  const startingBranchDialog = $('starting-branch-dialog');
  function openStartingBranchMove(ref) {
    const branch = state.view.branches.find((option) => option.ref === ref);
    startingBranchDialog.dataset.ref = ref;
    startingBranchDialog.dataset.issue = state.issueId;
    $('starting-branch-target').textContent = 'Move this issue to ' + (branch?.name ?? ref) + '?';
    $('starting-branch-error').hidden = true;
    startingBranchDialog.showModal();
  }
  $('move-starting-branch').addEventListener('click', async () => {
    const { ref, issue } = startingBranchDialog.dataset;
    if (issue !== state.issueId) return startingBranchDialog.close();
    $('starting-branch-error').hidden = true;
    const result = await action('starting-point', { ref, confirmed: true }, { errorId: 'starting-branch-error' });
    if (result) {
      startingBranchDialog.close();
      toast('Moved the issue to the selected starting branch.');
    }
    await load(true);
  });
  $('destination-dialog')
    .querySelector('form')
    .addEventListener('submit', async (event) => {
      if (event.submitter?.id !== 'save-destination') return;
      event.preventDefault();
      const branch = $('destination-branch').value || null;
      const storeId = $('destination-issue-store').value;
      if (!$('destination-storage').hidden && storeId && storeId !== $('destination-issue-store').dataset.saved) {
        try {
          if (!(await moveIssueStore(storeId))) return;
        } catch (error) {
          $('destination-message').textContent = error.message;
          return;
        }
      }
      if (await action('destination', { branch })) $('destination-dialog').close();
      else await loadDestinationBranches();
    });
  $('confirm-publish').addEventListener('click', () => void reviewPublication(true));
  $('publish-dialog').addEventListener('cancel', (event) => {
    if (state.pending) event.preventDefault();
  });
  $('publish-dialog').addEventListener('close', () => {
    const review = publishReview;
    publishReview = null;
    if (
      review &&
      !review.confirmed &&
      review.issueId === state.issueId &&
      state.view.autoplay?.blockId === review.blockId
    )
      void action('cancel-confirmation', { blockId: review.blockId });
  });
  $('project-settings').addEventListener('click', () => projectSettingsUI.open());
  document
    .querySelector('[data-provider-settings-open]')
    .addEventListener('click', () => projectSettingsUI.open('providers'));
  $('empty-new-issue').addEventListener('click', openCapture);
  const closureModal = $('issue-closure-dialog');
  const closureFields = $('issue-closure-fields');
  const closureButton = $('confirm-issue-closure');
  const closureCancel = $('cancel-issue-closure');
  const closureError = $('issue-closure-error');
  const closureStatus = $('issue-closure-status');
  const closureDialog = window.createIssueClosureDialog({
    dialog: closureModal,
    panel: closureFields,
    approve: closureButton,
    error: closureError,
    request: (name, data) => post(name, { ...data, flow: true }),
  });
  closureModal.addEventListener('cancel', (event) => {
    if (closureCancel.disabled) event.preventDefault();
  });
  async function archiveIssue(issueId) {
    if (!confirm('Archive this closed issue?')) return;
    const {
      results: [result],
    } = await post('issue-storage-move', { action: 'archive', issueId, issueIds: [issueId] });
    if (result.status === 'archived' || result.status === 'published') {
      state.index.issues = state.index.issues.filter((issue) => issue.id !== issueId);
      if (state.issueId === issueId)
        navigateWorkspace({ projectTab: projectHome.isInvestigating() ? 'investigate' : null });
      toast('Issue archived.');
    } else if (result.status === 'review') {
      toast('Archive is awaiting review on the shared queue.');
    } else {
      throw Error(result.error || 'The issue could not be archived.');
    }
  }

  async function archiveIssueWithUiState(issueId) {
    if (!issueId || state.pending) return;
    state.pending = true;
    setBusy(true);
    try {
      await archiveIssue(issueId);
    } catch (error) {
      showError(error.message);
    } finally {
      state.pending = false;
      setBusy(false);
      void load(true);
    }
  }

  async function reopenIssue(issueId) {
    const context = await json('/api/issue-closure?kind=reopen&issue=' + encodeURIComponent(issueId));
    await post('issue-decision', { ...context, kind: 'reopen', flowRevision: state.view.flow.revision });
    issueTab = 'chat';
    toast('Issue reopened.');
  }

  $('rework-boss-contribution').addEventListener('click', (event) => {
    event.stopPropagation();
    void action('rework-boss-contribution');
  });
  $('reopen-issue').addEventListener('click', async () => {
    const issueId = state.view?.issue?.id;
    if (!issueId || state.pending) return;
    state.pending = true;
    setBusy(true);
    try {
      await reopenIssue(issueId);
      await load(true);
    } catch (error) {
      showError(error.message);
    } finally {
      state.pending = false;
      setBusy(false);
    }
  });

  $('reopen-feedback-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const feedback = $('reopen-feedback-text');
    if (await action('save-reopen-feedback', { feedback: feedback.value })) {
      feedback.value = '';
      $('reopen-feedback').open = false;
      toast('Follow-up feedback saved to Your words.');
    }
  });

  $('open-issue-report').addEventListener('click', async () => {
    const issueId = state.view?.issue?.id;
    if (!issueId) return;
    try {
      const { content } = await json('/api/issue-report?issue=' + encodeURIComponent(issueId));
      if (state.view?.issue?.id !== issueId) return;
      const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').replace(/^<!--[^\n]*-->\r?\n/gm, '');
      $('issue-report-content').innerHTML = window.markdownit({ html: false }).render(body);
      if (!$('issue-report-dialog').open) $('issue-report-dialog').showModal();
    } catch (error) {
      showError(error.message);
    }
  });

  $('issue-report-content').addEventListener('click', (event) => {
    if (!view.isPlainClick(event)) return;
    const link = event.target.closest('a:not([target]):not([download])');
    if (!link || !/^\/\?issue=[^&#]+$/.test(link.getAttribute('href'))) return;
    event.preventDefault();
    $('issue-report-dialog').close();
    selectIssue(window.issueLinks.id(new URL(link.href).searchParams.get('issue')));
  });

  $('issue-archive-menu').addEventListener('change', async (event) => {
    const menu = event.target;
    const operation = menu.value;
    menu.value = '';
    const issueId = state.view?.issue?.id;
    if (!issueId || state.pending) return;
    if (operation === 'cleanup') {
      const { flow, issue } = state.view;
      return void closureDialog.open(() => ({
        issueId,
        flowRevision: flow.revision,
        cleanupOnly: true,
        resolution: issue.closure?.reason,
        closureReasons: [
          { id: issue.closure?.reason || 'fixed', label: issue.closure?.label || 'Fixed', description: '' },
        ],
      }));
    }
    if (operation === 'archive') return void archiveIssueWithUiState(issueId);
    state.pending = true;
    setBusy(true);
    try {
      if (operation === 'reveal') await post('issue-report-reveal', { issueId });
    } catch (error) {
      showError(error.message);
    } finally {
      state.pending = false;
      setBusy(false);
      void load(true);
    }
  });

  async function reviewClosure(preview, flow) {
    const id = encodeURIComponent(preview.issueId);

    if (![preview.resolved, flow.bossBatch, flow.destination?.pr, flow.bossContribution].some(Boolean)) return preview;
    try {
      const kind = flow.bossBatch ? 'boss-close' : 'repair';
      const result = await json('/api/issue-closure?kind=' + kind + '&issue=' + id);
      void load(true);
      return { ...preview, ...result };
    } catch (error) {
      return {
        ...preview,
        acceptance: { state: 'review', label: 'Review required', reason: 'Verification unavailable. ' + error.message },
      };
    }
  }

  function openClosure(suggestedResolution, flowRevision = state.view.flow.revision) {
    if (state.view.issue.batchDeliveryPending) {
      showError(state.view.issue.readOnlyReason);
      return;
    }
    if (closureFields.inert) {
      toast('Factory is still waiting for the earlier Close request.');
      return;
    }
    const { closurePreview, flow } = state.view;
    if (!closurePreview && state.view.environment?.checkoutPending) {
      toast('Checking Git before loading Close options.');
      return;
    }
    if (!closurePreview) {
      showError('Refresh the issue to load its Close options, then try again.');
      return;
    }
    void closureDialog.open(async () => {
      const preview = suggestedResolution === 'fixed' ? await reviewClosure(closurePreview, flow) : closurePreview;
      return {
        flowRevision,
        ...preview,
        kind: 'close',
        reviewWorkspace: Boolean(flow.workspace?.checkout || state.view?.environment?.worktreeExists),
        fixedRetroDefault: flow.blocks.find((block) => block.kind === 'request')?.data.runRetro === true,
        suggestedResolution: suggestedResolution ?? 'without-acceptance',
      };
    }, state.view.issue);
  }
  $('close-with-reason').addEventListener('click', () => openClosure());
  $('kill-boss-batch').addEventListener('click', async () => {
    const issue = state.view?.issue;
    const batch = issue?.batchTermination;
    if (!batch || batch.at || issue.localOwner || state.pending) return;
    if (
      !confirm(
        'Kill this Boss batch? Confirm the original runner has stopped. Boss will keep the included issues and their progress for the next time the delivery queue drains.'
      )
    )
      return;
    state.pending = true;
    setBusy(true);
    try {
      await post('boss-batch-kill', {
        action: 'kill',
        issueId: issue.id,
        batchId: batch.id,
        operationId: crypto.randomUUID(),
        confirmed: true,
      });
      toast('Boss batch killed. Included issues were preserved.');
    } catch (error) {
      showError(error.message);
    } finally {
      state.pending = false;
      setBusy(false);
      await load(true);
    }
  });
  function runClosureRecovery(name) {
    if (name === 'skip-retro' && !confirm('Continue to Cleanup without a completed retro?')) return;
    void action(name);
  }
  $('retry-closure').addEventListener('click', () => runClosureRecovery('retry-closure'));
  $('skip-retro').addEventListener('click', () => runClosureRecovery('skip-retro'));
  $('approve-issue').addEventListener('click', async () => {
    if (await action('approve-issue')) void load(true);
  });
  $('delete-issue').addEventListener('click', () => {
    if (state.view?.issue) void reviewIssueDeletion([state.view.issue]);
  });
  $('delete-pending-issue').addEventListener('click', async (event) => {
    const issue = state.view?.issue;
    if (issue?.state !== 'needs-approval') return;
    if (!window.confirmProposalDeletion(issue.title)) return;
    const button = event.currentTarget;
    button.textContent = 'Deleting…';
    const result = await action('delete-pending-issue', {
      title: issue.title,
      reportBasis: issue.reportBasis,
    }).finally(() => {
      button.textContent = 'Delete';
    });
    if (!result) return;
    if (result.publication) {
      toast(
        result.publication.status === 'review' ? 'Deletion awaits merge of the queue PR.' : result.publication.error
      );
    } else if (state.issueId === issue.id) {
      selectIssue(null);
      return;
    }
    void load(true);
  });
  let pendingCloseConfirmation;
  $('issue-closure-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (closureButton.disabled) return;
    const decision = closureDialog.decision();
    closureButton.disabled = true;
    closureCancel.disabled = Boolean(decision.cleanupOnly);
    closureCancel.textContent = decision.cleanupOnly ? 'Cancel' : 'Dismiss';
    closureFields.inert = true;
    closureButton.textContent = 'Closing…';
    closureError.textContent = '';
    closureStatus.textContent = decision.cleanupOnly ? '' : 'Waiting for Factory to confirm the closure.';
    let needsRefresh = false;
    try {
      if (decision.cleanupOnly) {
        if (await action('cleanup-again', { revision: decision.flowRevision, cleanup: decision.cleanup }))
          closureModal.close();
        return;
      }
      pendingCloseConfirmation = null;
      closureModal.close();
      const result = await post('issue-decision', decision, AbortSignal.timeout(30000));
      if (state.view?.issue.id === decision.issueId) {
        const issue = state.view.issue;
        issue.status = 'closed';
        issue.state = result.state;
        state.view.autoplay = { mode: 'paused', reason: 'Issue closed' };
        render();
      }
      toast(
        result.publication?.status === 'review'
          ? 'Saved locally. The queue PR is awaiting merge.'
          : result.publication?.status === 'failed'
            ? 'Saved locally. Shared report publication needs attention.'
            : 'Issue closed.'
      );
      void load(true);
    } catch (error) {
      needsRefresh = error.name === 'TimeoutError';
      if (needsRefresh) followCloseConfirmation(decision);
      else if (closureModal.open) closureError.textContent = error.message;
      else showError(error.message);
    } finally {
      closureButton.textContent = 'Close issue';
      closureButton.disabled = needsRefresh;
      closureCancel.disabled = false;
      closureCancel.textContent = 'Cancel';
      closureFields.inert = false;
      if (!needsRefresh) closureStatus.textContent = '';
    }
  });
  function followCloseConfirmation(decision) {
    pendingCloseConfirmation = decision.issueId;
    if (confirmObservedClose(state.view)) return;
    toast('Checking whether Factory saved the closure…');
    void load(true, true);
  }

  function confirmObservedClose(view) {
    if (!pendingCloseConfirmation || view?.issue?.id !== pendingCloseConfirmation) return false;
    if (view.issue.status !== 'closed' || view.storeStatus?.unavailable) return false;
    pendingCloseConfirmation = null;
    closureStatus.textContent = '';
    toast('Issue closed.');
    return true;
  }
  let reviewedGitHubClaim;
  function showGitHubClaim(issueId, result) {
    const { claim, activity, worker, status, github, advice, canStopHere, canRecover, review } = result;
    reviewedGitHubClaim = { issueId, claim, review, stopWorker: result.stopWorker, worker };
    $('github-claim-status').textContent = [status || activity, worker, github].filter(Boolean).join(' · ');
    $('github-claim-details').textContent = claim
      ? 'Run ' + claim.runId + ' on ' + claim.runner + ' holds this claim.'
      : 'This issue has no run claim.';
    $('github-claim-time').textContent = claimTime(claim);
    $('github-claim-advice').textContent = advice || '';
    $('clear-github-claim').hidden = !canRecover;
    $('clear-github-claim').disabled = !canRecover;
    ownershipControls(canStopHere, result.stopWorker);
  }

  function ownershipControls(canStopHere, stopWorker) {
    $('stop-claimed-run').hidden = !canStopHere && !stopWorker;
    $('stop-claimed-run').textContent = stopWorker ? 'Stop worker' : 'Stop paused run';
    $('resume-claimed-run').hidden = !canStopHere || playbackAction() !== 'resume';
  }

  function claimTime(claim) {
    if (!claim?.observedAt) return '';
    const label = claim.activity ? 'Last check-in' : 'Claim created';
    return label + ' ' + new Date(claim.observedAt).toLocaleString();
  }

  async function inspectOwnership() {
    const issueId = state.issueId;
    $('clear-github-claim').disabled = true;
    const result = await action('inspect-github-claim', { issueId }, { global: true });
    if (!result || state.issueId !== issueId) return $('github-claim-dialog').close();
    showGitHubClaim(issueId, result);
    $('github-claim-dialog').showModal();
  }
  $('inspect-github-claim').addEventListener('click', inspectOwnership);
  $('refresh-github-claim').addEventListener('click', inspectOwnership);
  $('clear-github-claim').addEventListener('click', async () => {
    const { issueId, claim, review } = reviewedGitHubClaim;
    if (issueId !== state.issueId) return $('github-claim-dialog').close();
    if (
      review &&
      !window.confirm(
        'Release ownership held by ' +
          claim.runner +
          '? This will not stop a remote worker. Another run could start while earlier work is still in progress.'
      )
    )
      return;
    $('clear-github-claim').disabled = true;
    const result = await action('clear-github-claim', { issueId, oid: claim.oid, confirmed: true }, { global: true });
    if (result) showGitHubClaim(issueId, result);
    else $('github-claim-dialog').close();
  });
  $('stop-claimed-run').addEventListener('click', async () => {
    $('github-claim-dialog').close();
    const { issueId, claim, stopWorker, worker } = reviewedGitHubClaim;
    if (issueId !== state.issueId) return;
    await action('stop', { reviewedRun: claim.runId, reviewedWorker: stopWorker, blockId: worker });
  });
  $('resume-claimed-run').addEventListener('click', () => {
    $('github-claim-dialog').close();
    if (reviewedGitHubClaim.issueId === state.issueId && playbackAction() === 'resume')
      void playIssueRoute(state.view, 'resume');
  });
  $('pause-current-block').addEventListener('click', async ({ currentTarget }) => {
    const { block, attempt } = currentTarget.dataset;
    if (await action('stop', { blockId: block, pauseAttemptId: attempt })) await load(true);
  });
  $('stop-queued-run').addEventListener('click', () => {
    void action('stop', { blockId: state.view?.runRequest?.blockId });
  });
  function playIssueRoute(snapshot, mode) {
    const blocker = playbackStartBlocker(snapshot);
    if (blocker) return showError(blocker);
    if (!['start', 'resume'].includes(mode)) return showError('This issue cannot start or resume right now.');
    const { issue, flow } = snapshot;
    const hasDraft = [...state.drafts].some(
      ([key, values]) =>
        key.startsWith(issue.id + '/') && Object.keys(values).some((field) => !['comment', 'newEdit'].includes(field))
    );
    if (hasDraft) return showError('Save your block settings before starting or resuming. Your drafts are still here.');
    return action(
      'play',
      { issueId: issue.id, revision: flow.revision },
      { global: issue.id !== state.issueId, snapshot }
    );
  }

  $('issue-playback').addEventListener('click', () => {
    const mode = playbackAction();
    if (mode === 'pause') return void action('pause');
    if (mode === 'close') return openClosure();
    if (mode === 'archive') return void archiveIssueWithUiState(state.view.issue.id);
    if (['start', 'resume'].includes(mode)) void playIssueRoute(state.view, mode);
  });
  async function confirmRewind(item, preserve = false, grouping = false) {
    const { issueId, revision, title } = item;
    try {
      const review = await postFlowAction({ action: 'discard-work', issueId, revision, preview: true, preserve });
      if (review.blocked && !preserve) {
        showError(review.summary);
        return;
      }
      const heading = grouping ? 'Attaching this issue requires a rewind.\n\n' : '';
      const actions = preserve
        ? 'Verify and preserve commits first. Keep local worktrees and branches. Start Work on the master to combine changes.\n'
        : '';
      const prompt =
        heading +
        (preserve ? 'Preserve work and rewind ' : 'Rewind ') +
        title +
        ' (revision ' +
        revision +
        ')?\n\n' +
        actions +
        review.summary +
        '\nThe issue will return to Start.';
      if (window.confirm(prompt)) return { ...item, basis: review.basis };
    } catch (error) {
      showError(error.message);
    }
  }

  async function confirmGrouping(name, fields) {
    const rewinds =
      name === 'folder-group-create'
        ? folderSelection.group?.rewinds
        : [state.index.issues.find((issue) => issue.id === fields.subIssueId)?.groupingConfirmation].filter(Boolean);
    if (!rewinds?.length) return true;
    const confirmed = [];
    for (const item of rewinds) {
      const review = await confirmRewind(item, fields.workMode === 'preserve', true);
      if (!review) return false;
      confirmed.push(review);
    }
    fields.confirmedRewinds = confirmed;
    return true;
  }

  $('discard-issue-work').addEventListener('click', async () => {
    const { issue, flow } = state.view;
    const review = await confirmRewind({ issueId: issue.id, revision: flow.revision, title: issue.title });
    if (review && state.issueId === issue.id && state.view.flow.revision === flow.revision)
      void action('discard-work', { confirmed: true, basis: review.basis });
  });
  document.addEventListener('factory-actions-paused', ({ detail }) => {
    state.newActionsPaused = detail;
    setBusy(state.pending);
    if (state.folder) {
      renderFolderRun();
      renderFolderButtons();
    }
  });
  $('issue-input-continue').addEventListener('click', () => {
    const input = state.view?.humanInput;
    const block = state.view?.flow.blocks.find((block) => block.id === input?.blockId);
    if (input?.kind === 'branch-conflict') {
      const field = $('issue-conflict-answer');
      const text = field.value.trim();
      if (!text) return field.focus();
      const answer = { token: input.token, text };
      if (block) {
        selectBlock(block.id);
        void startBlock('start', block, answer);
      } else void updateBranch(answer);
      return;
    }
    if (!block) return;
    if (input.kind === 'agent') {
      state.tab = 'details';
      selectBlock(block.id);
      render();
      return;
    }
    selectBlock(block.id);
    void startBlock('continue', block);
  });
  $('dismiss-error').addEventListener('click', () => {
    state.error = '';
    state.connectionError = '';
    renderErrors();
  });
  const devMode = $('factory-dev-mode');
  const tools = $('factory-tools');
  devMode.checked = document.cookie.split('; ').includes('factory.devMode=1');
  tools.hidden = !devMode.checked;
  devMode.addEventListener('change', () => {
    tools.hidden = !devMode.checked;
    document.cookie = `factory.devMode=1; Path=/; SameSite=Strict; Max-Age=${devMode.checked ? 31536000 : 0}`;
  });
  $('factory-revision')?.addEventListener('click', async ({ currentTarget }) => {
    try {
      await navigator.clipboard.writeText(currentTarget.dataset.revision);
      toast('Factory revision copied.');
    } catch {
      toast('Clipboard unavailable. The full revision is in the tooltip.');
    }
  });
  function searchEntries() {
    const notes = (window.localNotesUI?.notes ?? []).map(({ id, text }) => ({ noteId: id, label: text }));
    const issues = [...(state.index.issues ?? []), ...(state.archivedIssues ?? [])].map(
      ({ id, title, issueNumber }) => ({
        issueId: id,
        number: issueNumber,
        label: issueNumber ? `#${issueNumber} - ${title}` : title,
        href: '?' + new URLSearchParams({ issue: id }),
      })
    );
    const github = Object.keys(state.index.githubIssueFolders ?? {}).flatMap((folder) =>
      (githubSnapshots[folder]?.issues ?? []).map(({ number, title }) => ({
        number,
        label: `#${number} ${title} · ${folder}`,
        href: '?' + new URLSearchParams({ folder, githubIssue: number }),
      }))
    );
    return [...notes, ...issues, ...github];
  }

  function searchRow({ noteId, label, href, issueId }) {
    const text = escape(label);
    if (noteId)
      return `<button type="button" class="issue-row" data-search-note="${escape(noteId)}">Note · ${text}</button>`;
    const target = issueId ? ` data-search-issue="${escape(issueId)}"` : '';
    return `<a class="issue-row" href="${escape(href)}"${target}>${text}</a>`;
  }

  function chatSearchRow({ id, title, closed, excerpt, messageId, reopenable }) {
    const preview = `<button type="button" class="issue-row" data-search-chat="${escape(id)}" data-message="${escape(messageId)}">
      <strong>Chat · ${closed ? 'Closed · ' : ''}${escape(title)}</strong>
      <span>${escape(excerpt)}</span>
    </button>`;
    if (!reopenable) return preview;
    return `<div data-closed-chat-result>${preview}
      <button type="button" class="small-button" data-reopen-chat="${escape(id)}" data-message="${escape(messageId)}">Reopen</button>
    </div>`;
  }

  async function reopenChat(button) {
    const { reopenChat: conversationId, message: messageId } = button.dataset;
    button.disabled = true;
    try {
      await post('project-discuss-action', { action: 'reopen', conversationId });
      searchChats($('issue-search').value.trim());
      renderSearchResults();
      openComposerConversation({ kind: 'project', conversationId, messageId });
    } catch (failure) {
      button.disabled = false;
      toast(failure.message);
    }
  }

  let chatResults = '';
  let chatSearchTimer;
  let chatSearchRequest;

  function searchChats(query) {
    clearTimeout(chatSearchTimer);
    chatSearchRequest?.abort();
    chatResults = '';
    if (!query) return;
    chatSearchRequest = new AbortController();
    const { signal } = chatSearchRequest;
    chatResults = '<p class="sidebar-empty">Searching chats…</p>';
    chatSearchTimer = setTimeout(async () => {
      try {
        const chats = await json('/api/chat-search?' + new URLSearchParams({ q: query }), { signal });
        if (signal.aborted) return;
        chatResults = chats.map(chatSearchRow).join('');
      } catch {
        if (signal.aborted) return;
        chatResults = '<p class="sidebar-empty">Chat search unavailable.</p>';
      }
      renderSearchResults();
    }, 180);
  }

  function highlightMatch(text, query) {
    const match = chatMatch(text, query);
    if (!match) return escape(text);
    const { start, end } = match;
    return (
      escape(text.slice(0, start)) + '<mark>' + escape(text.slice(start, end)) + '</mark>' + escape(text.slice(end))
    );
  }

  function previewMessage({ id, role, text, attachments }, message, query) {
    const body = id === message ? highlightMatch(text, query) : escape(text);
    const files = attachments.map(({ name }) => `<div>Attachment · ${escape(name)}</div>`).join('');
    return `<article><strong>${escape(words(role))}</strong><p>${body}</p>${files}</article>`;
  }

  async function previewChat({ searchChat, message }) {
    const dialog = $('chat-search-preview');
    const title = $('chat-search-title');
    const history = $('chat-search-history');
    const query = $('issue-search').value.trim().toLowerCase();
    const request = new AbortController();
    dialog.addEventListener(
      'close',
      () => {
        request.abort();
        history.replaceChildren();
        title.textContent = '';
        $('issue-search').focus();
      },
      { once: true }
    );
    title.textContent = 'Loading chat…';
    dialog.showModal();
    try {
      const params = new URLSearchParams({ conversation: searchChat });
      const chat = await json('/api/chat-search?' + params, { signal: request.signal });
      if (request.signal.aborted) return;
      title.innerHTML =
        (chat.closed ? 'Closed · ' : '') + (message ? escape(chat.title) : highlightMatch(chat.title, query));
      history.innerHTML = chat.messages.map((entry) => previewMessage(entry, message, query)).join('');
      history.querySelector('mark')?.scrollIntoView({ block: 'center' });
    } catch {
      if (!request.signal.aborted) title.textContent = 'This chat is unavailable.';
    }
  }

  function renderSearchResults() {
    const results = $('sidebar-search-results');
    const query = $('issue-search').value.trim().toLowerCase();
    results.hidden = !query;
    if (!query) return;
    const matches = searchEntries().filter(({ label }) => label.toLowerCase().includes(query));
    const number = query.replace(/^#/, '');
    const exact = (entry) => String(entry.number ?? '') === number;
    if (/^\d+$/.test(number)) matches.sort((a, b) => Number(exact(b)) - Number(exact(a)));
    view.render(
      results,
      matches.map(searchRow).join('') + chatResults ||
        '<p class="sidebar-empty">No matching notes, issues or chats.</p>'
    );
  }

  window.addEventListener('factory-notes-updated', renderSearchResults);
  $('issue-search').addEventListener('input', () => {
    const results = $('sidebar-search-results');
    const opening = results.hidden;
    searchChats($('issue-search').value.trim());
    renderSearchResults();
    results.scrollTop = 0;
    if (opening && !results.hidden && !state.archivedIssues) void loadArchive();
  });
  $('sidebar-search-results').addEventListener('click', (event) => {
    const reopen = event.target.closest('[data-reopen-chat]');
    if (reopen) return void reopenChat(reopen);
    const row = event.target.closest('[data-search-issue], [data-search-note], [data-search-chat]');
    if (!row || !view.isPlainClick(event)) return;
    event.preventDefault();
    if (row.dataset.searchChat) return void previewChat(row.dataset);
    searchChats('');
    $('issue-search').value = '';
    renderSearchResults();
    if (row.dataset.searchNote) window.localNotesUI.edit(row.dataset.searchNote);
    else selectIssue(row.dataset.searchIssue);
  });
  const inboxFilters = $('issue-badge-controls');
  const inboxFilterToggle = $('inbox-filter-toggle');

  function showInboxFilters(expanded) {
    inboxFilterToggle.setAttribute('aria-expanded', String(expanded));
    inboxFilters.hidden = !expanded;
  }

  function saveInboxFilters() {
    try {
      localStorage.setItem(
        inboxFiltersKey,
        JSON.stringify({
          expanded: !inboxFilters.hidden,
          badge: state.badgeFilter,
          attentionFirst: state.attentionFirst,
        })
      );
    } catch {
      // The Inbox remains usable when browser storage is unavailable.
    }
  }

  inboxFilters.innerHTML = window.issueGroupUI.badgeControls(state.badgeFilter, state.attentionFirst);
  showInboxFilters(savedInboxFilters.expanded === true);
  inboxFilterToggle.addEventListener('click', () => {
    showInboxFilters(inboxFilters.hidden);
    saveInboxFilters();
  });
  inboxFilters.addEventListener('change', (event) => {
    if (event.target.hasAttribute('data-issue-badge-filter')) {
      state.badgeFilter = event.target.value;
      state.collapsedSearchFolders.clear();
      state.collapsedSearchCollections.clear();
    } else state.attentionFirst = event.target.checked;
    saveInboxFilters();
    renderSidebar();
  });
  function openIssueFolderDialog(source) {
    const github = source === 'github';
    if (github && state.index.projectGitHubRepository === undefined)
      return toast('Restart Factory to enable GitHub folder creation.');
    const repository = $('folder-repository');
    $('folder-dialog-title').textContent = 'New ' + (github ? 'GitHub ' : '') + 'folder';
    $('folder-repository-field').hidden = !github;
    repository.disabled = !github;
    repository.required = github;
    repository.value = github ? state.index.projectGitHubRepository || '' : '';
    $('folder-error').hidden = true;
    $('folder-dialog').showModal();
    $('folder-name').focus();
  }

  async function runIssueStorageMove(move) {
    if (state.pending || state.storageMove) return;
    const select = $('issue-store');
    const issueId = state.issueId;
    state.storageMove = issueId;
    $('issue-store-error').hidden = true;
    $('issue-store-progress').textContent = 'Moving issue storage…';
    try {
      $('issue-store-form').inert = true;
      if ((await move(issueId)) === false && issueId === state.issueId) select.value = select.dataset.saved;
    } catch (error) {
      if (issueId === state.issueId) {
        select.value = select.dataset.saved;
        $('issue-store-error').textContent = error.message;
        $('issue-store-error').hidden = false;
      }
    } finally {
      state.storageMove = null;
      $('issue-store-form').inert = state.pending;
      if (issueId === state.issueId) $('issue-store-progress').textContent = '';
    }
  }

  $('capture-dialog').addEventListener('close', () => {
    if (!state.captureNote) return;
    state.captureNote = state.captureId = null;
    $('capture-description').value = '';
  });
  $('capture-folder').addEventListener('change', () => void loadCaptureStore());
  $('resume-issue-store').addEventListener('click', () => {
    const operationId = $('resume-issue-store').dataset.operation;
    void runIssueStorageMove(async (issueId) => {
      await issueStoreUI.resumeMove(issueId, operationId);
      if (issueId !== state.issueId) return;
      await refreshIssueStore(true);
      if (issueId === state.issueId) toast('Issue storage move confirmed.');
    });
  });
  $('issue-store-form').addEventListener('submit', (event) => event.preventDefault());
  $('issue-store').addEventListener('change', () => {
    const select = $('issue-store');
    if (!select.value || select.value === select.dataset.saved) return;
    const profile = select.value;
    void runIssueStorageMove(() => moveIssueStore(profile));
  });

  $('capture-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const description = $('capture-description').value.trim();
    if (!description || !$('capture-folder').value || !$('capture-issue-store').value || state.pending) return;
    state.captureId ||= crypto.randomUUID();
    $('capture-error').hidden = true;
    const result = await action(
      'capture',
      { ...captureFields(), description },
      { global: true, errorId: 'capture-error' }
    );
    if (!result) return;
    state.captureId = null;
    state.captureNote = null;
    $('capture-description').value = '';
    $('capture-type').value = '';
    $('capture-retro').checked = false;
    $('capture-needs-approval').checked = false;
    $('capture-dialog').close();
    toast('Issue created. Its blocks are ready for you to choose.');
    const id = result.issue?.id || result.issueId;
    if (id) selectIssue(id);
    else await load(true);
  });

  $('export-flow-id').addEventListener('input', renderExportFlowPath);
  $('export-flow-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.target));
    $('export-flow-error').hidden = true;
    const draft = await action('export-flow', { ...fields, draft: true }, { errorId: 'export-flow-error' });
    if (draft) {
      $('export-flow-dialog').close();
      markdownEditor.create({ root: 'user', path: draft.path }, draft.text, 'flow');
    }
  });

  $('migrate-issue-folders').addEventListener('click', async () => {
    const result = await action('migrate-folders', {}, { global: true });
    if (!result) return;
    window.dispatchEvent(new CustomEvent('factory-issue-folders-migrated'));
    toast('Moved existing issue folders.');
  });

  $('folder-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('folder-name').value.trim();
    if (!name || state.pending) return;
    $('folder-error').hidden = true;
    const field = $('folder-repository');
    const repository = field.disabled ? null : field.value.trim();
    const result = await action(
      'create-folder',
      { name, repository, topLevel: !repository && isProjectDiscussion() },
      { global: true, errorId: 'folder-error' }
    );
    if (!result) return;
    window.dispatchEvent(new CustomEvent('factory-issue-folder-created', { detail: name }));
    $('folder-name').value = '';
    $('folder-dialog').close();
    toast('Folder created.');
    await load(true);
  });

  document.addEventListener('focusin', (event) => {
    if (!$('graph').contains(event.target)) state.deleteBlockId = null;
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') state.deleteBlockId = null;
    if (
      ['Delete', 'Backspace'].includes(event.key) &&
      !event.repeat &&
      !event.isComposing &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') &&
      !document.querySelector('dialog[open]') &&
      state.deleteBlockId &&
      state.deleteBlockId === state.blockId &&
      !$('delete-block').disabled
    ) {
      event.preventDefault();
      void blockAction($('delete-block'));
      return;
    }
    if (
      !window.FactoryHotkeys.matches(event, 'newIssue') ||
      event.target.closest('input, textarea, select, [contenteditable="true"]') ||
      document.querySelector('dialog[open]')
    )
      return;
    event.preventDefault();
    openCapture();
  });
  window.addEventListener('resize', resizeColumns);
  const graph = $('graph');
  graph.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('[data-block-grip]');
    if (!grip || event.button !== 0 || blockDrag) return;
    const { flow } = state.view;
    const blockId = grip.closest('[data-block]').dataset.block;
    if (!canReorder(flow.blocks.find((block) => block.id === blockId))) return;
    const bounds = graph.getBoundingClientRect();
    const targets = [...graph.querySelectorAll('[data-block]')].map((node) => {
      const box = node.getBoundingClientRect();
      return { id: node.dataset.block, x: box.x + box.width / 2 - bounds.x, y: box.y + box.height / 2 - bounds.y };
    });
    blockDrag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      issueId: state.issueId,
      revision: flow.revision,
      blockId,
      targets,
    };
    graph.setPointerCapture(event.pointerId);
  });

  graph.addEventListener('pointermove', (event) => {
    const drag = projection();
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.targetId && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
    const bounds = graph.getBoundingClientRect();
    const target = drag.targets.reduce(
      (nearest, item) => {
        const distance = Math.hypot(event.clientX - bounds.x - item.x, event.clientY - bounds.y - item.y);
        return distance < nearest.distance ? { id: item.id, distance } : nearest;
      },
      { distance: Infinity }
    );
    if (drag.targetId === target.id) return;
    drag.targetId = target.id;
    const { flow } = state.view;
    const from = flow.blocks.findIndex((block) => block.id === drag.blockId);
    const to = flow.blocks.findIndex((block) => block.id === target.id);
    drag.blocks = to > 0 && from !== to ? reorderedBlocks(flow, from, to, { insert: true }) : null;
    renderGraph();
  });

  function finishBlockDrag(event) {
    if (blockDrag?.pointerId !== event.pointerId) return;
    const drag = projection();
    blockDrag = null;
    renderGraph();
    if (!drag?.blocks) return;
    if (event.type !== 'pointerup') return;
    const viewport = $('graph-scroll').getBoundingClientRect();
    if (
      event.clientX < viewport.left ||
      event.clientX > viewport.right ||
      event.clientY < viewport.top ||
      event.clientY > viewport.bottom
    )
      return;
    void action('move', { blockId: drag.blockId, targetId: drag.targetId });
  }

  graph.addEventListener('pointerup', finishBlockDrag);
  graph.addEventListener('lostpointercapture', finishBlockDrag);
  graph.addEventListener('keydown', async (event) => {
    const card = event.target.closest('[data-block]');
    if (!state.view || !card || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const blocks = state.view.flow.blocks;
    const at = blocks.findIndex((block) => block.id === card.dataset.block);
    const target = blocks[at + (event.key === 'ArrowUp' ? -1 : 1)];
    if (!canReorder(blocks[at]) || !target || target.kind === 'request') return;
    event.preventDefault();
    await action('move', { blockId: card.dataset.block, targetId: target.id });
    graph.querySelector(`[data-block="${CSS.escape(card.dataset.block)}"]`)?.focus();
  });

  let graphScrollIdleTimer;
  $('graph-scroll').addEventListener(
    'scroll',
    () => {
      $('graph-scroll').dataset.scrolling = '';
      clearTimeout(graphScrollIdleTimer);
      graphScrollIdleTimer = setTimeout(() => delete $('graph-scroll').dataset.scrolling, 700);
    },
    { passive: true }
  );
  const graphViewport = $('graph-scroll');
  let graphViewportHeight = graphViewport.clientHeight;
  function preserveGraphAlignment(previousHeight) {
    const anchor = state.graphScrollAnchor;
    if (!anchor) return;
    const node = graphNode(anchor.nodeId);
    if (!node) return;
    const card = node.getBoundingClientRect();
    const bounds = graphViewport.getBoundingClientRect();
    if (Math.abs(graphAlignmentOffset(anchor.mode, card, bounds, previousHeight)) < 2)
      graphViewport.scrollBy({
        top: graphAlignmentOffset(anchor.mode, card, bounds, graphViewportHeight),
        behavior: 'instant',
      });
  }
  new ResizeObserver(() => {
    const previousHeight = graphViewportHeight;
    graphViewportHeight = graphViewport.clientHeight;
    layoutGraph();
    if (previousHeight && graphViewportHeight && previousHeight !== graphViewportHeight)
      preserveGraphAlignment(previousHeight);
  }).observe(graphViewport);
  let changes;
  let changeSelection;
  let updateTimer;

  function queueUpdate() {
    if (updateTimer || document.hidden) return;
    updateTimer = setTimeout(() => {
      updateTimer = undefined;
      if (document.hidden) return;
      if (state.pending || state.loading) {
        queueUpdate();
        return;
      }
      void load();
      if (state.archivedIssues && $('archived-issues')?.open) void loadArchive();
    }, 100);
  }

  function connectChanges() {
    if (changes && changeSelection === state.issueId) return;
    changes?.close();
    changeSelection = state.issueId;
    const query = changeSelection ? '?issue=' + encodeURIComponent(changeSelection) : '';
    changes = new EventSource('/api/flow-changes' + query);
    let firstOpen = true;
    changes.addEventListener('open', () => {
      if (!firstOpen || !state.loading) queueUpdate();
      firstOpen = false;
    });
    changes.addEventListener('error', () => {
      $('connection-status').textContent = 'Reconnecting · Activity unconfirmed';
      if (changes?.readyState === EventSource.CLOSED) queueUpdate();
    });
    changes.addEventListener('flow', () => queueUpdate());
    changes.addEventListener('inbox', () => {
      queueUpdate();
      if (state.issueId) void refreshSidebar(true);
    });
    changes.addEventListener('actions', () => void updateProjectActions(true));
    changes.addEventListener('sources', () => window.dispatchEvent(new Event('factory-sources-changed')));
  }

  let streamRequest;
  let pageHidden = false;

  async function reserveStream(request) {
    try {
      // Keep HTTP/1.1 connections available for navigation and API requests across tabs.
      for (let slot = 0; slot < 3 && streamRequest === request; slot++) {
        await window.navigator.locks.request('factory-flow-' + slot, { ifAvailable: true }, (lock) => {
          if (!lock || streamRequest !== request) return;
          connectChanges();
          return new Promise((resolve) => {
            request.release = resolve;
          });
        });
      }
    } catch {
      // Browsers can deny locks. The minute poll still refreshes this tab.
    } finally {
      if (streamRequest === request) streamRequest = undefined;
    }
  }

  function syncChanges() {
    if (document.hidden || pageHidden) {
      changes?.close();
      changes = undefined;
      streamRequest?.release?.();
      streamRequest = undefined;
    } else if (changes || !window.navigator?.locks?.request) {
      connectChanges();
    } else if (!streamRequest) {
      streamRequest = {};
      void reserveStream(streamRequest);
    }
  }

  document.addEventListener('visibilitychange', syncChanges);
  window.addEventListener('factory-workspace-changed', syncChanges);
  window.addEventListener('pagehide', () => {
    pageHidden = true;
    syncChanges();
  });
  window.addEventListener('pageshow', () => {
    if (!pageHidden) return;
    pageHidden = false;
    syncChanges();
  });
  setInterval(updateBlockTimers, 1000);
  setInterval(() => {
    if (document.hidden || pageHidden) return;
    if (!changes) syncChanges();
    queueUpdate();
  }, 60_000);
  function watchWorkspace() {
    serverControlUI.watchConnection(
      () => {
        $('connection-status').className = 'connection offline';
        $('connection-status').innerHTML = '<span class="connection-dot"></span> Offline';
        window.dispatchEvent(new Event('factory-connection-changed'));
        renderErrors();
      },
      () => {
        window.dispatchEvent(new Event('factory-connection-changed'));
        renderErrors();
        void updateProjectActions();
        queueUpdate();
      }
    );
    if (window === window.top) composerDock.restore();
    syncChanges();
  }

  async function loadInitialIssue() {
    try {
      await load();
      restoreCapture();
      if (location.hash === '#master-run-progress') $('master-run-progress').scrollIntoView();
    } finally {
      startup.activateStyles();
      startup.finish();
      watchWorkspace();
    }
  }

  if (startup) void loadInitialIssue();
  else {
    watchWorkspace();
    void load().then(restoreCapture);
  }
})();
