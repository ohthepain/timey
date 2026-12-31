const serverControlUI = (() => {
  let actionRequest = 0;
  let actionsPending = false;
  let actionsRequestedAt = -Infinity;
  let renderedActions = null;
  let actionClock;
  const actionIcons = {
    stop: '<rect x="4" y="4" width="8" height="8" rx="1"/>',
    restart: '<path d="M2 3v4h4M2 7a6 6 0 1 1 1 5"/>',
    skip: '<path d="m3 3 7 5-7 5zM13 3v10"/>',
    cancel: '<path d="m4 4 8 8m0-8-8 8"/>',
    pause: '<path d="M6 4v8m4-8v8"/>',
    play: '<path d="m5 3 8 5-8 5z"/>',
    steer: '<path d="m14 2-4 12-3-5-5-3 12-4ZM7 9l7-7"/>',
  };
  const playbackControls = {
    running: { action: 'pause', label: 'Pause Factory', status: 'Running', pending: 'Pausing…' },
    paused: { action: 'play', label: 'Play Factory', status: 'Paused', pending: 'Starting…' },
  };
  let waitingForServer = false;
  let localChangesWarning = 'clear';
  let state = null,
    busy = false,
    requestedPlayback = null;
  function panel() {
    let element = document.getElementById('server-controls');
    if (!element && document.getElementById('flow-server-restart')) {
      actionsDialog();
      return document.querySelector('header');
    }
    if (element && !element.querySelector('[data-server-restart]')) {
      element.remove();
      element = null;
    }
    if (element) return element;
    element = document.createElement('span');
    element.id = 'server-controls';
    element.innerHTML =
      '<button type="button" data-server-count aria-haspopup="dialog" aria-expanded="false"></button> <button type="button" data-server-restart>Restart server</button> <button type="button" data-server-toggle disabled>Factory</button> <small data-server-message role="status"></small>';
    document.querySelector('header').append(element);
    actionsDialog();
    return element;
  }
  function actionsDialog() {
    let dialog = document.getElementById('server-actions-dialog');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.id = 'server-actions-dialog';
    if (document.getElementById('project-actions')) dialog.className = 'modal';
    dialog.setAttribute('aria-labelledby', 'server-actions-title');
    dialog.innerHTML = `
      <div class="modal-heading">
        <h2 id="server-actions-title">Action list</h2>
        <button class="icon-button" type="button" data-actions-close aria-label="Close action list">×</button>
      </div>
      <p data-actions-empty role="status"></p>
      <p>Stop cancels the current action. Pause lets it finish and prevents later work on that issue. Open the issue for Flow controls.</p>
      <div data-server-action-list></div>
      <section aria-labelledby="background-jobs-title">
        <h2 id="background-jobs-title">Background Jobs</h2>
        <p>Pause Factory only pauses foreground work. Cancel skips the remaining issues. It cannot undo deletions. Cleanup continues for deleted issues.</p>
        <div data-background-jobs></div>
      </section>
    `;
    document.querySelector('header').append(dialog);
    dialog.querySelector('[data-actions-close]').onclick = () => {
      if (typeof dialog.close === 'function') dialog.close();
      else {
        dialog.removeAttribute('open');
        onClose();
      }
    };
    function onClose() {
      if (dialog.open) return;
      clearInterval(actionClock);
      actionClock = undefined;
      document.getElementById('project-actions')?.setAttribute('aria-expanded', 'false');
    }
    dialog.addEventListener('close', onClose);
    return dialog;
  }
  function openActions(trigger, request) {
    const dialog = actionsDialog();
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    trigger.setAttribute('aria-expanded', 'true');
    updateActionClocks(dialog);
    actionClock ??= setInterval(() => updateActionClocks(dialog), 1000);
    fetchActions(dialog, request);
  }
  function show(value, request, actionsChanged = false) {
    const element = panel();
    refreshOpenActions(value, request, actionsChanged);
    state = value;
    showAutoRestart(value.autoRestart, request);
    showLocalChangesWarning(value);
    const count = element.querySelector('[data-server-count]');
    if (count) {
      count.textContent = counts(state);
      count.onclick = () => openActions(count, request);
    }
    const compact = document.getElementById('project-actions');
    if (compact) {
      compact.textContent = openActionsLabel(value.actions + value.chats);
      compact.disabled = false;
      compact.onclick = () => openActions(compact, request);
    }
    configurePlayback(element.querySelector('[data-server-toggle]'), request);
    configureRestart(element.querySelector('[data-server-restart]'), request);
    element.querySelector('[data-server-message]').textContent = message(state);
    document.dispatchEvent(
      new CustomEvent('factory-actions-paused', {
        detail: requestedPlayback?.action === 'pause' || state.phase !== 'idle',
      })
    );
  }
  function configurePlayback(button, request) {
    const playback = playbackControls[state.mode === 'paused' ? 'paused' : 'running'];
    const { action, label } = playback;
    button.setAttribute('aria-label', label);
    button.title = label + ' (foreground work only)';
    button.disabled = busy || !state.pauseSupported;
    button.innerHTML = playbackMarkup(playback);
    button.onclick = () => {
      requestedPlayback = playback;
      void change('server-' + action, request);
    };
  }
  function playbackMarkup({ action, status }) {
    const text = requestedPlayback?.pending ?? status;
    return `<svg width="12" height="12" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${actionIcons[action]}</svg> ${text}`;
  }
  function restartButtonLabel(phase, cancel) {
    if (phase === 'restarting') return 'Restarting…';
    return cancel ? 'Cancel restart' : 'Restart server';
  }
  function configureRestart(button, request) {
    const phase = state.restartPhase ?? state.autoRestart?.phase;
    const cancel = ['pending', 'draining', 'blocked'].includes(phase);
    button.hidden = !state.supported;
    button.disabled = [busy, !state.supported, ['restarting', 'deployment'].includes(phase)].some(Boolean);
    button.textContent = restartButtonLabel(phase, cancel);
    button.onclick = () => (cancel ? change('server-cancel-restart', request) : openRestart(request));
  }
  function openRestart(request) {
    const dialog = document.getElementById('restart-server-dialog');
    if (!dialog || state.hosted) return change('server-restart', request);
    const pull = dialog.querySelector('[name=pull]');
    const fast = dialog.querySelector('[name=fast]');
    fast.checked = false;
    const key = 'factory.restart.pull';
    pull.checked = localStorage.getItem(key) !== 'false';
    pull.onchange = () => localStorage.setItem(key, String(pull.checked));
    dialog.querySelector('[data-restart-cancel]').onclick = () => dialog.close();
    dialog.querySelector('form').onsubmit = () => {
      void change('server-restart', request, showProblem, { pull: pull.checked, fast: fast.checked });
    };
    dialog.showModal();
  }
  function restartBannerVisible(restart) {
    return restart && restart.phase !== 'pending';
  }
  function warningState(blocked) {
    if (blocked === false) return 'clear';
    if (blocked && localChangesWarning === 'clear') return 'visible';
    return localChangesWarning;
  }
  function showLocalChangesWarning({ pullBlockedByLocalChanges, autoRestart }) {
    const banner = document.getElementById('local-changes-banner');
    if (!banner) return;
    localChangesWarning = warningState(pullBlockedByLocalChanges);
    banner.hidden = localChangesWarning !== 'visible' || Boolean(restartBannerVisible(autoRestart));
    banner.querySelector('button').onclick = () => {
      localChangesWarning = 'dismissed';
      banner.hidden = true;
    };
  }
  function showAutoRestart(restart, request) {
    const banner = document.getElementById('auto-restart-banner');
    if (!banner) return;
    banner.hidden = !restartBannerVisible(restart);
    if (banner.hidden) return;
    const message = banner.querySelector('[data-auto-restart-message]');
    const text = autoRestartMessage(restart);
    if (message.textContent !== text) message.textContent = text;
    showRestartDeliveries(banner, restart.deliveries);
    configureAutoRestartRetry(banner, restart, request);
  }
  function showRestartDeliveries(banner, deliveries = []) {
    const list = banner.querySelector('[data-auto-restart-deliveries]');
    if (!list) return;
    list.hidden = deliveries.length === 0;
    const signature = JSON.stringify(deliveries);
    if (list.dataset.deliveries === signature) return;
    list.replaceChildren(...deliveries.map(restartDeliveryRow));
    list.dataset.deliveries = signature;
  }
  function restartDeliveryRow({ pr, repository, branch, issues, trigger }) {
    const row = document.createElement('li');
    row.append(restartPR(pr, repository), ` merged into ${branch}. `);
    issues.forEach((issue, index) => {
      if (index) row.append(', ');
      row.append(issueLink(issue, issue.title || issue.id));
    });
    if (!issues.length && trigger) row.append(`Boss batch ${trigger.slice(0, 8)}`);
    return row;
  }
  function restartPR(pr, repository) {
    if (!Number.isSafeInteger(pr) || pr < 1) return 'Delivery PR';
    const label = `PR #${pr}`;
    if (!/^[\w-]+\/[\w][\w.-]*$/.test(repository)) return label;
    const link = textNode('a', label);
    link.href = `https://github.com/${repository}/pull/${pr}`;
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }
  function autoRestartMessage({ phase, stage, reason, push }) {
    if (phase === 'blocked') return 'Factory restart blocked. ' + reason + approvalMessage(push);
    return restartProgress(phase, stage, push?.status);
  }
  function restartProgress(phase, stage, status) {
    const messages = {
      draining: 'Waiting for running work to finish.',
      pulling: 'Pulling latest changes.',
      resolving: 'Resolving merge conflicts with Codex.',
      validating: 'Validating the update.',
      pushing: 'Pushing the merge resolution.',
      restarting: 'Restarting Factory.',
      verifying: 'Verifying the replacement server and required deliveries.',
    };
    const message = messages[stage] ?? messages[phase];
    return [status === 'running', stage !== 'pushing'].every(Boolean) ? message + ' ' + messages.pushing : message;
  }
  function approvalMessage(push) {
    if (!push?.approvalRequired || push.approved) return '';
    return ` Approving the push to ${push.remote} ${push.remoteRef} publishes ${push.revision} including local commits ${push.commits.join(', ')}.`;
  }
  function configureAutoRestartRetry(banner, { phase, push }, request) {
    const retry = banner.querySelector('[data-auto-restart-retry]');
    const error = banner.querySelector('[data-auto-restart-error]');
    const approve = banner.querySelector('[data-approve-push]');
    const needsApproval = Boolean(approvalMessage(push));
    approve.hidden = true;
    retry.hidden = true;
    const button = needsApproval ? approve : retry;
    button.hidden = phase !== 'blocked';
    button.disabled = busy;
    if (button.hidden) error.textContent = '';
    button.onclick = () => {
      error.textContent = '';
      const data = needsApproval ? { approvedRevision: push.revision } : {};
      void change(
        'server-auto-restart-retry',
        request,
        (problem) => {
          error.textContent = problem;
        },
        data
      );
    };
  }
  function refreshOpenActions(value, request, actionsChanged) {
    const dialog = actionsDialog();
    if (!dialog.open) return;
    if (actionsChanged || actionCountsChanged(value)) fetchActions(dialog, request);
    else loadActions(dialog, request);
  }
  function actionCountsChanged(value) {
    return state && counts(value) !== counts(state);
  }
  function loadActions(dialog, request) {
    if (actionsPending || Date.now() - actionsRequestedAt < 2000) return;
    fetchActions(dialog, request);
  }
  function fetchActions(dialog, request) {
    actionsPending = true;
    actionsRequestedAt = Date.now();
    const current = ++actionRequest;
    if (renderedActions === null) dialog.querySelector('[data-actions-empty]').textContent = 'Loading current actions…';
    void requestActionList(request)
      .then((items) => {
        if (current === actionRequest) renderActions(Array.isArray(items) ? items : [], request);
      })
      .catch((error) => {
        if (current === actionRequest) dialog.querySelector('[data-actions-empty]').textContent = error.message;
      })
      .finally(() => {
        if (current === actionRequest) actionsPending = false;
      });
  }
  async function requestActionList(request) {
    try {
      return await request('server-actions');
    } catch (error) {
      if (!error.message.startsWith('This page session expired')) throw error;
      const response = await fetch('/', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw error;
      return request('server-actions');
    }
  }
  function renderActions(items, request) {
    const dialog = actionsDialog();
    const list = dialog.querySelector('[data-server-action-list]');
    const empty = dialog.querySelector('[data-actions-empty]');
    const foreground = items.filter((item) => !item.backgroundJob);
    empty.textContent = foreground.length
      ? `${foreground.length} ${foreground.length === 1 ? 'action' : 'actions'} listed.`
      : 'No current actions.';
    const signature = JSON.stringify(items);
    if (signature === renderedActions) return;
    renderedActions = signature;
    const drafts = new Map(
      [...list.querySelectorAll('[data-steer-text]')].map((field) => [field.dataset.steerText, field.value])
    );
    list.replaceChildren();
    for (const item of foreground) list.append(actionCard(item, request, drafts));
    renderJobs(dialog, items, request);
  }
  function renderJobs(dialog, items, request) {
    const jobs = dialog.querySelector('[data-background-jobs]');
    const expanded = new Set([...jobs.querySelectorAll('details[open]')].map((detail) => detail.dataset.job));
    jobs.replaceChildren();
    for (const { backgroundJob } of items) {
      if (backgroundJob) jobs.append(jobCard(backgroundJob, request, expanded));
    }
    if (!jobs.childElementCount) jobs.textContent = 'No background jobs.';
  }
  function jobCard(job, request, expanded) {
    const card = document.createElement('article');
    card.className = 'server-action-card';
    card.dataset.jobId = job.id;
    card.style.overflowWrap = 'anywhere';
    const finished = ['cancelled', 'completed'].includes(job.status);
    const heading = textNode('h3', job.title);
    const status = textNode('strong', job.status);
    card.append(heading, status);
    appendJobPhase(card, job);
    appendJobProgress(card, job);
    if (finished) card.append(textNode('p', `Deleted ${job.completed} ${job.completed === 1 ? 'issue' : 'issues'}.`));
    appendJobResults(card, job, expanded);
    card.append(jobControls(job, finished, request));
    return card;
  }
  function appendJobPhase(card, job) {
    card.append(textNode('p', job.phase));
    if (job.currentId) {
      const current = job.results.find((row) => row.id === job.currentId);
      card.append(textNode('p', jobIssueLabel(current)));
    }
    if (job.phase === 'Cleaning up S3 objects…') card.append(textNode('p', 'Issue deleted. Cleanup pending.'));
  }
  function appendJobProgress(card, job) {
    const counts = `${job.completed} completed · ${job.retained} retained · ${job.failed} failed · ${job.remaining} remaining`;
    card.append(textNode('p', counts));
    let timing = 'Last progress ' + new Date(job.updatedAt).toLocaleString();
    if (job.estimateMs > 0) timing += ' · About ' + Math.ceil(job.estimateMs / 1000) + ' seconds left';
    card.append(textNode('p', timing));
    if (job.error) card.append(textNode('p', job.error));
    if (job.status === 'outage')
      card.append(textNode('p', 'Check storage access. Factory retries automatically when storage recovers.'));
  }
  function jobIssueLabel(row) {
    return row.title && row.title !== row.id ? row.title + ' (' + row.id + ')' : row.id;
  }
  function appendJobResults(card, job, expanded) {
    const rows = document.createElement('details');
    rows.dataset.job = job.id;
    rows.open = expanded.has(job.id);
    rows.append(textNode('summary', 'Issue results'));
    const collapse = job.results.length > 5;
    const listed = job.results.filter((row) => row.id !== job.currentId || row.status !== 'pending');
    for (const row of listed) {
      const text = [jobIssueLabel(row), row.status, row.reason].filter(Boolean).join(' · ');
      const target = collapse ? rows : card;
      target.append(textNode('p', text));
    }
    if (rows.childElementCount > 1) card.append(rows);
  }
  function jobLabels(status, finished) {
    if (finished) return ['Clear history'];
    if (status === 'cancelling') return [];
    return [status === 'paused' ? 'Resume' : 'Pause', 'Cancel'];
  }
  function jobControls(job, finished, request) {
    const controls = document.createElement('div');
    controls.className = 'server-action-controls';
    const feedback = document.createElement('small');
    feedback.setAttribute('role', 'status');
    for (const label of jobLabels(job.status, finished)) {
      const button = textNode('button', label);
      button.type = 'button';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const action = finished ? 'clear' : label.toLowerCase();
          await request('background-job', { id: job.id, action });
          fetchActions(actionsDialog(), request);
        } catch (error) {
          feedback.textContent = error.message;
        } finally {
          button.disabled = false;
        }
      };
      controls.append(button);
    }
    controls.append(feedback);
    return controls;
  }
  function actionCard(item, request, drafts) {
    const card = document.createElement('article');
    card.className = 'server-action-card';
    const heading = document.createElement('div');
    heading.dataset.serverActionHeading = '';
    card.append(heading);
    const issue = item.issues?.[0];
    appendActionClock(heading, item);
    if (item.blockId && issue) {
      heading.prepend(flowSummary(item, issue));
      heading.append(actionLinks(item, []));
      appendFlowWait(card, item);
    } else {
      heading.prepend(textNode('h3', actionTitle(item)));
      appendActionDetails(card, item);
    }
    card.append(actionControls(item, request, drafts));
    return card;
  }
  function appendFlowWait(card, item) {
    if (item.status !== 'waiting') return;
    const wait = textNode('p', item.details || 'Waiting');
    wait.className = 'muted';
    card.append(wait);
  }
  function appendActionClock(heading, { startedAt, endedAt, active }) {
    const start = actionTimestamp(startedAt);
    const end = endedAt == null && active ? Infinity : actionTimestamp(endedAt);
    if (Number.isNaN(start + end)) return;
    const clock = document.createElement('time');
    clock.dataset.actionElapsed = '';
    clock.dataset.actionStartedAt = start;
    clock.dataset.actionEndedAt = end;
    clock.title = 'Elapsed time';
    setElapsedTime(clock, Date.now());
    heading.append(clock);
  }
  function actionTimestamp(value) {
    return new Date(value ?? NaN).getTime();
  }
  function updateActionClocks(dialog) {
    if (!dialog.open) return;
    const now = Date.now();
    for (const clock of dialog.querySelectorAll('[data-action-elapsed]')) setElapsedTime(clock, now);
  }
  function setElapsedTime(clock, now) {
    const { actionStartedAt, actionEndedAt } = clock.dataset;
    const savedEnd = Number(actionEndedAt);
    const end = Number.isFinite(savedEnd) ? savedEnd : now;
    const seconds = Math.floor(Math.max(0, end - Number(actionStartedAt)) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutesAndSeconds = [Math.floor(seconds / 60) % 60, seconds % 60]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');
    const text = hours ? `${hours}:${minutesAndSeconds}` : minutesAndSeconds;
    if (clock.textContent === text) return;
    clock.dateTime = `PT${seconds}S`;
    clock.textContent = text;
  }
  function actionActivity(issue, waitDetail) {
    return window.issueActivityNode?.(issue.id, waitDetail) ?? '';
  }
  function flowSummary(item, issue) {
    const summary = document.createElement('p');
    const number = issue.issueNumber ? `#${issue.issueNumber}` : issue.id;
    summary.append(
      issueLink(issue, `${number}: ${issue.title}: ${item.title}`),
      actionActivity(issue, item.status === 'waiting' ? item.details : undefined)
    );
    return summary;
  }
  function appendActionDetails(card, item) {
    const state = textNode('p', actionStatus(item));
    state.className = 'muted';
    card.append(state);
    for (const detail of actionDescription(item)) card.append(textNode('p', detail));
    card.append(actionLinks(item));
  }
  function actionTitle(item) {
    return item.title || item.kind || 'Action';
  }
  function actionStatus(item) {
    return `${item.status || 'running'} · ${item.kind || 'action'}`;
  }
  function actionDescription(item) {
    const target = item.target && `Target: ${item.target}`;
    return [target, item.trigger, item.purpose, item.details || item.summary].filter(Boolean);
  }
  function textNode(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  }
  function issueLink(issue, label) {
    const link = textNode('a', label);
    link.href = `/?issue=${encodeURIComponent(issue.id)}`;
    return link;
  }
  function actionLinks(item, issues = item.issues || []) {
    const links = document.createElement('p');
    links.dataset.serverActionLinks = '';
    for (const issue of issues) {
      const link = issueLink(issue, `Issue: ${issue.title}${issue.issueNumber ? ` (#${issue.issueNumber})` : ''}`);
      links.append(link, actionActivity(issue), document.createTextNode(' '));
    }
    if (item.outputHref) links.append(actionOutputLink(item.outputHref));
    return links;
  }
  function actionOutputLink(href) {
    const output = document.createElement('a');
    output.href = href;
    output.textContent = 'Action output';
    output.dataset.actionOutput = '';
    return output;
  }
  function actionControls(item, request, drafts) {
    const controls = document.createElement('div');
    controls.className = 'server-action-controls';
    const definitions = [
      ['stop', 'Stop', item.canStop, 'This action has no interruptible response.'],
      ['restart', 'Restart', item.canRestart, item.restartReason],
      ['skip', 'Skip', item.canSkip, item.skipReason],
      ['cancel', 'Cancel', item.canCancel, item.cancelReason],
      ['pause', 'Pause issue', item.canPause, 'No future issue work can be paused.'],
    ];
    for (const [operation, label, enabled, reason] of definitions)
      controls.append(actionButton(item, operation, label, enabled, reason, request));
    const steer = document.createElement('textarea');
    steer.dataset.steerText = item.id;
    steer.setAttribute('aria-label', `Steer ${item.title || 'action'}`);
    steer.placeholder = 'Message for the current action';
    steer.value = drafts.get(item.id) || '';
    steer.disabled = !item.canSteer;
    controls.append(steer, actionButton(item, 'steer', 'Steer', item.canSteer, '', request, steer));
    const feedback = document.createElement('small');
    feedback.setAttribute('role', 'status');
    feedback.dataset.actionFeedback = item.id;
    controls.append(feedback);
    return controls;
  }
  function actionButton(item, operation, label, enabled, reason, request, field = null) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'icon-button';
    button.dataset.serverActionButton = '';
    button.setAttribute('aria-label', label);
    button.innerHTML = `<svg data-server-action-icon aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${actionIcons[operation]}</svg>`;
    button.disabled = !enabled;
    button.title = enabled ? label : reason || `${label} is unavailable while this action is running.`;
    button.onclick = () => void operate(item, operation, field?.value || '', request, button);
    return button;
  }
  async function operate(item, operation, text, request, button) {
    const dialog = actionsDialog();
    const feedback = actionFeedback(dialog, item.id);
    button.disabled = true;
    setActionFeedback(feedback, operation === 'steer' ? 'Sending…' : `${operation} requested…`);
    try {
      await request('server-action', { runId: item.id, issueId: firstIssueId(item), operation, text });
      setActionFeedback(feedback, operation === 'steer' ? 'Message sent.' : `${operation} request saved.`);
    } catch (error) {
      setActionFeedback(feedback, error.message);
    } finally {
      button.disabled = false;
    }
  }
  function firstIssueId(item) {
    return item.issues?.[0]?.id || null;
  }
  function actionFeedback(dialog, id) {
    return [...dialog.querySelectorAll('[data-action-feedback]')].find(
      (element) => element.dataset.actionFeedback === id
    );
  }
  function setActionFeedback(feedback, message) {
    if (feedback) feedback.textContent = message;
  }
  function pausedMessage(value) {
    return value.actions ? 'Finishing current actions. New work is paused.' : 'No actions running. New work is paused.';
  }
  function bannerHasMessage(restart) {
    return restart?.stage || restart?.phase === 'blocked';
  }
  function message(value) {
    if (bannerHasMessage(value.autoRestart)) return '';
    if (value.error) return value.error;
    return phaseMessage(value);
  }
  function phaseMessage(value) {
    if (value.phase === 'idle') return '';
    return value.restartPhase ? drainMessage(value) : pausedMessage(value);
  }
  function drainMessage(value) {
    if (value.chats) return 'Save or end the open temporary chats before restart.';
    if (value.approvals) return 'Answer the pending permissions so current work can finish.';
    return waitMessage(value);
  }
  function waitMessage(value) {
    return value.restartPhase === 'restarting'
      ? 'Restarting the installed UI…'
      : 'Restart is waiting for current actions to finish.';
  }
  async function change(path, request, showFailure = showProblem, data = {}) {
    if (busy) return;
    busy = true;
    let problem = null;
    show(state, request);
    try {
      state = await request(path, data);
    } catch (error) {
      problem = error.message;
    } finally {
      busy = false;
      requestedPlayback = null;
      show(state, request);
      if (problem) showFailure(problem);
    }
  }
  function showProblem(problem) {
    panel().querySelector('[data-server-message]').textContent = problem;
  }
  function counts(value) {
    const chat = value.chats === 1 ? 'chat' : 'chats';
    return `${openActionsLabel(value.actions)} · ${value.chats} open ${chat}`;
  }
  function openActionsLabel(count) {
    return `${count} open ${count === 1 ? 'action' : 'actions'}`;
  }
  function formatHeapSize(bytes) {
    const mib = bytes / 1024 ** 2;
    return mib < 1024 ? `${Math.round(mib)} MiB` : `${Number((mib / 1024).toFixed(1))} GiB`;
  }
  function watchHeap() {
    const reading = document.querySelector('.server-heap');
    if (!reading) return;
    function poll() {
      if (reading.getClientRects().length) void refresh();
      else document.getElementById('factory-dev-mode')?.addEventListener('change', poll, { once: true });
    }
    async function refresh() {
      try {
        const response = await fetch('/api/server-heap', { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw Error('Heap unavailable');
        const { usedBytes, limitBytes } = await response.json();
        if (![usedBytes, limitBytes].every((bytes) => Number.isSafeInteger(bytes) && bytes > 0))
          throw Error('Heap unavailable');
        reading.textContent = `Heap ${formatHeapSize(usedBytes)} / ${formatHeapSize(limitBytes)}`;
      } catch {
        reading.textContent = 'Heap unavailable';
      }
      setTimeout(poll, 2000);
    }
    poll();
  }
  async function checkHealth() {
    const response = await fetch('/api/health', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    return response?.status === 204 ? response : null;
  }
  function watchConnection(onWaiting, onRecovered) {
    watchHeap();
    let instance = document.documentElement.dataset.factoryInstance;
    function changedInstance(observed) {
      if (!observed) return false;
      instance ||= observed;
      return instance !== observed;
    }
    function setWaiting(waiting) {
      if (waitingForServer === waiting) return;
      waitingForServer = waiting;
      if (waiting) onWaiting();
      else onRecovered();
    }
    async function probe() {
      const response = await checkHealth();
      if (response && changedInstance(response.headers.get('x-factory-instance'))) {
        location.reload();
        return;
      }
      setWaiting(!response);
      setTimeout(probe, 2000);
    }
    void probe();
  }
  return { show, checkHealth, watchConnection, isWaitingForServer: () => waitingForServer };
})();
