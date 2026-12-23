(() => {
  'use strict';
  const guides = {
    codex: 'https://developers.openai.com/codex/cli/',
    anthropic: 'https://code.claude.com/docs/en/setup',
    google: 'https://geminicli.com/docs/get-started/installation/',
  };
  function commandBlock(provider, kind, command, esc, label = kind) {
    return `<div data-provider-command><code>${esc(command)}</code><button type="button" class="small-button" data-provider-copy="${provider.id}" data-command-kind="${kind}" aria-label="Copy ${label} command">Copy</button></div>`;
  }
  function setupGuidance(provider, esc) {
    const setup = provider.setup;
    if (provider.ready || !setup) return '';
    const install = ['install', 'installing'].includes(setup.step);
    return `<div data-provider-setup-guide><p>${install ? `Factory needs <strong>${esc(setup.agent)}</strong> on this computer. This installs the agent for your user account, so other projects can use it too.` : `Factory checks whether <strong>${esc(setup.agent)}</strong> is installed and signed in on this computer.`}</p>
      ${setup.prerequisite ? `<p>${esc(setup.prerequisite)} <a href="https://nodejs.org/en/download" target="_blank" rel="noreferrer">Get Node.js</a></p>` : ''}
      <ol>${install ? `<li>Install ${esc(setup.agent)}.${commandBlock(provider, 'install', setup.command, esc)}${setup.canInstall ? '<small>The Install button opens Terminal and runs this exact command.</small>' : '<small>Copy this command into your terminal and wait for installation to finish.</small>'}</li>` : ''}
      <li>Check that it starts.${commandBlock(provider, 'check', setup.checkCommand, esc)}</li>
      <li>Sign in using the native agent if needed.${commandBlock(provider, 'signin', setup.loginCommand, esc)}</li>
      <li>Return here and choose <strong>Check again</strong>. Then enable the models you want and Save.</li></ol>
      <p class="muted">If the command works in your terminal but Factory cannot find it, restart Factory from that terminal so it receives the same PATH.</p></div>`;
  }
  function providerInstallButton({ id, setup }, action = 'install') {
    if (setup?.step !== 'install' || !setup.canInstall) return '';
    return `<button type="button" class="primary-button" data-provider-action="${action}" data-provider-id="${id}">Install ${setup.agent}</button>`;
  }
  function providerSetupButton({ id, ready, setup }) {
    const label = { check: 'Setup', error: 'Retry setup' }[setup?.step];
    if (ready || !label) return '';
    return `<button type="button" class="primary-button" data-provider-action="setup" data-provider-id="${id}">${label}</button>`;
  }
  function providerActions(provider) {
    return `<div data-provider-actions>${providerInstallButton(provider)}${providerSetupButton(provider)}<button type="button" class="small-button" data-provider-action="refresh" data-provider-id="${provider.id}">${provider.ready ? 'Refresh models and quota' : 'Check again'}</button><a href="${guides[provider.id]}" target="_blank" rel="noreferrer">Installation guide</a></div>`;
  }
  function antigravityGuidance(provider, esc) {
    if (provider.id !== 'google') return '';
    const setup = provider.antigravitySetup ?? {};
    return `<p>For Gemini 4 Neon, sign in with <code>agy</code> or <a href="https://antigravity.google/docs/install/?tab=cli#agent-configuration-authtype" target="_blank" rel="noreferrer">configure Antigravity API-key authentication</a>, then refresh the model list.</p>
      <div data-provider-actions>
        <button type="button" class="small-button" data-provider-action="test-antigravity" data-provider-id="google">Test Antigravity CLI</button>
        ${providerInstallButton({ id: provider.id, setup }, 'install-antigravity')}
      </div>
      <p data-antigravity-result role="status">${esc(setup.message)}</p>
      ${['install', 'installing'].includes(setup.step) ? commandBlock(provider, 'install-antigravity', setup.command, esc, 'Antigravity install') : ''}`;
  }
  function checked(enabled) {
    return enabled ? ' checked' : '';
  }
  function openAiAuthentication(provider) {
    if (provider.id !== 'codex') return '';
    const useProjectKey = provider.useProjectApiKey !== false;
    const current = provider.environmentVariables.some(({ present }) => useProjectKey && present)
      ? 'Project API key'
      : 'Codex CLI sign-in';
    return `<label data-provider-model><input type="checkbox" name="useProjectApiKey:codex" value="true"${checked(useProjectKey)} /><span>Use project API key when available<small>When enabled, Factory uses FACTORY_OPENAI_API_KEY if it is configured. API-key sessions cannot report your ChatGPT quota.</small><small>Turn this off to use the Codex CLI’s existing sign-in on the Factory host. The stored key stays in place. Sign in with ChatGPT in the Codex CLI to check your ChatGPT quota.</small></span></label>
    <label data-provider-model><input type="checkbox" name="allowCredits:codex" value="true"${checked(provider.allowCredits)} /><span>Continue with available credits on the standalone ChatGPT login<small>Overrides the pause threshold when Codex reports a positive credit balance. OpenAI may spend credits automatically. Checks cannot prevent all spending during active work. Hosted operators choose separately in OpenAI settings.</small></span></label>
    <div data-provider-actions><button type="button" class="small-button" data-provider-action="check-project-connection" data-provider-id="codex">Check project API key connection</button></div>
    <p>Saved sign-in choice: <strong>${current}</strong>. After changing it, save, let running work finish, restart Factory to reconnect Codex, then refresh models and quota.</p>`;
  }
  function providerConfiguration(provider, esc) {
    const environment = provider.environmentVariables
      .map(({ name, present, source }) => {
        const status = present
          ? '<span data-present="true" aria-label="Present">✓</span>'
          : '<span data-present="false" aria-label="Missing">✕</span>';
        const detail = present
          ? `Found in ${esc(source)}; value not checked.`
          : 'Missing from .env and the running Factory environment.';
        return `<li>${status}<code>${esc(name)}</code><span>${detail}</span></li>`;
      })
      .join('');
    return `
          <p>${esc(provider.message)}</p>
          ${antigravityGuidance(provider, esc)}
          <div data-provider-environment><strong>Optional API-key variables</strong><p>Set the variable in the project's .env or deployment secrets to use an API key.</p><ul>${environment}</ul></div>
          ${openAiAuthentication(provider)}
          ${providerActions(provider)}
          ${setupGuidance(provider, esc)}
          <p data-provider-result="${provider.id}" role="status"></p>
          ${provider.checkedAt ? `<small class="muted">Last checked ${esc(new Date(provider.checkedAt).toLocaleString())}</small>` : ''}
          ${provider.models.length ? `<div data-provider-models>${provider.models.map((model) => `<label data-provider-model><input type="checkbox" name="enabled:${esc(model.id)}" value="true"${model.enabled ? ' checked' : ''} /><span>${esc(model.name)}<small>${esc(model.id)}</small><small data-model-availability="${esc(model.id)}">${esc(model.availability.reason)}</small></span></label>`).join('')}</div>` : '<p>Models will appear here after installation and sign-in are confirmed.</p>'}
          <div data-provider-thresholds><label class="field">Warn at remaining %<input name="warning:${provider.id}" type="number" min="0" max="100" step="0.1" required value="${provider.warning}" /></label><label class="field">Disable at remaining %<input name="disable:${provider.id}" type="number" min="0" max="100" step="0.1" required value="${provider.disable}" /></label></div>
          <label data-provider-model><input type="checkbox" name="unmonitored:${provider.id}" value="true"${provider.allowUnmonitored ? ' checked' : ''} /><span>Allow work without quota monitoring<small>Unknown or stale allowance otherwise blocks work. Confirmed exhaustion pauses work unless credit use is enabled and available.</small></span></label>
`;
  }
  function panelVisibility(provider, selected) {
    return provider.id === selected ? '' : ' hidden';
  }
  window.factoryProviderSettings = {
    render(data, esc, saveButton, selected = 'codex') {
      return `<nav data-settings-tabs aria-label="AI providers">${data.providers.map((provider) => `<button type="button" data-provider-tab="${esc(provider.id)}"${provider.id === selected ? ' aria-current="page"' : ''}>${esc(provider.name)}</button>`).join('')}</nav><form data-settings-form>${data.providers
        .map(
          (provider) => `
        <fieldset aria-label="${esc(provider.name)}" data-provider="${provider.id}"${panelVisibility(provider, selected)}${data.readOnly ? ' disabled' : ''}>
          <label class="provider-enable"><input type="checkbox" data-provider-enabled="${provider.id}"${provider.active ? ' checked' : ''} />Enabled</label>
          <div data-provider-configuration="${provider.id}"${provider.active ? '' : ' hidden'}>
            ${providerConfiguration(provider, esc)}
          </div>
        </fieldset>`
        )
        .join(
          ''
        )}<p>Provider changes apply immediately. Save model and quota settings below.</p>${data.readOnly ? '<p>Open the owning Factory server to change these settings.</p>' : saveButton}</form>`;
    },
    selectTab(container, selected) {
      for (const tab of container.querySelectorAll('[data-provider-tab]')) {
        if (tab.dataset.providerTab === selected) tab.setAttribute('aria-current', 'page');
        else tab.removeAttribute('aria-current');
      }
      for (const panel of container.querySelectorAll('[data-provider]'))
        panel.hidden = panel.dataset.provider !== selected;
    },
    input(data, fields) {
      return {
        revision: data.revision,
        providers: Object.fromEntries(
          data.providers.map((provider) => [
            provider.id,
            {
              enabled: provider.models
                .filter((model) => fields['enabled:' + model.id] === 'true')
                .map((model) => model.id),
              warning: Number(fields['warning:' + provider.id]),
              disable: Number(fields['disable:' + provider.id]),
              ...(provider.id === 'codex'
                ? {
                    useProjectApiKey: fields['useProjectApiKey:codex'] === 'true',
                    allowCredits: fields['allowCredits:codex'] === 'true',
                  }
                : {}),
              allowUnmonitored: fields['unmonitored:' + provider.id] === 'true',
            },
          ])
        ),
      };
    },
  };
  let bannerSequence = 0;
  function providerWarning(provider) {
    const reasons = new Set(
      provider.models
        .filter((model) => model.enabled && !['available', 'unmonitored'].includes(model.availability.status))
        .map((model) => model.availability.reason)
    );
    return reasons.size ? `${provider.name}: ${[...reasons].join(' ')}` : '';
  }
  function renderBanner(providers) {
    const banner = document.getElementById('provider-status-banner');
    if (!banner) return;
    const messages = providers
      .filter((provider) => provider.active)
      .map(providerWarning)
      .filter(Boolean);
    banner.hidden = !messages.length;
    banner.querySelector('[data-provider-status-text]').textContent = messages.join(' · ');
  }
  function statusUrl() {
    const machine = document.querySelector('#openai-dialog[open]')?.dataset.machine;
    return '/api/ai-provider-status' + (machine ? '?panel=' + encodeURIComponent(machine) : '');
  }
  function renderStatus(data) {
    renderBanner(data.providers);
    if (data.panel) window.dispatchEvent(new CustomEvent('factory-openai-panel', { detail: data.panel }));
    if (data.openAi) window.dispatchEvent(new CustomEvent('factory-openai-status', { detail: data.openAi }));
  }
  async function updateBanner() {
    if (!document.getElementById('provider-status-banner') || document.hidden) return;
    const ticket = ++bannerSequence;
    try {
      const response = await fetch(statusUrl());
      if (!response.ok) return;
      const data = await response.json();
      if (ticket === bannerSequence) renderStatus(data);
    } catch {
      /* Retain the last observed warning while disconnected. */
    }
  }
  window.addEventListener('factory-provider-settings-saved', (event) => {
    if (!event.detail) return void updateBanner();
    bannerSequence++;
    renderBanner(event.detail);
  });
  function watchProviders() {
    setInterval(() => void updateBanner(), 10000);
    void updateBanner();
  }
  const ready = window.factoryIssueStartup?.ready;
  if (ready) void ready.then(watchProviders);
  else watchProviders();
})();
