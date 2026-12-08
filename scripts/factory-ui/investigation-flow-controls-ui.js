window.createInvestigationFlowControls = ({ request, post, changed, archive, settingsSaved }) => {
  const panel = document.createElement('section');
  panel.className = 'environment investigation-flow-controls';
  panel.hidden = true;
  panel.innerHTML =
    '<button type="button" class="small-button" data-investigation-again hidden>Run again</button><span role="alert"></span>';
  document.getElementById('graph-region').before(panel);
  const settingsSection = document.getElementById('issue-investigation-settings');
  const archiveButton = document.createElement('button');
  archiveButton.type = 'button';
  archiveButton.className = 'small-button';
  archiveButton.textContent = 'Archive issue';
  archiveButton.hidden = true;
  document.getElementById('issue-disclosures').append(archiveButton);
  const form = settingsSection.querySelector('form');
  const settingsError = settingsSection.querySelector('[role="alert"]');
  const error = panel.querySelector('[role="alert"]');
  const again = panel.querySelector('[data-investigation-again]');
  let current;
  let configuration;
  let settingsSelected = false;
  let loadingSettings;
  let pending = false;
  const send = (action, data = {}) =>
    post('project-home-action', { action, issueId: current.issue.id, requestId: crypto.randomUUID(), ...data });
  function showError(node, message = '') {
    node.textContent = message;
    node.hidden = !message;
  }
  async function perform(task, feedback = error) {
    if (pending) return;
    const id = identity(current);
    pending = true;
    showError(feedback);
    render(current);
    try {
      await task();
      await changed();
    } catch (failure) {
      if (id === identity(current)) showError(feedback, failure.message);
    } finally {
      pending = false;
      render(current);
    }
  }
  function applySettings(saved, defaultBranch) {
    configuration = saved;
    form.elements.reusable.checked = saved.reusable;
    form.elements.branch.value = saved.configuration.branch || defaultBranch;
    form.elements.prompt.value = saved.configuration.prompt;
    form.elements.instructions.value = saved.configuration.instructions;
  }
  async function loadSettings(id) {
    if (loadingSettings) return;
    const token = (loadingSettings = {});
    showError(settingsError);
    const result = await Promise.all([
      request('/api/investigation?issue=' + encodeURIComponent(id)),
      request('/api/project-home'),
    ]).catch((failure) => ({ error: failure.message }));
    if (loadingSettings !== token) return;
    loadingSettings = null;
    if ('error' in result) return showError(settingsError, result.error);
    const [saved, options] = result;
    form.elements.branch.replaceChildren(...options.branches.map(({ ref, name }) => new Option(name, ref)));
    applySettings(saved, options.defaultBranch);
    form.hidden = false;
  }
  archiveButton.addEventListener('click', () => void perform(() => archive(current.issue.id)));
  again.addEventListener('click', () => void perform(() => send('investigation-run')));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const id = identity(current);
    void perform(async () => {
      const saved = await send('investigation-save', {
        revision: configuration.revision,
        reusable: form.elements.reusable.checked,
        branch: form.elements.branch.value,
        prompt: form.elements.prompt.value,
        instructions: form.elements.instructions.value,
      });
      if (id !== identity(current)) return;
      applySettings(saved, form.elements.branch.value);
      settingsSaved();
    }, settingsError);
  });
  function identity(view) {
    return view?.issue?.id;
  }
  function controlsLocked(view) {
    const active = view.flow.blocks.some((block) =>
      ['running', 'stopping', 'uncertain'].includes(block.attempts.at(-1)?.status)
    );
    return [pending, active, view.issue.location === 'archive', view.issue.state === 'needs-approval'].some(Boolean);
  }
  function hasCompletedInquiry(block) {
    return (
      ['understand', 'investigate'].includes(block.kind) &&
      block.attempts.some((attempt) => attempt.status === 'completed')
    );
  }
  function render(view, selected = settingsSelected) {
    if (identity(current) !== identity(view)) {
      settingsSelected = false;
      loadingSettings = null;
      form.hidden = true;
      showError(error);
      showError(settingsError);
    }
    current = view;
    panel.hidden = view?.flow?.routeType !== 'investigation';
    if (panel.hidden) {
      archiveButton.hidden = true;
      return;
    }
    updateControls(view);
    syncSettingsTab(selected);
  }
  function syncSettingsTab(selected) {
    const opening = selected && !settingsSelected;
    settingsSelected = selected;
    if (opening && form.hidden) void loadSettings(identity(current));
  }
  function updateControls(view) {
    const locked = controlsLocked(view);
    archiveButton.hidden = view.issue.location === 'archive';
    for (const field of form.elements) field.disabled = locked;
    again.disabled = locked;
    archiveButton.disabled = locked;
    again.hidden = !view.issue.reusable || !view.flow.blocks.some(hasCompletedInquiry);
  }
  return { render };
};
