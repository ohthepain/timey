(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const escape = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  const busy = (session) => ['running', 'starting', 'stopping'].includes(session?.status);
  const retroReviewDraft = `Let's review issues in the "Retro items" folder. Focus on non-Investigation issues. Use one focus per review.

Group issues by shared work. Prioritize groups with the most overlap and shortlist up to five issues, choosing the newest idle Retro-folder issue awaiting approval from each group.

Show me the shortlist, proposed scope changes, closures, duplicate issues, and Factory approvals. Let me revise the proposals if needed and wait for my explicit authorization of the agreed plan before changing any issues or approving them.

After I authorize the plan, use Factory approval for the agreed shortlisted issues before editing their requests. Fold the agreed overlapping work into the shortlisted issues. For a partial overlap, edit the overlapping issue to retain its remaining scope and leave it open.

For a fully absorbed issue, preserve its wording. Call issue_archive with absorptions for the explicitly authorized sources, each with issueId, targetId, absorbed true, revision and reportBasis. Confirm each Archive and refresh its issues_list snapshot at location archive before using the issue_dispose close action with absorbed set to true and the Duplicate reason. Link the absorbing issue in the closure details. For an Investigation, use Factory's direct Archive action and explain that difference in the proposal. Archive fully absorbed issues before resolving as duplicate.

Leave starting work to a separate action.`;
  const reportingDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const compactReportingDate = new Intl.DateTimeFormat(undefined, {
    month: 'numeric',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const reportingNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const reportingPlots = new WeakMap();
  const reportingResize = new ResizeObserver((entries) => {
    for (const { target } of entries) paintReportingPlot(target);
  });

  function drawReportingLine(context, values, x, y, color) {
    context.strokeStyle = context.fillStyle = color;
    context.lineWidth = 2;
    context.beginPath();
    values.forEach((value, index) => {
      if (value === null) return;
      if (index === 0 || values[index - 1] === null) context.moveTo(x(index), y(value));
      else context.lineTo(x(index), y(value));
    });
    context.stroke();
    values.forEach((value, index) => {
      if (value === null) return;
      context.beginPath();
      context.arc(x(index), y(value), 3, 0, Math.PI * 2);
      context.fill();
    });
  }

  function reportingStep(values, dateLabels) {
    const maximum = Math.max(0, ...values);
    if (!dateLabels || !maximum) return Math.max(1, Math.ceil(maximum / 2));
    const unit = Math.max(0.01, 10 ** Math.floor(Math.log10(maximum / 2)));
    return Math.max(1, Math.ceil(maximum / (2 * unit))) * unit;
  }

  function reportingPlotAxes(context, { width, height, days, values, dateLabels, style }) {
    const last = days.length - 1;
    const left = Number.parseFloat(style.getPropertyValue('--home-report-axis-left'));
    const right = width - Number.parseFloat(style.getPropertyValue('--home-report-axis-right'));
    const top = 10;
    const bottom = height - (dateLabels ? 47 : 12);
    const x = (index) => left + ((right - left) * index) / last;
    const step = reportingStep(values, dateLabels);
    const y = (value) => bottom - ((bottom - top) * value) / (step * 2);

    const partial = (x(last - 1) + x(last)) / 2;
    context.fillStyle = '#282d30';
    context.fillRect(partial, top, width - partial, bottom - top);
    context.fillStyle = '#a5aaa7';
    context.strokeStyle = '#404544';
    context.font = '12px system-ui';
    context.textAlign = 'right';
    for (const value of [0, step, step * 2]) {
      context.fillText(reportingNumber.format(value), left - 8, y(value) + 4);
      context.strokeRect(left, y(value), right - left, 0);
    }
    if (dateLabels) drawReportingDates(context, days, x, bottom, width);
    return { x, y, midpoint: (top + bottom) / 2 };
  }

  function drawReportingDates(context, days, x, bottom, width) {
    const last = days.length - 1;
    const format = width < 430 ? compactReportingDate : reportingDate;
    context.textAlign = 'center';
    days.forEach(({ date }, index) => {
      if (width < 310 && index % 2 !== 0) return;
      context.fillText(format.format(new Date(date)), x(index), bottom + 20);
    });
    context.fillText('Partial', x(last), bottom + 37);
  }

  function paintReportingPlot(canvas) {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const { days, values, dateLabels } = reportingPlots.get(canvas);
    const ratio = window.devicePixelRatio;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext('2d');
    context.scale(ratio, ratio);
    const style = getComputedStyle(canvas);
    const axes = reportingPlotAxes(context, { width, height, days, values, dateLabels, style });
    drawReportingLine(context, values, axes.x, axes.y, style.color);
    canvas.nextElementSibling.innerHTML = reportingValueLabels(days, values, axes);
  }

  function reportingValueLabels(days, values, { x, y, midpoint }) {
    return values
      .map((value, index) => {
        if (value === null) return '';
        const dot = y(value);
        const above = dot > midpoint;
        const offset = above ? -6 : 6;
        return `<span data-home-chart-value="${escape(days[index].date)}"
          data-placement="${above ? 'above' : 'below'}" style="left:${x(index)}px;top:${dot + offset}px">
          ${reportingNumber.format(value)}</span>`;
      })
      .join('');
  }

  function updateReportingPlot(id, days, key, dateLabels) {
    const canvas = $(id);
    const firstRender = !reportingPlots.has(canvas);
    reportingPlots.set(canvas, { days, values: days.map((day) => day[key]), dateLabels });
    if (firstRender) reportingResize.observe(canvas);
    paintReportingPlot(canvas);
  }

  function renderClosureActivity({ closureTotals, reporting: { timeZone, days } }, reportingDays) {
    for (const reason of ['fixed', 'duplicate', 'wont-do'])
      $('home-closure-' + reason).textContent = reportingNumber.format(closureTotals[reason]);
    $('home-reporting-zone').textContent = `Reporting days start at 6 a.m. (${timeZone}).`;
    updateReportingPlot('home-fixed-chart', days, 'fixed', false);
    updateReportingPlot('home-average-chart', days, 'averageMinutes', true);
    reportingDays.update(days);
    const rows = days.map(({ date, fixed, averageMinutes }, index) => {
      const partial = index === days.length - 1 ? ' (partial)' : '';
      const minutes =
        averageMinutes === null
          ? '<td class="home-daily-cell" title="No Fixed closures">—</td>'
          : `<td class="home-daily-cell">${reportingNumber.format(averageMinutes)}</td>`;
      return `<tr data-reporting-day="${escape(date)}">
        <th class="home-daily-cell home-report-day" scope="row">${reportingDate.format(new Date(date))}${partial}</th>
        <td class="home-daily-cell">${reportingNumber.format(fixed)}</td>
        ${minutes}
      </tr>`;
    });
    window.timeyView.render($('home-daily-rows'), rows.join(''));
  }

  function reportingDayButton({ date }, selected) {
    const day = escape(date);
    const label = escape(reportingDate.format(new Date(date)));
    return `<button type="button" data-view-key="${day}" data-home-reporting-day="${day}"
      aria-label="${label} issue details" aria-controls="home-reporting-day-detail"
      aria-expanded="${date === selected}"></button>`;
  }

  function reportingIssueNumber({ id, number, exists }) {
    if (number === null || number === undefined) return '';
    const label = '#' + escape(number);
    return exists ? `<a href="/?issue=${encodeURIComponent(id)}">${label}</a> ` : `<span>${label}</span> `;
  }

  function reportingDayDetail({ date, fixed, averageMinutes, issues = [] }) {
    const label = reportingDate.format(new Date(date));
    const counts = fixed === 1 ? '1 Fixed closure' : `${reportingNumber.format(fixed)} Fixed closures`;
    const summary =
      averageMinutes === null
        ? 'No Fixed closures'
        : `${counts} · ${reportingNumber.format(averageMinutes)} min average`;
    const issueRows = issues.map(
      (issue) => `<li>${reportingIssueNumber(issue)}<span>${escape(issue.title)}</span></li>`
    );
    const list = issueRows.length ? `<ul>${issueRows.join('')}</ul>` : '';
    return `<h4 id="home-reporting-selected-date">${escape(label)}</h4><p>${summary}</p>${list}`;
  }

  function positionReportingDetail(plots, detail, trigger) {
    const frame = plots.getBoundingClientRect();
    const button = trigger.getBoundingClientRect();
    const panel = detail.getBoundingClientRect();
    const anchor = button.left + button.width / 2 - frame.left;
    detail.style.left = `${Math.max(0, Math.min(anchor - panel.width / 2, frame.width - panel.width))}px`;
    const below = window.innerHeight - frame.bottom;
    detail.dataset.side = panel.height > below && frame.top > below ? 'above' : 'below';
  }

  function bindReportingDays() {
    const plots = $('home-reporting-plots');
    const triggers = $('home-reporting-days');
    const detail = $('home-reporting-day-detail');
    let days = new Map();
    let active;

    function close() {
      active?.setAttribute('aria-expanded', 'false');
      detail.hidden = true;
      active = undefined;
    }

    function open(button) {
      const day = days.get(button.dataset.homeReportingDay);
      if (!day) return;
      active?.setAttribute('aria-expanded', 'false');
      active = button;
      button.setAttribute('aria-expanded', 'true');
      detail.hidden = false;
      window.timeyView.render(detail, reportingDayDetail(day));
      positionReportingDetail(plots, detail, button);
    }

    function openFromTarget({ target }) {
      const button = target.closest('[data-home-reporting-day]');
      if (button && button !== active) open(button);
    }

    triggers.addEventListener('pointerover', openFromTarget);
    triggers.addEventListener('focusin', openFromTarget);
    triggers.addEventListener('click', (event) => {
      openFromTarget(event);
      (detail.querySelector('a') ?? detail).focus();
    });
    plots.addEventListener('pointerleave', () => {
      if (!plots.contains(document.activeElement)) close();
    });
    plots.addEventListener('focusout', ({ relatedTarget }) => {
      if (!plots.contains(relatedTarget) && !plots.matches(':hover')) close();
    });
    document.addEventListener('pointerdown', ({ target }) => {
      if (!plots.contains(target)) close();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !active) return;
      if (detail.contains(document.activeElement)) active.focus({ preventScroll: true });
      close();
    });

    return {
      close,
      update(reporting) {
        const selected = active?.dataset.homeReportingDay;
        days = new Map(reporting.map((day) => [day.date, day]));
        window.timeyView.render(triggers, reporting.map((day) => reportingDayButton(day, selected)).join(''));
        const retained = triggers.querySelector('[aria-expanded="true"]');
        if (retained) open(retained);
        else close();
      },
    };
  }

  function homeMessage(message, key, renderMessage) {
    const text = message.text || message.content;
    return renderMessage({
      id: key,
      at: message.at,
      user: message.role === 'user',
      content: escape(text),
      aiSource: text,
    });
  }
  function renderMessages(log, messages, sessionId, working) {
    const renderMessage = window.createChatMessageRenderer();
    const markup =
      (messages || [])
        .map((message, index) => homeMessage(message, `home-${log.id}-${sessionId}-${index}`, renderMessage))
        .join('') + window.timeyChatProgress.live(undefined, working);
    window.timeyView.render(log, markup, 'home-messages:' + log.id + ':' + sessionId);
  }

  function markAutomateContent(content, sessionId) {
    const field = $('home-automate-content');
    const block = field.closest('[data-ai-text]') || field.parentElement;
    block.dataset.aiText = '';
    block.dataset.aiKey = 'automate-content-' + sessionId;
    block.dataset.aiSource = content;
    window.FactoryTextControls.refresh();
  }
  function updatePanelVisibility(visible, projectTab, discuss, reports, boss, publish) {
    const chats = new Map([
      ['discuss', discuss],
      ['reports', reports],
      ['boss', boss],
      ['publish', publish],
    ]);
    for (const [tab, chat] of chats) chat.setVisible(visible && projectTab === tab);
    boss.setAdminVisible(visible && projectTab === 'admin');
  }
  function projectDestinations() {
    const tabs = [...document.querySelectorAll('[role="tab"][data-project-tab]')];
    const labels = new Map(
      tabs.map((button) => [button.dataset.projectTab, button.getAttribute('aria-label') || button.textContent.trim()])
    );
    const pages = new Map(
      [...document.querySelectorAll('[data-project-page]')].map((page) => [
        page.dataset.projectPage,
        page.getAttribute('aria-label'),
      ])
    );
    pages.forEach((label, route) => labels.set(route, label));
    labels.set('boss', 'The Boss');

    return { tabs, labels, headerTab: (route) => (pages.has(route) ? 'home' : route) };
  }
  function bindProjectLinks(tabs, navigateHome) {
    for (const button of document.querySelectorAll('[data-close-page]')) {
      button.addEventListener('click', () => {
        if (history.state?.fromWorkspace) history.back();
        else navigateHome('home');
      });
    }
    for (const tab of [...tabs, ...document.querySelectorAll('[data-open-page]')]) {
      tab.addEventListener('click', (event) => {
        if (!window.timeyView.isPlainClick(event)) return;
        event.preventDefault();
        navigateHome(tab.dataset.projectTab ?? tab.dataset.openPage);
      });
      tab.addEventListener('keydown', (event) => {
        if (event.key !== ' ') return;
        event.preventDefault();
        tab.click();
      });
    }
  }

  window.createProjectHomeUI = ({
    request,
    post,
    navigateHome,
    navigateIssue,
    navigateInvestigation,
    changed,
    nightIndex,
    composerDock,
  }) => {
    const reportingDays = bindReportingDays();
    const discuss = window.createProjectDiscussUI({
      request,
      post,
      titleChanged: syncDiscussionTitle,
      dock: composerDock,
      workspaceChat: { kind: 'project' },
    });
    window.bindAppChatConnection({ request, post, discuss });
    window.bindFloatingChat({ request, post, discuss });
    const boss = window.createBossChatUI({ request, post });
    const night = window.createProjectNightUI({ request, post, changed, index: nightIndex, composerDock });
    const publish = window.createProjectPublishUI({ request, post });
    const reports = window.createProjectReportsUI({ request, post });
    const review = window.createClosureReviewUI({ request, post, navigateIssue, escape });
    window.createProjectAdminUI({ request, post });
    const { tabs, labels, headerTab } = projectDestinations();
    let projectTab;
    let investigationId;
    let investigationTitle;
    const isInvestigating = () => projectTab === 'investigate';
    const state = {
      visible: false,
      nextIdleRefresh: 0,
      data: null,
      loading: false,
      pending: false,
      investigation: null,
      automate: null,
      draftBasis: null,
      submissions: new Map(),
    };

    const automateContext = window.createChatContextControls({
      form: $('home-automate-reply'),
      draft: $('home-automate-message'),
      prefix: 'automate-discuss',
      selected: () => state.automate?.id,
      load: (automate, details) => request('/api/chat-context?' + new URLSearchParams({ automate, details })),
    });

    const issuesVisible = () => state.visible && projectTab === 'issues';
    function syncIssuesFrame() {
      const frame = document.querySelector('#project-issues iframe');
      if (!frame) return;
      const visible = issuesVisible();
      frame.toggleAttribute('data-project-issues-visible', visible);
      if (visible && !frame.hasAttribute('src')) frame.src = frame.dataset.src;
    }

    function loadVisiblePanel() {
      syncIssuesFrame();
      if (state.visible && projectTab === 'review') return void review.refresh();
    }

    function updateTabSelection() {
      const selected = headerTab(projectTab);
      for (const button of tabs)
        button.setAttribute(
          'aria-selected',
          String((state.visible || isInvestigating()) && button.dataset.projectTab === selected)
        );
    }

    function showHome(value) {
      $('project-home').hidden = !value;
      if (!value) reportingDays.close();
    }

    function selectProjectTab(tab) {
      if (!labels.has(tab)) tab = 'home';
      if (tab === projectTab) return;
      projectTab = tab;
      reportingDays.close();
      $('project-home').dataset.projectTab = tab;
      document.querySelector('.workspace').dataset.projectHomeTab = tab;
      document.querySelector('.flow-footer')?.classList.toggle('discuss-hidden', ['discuss', 'reports'].includes(tab));
      $('project-home-content').hidden = tab !== 'home';
      $('project-issues').hidden = tab !== 'issues';
      $('project-review').hidden = tab !== 'review';
      $('project-admin').hidden = tab !== 'admin';
      $('project-metrics').hidden = tab !== 'metrics';
      $('project-tests').hidden = tab !== 'tests';
      $('project-automate').hidden = tab !== 'automate';
      night.setVisible(state.visible && tab === 'night');
      updatePanelVisibility(state.visible, projectTab, discuss, reports, boss, publish);
      updateTabSelection();
      loadVisiblePanel();
    }
    bindProjectLinks(tabs, navigateHome);
    selectProjectTab(new URL(location.href).searchParams.get('projectTab'));

    function syncIssueDetailWidth() {
      const frame = document.querySelector('#project-issues iframe');
      const workspace = document.querySelector('.workspace');
      if (!frame?.contentDocument || !workspace) return;
      const configuredWidth = getComputedStyle(workspace).getPropertyValue('--inspector-width').trim();
      const responsiveWidth = window.innerWidth <= 1180 ? '335px' : window.innerWidth >= 1650 ? '435px' : '390px';
      frame.contentDocument.documentElement.style.setProperty(
        '--project-issue-detail-width',
        localStorage.getItem('factory.project-issues.detail-width') || configuredWidth || responsiveWidth
      );
    }
    function bindIssueDetailWidth() {
      const issuesFrame = document.querySelector('#project-issues iframe');
      issuesFrame?.addEventListener('load', syncIssueDetailWidth);
      syncIssueDetailWidth();
      window.addEventListener('resize', syncIssueDetailWidth);
      const workspace = document.querySelector('.workspace');
      if (workspace && window.MutationObserver) {
        new MutationObserver(syncIssueDetailWidth).observe(workspace, {
          attributes: true,
          attributeFilter: ['style'],
        });
      }
    }
    bindIssueDetailWidth();

    function investigationSessions() {
      return state.data?.investigations || [];
    }
    function automateSessions() {
      return state.data?.automateMe?.sessions || [];
    }

    function refreshWorkspace() {
      if (projectTab === 'review') return review.refresh();
      return refresh();
    }

    async function refresh() {
      if (state.loading) return;
      state.loading = true;
      try {
        state.data = await request('/api/project-home');
        state.nextIdleRefresh = Date.now() + 20000;
        showHomeError(state.data.storeStatus?.warning || '');
        renderHome();
        renderInvestigationPicker();
        updateSelected('automate', automateSessions());
      } catch (error) {
        showHomeError(error.message);
      } finally {
        state.loading = false;
      }
    }

    function updateSelected(kind, sessions) {
      if (!state[kind]) return;
      const session = sessions.find(({ id }) => id === state[kind].id);
      if (session) state[kind] = session;
      renderSelected(kind);
    }

    function runTitle(session, kind) {
      if (kind === 'investigation') return session.focus;
      return session.draft?.name || 'Working-style skill';
    }
    function runStamp(session) {
      return session.startingPoint?.name || session.updatedAt || session.createdAt;
    }
    function renderRuns(id, sessions, kind) {
      const markup = sessions
        .map(
          (session) =>
            `<button class="home-run" type="button" data-home-session="${kind}" data-session-id="${escape(session.id)}"><span><strong>${escape(runTitle(session, kind))}</strong><small>${escape(runStamp(session))}</small></span><span data-run-status>${escape(session.status)}</span></button>`
        )
        .join('');
      const content = markup || '<p class="muted">No saved sessions yet.</p>';
      window.timeyView.render($(id), content, 'home-runs:' + id);
    }
    function syncDiscussionTitle(title) {
      if (state.visible && projectTab === 'discuss') document.title = title || $('home-title').textContent;
    }
    function showHomeError(message) {
      $('home-error').textContent = message;
      $('project-investigate-error').textContent = message;
    }
    function renderInvestigationPicker() {
      const picker = $('project-investigation-picker');
      const entries = new Map();
      if (investigationId) entries.set(investigationId, investigationTitle);
      for (const { id, focus } of investigationSessions()) entries.set(id, focus);
      const options = Array.from(entries, ([id, title]) => `<option value="${escape(id)}">${escape(title)}</option>`);
      window.timeyView.render(picker, '<option value="">Choose an investigation</option>' + options.join(''));
      picker.value = investigationId ?? '';
    }
    $('project-investigation-picker').addEventListener('change', ({ target }) => navigateInvestigation(target.value));

    function renderHome() {
      const { project, stats } = state.data;
      $('home-title').textContent = project.name;
      syncDiscussionTitle(discuss.noteTitle());
      $('home-freshness').textContent = state.data.storeStatus?.checkedAt
        ? 'Shared data last checked ' +
          new Date(state.data.storeStatus.checkedAt).toLocaleString() +
          '. Refresh to check again.'
        : 'Remote data refreshes on demand.';
      $('home-created').textContent = stats.created;
      $('home-closed').textContent = stats.closed;
      $('home-window').textContent = 'Through ' + new Date(stats.windowEnd).toLocaleString();
      $('home-stats-note').textContent = stats.incompleteHistory
        ? 'Includes archived issues. Older closure history is incomplete; shown counts include known closures.'
        : 'Includes archived issues. Each issue closed during the period counts once, including reopened issues.';
      renderClosureActivity(stats, reportingDays);
      renderRuns('home-investigations', investigationSessions(), 'investigation');
      renderRuns('home-automate-sessions', automateSessions(), 'automate');
    }

    function options(id, entries, value) {
      $(id).innerHTML = entries
        .map(({ value: key, label }) => `<option value="${escape(key)}">${escape(label)}</option>`)
        .join('');
      if (!entries.some((entry) => entry.value === value)) {
        $(id).insertAdjacentHTML(
          'afterbegin',
          '<option value="" disabled selected>Choose an available option</option>'
        );
      }
      $(id).value = value || '';
    }

    async function openInvestigation(session) {
      await refresh();
      if (!state.data) throw new Error('Project settings could not be loaded. Refresh and try again.');
      const current = {
        requestId: crypto.randomUUID(),
        status: 'draft',
        messages: [],
        focus: 'Whole codebase',
        branch: state.data.defaultBranch,
        folder: state.data.defaultFolder,
        instructions: '',
        ...session,
      };
      state.investigation = current;
      configureInvestigation(current);
      $('home-investigation-error').textContent = '';
      $('home-investigation-dialog').showModal();
    }
    function configureInvestigation(current) {
      options(
        'home-investigation-branch',
        state.data.branches.map(({ ref, name }) => ({ value: ref, label: name })),
        current.branch
      );
      options(
        'home-investigation-folder',
        state.data.folders.map(({ name }) => ({ value: name, label: name })),
        current.folder
      );
      options(
        'home-investigation-focus',
        state.data.focuses.map((value) => ({ value, label: value })),
        current.focus
      );
      $('home-investigation-prompt').value = current.prompt ?? state.data.prompts[current.focus];
      $('home-investigation-instructions').value = current.instructions;
      $('home-investigation-reusable').checked = false;
    }

    function operationStatus(kind, session) {
      $(`home-${kind}-status`).textContent = session.status === 'draft' ? '' : session.phase || session.status;
      if (session.error) $(`home-${kind}-error`).textContent = session.error;
    }
    function setRunButtons(kind, session) {
      const dialog = $('home-' + kind + '-dialog');
      dialog.querySelector(`[data-home-command="${kind}-stop"]`).hidden = !busy(session);
      dialog.querySelector(`[data-home-command="${kind}-retry"]`).hidden = ![
        'failed',
        'stopped',
        'interrupted',
      ].includes(session.status);
      operationStatus(kind, session);
    }
    async function openAutomate(session) {
      await refresh();
      state.automate = automateSessions().find((entry) => entry.id === session?.id) ||
        session || {
          requestId: crypto.randomUUID(),
          status: 'draft',
          durationValue: 4,
          durationUnit: 'weeks',
          destination: 'project',
          messages: [],
        };
      const current = state.automate;
      $('home-automate-duration').value = current.durationValue;
      $('home-automate-unit').value = current.durationUnit;
      $('home-automate-destination').value = current.destination;
      $('home-automate-activate').checked = false;
      $('home-automate-error').textContent = '';
      renderAutomate(true);
      $('home-automate-dialog').showModal();
      const log = $('home-automate-messages');
      log.scrollTop = log.scrollHeight;
    }

    const renderReply = window.createChatReply($('home-automate-message'), (id, message, suggestionId) =>
      send('automate', 'automate-message', { id, message, suggestionId })
    );
    function automateReplyControls(session) {
      const hasSession = Boolean(session.id);
      $('home-automate-start').hidden = hasSession;
      $('home-automate-reply').hidden = !hasSession || session.status === 'applied';
      automateContext.submit.disabled = [busy(session), state.pending].some(Boolean);
      automateContext.button.disabled = automateContext.submit.disabled;
      const enabled = ![$('home-automate-reply').hidden, automateContext.submit.disabled].some(Boolean);
      renderReply(session.id, enabled ? session.messages.at(-1) : null);
      for (const id of ['home-automate-duration', 'home-automate-unit']) $(id).disabled = hasSession;
    }
    function coverageText(history) {
      if (!history) return '';
      const suffix = history.truncated ? ' Some history was truncated.' : '';
      return `${history.messageCount} messages from ${history.threadCount} conversations. ${history.gaps.join(' ')}${suffix}`;
    }
    function automateReviewControls(session) {
      const disabled = [busy(session), state.pending, session.status === 'applied'].some(Boolean);
      $('home-automate-preview').disabled = disabled;
      $('home-automate-apply').disabled = disabled || !state.draftBasis;
      for (const id of ['home-automate-content', 'home-automate-name']) $(id).disabled = disabled;
    }
    function interactingWithMessages(log) {
      const view = window.timeyView;
      return view.dragging(log) || Boolean(view.captureSelection(log));
    }
    function followAutomateMessages(log, sessionId) {
      log.scrollTop = log.scrollHeight;
      const top = log.scrollTop;
      // The dialog can reflow after the transcript is patched.
      requestAnimationFrame(() => {
        if (log.dataset.sessionId !== sessionId || log.scrollTop !== top) return;
        if (interactingWithMessages(log)) return;
        log.scrollTop = log.scrollHeight;
      });
    }
    function renderAutomate(fillDraft = false) {
      const session = state.automate;
      const log = $('home-automate-messages');
      const sessionId = String(session.id);
      const follow = log.dataset.sessionId !== sessionId || window.timeyView.follows(log, interactingWithMessages(log));
      setRunButtons('automate', session);
      renderMessages(log, session.messages, session.id, busy(session) || state.responding);
      automateReplyControls(session);
      automateContext.update(session.id, session.updatedAt);
      renderAutomatePrompts(session);
      $('home-automate-coverage').textContent = coverageText(session.history);
      $('home-automate-review').hidden = !session.draft;
      fillAutomateDraft(session, fillDraft);
      automateReviewControls(session);
      log.dataset.sessionId = sessionId;
      if (follow) followAutomateMessages(log, sessionId);
    }
    function automatePrompts(session) {
      if (['running', 'starting', 'stopping', 'applied'].includes(session.status)) return [];
      const { recommendations = [] } = session.messages.at(-1) || {};
      return recommendations;
    }
    function renderAutomatePrompts(session) {
      const prompts = automatePrompts(session);
      window.timeyView.render(
        $('home-automate-recommendations'),
        prompts
          .map(
            ({ label, id }) =>
              `<button class="small-button" type="button" data-prompt-id="${escape(id)}">${escape(label)}</button>`
          )
          .join('')
      );
    }
    function chooseAutomatePrompt(event) {
      const id = event.target.closest('[data-prompt-id]')?.dataset.promptId;
      const option = automatePrompts(state.automate).find((entry) => entry.id === id);
      if (!option) return;
      $('home-automate-message').value = option.prompt;
      $('home-automate-reply').requestSubmit();
    }
    $('home-automate-recommendations').addEventListener('click', chooseAutomatePrompt);

    function fillAutomateDraft(session, force) {
      if (!session.draft) return;
      const fingerprint = JSON.stringify([session.id, session.draft.content, session.draft.basis]);
      if (!force && $('home-automate-review').dataset.draft === fingerprint) return;
      $('home-automate-review').dataset.draft = fingerprint;
      writeAutomateDraft(session.draft);
    }
    function writeAutomateDraft(draft) {
      $('home-automate-name').value = draft.name;
      $('home-automate-content').value = draft.content;
      markAutomateContent(draft.content, state.automate.id);
      $('home-automate-current').value = draft.currentContent || 'No existing skill at this destination.';
      $('home-automate-path').textContent = draft.path;
      $('home-automate-destination').value = draft.destination;
      state.draftBasis = draft.basis;
    }

    function investigationInput() {
      return {
        id: state.investigation?.id,
        requestId: state.investigation?.requestId,
        focus: $('home-investigation-focus').value,
        branch: $('home-investigation-branch').value,
        prompt: $('home-investigation-prompt').value,
        instructions: $('home-investigation-instructions').value,
        issueFolder: $('home-investigation-folder').value,
        reusable: $('home-investigation-reusable').checked,
      };
    }

    function automateDraftInput() {
      return {
        id: state.automate?.id,
        name: $('home-automate-name').value,
        content: $('home-automate-content').value,
        destination: $('home-automate-destination').value,
        basis: state.draftBasis,
        activate: $('home-automate-activate').checked,
      };
    }

    function renderSelected(kind) {
      if (kind === 'automate') renderAutomate();
    }

    function stableSubmission(action, input) {
      const key = JSON.stringify([action, input]);
      if (!state.submissions.has(key)) state.submissions.set(key, input.requestId || crypto.randomUUID());
      return { key, value: { action, ...input, requestId: state.submissions.get(key) } };
    }

    async function send(kind, action, input) {
      if (state.pending) return;
      state.pending = true;
      state.responding = ['automate-start', 'automate-message'].includes(action);
      renderSelected(kind);
      const submission = stableSubmission(action, input);
      $(`home-${kind}-error`).textContent = '';
      try {
        const result = await post('project-home-action', submission.value);
        state.submissions.delete(submission.key);
        if (input.id !== state[kind].id) return true;
        state[kind] = result.session;
        renderSelected(kind);
        changed();
        await refresh();
        return true;
      } catch (error) {
        $(`home-${kind}-error`).textContent = error.message;
        return false;
      } finally {
        state.pending = false;
        state.responding = false;
        renderSelected(kind);
      }
    }

    async function command(name) {
      const kind = name.startsWith('automate') ? 'automate' : 'investigation';
      const isDraft = ['automate-apply', 'automate-preview'].includes(name);
      return send(kind, name, isDraft ? automateDraftInput() : { id: state[kind].id });
    }
    function openDialog(kind, session) {
      const task = kind === 'investigation' ? openInvestigation(session) : openAutomate(session);
      void task.catch((error) => {
        showHomeError(error.message);
      });
    }
    function projectNavigation(button) {
      const route = button.dataset.projectHome;
      openDialog(route === 'automate' ? 'automate' : 'investigation');
    }
    function savedNavigation(button) {
      const kind = button.dataset.homeSession;
      if (kind === 'investigation') {
        navigateIssue(button.dataset.sessionId);
        return;
      }
      const sessions = automateSessions();
      openDialog(
        kind,
        sessions.find(({ id }) => id === button.dataset.sessionId)
      );
    }
    document.addEventListener('click', (event) => {
      const button = event.target.closest(
        '[data-project-home], [data-home-session], [data-home-close], [data-home-command]'
      );
      if (!button) return;
      if (button.dataset.projectHome) return projectNavigation(button);
      if (button.dataset.homeSession) return savedNavigation(button);
      dispatchDialogButton(button);
    });
    function dispatchDialogButton(button) {
      if (button.dataset.homeClose) return $(`home-${button.dataset.homeClose}-dialog`).close();
      void command(button.dataset.homeCommand);
    }

    const reviewRetros = $('home-review-retros');
    reviewRetros.addEventListener('click', async () => {
      const notice = $('home-review-retros-error');
      notice.textContent = '';
      reviewRetros.disabled = true;
      try {
        const { selected } = await post('project-discuss-action', {
          action: 'create',
          requestId: crypto.randomUUID(),
          draftText: retroReviewDraft,
        });
        if (state.visible && projectTab === 'home') navigateHome('discuss', selected.id);
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        reviewRetros.disabled = false;
      }
    });

    async function createInvestigation() {
      if (state.pending) return;
      state.pending = true;
      $('home-investigation-run').disabled = true;
      try {
        const result = await post('project-home-action', { action: 'investigation-create', ...investigationInput() });
        $('home-investigation-dialog').close();
        if (isInvestigating()) navigateInvestigation(result.issueId);
        else navigateIssue(result.issueId);
      } catch (error) {
        $('home-investigation-error').textContent = error.message;
      } finally {
        state.pending = false;
        $('home-investigation-run').disabled = false;
      }
    }
    $('home-investigation-focus').addEventListener('change', () => {
      $('home-investigation-prompt').value = state.data.prompts[$('home-investigation-focus').value];
    });
    $('home-investigation-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void createInvestigation();
    });
    $('home-automate-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void send('automate', 'automate-start', {
        requestId: state.automate?.requestId,
        durationValue: Number($('home-automate-duration').value),
        durationUnit: $('home-automate-unit').value,
        destination: $('home-automate-destination').value,
      });
    });
    for (const id of ['home-automate-name', 'home-automate-content', 'home-automate-destination'])
      $(id).addEventListener('input', () => {
        state.draftBasis = null;
        $('home-automate-apply').disabled = true;
      });
    function shouldRefreshHome() {
      if ([isInvestigating(), $('home-investigation-dialog').open, $('home-automate-dialog').open].some(Boolean))
        return true;
      return (
        state.visible &&
        [projectTab !== 'home', state.data?.activeCount, state.pending, Date.now() >= state.nextIdleRefresh].some(
          Boolean
        )
      );
    }
    setInterval(() => {
      if (!document.hidden && shouldRefreshHome()) void refreshWorkspace();
    }, 2000);
    return {
      isVisible: () => state.visible,
      isInvestigating,
      openDiscussion: discuss.openConversation,
      openNightDiscussion: night.openDiscussion,
      discussionTitle: () => discuss.noteTitle() || $('home-title').textContent,
      title: () => (projectTab === 'home' ? 'Project Home' : labels.get(projectTab)),
      selectTab: selectProjectTab,
      setInvestigationSelection(id, title = 'Selected investigation') {
        investigationId = id;
        investigationTitle = title;
        const panel = $('project-investigate');
        if (panel.hidden && isInvestigating()) void refresh();
        panel.hidden = !isInvestigating();
        if (isInvestigating()) renderInvestigationPicker();
      },
      setVisible(value) {
        const wasVisible = state.visible;
        state.visible = value;
        showHome(value);
        updateTabSelection();
        updatePanelVisibility(state.visible, projectTab, discuss, reports, boss, publish);
        syncIssuesFrame();
        night.setVisible(value && projectTab === 'night');
        if (value && !wasVisible) void refreshWorkspace();
      },
      showIssueReleases: publish.showIssue,
      canAddNightIssue: night.canAdd,
      addNightIssue: night.addIssue,
      planNightFolder(folder) {
        navigateHome('night');
        return night.planFolder(folder);
      },
    };
  };
})();
