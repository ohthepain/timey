function createGitHubIssueMove({ $, post, escape, moved, notify }) {
  const dialog = $('github-issue-move-review');
  const status = $('github-issue-move-status');
  const links = $('github-issue-move-links');
  const deletions = $('github-issue-move-deletions');
  const results = $('github-issue-move-results');
  const include = $('github-issue-move-related');
  const confirm = $('github-issue-move-confirm');
  const cancel = $('github-issue-move-cancel');
  let review;

  function showAffectedLinks(items) {
    links.hidden = !items.length;
    links.querySelector('ul').innerHTML = items
      .map(({ parent, child }) => `<li>${escape(parent)} → ${escape(child)}</li>`)
      .join('');
  }

  function showDeletions(items) {
    deletions.hidden = !items.length;
    deletions.querySelector('ul').innerHTML = items
      .map(({ number, title, repository }) => `<li>${escape(repository)} #${escape(number)} ${escape(title)}</li>`)
      .join('');
  }

  function showReview(current, result) {
    if (!include.checked) showAffectedLinks(result.links);
    showDeletions(result.deletions);
    current.basis = result.basis;
    status.textContent = `Move issues to ${current.input.folder}.`;
    showConfirmation(Boolean(current.input.sourceFolder));
  }

  function showConfirmation(deleting) {
    if (!deleting && links.hidden) return void apply();
    confirm.textContent = deleting ? 'Save locally and delete from GitHub' : 'Move issues to GitHub';
    confirm.classList.toggle('danger-button', deleting);
    confirm.hidden = false;
  }

  async function preview(current) {
    current.basis = null;
    status.textContent = 'Checking the selected issues…';
    confirm.hidden = true;
    include.disabled = true;
    deletions.hidden = true;
    const result = await post('github-issues', {
      ...current.input,
      action: 'preview-move',
      includeRelated: include.checked,
    }).catch((failure) => ({ failure }));
    if (!dialog.open || review !== current) return;
    include.disabled = false;
    if (result.failure) status.textContent = result.failure.message;
    else showReview(current, result);
  }

  function showOutcomes(current, outcomes) {
    if (outcomes.some(({ error }) => error)) {
      status.textContent = 'Some issue moves need attention.';
      results.hidden = false;
      results.innerHTML = outcomes
        .map(({ id, title, error }) => `<li>${escape(title || id)}. ${escape(error || 'Moved.')}</li>`)
        .join('');
      return;
    }
    dialog.close();
    notify(`Moved ${outcomes.length} ${outcomes.length === 1 ? 'issue' : 'issues'} to ${current.input.folder}.`);
  }

  async function apply() {
    const current = review;
    if (!current.basis) return;
    const basis = current.basis;
    current.basis = null;
    current.applying = true;
    confirm.hidden = true;
    include.disabled = cancel.disabled = true;
    status.textContent = 'Moving issues…';
    try {
      const { results: outcomes } = await post('github-issues', {
        ...current.input,
        action: 'move',
        includeRelated: include.checked,
        basis,
        confirmed: Boolean(current.input.sourceFolder),
      });
      await moved(current.input.sourceFolder);
      showOutcomes(current, outcomes);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      cancel.disabled = false;
      cancel.textContent = 'Dismiss';
      current.applying = false;
    }
  }

  dialog.addEventListener('cancel', (event) => {
    if (review?.applying) event.preventDefault();
  });
  include.addEventListener('change', () => void preview(review));
  confirm.addEventListener('click', () => void apply());

  return (input) => {
    if (dialog.open) return;
    const current = (review = { input });
    include.checked = false;
    cancel.textContent = 'Cancel';
    links.hidden = results.hidden = true;
    dialog.showModal();
    void preview(current);
  };
}

window.createGitHubIssuesUI = ({ $, post, escape, localFolders, reload, notify, sidebarChanged }) => {
  const panel = $('github-issue-folder');
  const back = $('github-issue-back');
  const list = $('github-issue-list');
  const detail = $('github-issue-detail');
  const moveForm = $('github-issue-move');
  const moveFolder = $('github-issue-move-folder');
  const error = $('github-issue-error');
  const status = $('github-issue-status');
  const refresh = $('github-issue-refresh');
  const create = $('github-issue-create');
  let active;
  let location;
  const sidebar = new Map();
  const folderKey = (folder, repository) => JSON.stringify([folder, repository]);
  const dragId = (number) => 'github-issue:' + number;
  const label = ({ number, title }) => `#${number} ${title}`;
  const githubMark =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" role="img" aria-label="GitHub issue" focusable="false"><use href="#github-mark"></use></svg>';

  function sidebarFolderIssues(folder, repository) {
    const key = folderKey(folder, repository);
    if (!sidebar.has(key)) void loadSidebarFolder(key, folder);
    const { issues, message } = sidebar.get(key);
    return (
      issues.map((issue) => sidebarIssue(folder, issue)).join('') || `<p class="sidebar-empty">${escape(message)}</p>`
    );
  }

  async function loadSidebarFolder(key, folder) {
    const loading = { issues: [], message: 'Loading saved issues…' };
    sidebar.set(key, loading);
    const result = await post('github-issues', { action: 'view', folder }).then(
      ({ issues }) => ({ issues, message: 'No saved issues.' }),
      (error) => ({ issues: [], message: error.message })
    );
    if (sidebar.get(key) !== loading) return;
    sidebar.set(key, result);
    sidebarChanged();
  }

  function sidebarIssue(folder, issue) {
    const query = new URLSearchParams({ folder, githubIssue: issue.number });
    const issueState = issue.state === 'closed' ? 'Closed' : 'Open';
    return `<a class="issue-row" href="?${escape(query.toString())}">${githubMark}<span class="issue-name">${escape(label(issue))}</span><small class="muted">${issueState}</small></a>`;
  }

  function showError(message) {
    error.textContent = message;
    error.hidden = !message;
  }

  function showMoveOptions() {
    const selected = moveFolder.value;
    moveFolder.innerHTML =
      '<option value="">Choose a local folder</option>' +
      localFolders()
        .map((folder) => `<option value="${escape(folder)}">${escape(folder)}</option>`)
        .join('');
    if (selected) moveFolder.value = selected;
    moveForm.hidden = !active?.selected.size;
  }

  function replaceIssues(current, result) {
    current.issues = result.issues;
    sidebar.set(current.key, { issues: result.issues, message: 'No saved issues.' });
    sidebarChanged();
    const existing = new Set(current.issues.map(({ number }) => number));
    current.selected = new Set([...current.selected].filter((number) => existing.has(number)));
    if (current.number && !existing.has(current.number)) {
      current.number = null;
      detail.hidden = true;
    }
    renderIssueList(current);
    showMoveOptions();
  }

  function renderIssueList(current) {
    const parents = new Map(
      current.issues.flatMap((issue) => (issue.children || []).map((child) => [child, issue.number]))
    );
    list.innerHTML =
      current.issues.map((issue) => issueRow(issue, parents.get(issue.number), current.selected)).join('') ||
      '<li class="muted">No issues to show.</li>';
  }

  function issueRow(issue, parent, selected) {
    const { number, state } = issue;
    return `<li data-issue="${escape(dragId(number))}" data-github-issue-row draggable="true">
      <input type="checkbox" value="${escape(number)}" aria-label="Select ${escape(label(issue))}"${selected.has(number) ? ' checked' : ''} />
      ${githubMark}
      <button class="small-button" type="button" data-github-number="${escape(number)}">${escape(label(issue))}</button>
      <span class="muted">${state === 'closed' ? 'Closed' : 'Open'}${parent ? ` · Sub-issue of #${escape(parent)}` : ''}</span>
    </li>`;
  }

  async function act(run, message) {
    const current = active;
    if (!current || current.pending) return;
    setBusy(current, message);
    showError('');
    await runRequest(current, run);
    setBusy(current, '');
  }

  function setBusy(current, message) {
    current.pending = Boolean(message);
    if (active !== current) return;
    status.textContent = message;
    panel.setAttribute('aria-busy', String(current.pending));
    refresh.disabled = create.disabled = current.pending;
  }

  async function runRequest(current, run) {
    const request = (action, data) => post('github-issues', { action, folder: current.folder, ...data });
    try {
      await run(current, request);
    } catch (failure) {
      if (active === current) showError(failure.message);
    }
  }

  async function readIssues(current, request, action = 'view') {
    const result = await request(action);
    if (active === current) replaceIssues(current, result);
  }

  function requestedGitHubIssue() {
    const number = Number(new URLSearchParams(window.location.search).get('githubIssue'));
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  }

  function showIssueRoute(folder, repository, requested) {
    panel.closest('#folder-workspace').toggleAttribute('data-github-issue-view', Boolean(repository && requested));
    back.hidden = !requested;
    back.href = '?' + new URLSearchParams({ folder });
  }

  function setFolder(folder, repository) {
    const key = folderKey(folder, repository);
    const requested = requestedGitHubIssue();
    const destination = JSON.stringify([key, requested]);
    if (destination === location) return;
    location = destination;
    showIssueRoute(folder, repository, requested);
    panel.hidden = !repository;
    active = repository ? { key, folder, requested, issues: [], selected: new Set() } : null;
    if (!active) return;
    panel.removeAttribute('aria-busy');
    detail.hidden = moveForm.hidden = true;
    list.replaceChildren();
    const link = $('github-issue-repository');
    link.textContent = repository;
    link.href = 'https://github.com/' + repository.split('/').map(encodeURIComponent).join('/');
    void act(readFolder, 'Loading saved issues…');
  }

  async function readFolder(current, request) {
    await readIssues(current, request);
    if (active === current && current.requested) await openIssue(current, request, current.requested);
  }

  function fields(issue = {}) {
    return `<label class="field">Title<input name="title" value="${escape(issue.title)}" maxlength="256" required /></label>
      <label class="field">Description<textarea name="body" rows="8">${escape(issue.body)}</textarea></label>
      <div class="field-row">
        <label class="field">Labels (one per line)<textarea name="labels" rows="2">${escape(issue.labels?.map(({ name }) => name).join('\n'))}</textarea></label>
        <label class="field">Assignees (one username per line)<textarea name="assignees" rows="2">${escape(issue.assignees?.map(({ login }) => login).join('\n'))}</textarea></label>
      </div>`;
  }

  function editedFields(form) {
    const data = new FormData(form);
    const lines = (name) =>
      data
        .get(name)
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    return {
      title: data.get('title').trim(),
      body: data.get('body'),
      labels: lines('labels'),
      assignees: lines('assignees'),
    };
  }

  function commentRow(comment) {
    return `<li><div>
      <strong>${escape(comment.user?.login || 'GitHub user')}</strong>
      <div data-github-comment>${escape(comment.body)}</div>
      <details>
        <summary>Edit comment</summary>
        <form data-github-action="edit-comment" data-comment-id="${escape(comment.id)}">
          <label class="field">Comment<textarea name="body" rows="4" required>${escape(comment.body)}</textarea></label>
          <button class="small-button" type="submit">Save comment</button>
        </form>
      </details>
    </div></li>`;
  }

  function relationships(current, issue) {
    const children = current.issues.find(({ number }) => number === issue.number)?.children || [];
    const parent = current.issues.find(({ children }) => children?.includes(issue.number));
    const labelOf = (number) => label(current.issues.find((item) => item.number === number) || { number, title: '' });
    return `<h3>Parent and sub-issues</h3>
      ${parent ? `<p>Parent <button class="small-button" type="button" data-github-number="${escape(parent.number)}">${escape(label(parent))}</button></p>` : ''}
      <ul class="folder-issues">${children
        .map(
          (number) => `<li>
        <button class="small-button" type="button" data-github-number="${escape(number)}">${escape(labelOf(number))}</button>
        <form data-github-action="detach" data-child-number="${escape(number)}">
          <button class="small-button" type="submit" aria-label="Detach ${escape(labelOf(number))}">Detach</button>
        </form>
      </li>`
        )
        .join('')}</ul>
      <form class="folder-controls" data-github-action="attach">
        <label for="github-issue-child">Sub-issue</label>
        <select id="github-issue-child" name="childNumber" required>
          <option value="">Choose a sub-issue</option>
          ${current.issues
            .filter(({ number }) => number !== issue.number && !children.includes(number))
            .map((candidate) => `<option value="${escape(candidate.number)}">${escape(label(candidate))}</option>`)
            .join('')}
        </select>
        <button class="small-button" type="submit">Attach sub-issue</button>
      </form>`;
  }

  async function readDetails(current, request, number) {
    const { issue, comments } = await request('details', { number });
    if (active !== current) return;
    current.number = number;
    detail.hidden = false;
    detail.innerHTML = issueDetails(current, issue, comments);
  }

  async function openIssue(current, request, number) {
    await readDetails(current, request, number);
    if (active !== current) return;
    const heading = detail.querySelector('h2');
    heading.tabIndex = -1;
    heading.focus();
  }

  function issueDetails(current, issue, comments) {
    const state =
      issue.state === 'closed'
        ? { label: 'Closed', action: 'open', button: 'Reopen issue' }
        : { label: 'Open', action: 'closed', button: 'Close issue' };
    return `<h2>${escape(label(issue))}</h2>
      <div class="folder-controls">
        <span>${state.label}</span>
        <a href="${$('github-issue-repository').href}/issues/${encodeURIComponent(issue.number)}" target="_blank" rel="noopener noreferrer">Open on GitHub</a>
        <form data-github-action="state" data-state="${state.action}">
          <button class="small-button" type="submit">${state.button}</button>
        </form>
      </div>
      <form data-github-action="edit">${fields(issue)}<button class="small-button" type="submit">Save issue</button></form>
      ${relationships(current, issue)}
      <h3>Comments</h3>
      <ul class="folder-issues">${comments.map(commentRow).join('')}</ul>
      <form data-github-action="comment">
        <label class="field">New comment<textarea name="body" rows="4" required></textarea></label>
        <button class="small-button" type="submit">Add comment</button>
      </form>`;
  }

  const mutations = {
    create: (form) => ({ fields: editedFields(form) }),
    edit: (form) => ({ fields: editedFields(form) }),
    state: (form) => ({ fields: { state: form.dataset.state } }),
    comment: (form) => ({ body: new FormData(form).get('body') }),
    'edit-comment': (form) => ({ commentId: Number(form.dataset.commentId), body: new FormData(form).get('body') }),
    attach: (form) => ({ childNumber: Number(new FormData(form).get('childNumber')) }),
    detach: (form) => ({ childNumber: Number(form.dataset.childNumber) }),
  };

  function moveSelection(folder, number) {
    if (!canMoveTo(folder)) return;
    const numbers = selectedNumbers(active.selected, number);
    if (numbers.length) reviewMove({ folder, sourceFolder: active.folder, numbers });
  }

  function selectedNumbers(selected, number) {
    return number && !selected.has(number) ? [number] : [...selected];
  }

  function canMoveTo(folder) {
    return active && !active.pending && localFolders().includes(folder);
  }

  function nextNumber(current, updated) {
    return (
      current.number ??
      updated.find((issue) => !current.issues.some((previous) => previous.number === issue.number))?.number
    );
  }

  async function saveIssue(current, request, form) {
    const action = form.dataset.githubAction;
    const result = await request(action === 'state' ? 'edit' : action, {
      number: current.number,
      ...mutations[action](form),
    });
    if (active !== current) return;
    const number = nextNumber(current, result.issues);
    replaceIssues(current, result);
    if (number) await readDetails(current, request, number);
  }

  const reviewMove = createGitHubIssueMove({
    $,
    post,
    escape,
    notify,
    moved: async (folder) => {
      sidebar.clear();
      await reload();
      if (folder && active?.folder === folder) await act(readIssues, 'Loading saved issues…');
    },
  });
  refresh.addEventListener(
    'click',
    () =>
      void act(async (current, request) => {
        await readIssues(current, request, 'refresh');
        if (current.number) await readDetails(current, request, current.number);
      }, 'Refreshing GitHub issues…')
  );
  create.addEventListener('click', () => {
    if (!active || active.pending) return;
    active.number = null;
    detail.hidden = false;
    detail.innerHTML = `<h2>New GitHub issue</h2><form data-github-action="create">${fields()}<button class="small-button" type="submit">Create issue</button></form>`;
    detail.querySelector('input').focus();
  });
  panel.addEventListener('click', (event) => {
    const button = event.target.closest('[data-github-number]');
    if (!button) return;
    void act((current, request) => openIssue(current, request, Number(button.dataset.githubNumber)), 'Loading issue…');
  });
  list.addEventListener('change', (event) => {
    const checkbox = event.target;
    if (checkbox.type !== 'checkbox' || !active) return;
    const number = Number(checkbox.value);
    if (checkbox.checked) active.selected.add(number);
    else active.selected.delete(number);
    showMoveOptions();
  });
  moveForm.addEventListener('submit', (event) => {
    event.preventDefault();
    moveSelection(moveFolder.value);
  });
  detail.addEventListener('submit', (event) => {
    event.preventDefault();
    void act((current, request) => saveIssue(current, request, event.target), 'Saving to GitHub…');
  });

  return {
    setFolder,
    sidebarFolderIssues,
    reviewMove,
    isGitHubRow: (id) => id.startsWith('github-issue:'),
    canDrop: (target) => !active?.pending && (!target || localFolders().includes(target.issueFolderDrop)),
    moveRow: (id, folder) => moveSelection(folder, Number(id.slice('github-issue:'.length))),
  };
};
