(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const escape = window.timeyEscapeHTML;
  const view = window.timeyView;
  const strategy = () => $('night-strategy').value;
  const addableIssue = ({ masterId, readOnly, status }) => !masterId && !readOnly && status !== 'closed';
  const label = (issue) => (issue.issueNumber ? '#' + issue.issueNumber + ' ' : '') + issue.title;
  const button = (action, text, disabled = false) =>
    `<button type="button" class="small-button" data-night-action="${action}"${disabled ? ' disabled' : ''}>${text}</button>`;
  const groupingModes = new Map([
    ['standalone', 'Standalone'],
    ['sequential', 'Sequential Master'],
    ['stacked', 'Stacked Master'],
    ['master', 'Master'],
  ]);
  const finishConditions = new Map([
    ['merged', 'Merged'],
    ['merge-ready', 'Ready for merge approval'],
  ]);
  const verificationModes = new Map([
    ['sequential-shared', 'Sequential shared verification'],
    ['stack-suite', 'Stacked shared verification'],
  ]);
  const durationNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
  const durationUnits = [
    [3_600_000, 'hr'],
    [60_000, 'min'],
    [1000, 's'],
  ];

  function duration(ms) {
    if (!Number.isFinite(ms)) return 'Unknown';
    const [scale, unit] = durationUnits.find(([scale]) => Math.abs(ms) >= scale) ?? [1, 'ms'];
    return durationNumber.format(ms / scale) + ' ' + unit;
  }

  function groupingLabel({ mode, originalChildCount }) {
    return `${groupingModes.get(mode) ?? 'Unknown grouping'} · ${originalChildCount ?? 'Unknown'} original sub-issues`;
  }

  function savings({ elapsedSavingsMs, workerSavingsMs }) {
    return `Elapsed savings ${duration(elapsedSavingsMs)} · Worker savings ${duration(workerSavingsMs)}`;
  }

  function timingGroup(group) {
    const costs = `Mean delivery elapsed ${duration(group.elapsedMs)} · Mean worker time ${duration(group.workerMs)}`;
    const coverage = `${group.observations} observed · ${group.delivered} delivered`;
    return `<li>
      <strong>${escape(groupingLabel(group))}</strong>
      <div>${escape(`${coverage} · ${costs}`)}</div>
      ${group.mode === 'standalone' ? '' : `<div>${escape(groupEstimate(group))}</div>`}
    </li>`;
  }

  function groupEstimate(group) {
    if (!group.comparisons) return 'No comparable standalone estimate';
    return `${savings(group)} · ${group.comparisons} compared · ${group.baselineSamples} standalone samples`;
  }

  function phaseDetail({ phase, issueId, status, startedAt, finishedAt, elapsedMs }, issues) {
    const issue = issues.find(({ id }) => id === issueId);
    const time = (value) => (value ? new Date(value).toLocaleString() : 'Unknown');
    const interval = `${time(startedAt)} to ${time(finishedAt)}`;
    return `<li>${escape([phase.replaceAll('-', ' '), issue ? label(issue) : issueId, status ?? 'Unknown', duration(elapsedMs), interval].filter(Boolean).join(' · '))}</li>`;
  }

  function elapsedLabel({ finishedAt, elapsedMs, runElapsedMs, observedElapsedMs }) {
    return finishedAt
      ? `Delivery elapsed ${duration(elapsedMs)} · Night Run start to delivery ${duration(runElapsedMs)}`
      : `Delivery elapsed unknown · Observed elapsed ${duration(observedElapsedMs)}`;
  }

  function workerLabel({ workerMs, observedWorkerMs }) {
    return workerMs == null && observedWorkerMs != null
      ? `Worker time unknown · Known worker time ${duration(observedWorkerMs)}`
      : `Worker time ${duration(workerMs)}`;
  }

  function rowEstimate({ mode, baseline }) {
    if (mode === 'standalone') return '';
    const text = baseline
      ? `${savings(baseline)} · ${baseline.samples} comparable standalone samples`
      : 'No comparable standalone estimate';
    return `<p>${escape(text)}</p>`;
  }

  function timingMetadata({ finishCondition, sharedVerification, dependencyDepth }) {
    const finish = finishConditions.get(finishCondition) ?? 'Unknown';
    const verification = verificationModes.get(sharedVerification) ?? 'Unknown';
    return `Finish condition ${finish} · Dependency depth ${dependencyDepth ?? 'Unknown'} · Shared verification ${verification}`;
  }

  function timingDetails(timing, issues, key = 'night-timing') {
    if (!timing) return '<p>Delivery timing unknown</p>';
    const { phases } = timing;
    return `<details data-view-key="${escape(key)}">
      <summary>${escape(`${elapsedLabel(timing)} · ${workerLabel(timing)}`)}</summary>
      <p>${escape(groupingLabel(timing))}</p>
      <p>${escape(timingMetadata(timing))}</p>
      ${rowEstimate(timing)}
      ${phases.length ? `<ul aria-label="Delivery phases">${phases.map((phase) => phaseDetail(phase, issues)).join('')}</ul>` : '<p>Phase timing unknown</p>'}
    </details>`;
  }

  function historicalSkill(skill) {
    if (!skill) return '';
    return `<details data-view-key="execution-skill"><summary>Execution skill · ${escape(skill.name)}</summary>
      <p>${escape(skill.sha256)}</p>
      <textarea aria-label="Retained skill Markdown" rows="8" readonly>
${escape(skill.markdown)}</textarea>
    </details>`;
  }

  function historicalRun(run, issues) {
    const time = new Date(run.startedAt ?? run.updatedAt).toLocaleString();
    return `<details data-view-key="${escape(run.id)}">
      <summary>${escape([run.folder, time, run.status].filter(Boolean).join(' · '))}</summary>
      ${historicalSkill(run.executionSkill)}
      <ul>${run.issues
        .map(
          (row) => `<li><p>${escape([label(row), row.status, row.summary].filter(Boolean).join(' · '))}</p>
        ${timingDetails(row.timing, issues, row.id)}</li>`
        )
        .join('')}</ul>
    </details>`;
  }

  window.createProjectNightUI = ({ request, post, changed, index, composerDock }) => {
    const order = $('night-order');
    const masterForm = $('night-master');
    const selected = $('night-runs');
    const folderForm = $('night-folder-form');
    const folderSelect = $('night-folder');
    const plannerToggle = $('night-planner-toggle');
    const route = new URL(location.href).searchParams;
    let runId = route.get('run') || view.read('night-run', '');
    let issueIds = [];
    let executionSkillId = '';
    let snapshot;
    let group;
    let chat;
    let conversation;
    let visible = false;
    let pending = null;
    let dirty = false;
    const picked = new Set();

    const flowAction = (action, fields) => post('flow-action', { action, ...fields });

    function error(message = '') {
      $('night-error').textContent = message;
      $('night-error').hidden = !message;
    }

    function closeGroup() {
      group = null;
      masterForm.hidden = true;
    }

    function resetEdits() {
      picked.clear();
      closeGroup();
      $('night-reasoning').replaceChildren();
    }

    function savedOrder(run) {
      return [...(run.issueIds || run.issues.map(({ id }) => id))];
    }

    const savedOverride = (run) => run?.executionSkillId || '';

    function restore(run) {
      snapshot = run;
      executionSkillId = savedOverride(run);
      issueIds = run ? savedOrder(run) : [];
      $('night-strategy').value = run?.strategy || 'same-blast-radius';
      dirty = false;
      resetEdits();
    }

    function runTab(run) {
      const id = escape(run.id);
      const name = escape(new Date(run.startedAt || run.updatedAt).toLocaleString()) + ' · ' + escape(run.status);
      const close = ['running', 'stopping'].includes(run.status)
        ? ''
        : `<button type="button" class="icon-button" data-night-close="${id}" aria-label="${run.status === 'draft' ? 'Discard draft' : 'Hide finished run'}">×</button>`;
      return `<span><button type="button" class="small-button" role="tab" data-night-tab="${id}" aria-selected="${run.id === runId}">${name}</button>${close}</span>`;
    }

    function runOptions(runs) {
      view.render(
        selected,
        runs
          .filter((run) => !run.hiddenAt)
          .map(runTab)
          .join('')
      );
      for (const control of selected.querySelectorAll('button')) control.disabled = pending;
    }

    function issueOptions(issues) {
      const select = $('night-issue');
      const current = select.value;
      const markup = issues
        .filter(availableIssue)
        .map(
          (issue) =>
            `<option value="${escape(issue.id)}">${escape(label(issue) + ' · ' + (issue.folder || 'No folder'))}</option>`
        )
        .join('');
      view.render(select, markup || '<option value="">No issues available</option>');
      if ([...select.options].some(({ value }) => value === current)) select.value = current;
      $('night-add').disabled = pending || !select.value;
    }

    function liveIssue(issue) {
      return ['running', 'stopping'].includes(snapshot?.status) && issue.activity;
    }

    function issueStatus(issue, { issueLink, statusIcon, activityMarkup }) {
      if (liveIssue(issue)) return `${issueLink(issue)} · ${activityMarkup(issue.activity)}`;
      const label = issue.humanInput ? 'needs-input' : issue.status;
      return `${statusIcon(label)} ${issueLink(issue)} <small>${escape(issue.humanInput ? 'Needs your input' : issue.status)}</small>`;
    }

    function findIssue(issues, id) {
      return issues.find((item) => item.id === id) || { id, title: id, status: 'unavailable' };
    }

    function rowResult(id) {
      return snapshot?.issues?.find((item) => item.id === id);
    }

    function row(id, position, data, editable) {
      const issue = findIssue(data.issues, id);
      const result = rowResult(id);
      const children = orderedChildren(issue, data);
      return rowMarkup(issue, result, children, data, editable ? rowControls(issue, position) : '');
    }

    function rowControls(issue, position) {
      return `<div class="folder-controls">
        ${button('up', 'Move up', pending || position === 0)}
        ${button('down', 'Move down', pending || position === issueIds.length - 1)}
        ${button('remove', 'Remove', pending)}
        ${groupSelection(issue)}
      </div>`;
    }

    function groupSelection({ id, groupEligible }) {
      if (!groupEligible) return '';
      return `<label><input type="checkbox" data-night-pick ${picked.has(id) ? 'checked' : ''}> Select for master</label>`;
    }

    function orderedChildren(issue, data) {
      const order = issue.subIssueOrder || [];
      return data.issues
        .filter(({ masterId }) => masterId === issue.id)
        .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    }

    function rowMarkup(issue, result, children, data, controls) {
      return `<li data-view-key="${escape(issue.id)}" data-night-id="${escape(issue.id)}">
        <div>${issueStatus(issue, data)}${issue.folder ? ' · ' + escape(issue.folder) : ''}</div>
        ${resultMarkup(result, data.issues)}
        ${controls}
        ${
          children.length
            ? `<ul aria-label="Sub-issues">${children
                .map((child) => '<li>' + issueStatus(child, data) + '</li>')
                .join('')}</ul>`
            : ''
        }
      </li>`;
    }

    function resultMarkup(result, issues) {
      if (!result) return '';
      const summary = [result.status, result.block, result.summary, result.detachmentReason]
        .filter(Boolean)
        .join(' · ');
      return `<p>${escape(summary)}</p>${timingDetails(result.timing, issues)}`;
    }

    function renderTiming({ groups = [], history = [] } = {}, issues) {
      $('night-timing-history').hidden = !groups.length;
      view.render($('night-timing-groups'), groups.map(timingGroup).join(''));
      view.render($('night-timing-runs'), history.map((run) => historicalRun(run, issues)).join(''));
    }

    function render() {
      if (!visible) return;
      const data = index();
      const runs = data.projectNightRuns || [];
      syncRun(runs.find(({ id }) => id === runId));
      openRoutedDiscussion(runs.find(({ id }) => id === runId));
      const editable = hasEditableDraft();
      runOptions(runs);
      issueOptions(data.issues);
      renderTiming(data.nightTiming, data.issues);
      view.render(
        order,
        issueIds.map((id, position) => row(id, position, data, editable)).join(''),
        'night-order:' + runId
      );
      renderPlanControls(editable, data.newActionsPaused);
      renderRunControls();
      renderSkills(data.nightExecutionSkills, editable);
      renderPlanner(data.newActionsPaused);
    }

    function effectiveSkillId(settings = index().nightExecutionSkills) {
      return [snapshot?.executionSkill?.id, executionSkillId, settings?.defaultId].find(Boolean);
    }

    function renderSkills(settings, editable) {
      $('night-skill-controls').hidden = !settings;
      if (!settings) return;
      const options = settings.options
        .map(({ id, name }) => `<option value="${escape(id)}">${escape(name)}</option>`)
        .join('');
      const projectDefault = $('night-default-skill');
      view.render(projectDefault, options);
      projectDefault.value = settings.defaultId;
      projectDefault.disabled = Boolean(pending);
      const override = $('night-run-skill');
      view.render(override, '<option value="">Use project default</option>' + options);
      override.value = executionSkillId;
      override.disabled = !editable || Boolean(pending);
      renderSkillActions(settings, editable);
    }

    function renderSkillActions(settings, editable) {
      const current = [snapshot?.executionSkill, settings.options.find(({ id }) => id === effectiveSkillId(settings))];
      const skill = current.find(Boolean);
      $('night-effective-skill').textContent = skill
        ? 'Execution skill · ' + skill.name
        : 'Execution skill unavailable';
      $('night-open-skill').disabled = $('night-copy-skill').disabled = [!skill, pending].some(Boolean);
      $('night-new-skill').disabled = [!editable, pending].some(Boolean);
    }

    function currentSkill() {
      return snapshot?.executionSkill || flowAction('project-night-read-skill', { skill: effectiveSkillId() });
    }

    $('night-default-skill').onchange = (event) => {
      const skill = event.target.value;
      void perform(async () => {
        await flowAction('project-night-default-skill', { skill });
        await changed();
      });
    };
    $('night-run-skill').onchange = (event) => {
      executionSkillId = event.target.value;
      dirty = true;
      render();
    };
    $('night-open-skill').onclick = () =>
      void perform(async () => {
        const skill = await currentSkill();
        $('night-skill-version').textContent = [skill.sourcePath, skill.sha256].join(' · ');
        $('night-skill-markdown').value = skill.markdown;
        $('night-skill-source').showModal();
      });
    $('night-copy-skill').onclick = () =>
      void perform(async () => {
        const skill = await currentSkill();
        await navigator.clipboard.writeText(skill.markdown);
        $('night-skill-status').textContent = 'Markdown copied';
      });
    $('night-new-skill').onclick = () =>
      void perform(async () => {
        const skill = await currentSkill();
        $('night-skill-form').reset();
        $('night-skill-new-markdown').value = skill.markdown;
        $('night-skill-create').showModal();
      });
    $('night-skill-cancel').onclick = () => $('night-skill-create').close();
    $('night-skill-form').onsubmit = (event) => {
      event.preventDefault();
      void perform(async () => {
        const skill = await flowAction('project-night-create-skill', {
          name: $('night-skill-name').value,
          markdown: $('night-skill-new-markdown').value,
        });
        executionSkillId = skill.id;
        dirty = true;
        $('night-skill-create').close();
        await persistDraft();
      });
    };

    function syncRun(current) {
      if (!current || pending) return;
      if (current.status !== 'draft') return syncStartedRun(current);
      syncDraft(current);
    }

    function syncDraft(current) {
      if (!dirty && current.revision !== snapshot?.revision) restore(current);
    }

    function syncStartedRun(current) {
      if (snapshot?.status === 'draft' || !snapshot) restore(current);
      else {
        snapshot = current;
        issueIds = savedOrder(current);
      }
    }

    function runStatus() {
      return dirty ? 'Unsaved changes' : snapshot?.status || '';
    }

    function renderPlanControls(editable, paused) {
      $('night-edit').hidden = !editable;
      $('night-save').hidden = !editable;
      $('night-save').disabled = pending;
      $('night-start').hidden = !editable;
      $('night-start').disabled = [pending, dirty, !snapshot, !issueIds.length, paused].some(Boolean);
      $('night-suggest').disabled = pending || issueIds.length < 2;
      $('night-group').disabled = pending || picked.size < 2;
      $('night-strategy').disabled = pending;
      $('night-issue').disabled = pending;
      $('night-plan-folder').disabled = pending;
      masterForm.querySelector('button[type="submit"]').disabled = pending;
    }

    function renderRunControls() {
      $('night-stop').hidden = snapshot?.status !== 'running';
      $('night-stop').disabled = pending;
      $('night-delete').hidden = !snapshot || ['draft', 'running', 'stopping'].includes(snapshot.status);
      $('night-delete').disabled = pending;
      plannerToggle.disabled = pending;
      $('night-new').disabled = pending;
      $('night-status').textContent = runStatus();
    }

    function perform(task) {
      if (pending) return;
      pending = Promise.resolve().then(async () => {
        try {
          error();
          render();
          await task();
        } catch (failure) {
          error(failure.message);
        } finally {
          pending = null;
          render();
        }
      });
      return pending;
    }

    function edit(ids) {
      issueIds = ids;
      dirty = true;
      closeGroup();
      render();
    }

    function setPlannerVisibility(show) {
      $('project-home').toggleAttribute('data-planning', show);
      $('project-night').toggleAttribute('data-planning', show);
      $('night-discuss').hidden = !show;
      plannerToggle.setAttribute('aria-expanded', String(show));
      return chat?.setVisible(show);
    }

    function showFolderForm(show) {
      folderForm.hidden = !show;
      $('night-plan-folder').setAttribute('aria-expanded', String(show));
      if (!show) return;
      const folders = index().folders ?? [];
      view.render(
        folderSelect,
        folders.map((folder) => `<option value="${escape(folder)}">${escape(folder)}</option>`).join('')
      );
      folderSelect.focus();
    }

    function open(id) {
      void setPlannerVisibility(false);
      showFolderForm(false);
      chat?.destroy();
      chat = null;
      conversation = null;
      const host = $('night-conversation');
      host.replaceWith(host.cloneNode(false));
      runId = id;
      view.write('night-run', id);
      restore(index().projectNightRuns?.find((run) => run.id === id));
      error();
      render();
    }

    async function createDraft() {
      const draft = await flowAction('project-night-save', { issueIds: [], strategy: 'same-blast-radius' });
      await changed();
      open(draft.id);
    }

    function selectRemainingRun(closedId) {
      if (runId !== closedId) return;
      open(index().projectNightRuns.find((entry) => !entry.hiddenAt)?.id || '');
    }

    async function closeTab(run) {
      await flowAction('project-night-close', { runId: run.id, revision: run.revision });
      await changed();
      selectRemainingRun(run.id);
    }

    function confirmClose(id) {
      const run = index().projectNightRuns.find((entry) => entry.id === id);
      if (!run) return;
      if (run.status === 'draft' && !window.confirm('Discard this draft?')) return;
      void perform(() => closeTab(run));
    }

    $('night-new').onclick = () => void perform(createDraft);
    selected.onclick = (event) => {
      const close = event.target.dataset.nightClose;
      if (close) return confirmClose(close);
      if (event.target.dataset.nightTab) open(event.target.dataset.nightTab);
    };

    function mountPlanner(id, conversationId) {
      const context = selected.querySelector('[aria-selected="true"]')?.textContent.trim();
      const workspaceChat = { kind: 'night', ownerId: id, context };
      return window.createProjectDiscussUI({
        ...window.workspaceDiscussion(workspaceChat, request, post),
        rootId: 'night-conversation',
        idPrefix: 'night-',
        dock: composerDock,
        workspaceChat,
        exactConversation: conversationId,
        conversationChanged(current) {
          if (id !== runId) return;
          conversation = current;
          renderPlanner(index().newActionsPaused);
        },
      });
    }

    function openRoutedDiscussion(run) {
      const conversation = route.get('nightChat');
      if ([visible, run?.id === route.get('run'), conversation, !chat].every(Boolean))
        openDiscussion(run.id, conversation);
    }

    function openDiscussion(id, conversationId) {
      if (id !== runId) open(id);
      if (!visible) return;
      chat ??= mountPlanner(id, conversationId);
      return setPlannerVisibility(true);
    }

    async function ensurePlannerDraft(folder) {
      if (!snapshot || (folder !== undefined && !hasEditableDraft())) await createDraft();
    }

    async function ensurePlannerConversation(folder) {
      if (chat && folder === undefined) return;
      const id = runId;
      const result = await post('night-discuss-action', { action: 'create', runId: id, folder });
      if ([visible, id === runId, !chat].every(Boolean)) chat = mountPlanner(id, result.selected.id);
    }

    async function showPlanner(folder) {
      await ensurePlannerDraft(folder);
      await ensurePlannerConversation(folder);
      if (![visible, chat].every(Boolean)) return;
      await setPlannerVisibility(true);
      const prompt = reviewPrompt(folder);
      if ([visible, prompt].every(Boolean)) await chat.sendPrompt(prompt);
    }

    function reviewPrompt(folder) {
      if (folder !== undefined) return 'Review the eligible issues in ' + folder + ' and recommend a Night Run plan.';
      if (initialReview(conversation))
        return 'Review the eligible issues in the selected folders and recommend a Night Run plan.';
    }

    function initialReview({ status, nightPlan, messages } = {}) {
      return [hasEditableDraft(), status === 'idle', nightPlan?.folders.length, messages?.length === 0].every(Boolean);
    }

    async function planFolder(folder) {
      await pending;
      if (!visible) return;
      return perform(async () => {
        showFolderForm(false);
        await showPlanner(folder);
      });
    }

    function applyResultText(result) {
      if (!result) return '';
      const masters = result.masters.length;
      const dependencies = result.annotations.length;
      const counts = `${masters} ${masterCountLabel(masters)} and ${dependencies} ${dependencyCountLabel(dependencies)}`;
      return result.status === 'partial'
        ? `Saved ${counts}. ${result.error || 'The proposal is only partially applied.'}`
        : `Saved the Night Run draft with ${counts}.`;
    }

    const masterCountLabel = (count) => (count === 1 ? 'Master' : 'Masters');
    const dependencyCountLabel = (count) => (count === 1 ? 'dependency' : 'dependencies');

    function renderPlanner(paused) {
      const plan = conversation?.nightPlan;
      const scope = plan?.folders.join(', ');
      $('night-planner-folders').textContent = scope ? 'Folders · ' + scope : 'Choose a folder to plan.';
      renderProposal(plan?.proposal, paused);
    }

    function renderProposal(proposal, paused) {
      const result = proposal?.result;
      renderApplyButton(Boolean(proposal), result?.status, paused);
      const status = $('night-apply-result');
      status.hidden = !result;
      status.textContent = applyResultText(result);
    }

    function renderApplyButton(hasProposal, result, paused) {
      const apply = $('night-apply-plan');
      apply.hidden = [!hasProposal, result === 'applied', !hasEditableDraft()].some(Boolean);
      apply.disabled = [pending, dirty, paused, conversation?.status !== 'idle'].some(Boolean);
      apply.title = dirty ? 'Save draft changes before applying a proposal.' : '';
      apply.textContent = result === 'partial' ? 'Retry applying proposal' : 'Apply proposal';
    }

    plannerToggle.onclick = () => {
      if (plannerToggle.getAttribute('aria-expanded') === 'true') return void setPlannerVisibility(false);
      void perform(() => showPlanner());
    };
    $('night-plan-folder').onclick = () => showFolderForm(folderForm.hidden);
    folderForm.onsubmit = (event) => {
      event.preventDefault();
      void planFolder(folderSelect.value);
    };
    $('night-apply-plan').onclick = () =>
      void perform(async () => {
        const { id: conversationId, nightPlan } = conversation;
        const result = await post('night-discuss-action', {
          action: 'apply-plan',
          runId,
          conversationId,
          proposalId: nightPlan.proposal.id,
        });
        conversation = result.selected;
        const saved = conversation.nightPlan.proposal.result?.draft;
        await changed();
        if (saved) restore(index().projectNightRuns.find(({ id }) => id === runId) ?? { ...snapshot, ...saved });
        await chat?.refresh();
      });

    function hasEditableDraft() {
      return snapshot?.status === 'draft';
    }
    function canAdd(id) {
      if (!visible || pending || !hasEditableDraft()) return false;
      return index().issues.some((issue) => issue.id === id && availableIssue(issue));
    }
    function availableIssue(issue) {
      return addableIssue(issue) && !issueIds.includes(issue.id);
    }
    function addIssue(id) {
      if (canAdd(id)) edit([...issueIds, id]);
    }
    $('night-add').onclick = () => addIssue($('night-issue').value);
    $('night-strategy').onchange = () => {
      resetEdits();
      edit(issueIds);
    };
    order.onchange = (event) => {
      if (!event.target.matches('[data-night-pick]')) return;
      const id = event.target.closest('[data-night-id]').dataset.nightId;
      if (event.target.checked) picked.add(id);
      else picked.delete(id);
      closeGroup();
      render();
    };
    order.onclick = (event) => {
      const action = event.target.closest('[data-night-action]')?.dataset.nightAction;
      if (!action) return;
      const id = event.target.closest('[data-night-id]').dataset.nightId;
      const position = issueIds.indexOf(id);
      const next = issueIds.filter((item) => item !== id);
      if (action === 'remove') picked.delete(id);
      else next.splice(position + (action === 'up' ? -1 : 1), 0, id);
      edit(next);
    };

    async function persistDraft() {
      const saved = await flowAction('project-night-save', {
        runId,
        revision: snapshot?.revision,
        issueIds,
        strategy: strategy(),
        executionSkillId,
      });
      runId = saved.id;
      view.write('night-run', runId);
      snapshot = saved;
      dirty = false;
      await changed();
    }
    $('night-save').onclick = () => void perform(persistDraft);
    $('night-start').onclick = () =>
      void perform(async () => {
        snapshot = await flowAction('project-night-start', { runId, revision: snapshot.revision });
        await changed();
      });
    $('night-stop').onclick = () =>
      void perform(async () => {
        snapshot = await flowAction('project-night-stop', { runId });
        await changed();
      });
    $('night-delete').onclick = () => {
      const id = runId;
      if (!window.confirm('Delete this saved Night Run report? The issues and their current state will be kept.'))
        return;
      void perform(async () => {
        await flowAction('project-night-delete', { runId: id });
        await changed();
        selectRemainingRun(id);
      });
    };
    $('night-suggest').onclick = () =>
      void perform(async () => {
        const method = strategy();
        const suggestions = await flowAction('project-night-suggest', { issueIds, strategy: method });
        const reasoning = $('night-reasoning');
        if (method === 'same-blast-radius') {
          picked.clear();
          for (const { id } of suggestions) picked.add(id);
        }
        const issues = index().issues;
        view.render(
          reasoning,
          suggestions.length
            ? '<ul>' +
                suggestions
                  .map(
                    ({ id, reason }) =>
                      '<li><strong>' +
                      escape(label(issues.find((issue) => issue.id === id) || { title: id })) +
                      '</strong> ' +
                      escape(reason) +
                      '</li>'
                  )
                  .join('') +
                '</ul>'
            : '<p>No matches in this plan.</p>'
        );
      });
    $('night-group').onclick = () =>
      void perform(async () => {
        const ids = issueIds.filter((id) => picked.has(id));
        const preview = await flowAction('project-night-group', { issueIds: ids });
        group = { ids, previewId: preview.id, requestId: crypto.randomUUID() };
        $('night-master-wording').value = preview.wording;
        $('night-stacked-master').checked = false;
        $('night-stacked-master').disabled = !preview.stackedAvailable;
        $('night-stacked-option').hidden = !preview.stackedAvailable;
        masterForm.hidden = false;
        $('night-master-wording').focus();
      });
    $('night-cancel-group').onclick = closeGroup;
    masterForm.onsubmit = (event) => {
      event.preventDefault();
      void perform(async () => {
        const { ids, ...input } = group;
        const result = await flowAction('folder-group-create', {
          ...input,
          wording: $('night-master-wording').value,
          mode: $('night-stacked-master').checked ? 'stacked' : 'master',
        });
        const insert = issueIds.indexOf(ids[0]);
        const next = issueIds.filter((id) => !ids.includes(id));
        next.splice(insert, 0, result.issue.id);
        picked.clear();
        edit(next);
        await persistDraft();
      });
    };

    return {
      canAdd,
      addIssue,
      openDiscussion,
      planFolder,
      setVisible(value) {
        if (!value && visible) void setPlannerVisibility(false);
        visible = value;
        $('project-night').hidden = !value;
        render();
      },
    };
  };
})();
