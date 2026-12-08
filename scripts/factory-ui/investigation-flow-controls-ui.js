window.createInvestigationFlowControls = ({ request, post, changed, archive }) => {
  const panel = document.createElement('section');
  panel.className = 'environment investigation-flow-controls';
  panel.hidden = true;
  panel.innerHTML =
    '<button type="button" class="small-button" data-investigation-again hidden>Run again</button><span role="alert"></span>';
  document.getElementById('graph-region').before(panel);
  const settingsSection = document.createElement('details');
  settingsSection.className = 'issue-settings';
  settingsSection.innerHTML = `<summary>
    <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <use href="#settings-gear"></use>
    </svg> Investigation settings
    </summary>
    <form hidden><label class="field"><span>Reusable</span><input name="reusable" type="checkbox"></label>
    <label class="field">Branch<select name="branch"></select></label>
    <label class="field">Investigation prompt<textarea name="prompt" rows="3" required></textarea></label>
    <label class="field">Additional instructions<textarea name="instructions" rows="2"></textarea></label>
    <button class="small-button" type="submit">Save investigation settings</button></form>`;
  const archiveButton = document.createElement('button');
  archiveButton.type = 'button';
  archiveButton.className = 'small-button';
  archiveButton.textContent = 'Archive issue';
  archiveButton.hidden = true;
  document.getElementById('issue-disclosures').append(settingsSection, archiveButton);
  const form = settingsSection.querySelector('form');
  const error = panel.querySelector('[role="alert"]');
  const again = panel.querySelector('[data-investigation-again]');
  let current;
  let configuration;
  let pending = false;
  const send = (action, data = {}) =>
    post('project-home-action', { action, issueId: current.issue.id, requestId: crypto.randomUUID(), ...data });
  async function perform(task) {
    if (pending) return;
    pending = true;
    error.textContent = '';
    render(current);
    try {
      await task();
      await changed();
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      pending = false;
      render(current);
    }
  }
  async function settings() {
    const id = current.issue.id;
    const [saved, options] = await Promise.all([
      request('/api/investigation?issue=' + encodeURIComponent(id)),
      request('/api/project-home'),
    ]);
    if (id !== identity(current)) return;
    configuration = saved;
    form.elements.reusable.checked = saved.reusable;
    form.elements.branch.replaceChildren(...options.branches.map(({ ref, name }) => new Option(name, ref)));
    form.elements.branch.value = saved.configuration.branch || options.defaultBranch;
    form.elements.prompt.value = saved.configuration.prompt;
    form.elements.instructions.value = saved.configuration.instructions;
    form.hidden = false;
  }
  settingsSection.addEventListener('toggle', () => {
    if (settingsSection.open && form.hidden && !settingsSection.hidden) void perform(settings);
  });
  archiveButton.addEventListener('click', () => void perform(() => archive(current.issue.id)));
  again.addEventListener('click', () => void perform(() => send('investigation-run')));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void perform(async () => {
      await send('investigation-save', {
        revision: configuration.revision,
        reusable: form.elements.reusable.checked,
        branch: form.elements.branch.value,
        prompt: form.elements.prompt.value,
        instructions: form.elements.instructions.value,
      });
      settingsSection.open = false;
      form.hidden = true;
    });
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
  function render(view) {
    if (identity(current) !== identity(view)) {
      settingsSection.open = false;
      form.hidden = true;
      error.textContent = '';
    }
    current = view;
    panel.hidden = view?.flow?.routeType !== 'investigation';
    settingsSection.hidden = panel.hidden;
    if (panel.hidden) {
      archiveButton.hidden = true;
      return;
    }
    updateControls(view);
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
