(() => {
  'use strict';
  const pages = [
    ['general', 'General'],
    ['setup', 'Setup guide'],
    ['issues', 'Issues'],
    ['flow', 'Flow'],
    ['skills', 'Skills'],
    ['app', 'App'],
    ['lifecycle', 'Issue Lifecycle'],
    ['git', 'Git'],
    ['github', 'GitHub'],
    ['data-connections', 'Data Connections'],
    ['storage', 'Data Storage'],
    ['providers', 'AI providers'],
    ['merge-repairs', 'Merge Repairs'],
    ['prompts', 'Prompts'],
    ['hotkeys', 'Hotkeys'],
  ];
  const connections = {
    'git-storage': ['git', 'Git', 'connection'],
    postgres: ['postgres', 'Postgres', 'connection'],
    s3: ['s3', 'S3', 'bucket'],
    dynamodb: ['dynamodb', 'DynamoDB', 'table'],
  };
  const connectionTabs = [
    ['postgres', 'Postgres'],
    ['s3', 'S3'],
    ['dynamodb', 'DynamoDB'],
  ];
  const connectionPages = new Set(connectionTabs.map(([id]) => id));
  const storageTabs = [
    ['storage', 'Issues'],
    ['storage-artifacts', 'Artifacts'],
    ['storage-coordination', 'Coordination'],
  ];
  const storagePages = new Set(storageTabs.map(([id]) => id));
  const pageLabels = new Map([...pages, ['git-storage', 'Git storage'], ['asset-storage', 'Artifact Storage']]);
  const connectionLink = (id, label, artifactStore) =>
    `<button type="button" class="small-button" data-settings-page="${id}"${artifactStore ? ` data-artifact-store="${esc(artifactStore)}"` : ''}>${label} →</button>`;
  const esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  const pre = (value) => `<pre>${esc(typeof value === 'string' ? value : JSON.stringify(value, null, 2))}</pre>`;
  const source = (value) => `<small class="muted" data-settings-source>Source · ${esc(value)}</small>`;
  const saveButton =
    '<div data-settings-save><button class="primary-button" type="submit">Save</button><span data-settings-status role="status"></span></div>';
  const promptNames = {
    project: 'Project chat prompts',
    issue: 'Issue chat prompts',
    report: 'Report chat prompts',
    investigation: 'Investigation chat prompts',
  };
  const hotkeyNames = {
    dictateHot: 'Dictate HOT',
    dictateCold: 'Dictate COLD',
    newNote: 'New Note',
    newIssue: 'New Issue',
  };

  function createSetupGuide() {
    const providers = [
      ['OpenAI', 'Codex CLI', 'codex login', 'FACTORY_OPENAI_API_KEY'],
      ['Anthropic', 'Claude Code', 'claude auth login', 'FACTORY_ANTHROPIC_API_KEY'],
      ['Google', 'Gemini CLI', 'gemini', 'FACTORY_GEMINI_API_KEY'],
    ];
    const steps = ['AI providers', 'Database', 'Storage', 'Review'];
    const choices = { provider: 0, method: 0, database: 0 };
    let step = 0;
    const link = connectionLink;
    function options(name, label, labels) {
      return `<div data-setup-options role="group" aria-label="${label}">${labels.map((text, i) => `<button type="button" data-guide-choice="${name}" value="${i}" aria-pressed="${choices[name] === i}">${text}</button>`).join('')}</div>`;
    }
    const ids = ['codex', 'anthropic', 'google'];
    const cli = new Map();
    let settings;
    const selected = () => settings?.providers?.find((p) => p.id === ids[choices.provider]);
    function action(name, label, disabled = false) {
      return `<button type="button" class="small-button" data-guide-action="${name}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
    }
    function cliTools(provider, agent, enabled) {
      const result = cli.get(provider.id);
      const setup = result?.setup;
      const install =
        setup?.step === 'install'
          ? `<p>${esc(setup.prerequisite || 'Install for the Factory user, then check again.')}</p>
        <pre>${esc(setup.command)}</pre>
        ${setup.canInstall && settings.terminalAvailable ? action('install', 'Install ' + agent + ' in Terminal', !enabled) : ''}`
          : '';
      return `<div data-setup-summary><strong>${agent} · Factory host</strong>
        <p>${esc(result?.message || 'Check whether Factory can run the CLI before connecting.')}</p>
        ${action('check-cli', 'Check ' + agent, !enabled)} ${install}</div>`;
    }
    function keyTools(provider, key, enabled) {
      const present = provider.environmentVariables?.find((v) => v.name === key)?.present;
      const status = present === undefined ? 'Unknown' : present ? 'Found' : 'Missing';
      return `<strong><code>${key}</code> · ${status}</strong>
        <p>Set the key in the project’s private <code>.env</code> or scoped deployment secrets. Restart after changing the process environment.</p>
        ${action('recheck', 'Recheck environment')} ${action('test-key', 'Test API key', !present || !enabled)}
        <p>Tests model-list access on the Factory host without sending a prompt. Keep the key out of chat and source control.</p>
        ${provider.id === 'codex' ? '<p>Enable <strong>Use project API key when available</strong> in AI providers to use this key. API usage is billed separately from ChatGPT.</p>' : ''}`;
    }
    let signIn;
    let browserLoginAvailable;
    function chatLogin(enabled, keyActive) {
      if (signIn)
        return `<strong>Waiting for ChatGPT sign-in</strong>
        <p>If a new tab didn’t open, <a href="${esc(signIn.authUrl)}" target="_blank" rel="noopener noreferrer">continue on OpenAI</a>.</p>
        ${action('login-status', 'Check sign-in')} ${action('cancel-login', 'Cancel sign-in')}`;
      return `<p>OpenAI will open in a new tab. Return here after signing in.</p>
        ${action('login', 'Sign in with ChatGPT', !enabled)}
        ${keyActive ? '' : action('refresh', 'Check sign-in', !enabled)}`;
    }
    async function checkLogin(post, action, polling = false) {
      const current = signIn;
      const result = await post('/api/ai-provider-action', {
        provider: 'codex',
        action,
        loginId: current.loginId,
      });
      if (signIn !== current) return;
      if (polling && result.status === 'pending') return null;
      if (result.status !== 'pending') signIn = undefined;
      return result.message;
    }
    function loginTools(provider, agent, login, enabled) {
      const keyActive = provider.environmentVariables?.some((v) => v.present) && provider.useProjectApiKey !== false;
      const warning =
        provider.id === 'codex'
          ? 'Turn off <strong>Use project API key when available</strong> in AI providers and save to use ChatGPT.'
          : 'The environment key takes priority. Remove it from the Factory environment before checking your login.';
      const notice = keyActive ? '<p data-setup-notice>' + warning + '</p>' : '';
      if (provider.id === 'codex' && browserLoginAvailable) return chatLogin(enabled, keyActive) + notice;
      return `<strong>Sign in with ${provider.id === 'codex' ? 'ChatGPT' : agent}</strong>
        <p>${settings.terminalAvailable ? 'Open Terminal to run' : 'On the Factory host, run'} <code>${login}</code> and complete the sign-in prompts.</p>
        ${settings.terminalAvailable ? action('login', 'Sign in with ' + agent, !enabled) : ''}
        ${action('refresh', 'Check sign-in', !enabled || keyActive)}
        ${notice}`;
    }
    function ai() {
      const [name, agent, login, key] = providers[choices.provider];
      const provider = selected();
      const enabled = provider?.active && !settings.readOnly;
      const hosted = provider?.id === 'codex' && window.openFactoryConnection;
      const fallback = `<p>Provider status unavailable. ${choices.method ? 'Configure <code>' + key + '</code> in the private project environment.' : 'Run <code>' + login + '</code> on the Factory host.'}</p>${action('recheck', 'Retry provider status')}`;
      return `<h3>Connect an AI provider</h3>
        ${options(
          'provider',
          'Provider',
          providers.map((p) => p[0])
        )}
        ${provider && !provider.active ? action('enable', 'Enable ' + name, settings.readOnly) : ''}
        ${provider ? cliTools(provider, agent, enabled) : ''}
        ${options('method', 'Authentication', ['Sign in', 'API key via environment'])}
        ${!provider ? fallback : choices.method ? keyTools(provider, key, enabled) : hosted ? '' : loginTools(provider, agent, login, enabled)}
        ${hosted ? action('operator', choices.method ? 'Check selected machine’s API key' : 'Sign in with ChatGPT', !enabled) : ''}
        <p data-guide-result role="status"></p>
        <p>Choose which models to enable and save in AI providers.</p>
        ${link('providers', 'Open AI providers')}`;
    }
    async function perform(name, post, request) {
      const provider = selected();
      if (name === 'login-status' || name === 'cancel-login') return checkLogin(post, name);
      if (name === 'operator') {
        await window.openFactoryConnection(!choices.method);
        return '';
      }
      if (name === 'recheck') {
        settings = await request('/api/ai-providers');
        return 'Provider settings refreshed.';
      }
      if (name === 'enable') {
        settings = await post('/api/ai-provider-enabled', {
          provider: provider.id,
          active: true,
          revision: settings.revision,
        });
        window.dispatchEvent(new CustomEvent('factory-provider-settings-saved', { detail: settings.providers }));
        return provider.name + ' enabled.';
      }
      const result = await post('/api/ai-provider-action', { provider: provider.id, action: name });
      if (name === 'refresh') {
        settings = result;
        window.dispatchEvent(new Event('factory-provider-settings-saved'));
        return selected().message;
      }
      if (name === 'install') cli.delete(provider.id);
      if (name === 'login' && result.authUrl) {
        if (new URL(result.authUrl).origin !== 'https://auth.openai.com')
          throw Error('Unexpected OpenAI sign-in address.');
        signIn = result;
        window.open(result.authUrl, '_blank', 'noopener,noreferrer');
        return result.message;
      }
      if (typeof result.installed === 'boolean') cli.set(provider.id, result);
      return result.message;
    }
    function database(registry) {
      const local = registry?.mode === 'local';
      return `<h3>Do you need Postgres?</h3><p>Postgres is optional. ${local ? 'Factory uses local files. You can prepare a connection now. Switching to shared storage requires a separate migration.' : 'Git can handle all three kinds of data.'}</p>
        ${options('database', 'Optional database', ['Skip Postgres', 'Connect Postgres'])}
        ${
          choices.database
            ? `<ol><li>Set <code>FACTORY_STORAGE_POSTGRES_URL</code> on the Factory host for a dedicated database. Use different variable names for additional databases.</li>
        <li>In Postgres, add a connection, name it and save. Choose <strong>Test connection</strong> to verify access.</li>
        ${local ? '' : '<li>Choose what to save there in Storage.</li>'}</ol>${link('postgres', 'Open Postgres')}`
            : ''
        }`;
    }
    function current(registry) {
      if (!registry?.profiles || !registry.stores)
        return '<p data-setup-notice>Couldn’t read storage settings. You can still explore the guide.</p>';
      const profile = registry.profiles.find((p) => p.id === registry.profileDefault);
      const label = (id) => esc(registry.stores.find((store) => store.id === id)?.label ?? id ?? 'Unspecified');
      return `<div data-setup-summary><strong>Current storage</strong><dl><dt>Issues</dt><dd>${label(profile?.issueStore)}</dd><dt>Artifacts</dt><dd>${label(profile?.artifactStore)}</dd>
        <dt>Coordination</dt><dd>${label(registry.coordination)}</dd></dl>
        ${registry.unavailable ? '<p data-setup-notice>Shared storage is unavailable. Check the connection before starting work.</p>' : ''}</div>`;
    }
    function storage(registry) {
      return `<h3>Choose where work is saved</h3>${current(registry)}
        ${
          registry?.mode === 'local'
            ? '<p>Adding connections keeps your data local. Switching to shared storage requires a separate migration.</p>'
            : '<p>Add and test connections first. Each service can have several named connections.</p>'
        }
        <div data-storage-links>${Object.entries(connections)
          .map(([id, [, label]]) => link(id, label))
          .join('')}</div>
        <p>Git and Postgres support everything. DynamoDB supports issues and coordination. S3 holds artifacts such as screenshots and reports.</p>
        <p>Choose a dedicated branch for Git. Check it before importing archived issues.</p>
        <p>Choose the defaults for new issues. Existing issues keep their files and records where they are. Changing coordination requires a checked transfer.</p>${link('storage', 'Open Storage')}`;
    }
    function review(registry) {
      return `<h3>Check your setup</h3><p>These are your tutorial choices. Only changes saved in settings take effect.</p>
        <ol><li>Confirm ${providers[choices.provider][0]} has a usable model with ${choices.method ? 'an API key' : 'your login'}. ${link('providers', 'Check providers')}</li>
        ${choices.database ? '<li>Verify the Postgres connection before selecting the database in a profile. ' + link('postgres', 'Check Postgres') + '</li>' : ''}
        <li>Check where issues, artifacts and coordination are saved. ${link('storage', 'Check storage')}</li></ol>${current(registry)}
        <p>When you create an issue, check its folder and storage profile before starting work.</p>`;
    }
    function render(registry) {
      return `<section data-setup-guide><nav aria-label="Setup steps">${steps.map((label, i) => `<button type="button" data-guide-step-tab data-guide-step="${i}" ${step === i ? 'aria-current="step"' : ''}>${i + 1}. ${label}</button>`).join('')}</nav>
        ${[ai, database, storage, review][step](registry)}
        <footer><button type="button" class="small-button" data-guide-step="${step - 1}" ${step === 0 ? 'disabled' : ''}>Back</button>
        <span data-guide-count>Step ${step + 1} of ${steps.length}</span>
        ${step === steps.length - 1 ? '<button type="button" class="primary-button" data-settings-close>Finish</button>' : `<button type="button" class="primary-button" data-guide-step="${step + 1}">Next · ${steps[step + 1]}</button>`}</footer>
        <small>Select Setup guide in the sidebar to return to this step.</small></section>`;
    }
    return {
      render,
      perform,
      checkLogin,
      setProviders(value) {
        browserLoginAvailable = value?.browserLoginAvailable;
        settings = value;
      },
      change(button) {
        if (button.dataset.guideChoice) choices[button.dataset.guideChoice] = Number(button.value);
        else step = Number(button.dataset.guideStep);
      },
    };
  }

  window.createProjectSettingsUI = ({ markdownEditor, request, changed, visibilityChanged = () => {} }) => {
    const view = document.getElementById('project-settings-view');
    const workspace = document.getElementById('app');
    const header = document.querySelector('.factory-header');
    let returnFocus;
    let pendingProviderSetup = null;
    let providerTab = 'codex';
    const content = document.getElementById('project-settings-content');
    const error = document.getElementById('project-settings-error');
    const unsaved = document.getElementById('settings-unsaved-dialog');
    let page = null;
    let data = null;
    let baseline = '';
    let savedStoreConfiguration = '';
    let busy = false;
    let pending = null;
    let sequence = 0;
    const resetPrompts = new Set();
    const verifiedPostgresStores = new Set();
    const postgresSetupMessages = new Map();
    const post = (path, value) =>
      request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Factory-Action': 'manual' },
        body: JSON.stringify(value),
      });
    const issueStoreUI = window.createIssueStoreUI({ request });
    const form = () => content.querySelector('[data-settings-form]');
    const values = () =>
      Object.fromEntries(
        [...content.querySelectorAll('[data-settings-form]')].flatMap((element) => [...new FormData(element)])
      );
    const snapshot = () => JSON.stringify([values(), [...resetPrompts]]);
    let library;
    const dirty = () => (library ? library.dirty() : baseline !== snapshot());
    function showError(message = '') {
      error.textContent = message;
      error.hidden = !message;
    }
    function settingsUrl(value, artifactStore = null) {
      const url = new URL(location.href);
      url.searchParams.delete('connection');
      url.searchParams.delete('artifactStore');
      if (value) url.searchParams.set('settings', connectionPages.has(value) ? 'data-connections' : value);
      else url.searchParams.delete('settings');
      if (connectionPages.has(value) && value !== 'postgres') url.searchParams.set('connection', value);
      if (value === 'asset-storage' && artifactStore) url.searchParams.set('artifactStore', artifactStore);
      return url;
    }
    function updateUrl(value, artifactStore) {
      history.replaceState(null, '', settingsUrl(value, artifactStore));
    }
    function pageUrl(value) {
      const url = settingsUrl(value);
      return url.pathname + url.search + url.hash;
    }
    function sectionPage() {
      if (connectionPages.has(page)) return 'data-connections';
      if (page === 'git-storage') return 'git';
      if (storagePages.has(page)) return 'storage';
      return page;
    }
    function settingsTabs(tabs, label) {
      return `<nav aria-label="${label}" data-settings-tabs>${tabs.map(settingsTab).join('')}</nav>`;
    }
    function settingsTab([id, label]) {
      return `<a href="${esc(pageUrl(id))}" data-settings-page="${id}"${id === page ? ' aria-current="page"' : ''}>${label}</a>`;
    }
    function navigation() {
      const section = sectionPage();
      document.getElementById('settings-navigation').innerHTML = pages
        .map(
          ([id, label]) =>
            `<a href="${esc(pageUrl(id))}" data-settings-page="${id}"${id === section ? ' aria-current="page"' : ''}>${label}</a>`
        )
        .join('');
    }
    function renderGeneral() {
      return `<p>New to Factory? <button type="button" class="small-button" data-settings-page="setup">Start setup guide →</button></p><form data-settings-form>
        <label class="field">Project name<input type="text" name="projectName" maxlength="100" placeholder="${esc(data.folderName)}" value="${esc(data.projectName)}" aria-describedby="project-name-help"></label>
        <p id="project-name-help">Leave blank to use the project folder name.</p>
        <label data-settings-switch><input name="autoRestart" type="checkbox" role="switch" aria-describedby="auto-restart-help"${data.autoRestart ? ' checked' : ''} /> Auto-restart</label>
        <p id="auto-restart-help">Factory drains running work and restarts after the installed checkout contains the confirmed issue or batch merge on its target branch. Dependencies that require a restart always trigger a pull and restart, even when this setting is off.</p>
        ${
          data.updateSupported === false
            ? ''
            : `<label data-settings-switch><input name="update" type="checkbox" role="switch" aria-describedby="update-help"${data.update ? ' checked' : ''} /> Update</label>
        <p id="update-help">Factory checks for updates when no work can start and restarts when a newer commit is available.</p>`
        }
        ${renderRunCapacity()}
        ${renderNotesFolder()}
        ${saveButton}
      </form>`;
    }
    function renderNotesFolder() {
      const { folder, error } = data.localNotes;
      if (folder === undefined) return `<p role="alert">Local notes unavailable. ${esc(error)}</p>`;
      return `<section>
        <label class="field">Local notes folder<input name="notesFolder" type="text" value="${esc(folder)}" aria-describedby="notes-folder-help" placeholder="Default (.local-notes)"></label>
        <p id="notes-folder-help">Enter an existing folder’s absolute path on this Factory host. Leave blank to use the primary worktree’s .local-notes folder.</p>
        <label data-settings-switch><input type="checkbox" name="mergeNotes"> Merge existing notes into this folder</label>
        <p>Switching leaves the original notes in place. Merging also copies them to the new folder.</p>
        ${error ? `<p role="alert">${esc(error)}</p>` : ''}
      </section>`;
    }
    function renderRunCapacity() {
      const capacity = data.runCapacity;
      return `<section aria-label="Run capacity"><h3>Run capacity</h3>${
        capacity
          ? `<p data-saved-run-capacity>Saved limit · ${esc(capacity.limit ?? 'Unlimited')}</p>
             <label class="field">Simultaneous issue runs<input type="number" min="1" step="1" name="limit" placeholder="Unlimited" aria-describedby="run-capacity-help" value="${esc(capacity.limit)}"></label>
             <p id="run-capacity-help">Leave blank for no limit. The limit applies across runners using this project’s Coordination store.</p>`
          : `<p role="status">Run capacity unavailable${data.runCapacityError ? ' · ' + esc(data.runCapacityError) : '.'}</p>`
      }</section>`;
    }
    function renderIssues() {
      if (data.kind === 'plain')
        return '<p>No project folder.md exists yet.</p><button type="button" data-settings-create>Create project defaults</button>';
      const fields = (keys) =>
        data.fields
          .filter(({ key }) => keys.includes(key))
          .map((field) => window.factorySettingField(field, data.settings[field.key], 'settings'))
          .join('');
      return `<p>Project defaults are inherited by folders and issues unless overridden.</p><form data-settings-form>
        <section><h3>Issue Defaults</h3><div class="folder-settings-fields">${fields(['storage_profile', 'branch', 'skill', 'model', 'effort'])}</div></section>
        <section><h3>Auto-group default</h3><div class="folder-settings-fields">${fields(['selection_strategy'])}</div></section>
        ${source(data.path || 'folder.md')}${saveButton}</form>`;
    }
    function humanPolicyText(policy) {
      const policyText = [
        'Required human input is checked before dependent work proceeds.',
        policy.require_explicit_acceptance ? 'Closing a fixed issue requires explicit user acceptance.' : '',
        !policy.manual_checks_before_commit ? 'Local progress commits can retain outstanding human checks.' : '',
        'Each issue keeps its own requests and approvals. There is no policy preset selector.',
      ].filter(Boolean);
      return policyText.map((text) => `<p>${text}</p>`).join('');
    }
    function renderLifecycle() {
      const { lifecycle } = data;
      return `<h3>Lifecycle configuration</h3><p>${esc(lifecycle.path)}</p><button class="small-button" type="button" data-settings-action="open-lifecycle"${lifecycle.present ? '' : ' disabled'}>Open file</button><p>Project override · ${esc(lifecycle.overridePath)} · ${lifecycle.overrideExists ? 'Present' : 'Absent'}</p>${source(lifecycle.effectiveSource)}<details><summary>Effective configuration</summary>${pre(lifecycle.content)}</details><h3>Effective labels</h3>${lifecycle.labels.map((label) => `<p>${esc(label.role)} · ${esc(label.state)} · ${esc(label.meaning)}${source(label.source)}</p>`).join('')}${!lifecycle.present ? '<button class="small-button" type="button" data-settings-initialize>Initialize lifecycle configuration</button>' : ''}<h3>Human input</h3>${humanPolicyText(data.humanInputPolicy)}<button type="button" class="file-link" data-settings-action="open-policy">${esc(data.humanInputSource)}</button>`;
    }
    function references(connection) {
      return `<ul data-settings-references>${connection.references.map((ref) => `<li><code>${esc(ref.name)}</code> · ${ref.available ? 'Available' : 'Unavailable'}${source(ref.source)}</li>`).join('')}</ul>`;
    }
    function renderGitHub() {
      const git = data.git;
      return `<section aria-label="GitHub App connection">
        <h3>GitHub App connection</h3>
        <p>Environment variables on the Factory host</p>
        ${references(git)}
        <button class="small-button" type="button" data-settings-action="test-git">Test GitHub connection</button>
        <p data-connection-result role="status"></p>
        <details><summary>Required GitHub App permissions</summary>${pre(git.permissionsRequired)}</details>
        </section>
        <h3>Repository and pull requests</h3>
        <form data-settings-form>
        <label class="field">Repository<input name="repository" value="${esc(git.repository)}" placeholder="owner/name" required></label>
        <label class="field">Default PR target<input name="target" value="${esc(git.target)}" placeholder="Branch name"></label>
        ${saveButton}</form>
        <section aria-label="GitHub Issues">
        <h3>GitHub Issues</h3>
        <p>Check whether <code>FACTORY_GITHUB_ISSUES_TOKEN</code> can read issues from ${git.repository ? esc(git.repository) : 'the saved repository'}.</p>
        <button class="small-button" type="button" data-settings-action="test-github-issues">Check GitHub Issues access</button>
        <p data-connection-result role="status"></p>
        </section>`;
    }
    function renderGit() {
      const git = data.git;
      return `<h3>Checkout</h3>
        <p>Factory checkout branch · ${esc(git.checkoutBranch === '' ? 'Detached HEAD' : (git.checkoutBranch ?? 'Unavailable'))}</p>
        <p>Remote · ${esc(git.remote)}</p>
        ${connectionLink('github', 'Manage GitHub repository and pull requests')}
        ${connectionLink('git-storage', 'Manage Git storage connections')}
        <h3>Maintenance</h3><p>Each operation opens its existing Admin preview and confirmation.</p><div data-settings-operations>${[
          ['admin-prune-worktrees', 'Prune Worktrees'],
          ['admin-remote-open', 'Clean up remote branches'],
          ['admin-local-open', 'Clean up local branches'],
          ['admin-archive-open', 'Delete archived issues'],
        ]
          .map(
            ([id, label]) =>
              `<button class="small-button" type="button" data-settings-maintenance="${id}">${label}</button>`
          )
          .join('')}</div><a href="/?projectTab=admin" data-settings-admin>Open Admin</a>`;
    }
    function storeField(store, key, label) {
      const readonly = key === 'schema' || (key !== 'label' && !store.unsaved);
      const required = ['label', 'urlEnv', 'userEnv', 'passwordEnv', 'table', 'bucketEnv', 'regionEnv'].includes(key);
      let pattern = '';
      if (key.endsWith('Env')) {
        const suffix = key.slice(0, -3).toUpperCase();
        pattern =
          store.kind === 'postgres'
            ? ` pattern="FACTORY_[A-Z0-9_]+_${suffix}" title="Use a FACTORY_ variable ending in _${suffix}"`
            : ' pattern="[A-Z][A-Z0-9_]*" title="Enter an environment variable name"';
      }
      return `<label class="field">${esc(label)}<input${required ? ' required' : ''}${pattern} name="store:${esc(store.id)}:${key}" value="${esc(store[key] || '')}"${readonly ? ' readonly' : ''} /></label>`;
    }
    function configuredStore(store) {
      const fields = {
        postgres: [
          ['urlEnv', 'Database URL variable'],
          ['userEnv', 'Username variable'],
          ['passwordEnv', 'Password variable'],
          ['schema', 'Schema'],
        ],
        dynamodb: [
          ['table', 'Table'],
          ['region', 'Region'],
        ],
        s3: [
          store.bucket ? ['bucket', 'Bucket name'] : ['bucketEnv', 'Bucket name variable'],
          store.region ? ['region', 'AWS region'] : ['regionEnv', 'AWS region variable'],
          ['prefix', 'Prefix (optional)'],
        ],
        git: [
          ['remote', 'Remote'],
          ['branch', 'Storage branch'],
        ],
        files: [],
      }[store.kind];
      const connectionCheck = store.kind === 'postgres' ? postgresConnectionCheck(store) : storeConnectionCheck(store);
      const controls = store.unsaved ? draftConnectionCheck(store) : connectionCheck;
      const remove = store.kind === 'files' ? '' : removeConnectionButton(store);
      const body = `<fieldset data-store-check><legend>${esc(store.label)}</legend>${storeField(store, 'label', 'Name')}${fields.map(([key, label]) => storeField(store, key, label)).join('')}${controls}${store.unsaved ? remove : ''}</fieldset>`;
      if (store.unsaved || store.kind === 'files') return body;
      return `<div data-connection-row><details data-saved-connection><summary>${esc(store.label)}</summary>${body}</details>${remove}</div>`;
    }
    function draftConnectionCheck(store) {
      if (store.kind === 'files') return '';
      return `<button type="button" class="small-button" data-test-draft-connection="${esc(store.id)}">Test connection</button><p data-store-result role="status"></p>`;
    }
    function removeConnectionButton(store) {
      return `<button type="button" data-remove-connection="${esc(store.id)}" aria-label="Remove ${esc(store.label)}">×</button>`;
    }
    function storeConnectionCheck(store) {
      const id = esc(store.id);
      return `${store.references?.length ? references(store) : ''}<button type="button" class="small-button" data-store-test="${id}">Test connection</button>${store.kind === 's3' ? `<button type="button" class="small-button" data-browse-artifact-store="${id}">Browse stored artifacts</button>` : ''}<p data-store-result="${id}" role="status"></p>`;
    }
    function postgresConnectionCheck(store) {
      return `<section data-postgres-setup>${store.references?.length ? references(store) : ''}${postgresTestButton(store)}</section>`;
    }
    function postgresTestButton(store) {
      return `<button type="button" class="small-button" data-postgres-server-test="${esc(store.id)}">Test connection</button><p data-postgres-server-result role="status"></p>`;
    }
    function postgresDatabaseTools(store) {
      const id = esc(store.id);
      return `<details data-saved-connection><summary>${esc(store.label)}</summary>
        <fieldset data-postgres-setup data-postgres-store="${id}"><legend>${esc(store.label)}</legend>
        ${postgresTestButton(store)}
        <button type="button" class="small-button" data-postgres-create="${id}"${verifiedPostgresStores.has(store.id) ? '' : ' disabled'}>Create database and prepare Coordination</button>
        <p data-postgres-create-result role="status">${esc(postgresSetupMessages.get(store.id) || '')}</p>
        <section data-store-usage><h4>Disk usage</h4><button type="button" class="small-button" data-store-usage-refresh="${id}">Refresh</button><p data-store-usage-status role="status"></p><ul data-store-usage-tables></ul></section>
        </fieldset></details>`;
    }
    function renderPostgresMaintenance() {
      const stores = data.storeRegistry.stores.filter((store) => store.kind === 'postgres');
      if (!stores.length) return '';
      return `<details data-postgres-maintenance><summary>Postgres database setup and disk usage</summary>${stores.map(postgresDatabaseTools).join('')}</details>`;
    }
    function storeOptions(role, selected, retired = false) {
      const registry = data.storeRegistry;
      return registry.stores
        .filter(
          (store) =>
            store.roles.includes(role) &&
            ((retired && store.id === selected) ||
              (registry.mode === 'local' ? store.kind === 'files' : store.kind !== 'files'))
        )
        .map(
          (store) =>
            `<option value="${esc(store.id)}"${store.id === selected ? ' selected' : ''}>${esc(store.label)} · ${esc(store.kind === 'files' ? 'Local files' : connections[store.kind === 'git' ? 'git-storage' : store.kind][1])}</option>`
        )
        .join('');
    }
    function roleChoice(role, label, selected) {
      const key = role === 'artifact' ? 'artifacts' : role;
      if (role === 'coordination')
        return `<div data-store-check><label class="field" for="settings-coordination-store">${label}</label><div data-coordination-store-choice><select id="settings-coordination-store" name="role:${key}" required><option value="">Choose a connection</option>${storeOptions(role, selected)}</select><button type="button" class="small-button" data-store-test-role="coordination">Test connection</button></div><p data-store-result role="status"></p></div>`;
      return `<label class="field">${label}<select name="role:${key}" required><option value="">Choose a connection</option>${storeOptions(role, selected)}</select></label>`;
    }
    function connectionChoice(profile, role, label, help) {
      const key = role + 'Store';
      return `<label class="field"><span>${label}<small>${help}</small></span><select name="profile:${esc(profile.id)}:${key}" required><option value="">Choose a connection</option>${storeOptions(role, profile[key], profile.retired)}</select></label>`;
    }
    function pair(profile) {
      return (
        connectionChoice(profile, 'issue', 'Issues', 'Titles, descriptions and work history') +
        connectionChoice(profile, 'artifact', 'Artifacts', 'Reports, screenshots, logs and attachments')
      );
    }
    function configuredProfile(profile) {
      const current = profile.id === data.storeRegistry.profileDefault;
      return `<fieldset data-storage-profile="${esc(profile.id)}"><legend>${esc(profile.label)}${current ? ' · Default' : ''}</legend>
        <label class="field">Profile name<input name="profile:${esc(profile.id)}:label" value="${esc(profile.label)}" required maxlength="100"></label>
        ${current ? '' : pair(profile)}
        <label class="field">Available for new selections<select name="profile:${esc(profile.id)}:retired"><option value="false"${profile.retired ? '' : ' selected'}>Available</option><option value="true"${profile.retired ? ' selected' : ''}>Retired</option></select></label></fieldset>`;
    }
    function recovery(registry) {
      const pending = (registry.pendingMigrations || [])
        .map(storageMoveSummary)
        .concat((registry.pendingUpdates || []).map(storageUpdateSummary))
        .join('');
      return (
        pendingDeletions(registry) +
        `<details data-storage-recovery ${pending ? 'open' : ''}><summary>${pending ? 'Transfers need attention' : 'Transfer history and recovery'}</summary>
      <p>If a transfer or save was interrupted, check for work you can resume.</p>
      <button type="button" class="small-button" data-store-discover>Check for interrupted transfers</button>
      <p data-store-discovery-status role="status"></p><div data-pending-storage-moves>${pending}</div></details>`
      );
    }
    function renderStoreSettings() {
      const registry = data.storeRegistry;
      const current = registry.profiles.find((p) => p.id === registry.profileDefault);
      if (!current) return '<p>Storage settings unavailable. Check your connections.</p>';
      const bucket = registry.stores.find((store) => store.id === current.artifactStore && store.kind === 's3');
      const profiles = registry.profiles
        .filter((p) => !p.retired)
        .map((p) => `<option value="${esc(p.id)}"${current === p ? ' selected' : ''}>${esc(p.label)}</option>`)
        .join('');
      return `${settingsTabs(storageTabs, 'Data Storage')}
        <form data-settings-form data-store-settings>
        <section data-storage-choices${hiddenOnOtherPage('storage')}>
        ${connectionChoice(current, 'issue', 'Issue storage', 'Default for new issue records')}
        ${manageStorageConnection('profile:' + current.id + ':issueStore')}
        </section>
        <section data-storage-choices${hiddenOnOtherPage('storage-artifacts')}>
        ${connectionChoice(current, 'artifact', 'Artifact storage', 'Default for new issue artifacts')}
        <div data-storage-links>${manageStorageConnection('profile:' + current.id + ':artifactStore')}
        ${connectionLink('asset-storage', 'Browse stored artifacts', bucket?.id)}</div>
        </section>
        <section data-storage-choices${hiddenOnOtherPage('storage-coordination')}>
        ${roleChoice('coordination', 'Issue coordination<small>Work queue, locks and worker assignments</small>', registry.coordination)}
        ${manageStorageConnection('role:coordination')}
        ${roleChoice('artifact', 'Coordination files', registry.artifacts)}
        ${manageStorageConnection('role:artifacts')}
        <p>Changing coordination moves shared data and requires idle workers.</p>
        </section>
        <details data-storage-advanced${hiddenOnOtherPage('storage')}><summary>Advanced · Storage profiles</summary>
        <label class="field">Default profile<select name="profileDefault" required>${profiles}</select></label>
        <p>A profile pairs issue and artifact storage. Assign other profiles under Issues.</p>
        ${registry.profiles.map(configuredProfile).join('')}<button type="button" class="small-button" data-profile-add>Add profile</button>
        ${
          registry.mode === 'local'
            ? `<h3>Local files</h3>${registry.stores
                .filter((s) => s.kind === 'files')
                .map(configuredStore)
                .join('')}<button type="button" class="small-button" data-store-add>Add local connection</button>`
            : ''
        }
        </details>${saveButton}</form>${recovery(registry)}`;
    }
    function manageStorageConnection(field) {
      if (data.storeRegistry.mode === 'local') return '';
      return `<button type="button" class="small-button" data-manage-storage-connection="${esc(field)}">Manage connection</button>`;
    }
    function openStorageConnection(button) {
      const id = form().elements[button.dataset.manageStorageConnection].value;
      const store = data.storeRegistry.stores.find((store) => store.id === id);
      const entry = Object.entries(connections).find(([, [kind]]) => kind === store?.kind);
      if (entry) select(entry[0]);
    }
    function hiddenOnOtherPage(target) {
      return target === page ? '' : ' hidden';
    }
    function pendingDeletions(registry) {
      return (registry.pendingDeletions || [])
        .map(
          ({ operationId, canPause }) =>
            `<section data-pending-deletion><p>Issue deletion is holding shared changes. ${canPause ? 'Pause deletion to keep the issue and restore shared changes.' : 'Resume cleanup to restore shared changes.'}</p><button type="button" class="small-button" data-store-resume-delete="${esc(operationId)}"${registry.unavailable ? ' disabled' : ''}>Resume deletion</button>${canPause ? ` <button type="button" class="small-button" data-store-pause-delete="${esc(operationId)}"${registry.unavailable ? ' disabled' : ''}>Pause deletion</button>` : ''}</section>`
        )
        .join('');
    }
    function addedStore(kind) {
      const roles =
        kind === 's3'
          ? ['artifact']
          : kind === 'dynamodb'
            ? ['issue', 'coordination']
            : ['issue', 'coordination', 'artifact'];
      return {
        id: 'store-' + crypto.randomUUID(),
        label: 'New ' + kind + ' store',
        kind,
        roles,
        unsaved: true,
        ...(kind === 'postgres' && {
          schema: 'factory',
          urlEnv: 'FACTORY_STORAGE_POSTGRES_URL',
          userEnv: 'FACTORY_STORAGE_POSTGRES_USER',
          passwordEnv: 'FACTORY_STORAGE_POSTGRES_PASSWORD',
        }),
        ...(kind === 'dynamodb' && { table: '', regionEnv: 'AWS_REGION' }),
        ...(kind === 's3' && {
          bucketEnv: 'FACTORY_ARTIFACTS_BUCKET',
          regionEnv: 'FACTORY_ARTIFACTS_BUCKET_REGION',
        }),
        ...(kind === 'git' && { remote: 'origin', branch: 'issue-queue' }),
      };
    }
    function addStore() {
      const original = baseline;
      const fields = values();
      const [kind, title, noun] = connections[page] || ['files', 'local', 'connection'];
      const draft = addedStore(kind);
      draft.label = 'New ' + title + ' ' + noun;
      data.storeRegistry.stores.push(draft);
      if (page === 'storage') refreshProfiles();
      else {
        retainStoreFields(fields);
        render();
        baseline = original;
        for (const key of data.storage?.editableFields || [])
          if (form().elements[key]) form().elements[key].value = fields[key];
      }
      const name = form().elements['store:' + draft.id + ':label'];
      name.focus();
      name.select();
    }
    function retainStoreFields(fields) {
      for (const store of data.storeRegistry.stores)
        for (const [name, value] of Object.entries(fields)) {
          const prefix = `store:${store.id}:`;
          if (!name.startsWith(prefix)) continue;
          const key = name.slice(prefix.length);
          if (!store.unsaved && key !== 'label') continue;
          if (value.trim()) store[key] = value.trim();
          else delete store[key];
        }
    }
    function retainProfile(profile, fields) {
      const prefix = `profile:${profile.id}:`;
      for (const key of ['label', 'issueStore', 'artifactStore'])
        if (Object.hasOwn(fields, prefix + key)) profile[key] = fields[prefix + key].trim();
      if (Object.hasOwn(fields, prefix + 'retired')) profile.retired = fields[prefix + 'retired'] === 'true';
    }
    function retainProfileFields(fields) {
      const registry = data.storeRegistry;
      registry.profileDefault = fields.profileDefault || registry.profileDefault;
      for (const profile of registry.profiles) retainProfile(profile, fields);
    }
    function refreshProfiles() {
      const original = baseline;
      const fields = values();
      retainStoreFields(fields);
      retainProfileFields(fields);
      render();
      baseline = original;
      for (const key of ['role:coordination', 'role:artifacts']) form().elements[key].value = fields[key];
      content.querySelector('[data-storage-advanced]').open = true;
    }
    function addProfile() {
      data.storeRegistry.profiles.push({
        id: 'profile-' + crypto.randomUUID(),
        label: 'New profile',
        issueStore: '',
        artifactStore: '',
        retired: false,
      });
      refreshProfiles();
      const labels = content.querySelectorAll('[data-storage-profile] input');
      labels[labels.length - 1].focus();
    }
    function storeConfiguration(registry) {
      const config = Object.fromEntries(
        ['version', 'projectId', 'mode', 'profileDefault', 'coordination', 'artifacts', 'profiles', 'stores'].map(
          (key) => [key, registry[key]]
        )
      );
      config.stores = config.stores.map(({ unsaved: _unsaved, references: _references, ...store }) => store);
      return config;
    }
    async function saveStoreConfiguration(fields) {
      const registry = data.storeRegistry;
      retainStoreFields(fields);
      retainProfileFields(fields);
      for (const store of registry.stores.filter((s) => s.unsaved)) {
        if (!store.label) throw Error('Give each connection a name.');
        if (
          registry.stores.some((other) => other !== store && other.kind === store.kind && other.label === store.label)
        )
          throw Error('Use a different name for each connection to this service.');
      }
      const next = storeConfiguration(registry);
      if (JSON.stringify(next) !== savedStoreConfiguration) {
        const saved = await post('/api/issue-store-action', {
          action: 'configure',
          revision: registry.revision,
          config: next,
        });
        Object.assign(registry, saved);
        savedStoreConfiguration = JSON.stringify(storeConfiguration(registry));
      }
      return registry;
    }
    async function saveConnections(fields) {
      await saveStoreConfiguration(fields);
      return data;
    }
    function confirmTransfer(fields) {
      const registry = data.storeRegistry;
      const label = (id) => registry.stores.find((s) => s.id === id)?.label || id;
      const changes = [];
      for (const [key, title] of [
        ['coordination', 'Issue coordination'],
        ['artifacts', 'Coordination files'],
      ]) {
        const id = fields['role:' + key];
        if (id && id !== registry[key]) changes.push(title + ' · ' + label(registry[key]) + ' → ' + label(id));
      }
      return (
        !changes.length ||
        window.confirm(
          [
            'Move shared data and save these changes?',
            ...changes,
            'Factory checks that workers are idle before moving shared data. Existing issue records and attachments stay where they are.',
          ].join('\n\n')
        )
      );
    }
    async function saveStoreSettings(fields) {
      const registry = await saveStoreConfiguration(fields);
      for (const role of ['coordination', 'artifacts']) {
        const storeId = fields['role:' + role];
        if (!storeId || storeId === registry[role]) continue;
        const input = { role, storeId };
        const options = await issueStoreUI.read({ migrationStoreId: storeId });
        const result = await post('/api/issue-store-action', {
          action: 'move-role',
          role,
          storeId,
          operationId: issueStoreUI.migrationId(options, input),
        });
        const confirmed = await request('/api/issue-stores');
        Object.assign(registry, confirmed);
        savedStoreConfiguration = JSON.stringify(storeConfiguration(registry));
        if (result.status !== 'confirmed' || confirmed[role] !== storeId)
          throw Error('The transfer is still pending. Check Transfer history and recovery before continuing.');
        issueStoreUI.finishMigration(confirmed, input);
      }
      return data;
    }
    function connectionDraft(id) {
      const { unsaved: _unsaved, ...draft } = data.storeRegistry.stores.find((store) => store.id === id);
      const prefix = 'store:' + id + ':';
      for (const [name, value] of Object.entries(values())) {
        if (!name.startsWith(prefix)) continue;
        const key = name.slice(prefix.length);
        if (value.trim()) draft[key] = value.trim();
        else delete draft[key];
      }
      return draft;
    }
    async function testDraftConnection(button) {
      const row = button.closest('fieldset');
      for (const input of row.querySelectorAll('input')) if (!input.reportValidity()) return;
      const output = row.querySelector('[data-store-result]');
      button.disabled = true;
      output.textContent = 'Testing connection…';
      try {
        const result = await post('/api/issue-store-action', {
          action: 'test-draft-connection',
          draft: connectionDraft(button.dataset.testDraftConnection),
        });
        output.textContent = result.message;
      } catch (failure) {
        output.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    function removeConnection(button) {
      const id = button.dataset.removeConnection;
      const registry = data.storeRegistry;
      if (registry.stores.some((store) => store.id === id && store.unsaved)) {
        const original = baseline;
        retainStoreFields(values());
        registry.stores = registry.stores.filter((store) => store.id !== id);
        render();
        baseline = original;
        return;
      }
      leave(() => void removeSavedConnection(id));
    }
    async function removeSavedConnection(storeId) {
      busy = true;
      view.inert = true;
      showError();
      try {
        data.storeRegistry = await post('/api/issue-store-action', {
          action: 'remove-connection',
          storeId,
          revision: data.storeRegistry.revision,
        });
        savedStoreConfiguration = JSON.stringify(storeConfiguration(data.storeRegistry));
        render();
        changed?.();
      } catch (failure) {
        showError(failure.message);
      } finally {
        busy = false;
        view.inert = false;
      }
    }
    function storeToTest(button) {
      const role = button.dataset.storeTestRole;
      const storeId = role ? form().elements['role:' + role].value : button.dataset.storeTest;
      const store = data.storeRegistry.stores.find(({ id }) => id === storeId);
      if (!store) throw Error('Choose a connection to test.');
      if (store.unsaved) throw Error('Save the configured store before testing its connection.');
      return { storeId: store.id, role: role || store.roles[0] };
    }
    async function testStore(button) {
      const output = button.closest('[data-store-check]').querySelector('[data-store-result]');
      button.disabled = true;
      output.textContent = 'Testing connection…';
      try {
        const result = await post('/api/issue-store-action', {
          action: 'test',
          ...storeToTest(button),
        });
        output.textContent = result.message || 'Connection verified.';
      } catch (failure) {
        output.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    async function testPostgresServer(button) {
      const section = button.closest('[data-postgres-setup]');
      const storeId = button.dataset.postgresServerTest;
      const status = section.querySelector('[data-postgres-server-result]');
      const create = section.querySelector('[data-postgres-create]');
      button.disabled = true;
      if (create) create.disabled = true;
      status.textContent = 'Testing Postgres server connection…';
      try {
        const result = await post('/api/issue-store-action', {
          action: 'test-postgres-server',
          storeId,
        });
        verifiedPostgresStores.add(storeId);
        if (create) create.disabled = false;
        status.textContent = result.exists
          ? `Server connection verified; database ${result.database} already exists.`
          : `Server connection verified; database ${result.database} can be created.`;
      } catch (failure) {
        verifiedPostgresStores.delete(storeId);
        status.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    async function createPostgresDatabase(button) {
      if (dirty()) return showError('Save your changes before preparing a database.');
      const section = button.closest('[data-postgres-setup]');
      const storeId = button.dataset.postgresCreate;
      const status = section.querySelector('[data-postgres-create-result]');
      button.disabled = true;
      status.textContent = 'Creating or checking the database, then preparing Coordination tables…';
      try {
        const result = await post('/api/issue-store-action', {
          action: 'create-postgres-database',
          storeId,
        });
        postgresSetupMessages.set(
          storeId,
          `${result.created ? 'Database created' : 'Database already existed'}: ${result.database}. Select this connection under Issue coordination when you are ready to move coordination data.`
        );
        render();
        content.querySelector('[data-postgres-maintenance]').open = true;
        content
          .querySelector('[data-postgres-store="' + storeId + '"]')
          ?.closest('details')
          ?.setAttribute('open', '');
      } catch (failure) {
        postgresSetupMessages.set(storeId, failure.message);
        status.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    async function refreshDiskUsage(button) {
      const section = button.closest('[data-store-usage]');
      const status = section.querySelector('[data-store-usage-status]');
      const tables = section.querySelector('[data-store-usage-tables]');
      button.disabled = true;
      status.textContent = 'Reading disk usage…';
      tables.replaceChildren();
      try {
        const usage = await request(
          '/api/issue-store-disk-usage?' +
            new URLSearchParams({
              store: button.dataset.storeUsageRefresh,
            })
        );
        status.textContent = 'Database total · ' + usage.total;
        tables.innerHTML = usage.tables.map(({ name, size }) => `<li>${esc(name)} · ${esc(size)}</li>`).join('');
      } catch (failure) {
        status.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    function requireStorageDiscovery(found) {
      if (found.unavailable)
        throw Error(found.warning || 'Storage is unavailable. Retry discovery after restoring its connection.');
    }
    function storageMoveSummary(move) {
      const subject = move.kind === 'move-issue' ? `${move.issueIds.length} issue(s)` : move.role;
      return `<p>${esc(subject)} · ${esc(move.storeId)} <button type="button" class="small-button" data-store-resume-move="${esc(move.operationId)}">Resume storage move</button></p>`;
    }
    function storageUpdateSummary({ kind, operationId, issueId, ownerBound }) {
      const issue = issueId ? ` · <a href="/?issue=${encodeURIComponent(issueId)}">Open issue</a>` : '';
      const reconcile = ownerBound
        ? ` <button type="button" class="small-button" data-store-reconcile-flow="${esc(operationId)}">Reconcile stale save</button>`
        : '';
      return `<p>Pending ${esc(kind)} · ${esc(operationId)}${issue}${reconcile}</p>`;
    }
    function renderDiscoveredMoves(section, { pendingMigrations: moves, pendingUpdates, pendingDeletions }) {
      const updates = [...pendingUpdates, ...pendingDeletions];
      const entries = moves.map(storageMoveSummary).concat(updates.map(storageUpdateSummary)).join('');
      data.storeRegistry.pendingMigrations = moves;
      section.querySelector('[data-pending-storage-moves]').innerHTML = entries;
      section.querySelector('[data-store-discovery-status]').textContent = entries
        ? 'Unfinished storage operations found.'
        : 'No unfinished storage operations found.';
    }
    async function discoverStorageMoves(button) {
      const ticket = sequence;
      const section = button.closest('[data-storage-recovery]');
      const output = section.querySelector('[data-store-discovery-status]');
      button.disabled = true;
      output.textContent = 'Searching retained storage history…';
      try {
        const found = await issueStoreUI.read({ discoverMigrations: true });
        if (ticket !== sequence) return;
        requireStorageDiscovery(found);
        renderDiscoveredMoves(section, found);
      } catch (failure) {
        output.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    async function resumeProjectStorageMove(move) {
      const result = await post('/api/issue-store-action', {
        action: 'move-role',
        role: move.role,
        storeId: move.storeId,
        operationId: move.operationId,
      });
      if (result.status !== 'confirmed')
        throw Error('Storage move is still pending. Retry after storage is available.');
    }
    function continueStorageMove(move) {
      if (move.kind === 'move-issue') return issueStoreUI.resumeMove(move.issueIds[0], move.operationId);
      return resumeProjectStorageMove(move);
    }
    async function resumeStorageMove(button) {
      const move = data.storeRegistry.pendingMigrations.find(
        ({ operationId }) => operationId === button.dataset.storeResumeMove
      );
      if (!move) return;
      button.disabled = true;
      showError();
      try {
        await continueStorageMove(move);
        Object.assign(data.storeRegistry, await request('/api/issue-stores'));
        render();
      } catch (failure) {
        showError(failure.message);
      } finally {
        button.disabled = false;
      }
    }
    async function controlDeletion(button) {
      const { storeResumeDelete, storePauseDelete } = button.dataset;
      button.disabled = true;
      showError();
      try {
        const result = await post('/api/issue-store-action', {
          action: storePauseDelete ? 'pause-proposal-delete' : 'resume-delete',
          operationId: storePauseDelete || storeResumeDelete,
        });
        if (result.status !== (storePauseDelete ? 'paused' : 'confirmed'))
          throw Error('Factory could not confirm the deletion update. Refresh Storage and try again.');
        Object.assign(data.storeRegistry, await request('/api/issue-stores'));
        render();
      } catch (failure) {
        showError(failure.message);
      } finally {
        button.disabled = false;
      }
    }
    async function reconcileFlowSave(button) {
      button.disabled = true;
      showError();
      try {
        await post('/api/issue-store-action', {
          action: 'reconcile-flow-save',
          operationId: button.dataset.storeReconcileFlow,
        });
        button.parentElement.textContent = 'Superseded flow save reconciled. Its history was retained.';
      } catch (failure) {
        showError(failure.message);
        button.disabled = false;
      }
    }
    function renderNamedConnections() {
      const [kind, , noun] = connections[page];
      const stores = data.storeRegistry.stores.filter((store) => store.kind === kind);
      return `<form data-settings-form data-storage-connections>
        <button type="button" class="small-button" data-store-add><span aria-hidden="true">+</span> Add ${noun}</button>
        ${stores.map(configuredStore).join('')}
        ${stores.length ? saveButton : ''}</form>`;
    }
    function renderDataConnections() {
      return settingsTabs(connectionTabs, 'Data Connections') + renderNamedConnections();
    }
    function renderStorage() {
      const status = data.storage;
      const test = status?.provider === 'github' ? 'Test Git queue access' : 'Test local file access';
      return (
        renderStoreSettings() +
        (page === 'storage-coordination' ? renderPostgresMaintenance() : '') +
        `<p>${esc(status?.provider === 'github' && status?.configuration.branch ? 'Git queue branch · ' + status.configuration.branch : status?.status)}</p><button class="small-button" type="button" data-settings-action="test-storage">${test}</button><p data-connection-result role="status"></p>`
      );
    }
    function designEditor({ name, card, context, enabled, instructions, request, source: origin }) {
      const choices = {
        always: 'Always',
        page: 'No components selected',
        selection: 'Components selected',
        prototype: 'Prototype selected',
        manual: 'More skills only',
      };
      const options = Object.entries(choices)
        .map(([key, label]) => `<option value="${key}" ${key === context ? 'selected' : ''}>${label}</option>`)
        .join('');
      return `<details data-design-editor="${name}"><summary>${esc(card.label)} · /${name} · ${origin}</summary>
        <label><input type="checkbox" name="${name}:enabled" ${enabled ? 'checked' : ''}> Enabled</label>
        <label class="field">Suggest when<select name="${name}:context">${options}</select></label>
        <label class="field">Request template<textarea name="${name}:request" rows="5" required maxlength="4000">${esc(request)}</textarea></label>
        <label class="field">Skill instructions<textarea name="${name}:instructions" rows="6" required maxlength="8000">${esc(instructions)}</textarea></label>
        <button class="small-button" type="button" data-design-restore="${name}">Restore default</button>
      </details>`;
    }
    function designEditors() {
      if (!data.designCatalog) return '';
      return `<details><summary>Design skills</summary><p>These skills apply to Project Discuss and connected apps. Request templates are shared with connected apps. Keep private details out of templates.</p>
      <form data-settings-form>${data.designCatalog.entries.map(designEditor).join('')}${saveButton}</form>
      <details><summary>Add design skill</summary><form data-new-design>
      <label class="field">Command<input name="name" required pattern="[a-z][a-z0-9\\-]{0,63}" placeholder="visual-polish"></label>
      <label class="field">Button label<input name="label" required maxlength="48"></label>
      <label class="field">Request template<textarea name="request" rows="3" required maxlength="4000" placeholder="Review {target} for…"></textarea></label>
      <label class="field">Skill instructions<textarea name="instructions" rows="5" required maxlength="8000"></textarea></label>
      <button class="small-button" type="submit">Create design skill</button></form></details></details>`;
    }
    function restoreDesign(name) {
      const { defaults } = data.designCatalog.entries.find((entry) => entry.name === name);
      for (const [key, value] of Object.entries(defaults)) {
        const field = form().elements.namedItem(name + ':' + key);
        if (key === 'enabled') field.checked = value;
        else field.value = value;
      }
    }
    function designChanges(fields) {
      const changed = {};
      for (const { name, defaults } of data.designCatalog.entries) {
        const values = {
          enabled: fields[name + ':enabled'] === 'on',
          context: fields[name + ':context'],
          request: fields[name + ':request'].trim(),
          instructions: fields[name + ':instructions'].trim(),
        };
        if (Object.keys(values).some((key) => values[key] !== defaults[key])) changed[name] = values;
      }
      return changed;
    }
    async function saveDesignSkills(fields) {
      await post('/api/project-preferences', {
        revision: data.designCatalog.revision,
        designSkills: designChanges(fields),
      });
      return request('/api/project-discuss-skills?all=true');
    }
    async function createDesignSkill(element) {
      if (busy) return;
      if (dirty()) return showError('Save your edits before creating another skill.');
      const { name, label, request, instructions } = Object.fromEntries(new FormData(element));
      if ([...data.skills, ...data.designCatalog.entries].some((skill) => skill.name === name))
        return showError('Choose a new skill command.');
      if (![label, request, instructions].every((value) => value.trim()))
        return showError('Fill out the label, request and instructions.');
      const header = [
        'name: ' + name,
        'description: ' + JSON.stringify(label),
        'metadata:',
        '  design-label: ' + JSON.stringify(label),
        '  design-request: ' + JSON.stringify(request),
      ];
      busy = true;
      try {
        await post('/api/sidebar-files-action', {
          action: 'save',
          root: 'user',
          path: 'skills/' + name + '/SKILL.md',
          create: true,
          text: ['---', ...header, '---', '', instructions, ''].join('\n'),
        });
        await load('skills', { preserveScroll: true });
      } catch (error) {
        showError(error.message);
      } finally {
        busy = false;
      }
    }
    function renderSkills() {
      return (
        '<section data-skill-inspector></section>' +
        designEditors() +
        `<h3>Required skill libraries</h3>${data.setup.sets.map((set) => `<p>${esc(set.name)} · ${set.missing.length ? 'Missing ' + esc(set.missing.join(', ')) : 'Available'}${source(set.source || 'user/skills/requirements.json')}</p>`).join('') || '<p>No required libraries configured.</p>'}`
      );
    }
    function renderPrompts() {
      return `<form data-settings-form>${Object.entries(promptNames)
        .map(
          ([key, label]) =>
            `<label class="field">${label}<textarea name="${key}" rows="7">${esc(data.prompts[key].value)}</textarea></label>${source(data.prompts[key].source)}<button class="small-button" type="button" data-restore-prompt="${key}">Restore default</button>`
        )
        .join('')}${saveButton}</form>`;
    }
    function renderHotkeys() {
      return `<p>Use combinations such as Alt+D or Ctrl+Shift+N. Leave a binding empty to disable it. Duplicate Factory hotkeys cannot be saved.</p><p>Hold Dictate HOT to record, then release to stop. Press Dictate COLD to start recording and press it again to stop.</p><form data-settings-form>${Object.entries(
        hotkeyNames
      )
        .map(
          ([key, label]) =>
            `<label class="field">${label}<input name="${key}" autocomplete="off" value="${esc(data.hotkeys.values[key])}" /></label>`
        )
        .join(
          ''
        )}<button class="small-button" type="button" data-restore-hotkeys>Restore defaults</button>${saveButton}</form>`;
    }
    function renderMergeRepairs() {
      const { values: selected, choices } = data.mergeRepairs;
      const field = (key, label) =>
        `<label class="field">${label}<select name="${key}"><option value=""${selected[key] ? '' : ' selected'}>Use issue settings</option>${choices[
          key
        ]
          .map(
            ({ value, label: choiceLabel }) =>
              `<option value="${esc(value)}"${value === selected[key] ? ' selected' : ''}>${esc(choiceLabel || value)}</option>`
          )
          .join(
            ''
          )}</select></label><p>When unset, this uses the issue’s effective ${label.toLowerCase()} after normal Merge settings are resolved.</p>`;
      return `<h3>Merge test repairs</h3><p>These optional settings apply only when Merge dispatches a worker to repair failed tests. They do not change ordinary Work, branch conflict repair, or other Merge operations.</p><form data-settings-form>${field('skill', 'Skill')}${field('model', 'Model')}${field('effort', 'Reasoning effort')}${saveButton}</form>`;
    }
    function renderApp() {
      const settings = data.settings;
      const field = (key, label) =>
        `<label class="field">${label}<input name="${key}" value="${esc(settings[key])}" maxlength="4000" /></label>`;
      return `<form data-settings-form>
        ${field('command', 'Start command')}
        ${field('url', 'App URL')}
        ${field('directory', 'Working directory')}
        <details><summary>Recognize a running app</summary>
          ${field('expected', 'Expected response text')}
          ${field('checkUrl', 'Check URL')}
        </details>
        <button class="small-button" data-detect-app type="button">🪄 Detect setup</button>
        <p data-app-detection role="status"></p>${saveButton}
      </form>`;
    }
    async function detectApp(button) {
      button.disabled = true;
      const output = content.querySelector('[data-app-detection]');
      output.textContent = 'Detecting setup…';
      try {
        const result = await post('/api/project-app', { action: 'detect' });
        if (output.isConnected) showDetection(result, output);
      } catch (failure) {
        output.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }
    function showDetection(result, output) {
      for (const [key, value] of Object.entries(result.settings)) form().elements[key].value = value;
      output.textContent = [result.sources, result.undetermined && 'Undetermined: ' + result.undetermined]
        .filter(Boolean)
        .join(' · ');
    }
    content.addEventListener('click', (event) => {
      const button = event.target.closest('[data-detect-app]');
      if (button) void detectApp(button);
    });
    const guide = createSetupGuide();
    const renderers = {
      setup: () => guide.render(data),
      general: renderGeneral,
      providers: () => window.factoryProviderSettings.render(data, esc, saveButton, providerTab),
      ...Object.fromEntries(connectionTabs.map(([id]) => [id, renderDataConnections])),
      'git-storage': renderNamedConnections,
      issues: renderIssues,
      app: renderApp,
      flow: () => '<div data-flow-library></div>',
      lifecycle: renderLifecycle,
      git: renderGit,
      github: renderGitHub,
      ...Object.fromEntries(storageTabs.map(([id]) => [id, renderStorage])),
      'asset-storage': () => '',
      skills: renderSkills,
      prompts: renderPrompts,
      hotkeys: renderHotkeys,
      'merge-repairs': renderMergeRepairs,
    };
    let loginTimer;
    async function pollLogin() {
      const button = content.querySelector('[data-guide-action="login-status"]');
      if (!button || view.hidden || busy) return;
      try {
        const message = await guide.checkLogin(post, 'login-status', true);
        if (message === null && button.isConnected) loginTimer = setTimeout(pollLogin, 2500);
        if (!message || !button.isConnected || busy) return;
        render();
        content.querySelector('[data-guide-result]').textContent = message;
      } catch (error) {
        if (button.isConnected) content.querySelector('[data-guide-result]').textContent = error.message;
      }
    }
    function render() {
      navigation();
      const section = sectionPage();
      document.getElementById('settings-page-title').textContent = pageLabels.get(page) ?? pageLabels.get(section);
      content.innerHTML = renderers[page]();
      if (page === 'skills')
        window.mountSkillInspector(content.querySelector('[data-skill-inspector]'), (input) =>
          post('/api/skill-collections', input)
        );
      if (page === 'flow')
        library = window.createFlowLibrary(content.firstElementChild, data, esc, post, changed, markdownEditor);
      clearTimeout(loginTimer);
      if (content.querySelector('[data-guide-action="login-status"]')) loginTimer = setTimeout(pollLogin, 2500);
      if (page === 'asset-storage') {
        const selected =
          new URLSearchParams(location.search).get('artifactStore') ||
          (data.stores.length === 1 ? data.stores[0].id : null);
        window.renderProjectAssetStorage(content, data, esc, selected);
        updateAssetTitle(content.querySelector('select[name="store"]')?.value);
      }
      window.factoryAgentOptions(content);
      baseline = snapshot();
      const coordination = content.querySelector('[name="role:coordination"]');
      if (coordination && coordination.value !== data.storeRegistry.coordination) baseline = '';
      for (const panel of content.querySelectorAll('[data-saved-connection]')) {
        const button = panel.querySelector('[data-store-usage-refresh]');
        if (button)
          panel.addEventListener(
            'toggle',
            () => {
              if (panel.open) void refreshDiskUsage(button);
            },
            { once: true }
          );
      }
    }
    function updateAssetTitle(id) {
      const bucket = data.stores.find((store) => store.id === id);
      document.getElementById('settings-page-title').textContent = bucket
        ? 'Bucket: ' + bucket.label
        : 'Artifact Storage';
    }
    async function readAssetInventory(ticket, status) {
      const endpoint = '/api/project-asset-storage?status';
      let path = endpoint + '&refresh=true';
      while (ticket === sequence) {
        const result = await request(path);
        const inventory = finishedAssetInventory(result);
        if (inventory) return inventory;
        showAssetScanProgress(status, result);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        path = endpoint;
      }
    }
    function finishedAssetInventory(result) {
      if (result.phase === 'failed') throw Error('Factory could not read the asset inventory.');
      return result.inventory ?? (Array.isArray(result.assets) ? result : null);
    }
    function showAssetScanProgress(status, result) {
      if (result.phase === 'references') {
        status.textContent = `Checking retained references for ${result.count} listed assets…`;
      }
    }
    async function loadAssetStorage(ticket) {
      document.getElementById('settings-page-title').textContent = 'Artifact Storage';
      content.innerHTML = '<p role="status">Listing artifacts in S3…</p>';
      try {
        const inventory = await readAssetInventory(ticket, content.lastElementChild);
        if (ticket !== sequence) return;
        data = inventory;
        render();
      } catch (failure) {
        if (ticket !== sequence) return;
        showError(failure.message);
        content.innerHTML =
          '<button type="button" class="small-button" data-asset-storage-retry>Retry inventory</button>';
      }
    }
    async function readSettings(value, path, ticket) {
      if (value === 'general') {
        const [general, localNotes, capacity] = await Promise.all([
          request(path),
          request('/api/local-notes').catch((failure) => ({ error: failure.message })),
          request('/api/project-run-capacity').catch((failure) => ({ runCapacityError: failure.message })),
        ]);
        return { ...general, ...capacity, localNotes };
      }
      const result = await request(path);
      if (ticket === sequence && (storagePages.has(value) || Object.hasOwn(connections, value))) {
        const registry = await request(
          storagePages.has(value) ? '/api/issue-stores' : '/api/issue-stores?view=configuration'
        );
        if (ticket === sequence) {
          result.storeRegistry = registry;
          savedStoreConfiguration = JSON.stringify(storeConfiguration(registry));
        }
      }
      return result;
    }
    async function loadGuide(ticket) {
      const [providers, registry] = await Promise.all(
        ['/api/ai-providers', '/api/issue-stores'].map((path) => request(path).catch(() => null))
      );
      if (ticket === sequence) guide.setProviders(providers);
      return registry;
    }
    async function guideAction(button) {
      if (busy) return;
      const name = button.dataset.guideAction;
      busy = true;
      view.inert = true;
      showError();
      const output = content.querySelector('[data-guide-result]');
      output.textContent = 'Working…';
      try {
        const message = await guide.perform(name, post, request);
        render();
        content.querySelector('[data-guide-result]').textContent = message;
        if (['refresh', 'enable'].includes(name)) changed?.();
      } catch (error) {
        output.textContent = error.message;
      } finally {
        busy = false;
        view.inert = false;
      }
    }
    async function load(
      value,
      { preserveScroll = false, scrollTop = view.querySelector('.settings-body').scrollTop } = {}
    ) {
      const ticket = ++sequence;
      view.toggleAttribute('data-editing-flows', value === 'flow');
      library = null;
      page = value;
      resetPrompts.clear();
      showError();
      if (!preserveScroll) content.textContent = 'Loading settings…';
      baseline = snapshot();
      navigation();
      if (value === 'asset-storage') return loadAssetStorage(ticket);
      const endpoints = {
        providers: '/api/ai-providers',
        app: '/api/project-app',
        flow: '/api/flow-library',
        issues: '/api/folder-settings?project=true',
        prompts: '/api/project-preferences',
        hotkeys: '/api/project-preferences',
        'merge-repairs': '/api/project-preferences',
        skills: '/api/project-discuss-skills?all=true',
      };
      try {
        const result =
          value === 'setup'
            ? await loadGuide(ticket)
            : await readSettings(value, endpoints[value] || '/api/project-settings', ticket);
        if (ticket !== sequence) return;
        data = result;
        render();
        view.querySelector('.settings-body').scrollTop = preserveScroll ? scrollTop : 0;
      } catch (failure) {
        showCurrentError(ticket, failure);
      }
    }
    function showCurrentError(ticket, failure) {
      if (ticket === sequence) showError(failure.message);
    }
    function notifySaved() {
      changed?.();
      window.dispatchEvent(new Event('factory-provider-settings-saved'));
      content.querySelector('[data-settings-status]')?.replaceChildren('Saved');
    }
    function renderSavedSettings() {
      resetPrompts.clear();
      const body = view.querySelector('.settings-body');
      const scrollTop = body.scrollTop;
      render();
      body.scrollTop = scrollTop;
      if (page === 'hotkeys') window.FactoryHotkeys.apply(data.hotkeys.values);
      notifySaved();
    }
    function save() {
      if (library) return library.save();
      if (busy || !form()) return false;
      if (!dirty() && page !== 'github') {
        notifySaved();
        return true;
      }
      if (
        (page === 'general' || storagePages.has(page) || Object.hasOwn(connections, page)) &&
        !form().reportValidity()
      )
        return false;
      if (storagePages.has(page) && !confirmTransfer(values())) return false;
      return persistDraft();
    }
    function savedGeneralFields() {
      return {
        projectName: data.projectName ?? '',
        ...(data.autoRestart && { autoRestart: 'on' }),
        ...(data.updateSupported !== false && data.update && { update: 'on' }),
        ...(data.runCapacity && { limit: String(data.runCapacity.limit ?? '') }),
        notesFolder: data.localNotes.folder,
      };
    }
    async function saveGeneral(fields) {
      const saved = savedGeneralFields();
      if (fields.limit !== saved.limit) {
        Object.assign(
          data,
          await post('/api/project-settings', {
            action: 'save-run-capacity',
            limit: fields.limit === '' ? null : Number(fields.limit),
          })
        );
        baseline = JSON.stringify([savedGeneralFields(), []]);
      }
      if (fields.autoRestart !== saved.autoRestart || fields.update !== saved.update) {
        Object.assign(
          data,
          await post('/api/project-settings', {
            action: 'save-auto-restart',
            autoRestart: fields.autoRestart === 'on',
            ...(data.updateSupported !== false && { update: fields.update === 'on' }),
          })
        );
      }
      if (fields.projectName !== saved.projectName) {
        Object.assign(
          data,
          await post('/api/project-settings', { action: 'save-project-name', projectName: fields.projectName })
        );
      }
      if (fields.notesFolder !== saved.notesFolder) {
        data.localNotes = await post('/api/local-notes-action', {
          action: 'configure',
          previousFolder: saved.notesFolder,
          folder: fields.notesFolder.trim(),
          merge: fields.mergeNotes === 'on',
        });
        void window.localNotesUI?.refresh();
      }
      return data;
    }
    async function persistDraft() {
      busy = true;
      view.inert = true;
      showError();
      content.querySelector('[data-settings-status]').textContent = 'Saving…';
      try {
        const fields = values();
        const saves = {
          skills: () => saveDesignSkills(fields),
          general: () => saveGeneral(fields),
          providers: () => post('/api/ai-providers', window.factoryProviderSettings.input(data, fields)),
          app: () => post('/api/project-app', { action: 'save', revision: data.revision, settings: fields }),
          issues: () =>
            post('/api/folder-settings', {
              project: true,
              action: 'save',
              revision: data.revision,
              changes: fields,
            }),
          prompts: () =>
            post('/api/project-preferences', {
              revision: data.revision,
              prompts: Object.fromEntries(
                Object.entries(fields)
                  .filter(([key, value]) => resetPrompts.has(key) || value !== data.prompts[key].value)
                  .map(([key, value]) => [key, resetPrompts.has(key) ? null : value])
              ),
            }),
          hotkeys: () => post('/api/project-preferences', { revision: data.revision, hotkeys: fields }),
          'merge-repairs': () => post('/api/project-preferences', { revision: data.revision, mergeRepairs: fields }),
          ...Object.fromEntries(Object.keys(connections).map((id) => [id, () => saveConnections(fields)])),
          ...Object.fromEntries(storageTabs.map(([id]) => [id, () => saveStoreSettings(fields)])),
          github: () =>
            post('/api/project-settings', {
              action: 'save-git',
              revision: data.git.revision,
              provider: data.git.provider,
              ...fields,
            }),
        };
        data = await saves[page]();
        renderSavedSettings();
        return true;
      } catch (failure) {
        content.querySelector('[data-settings-status]').textContent = 'Not saved';
        showError(failure.message);
        return false;
      } finally {
        busy = false;
        view.inert = false;
      }
    }
    function leave(operation) {
      if (busy) return;
      if (!dirty()) {
        operation();
        return;
      }
      pending = operation;
      if (!unsaved.open) unsaved.showModal();
    }
    function closeView() {
      sequence++;
      view.hidden = true;
      document.body.removeAttribute('data-settings-open');
      workspace.hidden = false;
      visibilityChanged(null);
      header.inert = false;
      updateUrl(null);
      returnFocus?.focus();
    }
    function close() {
      leave(closeView);
    }
    function select(value, artifactStore) {
      const selected = value === 'data-connections' ? 'postgres' : value;
      leave(() => {
        updateUrl(selected, artifactStore);
        void load(selected);
      });
    }
    function requestedSettingsPage() {
      const { searchParams } = new URL(location.href);
      const requested = searchParams.get('settings');
      if (requested !== 'data-connections') return requested;
      const connection = searchParams.get('connection');
      return connectionPages.has(connection) ? connection : 'postgres';
    }
    function open(value = 'general') {
      const selected = Object.hasOwn(renderers, value) ? value : value === 'data-connections' ? 'postgres' : 'general';
      const artifactStore =
        selected === 'asset-storage' ? new URLSearchParams(location.search).get('artifactStore') : null;
      if (!view.hidden) return select(selected, artifactStore);
      returnFocus = document.activeElement;
      view.hidden = false;
      document.body.setAttribute('data-settings-open', '');
      workspace.hidden = true;
      visibilityChanged(view);
      header.inert = true;
      view.querySelector('[data-settings-close]').focus();
      updateUrl(selected, artifactStore);
      void load(selected);
    }
    content.addEventListener('click', (event) => {
      const name = event.target.closest('[data-design-restore]')?.dataset.designRestore;
      if (name) restoreDesign(name);
    });
    content.addEventListener('submit', (event) => {
      if (event.target.matches('[data-new-design]')) {
        event.preventDefault();
        void createDesignSkill(event.target);
        return;
      }
      if (!event.target.matches('[data-settings-form]')) return;
      event.preventDefault();
      void save();
    });
    content.addEventListener('change', (event) => {
      if (page === 'asset-storage' && event.target.name === 'store') updateAssetTitle(event.target.value);
      if (event.target.name === 'profileDefault') refreshProfiles();
      if (event.target.matches('[data-provider-enabled]')) void toggleProvider(event.target);
    });
    async function toggleProvider(checkbox) {
      const provider = data.providers.find(({ id }) => id === checkbox.dataset.providerEnabled);
      const configuration = view.querySelector(`[data-provider-configuration="${provider.id}"]`);
      const active = checkbox.checked;
      configuration.hidden = !active;
      view.inert = true;
      busy = true;
      showError();
      try {
        const result = await post('/api/ai-provider-enabled', {
          provider: provider.id,
          active,
          revision: data.revision,
        });
        data.revision = result.revision;
        provider.active = active;
        if (!active && pendingProviderSetup === provider.id) pendingProviderSetup = null;
        const saved = result.providers.find(({ id }) => id === provider.id);
        const reasons = new Map(saved.models.map((model) => [model.id, model.availability.reason]));
        for (const label of configuration.querySelectorAll('[data-model-availability]'))
          label.textContent = reasons.get(label.dataset.modelAvailability) ?? label.textContent;
        changed?.();
        window.dispatchEvent(new CustomEvent('factory-provider-settings-saved', { detail: result.providers }));
      } catch (failure) {
        checkbox.checked = provider.active;
        configuration.hidden = !provider.active;
        showError(failure.message);
      } finally {
        busy = false;
        view.inert = false;
        checkbox.focus();
      }
    }
    content.addEventListener('input', (event) => {
      resetPrompts.delete(event.target.name);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && view.contains(document.getElementById('markdown-editor'))) {
        event.preventDefault();
        markdownEditor.close();
        return;
      }
      if (view.hidden || event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target !== document.body && !view.contains(event.target)) return;
      event.preventDefault();
      close();
    });
    function restorePrompt(button) {
      const key = button.dataset.restorePrompt;
      form().elements[key].value = data.prompts[key].default;
      resetPrompts.add(key);
    }
    function restoreHotkeys() {
      for (const [key, value] of Object.entries(data.hotkeys.defaults)) form().elements[key].value = value;
    }
    function openMaintenance(button) {
      leave(() => {
        closeView();
        document.getElementById('project-tab-admin').click();
        document.getElementById(button.dataset.settingsMaintenance).click();
      });
    }
    const clicks = [
      ['[data-guide-action]', guideAction],
      [
        '[data-guide-choice], [data-guide-step]',
        (button) => {
          const choice = button.dataset.guideChoice;
          guide.change(button);
          render();
          if (!choice) view.querySelector('.settings-body').scrollTop = 0;
          content
            .querySelector(choice ? `[data-guide-choice="${choice}"][aria-pressed="true"]` : '[aria-current="step"]')
            .focus({ preventScroll: true });
        },
      ],
      [
        '[data-provider-tab]',
        (button) => {
          providerTab = button.dataset.providerTab;
          window.factoryProviderSettings.selectTab(content, providerTab);
        },
      ],
      ['[data-provider-copy]', copyProviderCommand],
      ['[data-provider-action]', (button) => leave(() => void providerAction(button))],
      ['[data-settings-page]', (button) => select(button.dataset.settingsPage, button.dataset.artifactStore)],
      ['[data-settings-close]', close],
      ['[data-browse-artifact-store]', (button) => select('asset-storage', button.dataset.browseArtifactStore)],
      ['[data-asset-storage-retry]', () => load('asset-storage')],
      ['[data-restore-prompt]', restorePrompt],
      ['[data-restore-hotkeys]', restoreHotkeys],
      ['[data-settings-action]', runAction],
      ['[data-settings-maintenance]', openMaintenance],
      ['[data-settings-initialize]', initialize],
      ['[data-settings-create]', createDefaults],
      ['[data-store-add]', addStore],
      ['[data-manage-storage-connection]', openStorageConnection],
      ['[data-test-draft-connection]', testDraftConnection],
      ['[data-remove-connection]', removeConnection],
      ['[data-profile-add]', addProfile],
      ['[data-store-test], [data-store-test-role]', testStore],
      ['[data-postgres-server-test]', testPostgresServer],
      ['[data-postgres-create]', createPostgresDatabase],
      ['[data-store-usage-refresh]', refreshDiskUsage],
      ['[data-store-discover]', discoverStorageMoves],
      ['[data-store-resume-move]', (button) => leave(() => void resumeStorageMove(button))],
      ['[data-store-resume-delete], [data-store-pause-delete]', (button) => leave(() => void controlDeletion(button))],
      ['[data-store-reconcile-flow]', (button) => leave(() => void reconcileFlowSave(button))],
      [
        '[data-settings-admin]',
        (button) =>
          leave(() => {
            location.href = button.href;
          }),
      ],
    ];
    view.addEventListener('click', (event) => {
      for (const [selector, action] of clicks) {
        const button = event.target.closest(selector);
        if (!button) continue;
        event.preventDefault();
        void action(button);
        break;
      }
    });
    async function copyProviderCommand(button) {
      const provider = data.providers.find((provider) => provider.id === button.dataset.providerCopy);
      const setup = provider?.setup;
      const command = {
        install: setup?.command,
        check: setup?.checkCommand,
        signin: setup?.loginCommand,
        'install-antigravity': provider?.antigravitySetup?.command,
      }[button.dataset.commandKind];
      if (!command) return;
      try {
        await navigator.clipboard.writeText(command);
        button.textContent = 'Copied';
      } catch {
        showError('Copy the displayed command manually; clipboard access is unavailable.');
      }
    }
    async function providerAction(button) {
      if (busy) return;
      const body = view.querySelector('.settings-body'),
        scrollTop = body.scrollTop;
      busy = true;
      view.inert = true;
      showError();
      const id = button.dataset.providerId,
        action = button.dataset.providerAction;
      const output = content.querySelector(
        action.endsWith('-antigravity') ? '[data-antigravity-result]' : `[data-provider-result="${id}"]`
      );
      if (output)
        output.textContent = {
          install: 'Opening installation in Terminal…',
          setup: 'Checking setup…',
          refresh: 'Checking native sign-in, models, and quota…',
          'check-project-connection': 'Running a Codex test turn on the Factory host…',
          'test-antigravity': 'Testing Antigravity CLI…',
          'install-antigravity': 'Opening Antigravity installation in Terminal…',
        }[action];
      try {
        const result = await post('/api/ai-provider-action', { provider: id, action });
        await load('providers', { preserveScroll: true, scrollTop });
        providerActionResult(id, action, result);
        body.scrollTop = scrollTop;
      } catch (failure) {
        showError(failure.message);
      } finally {
        busy = false;
        view.inert = false;
      }
    }
    function providerActionResult(id, action, result) {
      if (action.endsWith('-antigravity')) return;
      if (action === 'refresh') {
        changed?.();
        window.dispatchEvent(new Event('factory-provider-settings-saved'));
        return;
      }
      pendingProviderSetup = result.ready || !['signin', 'installing'].includes(result.setup?.step) ? null : id;
      if (data.providers.find((provider) => provider.id === id)?.message === result.message) return;
      const status = content.querySelector(`[data-provider-result="${id}"]`);
      if (status) status.textContent = result.message;
    }
    window.addEventListener('focus', () => {
      if (!pendingProviderSetup || view.hidden || page !== 'providers' || busy || dirty()) return;
      const id = pendingProviderSetup;
      pendingProviderSetup = null;
      void providerAction({ dataset: { providerId: id, providerAction: 'refresh' } });
    });
    async function runAction(button) {
      const output = button.parentElement.querySelector(':scope > [data-connection-result]');
      if (output) output.textContent = 'Checking access…';
      button.disabled = true;
      showError();
      try {
        const result = await post('/api/project-settings', {
          action: button.dataset.settingsAction,
        });
        if (output)
          output.textContent = result.message + (result.permissions ? ' ' + JSON.stringify(result.permissions) : '');
      } catch (failure) {
        if (output) output.textContent = failure.message;
        else showError(failure.message);
      } finally {
        button.disabled = false;
      }
    }
    async function initialize() {
      try {
        await post('/api/project-settings-initialize', { digest: data.lifecycle.digest });
        await load(page);
      } catch (failure) {
        showError(failure.message);
      }
    }
    async function createDefaults() {
      try {
        await post('/api/folder-settings', { project: true, action: 'create' });
        await load(page);
      } catch (failure) {
        showError(failure.message);
      }
    }
    function finishLeaving() {
      const operation = pending;
      pending = null;
      unsaved.close();
      operation();
    }
    async function saveAndLeave() {
      unsaved.close();
      if (await save()) finishLeaving();
      else pending = null;
    }
    const unsavedChoices = {
      cancel: () => {
        unsaved.close();
        pending = null;
      },
      discard: finishLeaving,
      save: saveAndLeave,
    };
    unsaved.addEventListener('click', (event) => {
      const button = event.target.closest('[data-unsaved-choice]');
      if (!button || busy) return;
      void unsavedChoices[button.dataset.unsavedChoice]();
    });
    unsaved.addEventListener('cancel', () => {
      pending = null;
    });
    window.addEventListener('beforeunload', (event) => {
      if (!view.hidden && dirty()) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
    window.addEventListener('popstate', () => {
      const requested = requestedSettingsPage();
      if (view.hidden) {
        if (requested) open(requested);
        return;
      }
      updateUrl(page);
      if (requested) select(requested);
      else close();
    });
    const requested = requestedSettingsPage();
    if (requested) open(requested);
    function returnToWorkspace(action) {
      if (view.hidden) return action();
      leave(() => {
        closeView();
        action();
      });
    }
    return { open, returnToWorkspace };
  };
})();
