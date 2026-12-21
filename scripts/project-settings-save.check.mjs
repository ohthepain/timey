import { changeProjectSettings } from './factory-ui/project-settings-overview.mjs';
import { readProjectSettings, bossProjectName } from './factory-ui/project-settings.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { safeStoreView, writeStoreConfig } from './factory-ui/stores/config.mjs';
import { JSDOM } from 'jsdom';

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function settings(t, request, { hotkeys = {}, page = 'hotkeys' } = {}) {
  const dom = new JSDOM(
    '<header class="factory-header"></header><div id="app"></div><section id="project-settings-view" hidden><button data-settings-close>Close Factory settings</button><nav id="settings-navigation"></nav><div class="settings-body"><h2 id="settings-page-title"></h2><p id="project-settings-error"></p><div id="project-settings-content"></div></div></section><dialog id="settings-unsaved-dialog"><button data-unsaved-choice="save">Save</button></dialog>',
    { url: 'http://localhost', runScripts: 'outside-only' }
  );
  t.after(() => dom.window.close());
  const { window } = dom;
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  window.factoryAgentOptions = () => {};
  window.FactoryHotkeys = { refresh: async () => {}, apply: () => {}, ...hotkeys };
  for (const file of ['issue-store-ui.js', 'project-asset-storage-ui.js', 'project-settings-ui.js'])
    window.eval(readFileSync(new URL('./factory-ui/' + file, import.meta.url), 'utf8'));
  const ui = window.createProjectSettingsUI({
    request: (path, options) =>
      page === 'hotkeys' && path === '/api/issue-stores' ? Promise.resolve(storageSettings()) : request(path, options),
  });
  ui.open(page);
  await tick();
  const document = window.document;
  return {
    ui,
    document,
    window,
    submit() {
      document
        .querySelector('[data-settings-form]')
        .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    },
    close() {
      document.querySelector('[data-settings-close]').click();
    },
  };
}

function preferences() {
  return { revision: 'one', hotkeys: { defaults: {}, values: { newNote: 'Alt+N' } } };
}

test('GitHub Issues check shows its own progress and result beside the button', async (t) => {
  const { document } = await settings(
    t,
    async (_path, options) => {
      if (!options) return { git: { references: [], repository: 'example/project' } };
      assert.deepEqual(JSON.parse(options.body), { action: 'test-github-issues' });
      return { message: 'Read access confirmed' };
    },
    { page: 'github' }
  );
  const button = document.querySelector('[data-settings-action="test-github-issues"]');
  button.click();
  assert.equal(button.disabled, true);
  assert.equal(button.nextElementSibling.textContent, 'Checking access…');
  await tick();
  assert.equal(button.disabled, false);
  assert.equal(button.nextElementSibling.textContent, 'Read access confirmed');
  assert.equal(document.querySelector('[data-connection-result]').textContent, '');
});

test('Git checkout and GitHub delivery have separate settings pages', async (t) => {
  const git = {
    provider: 'github',
    repository: 'example/project',
    remote: 'origin',
    target: 'main',
    checkoutBranch: 'work',
    revision: 'one',
    references: [],
    permissionsRequired: {},
  };
  const writes = [];
  const { document, submit } = await settings(
    t,
    async (_path, options) => {
      if (options) writes.push(JSON.parse(options.body));
      return { git };
    },
    { page: 'git' }
  );
  assert.match(document.querySelector('#project-settings-content').textContent, /Factory checkout branch · work/);
  assert.equal(document.querySelector('[data-settings-action="test-git"]'), null);
  assert.equal(document.querySelector('[name="repository"]'), null);
  document.querySelector('#settings-navigation [data-settings-page="github"]').click();
  await tick();
  assert.equal(document.querySelector('#settings-page-title').textContent, 'GitHub');
  assert.ok(document.querySelector('[data-settings-action="test-git"]'));
  assert.equal(document.querySelector('[name="repository"]').value, 'example/project');
  document.querySelector('[name="target"]').value = 'release';
  submit();
  await tick();
  assert.deepEqual(writes, [
    { action: 'save-git', revision: 'one', provider: 'github', repository: 'example/project', target: 'release' },
  ]);
});

test('General starts with Project name and clearing it restores the folder name', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-name-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = { root, ownServer() {} };
  const { document, submit } = await settings(
    t,
    async (path, options) => {
      if (path === '/api/project-run-capacity') return { runCapacity: { limit: 4 } };
      assert.equal(path, '/api/project-settings');
      return options ? changeProjectSettings(service, JSON.parse(options.body)) : readProjectSettings(root);
    },
    { page: 'general' }
  );
  const first = () => document.querySelector('[data-settings-form] input');
  assert.equal(first().name, 'projectName');
  assert.equal(first().placeholder, basename(root));
  const name = 'my "Factory" & <team>';
  first().value = '  ' + name + '  ';
  submit();
  await tick();
  assert.equal(first().value, name);
  assert.equal(readProjectSettings(root).project, name);
  assert.equal(bossProjectName(root), name);
  first().value = '';
  submit();
  await tick();
  assert.equal(readProjectSettings(root).project, basename(root));
  assert.equal(first().value, '');
});

test('Run capacity is saved from General without changing restart settings', async (t) => {
  const writes = [];
  const { document, submit, window } = await settings(
    t,
    async (path, options) => {
      if (options) {
        const input = JSON.parse(options.body);
        writes.push(input);
        return { runCapacity: { limit: input.limit } };
      }
      if (path === '/api/project-run-capacity') return { runCapacity: { limit: 4 } };
      return { autoRestart: true, update: false };
    },
    { page: 'run-capacity' }
  );
  assert.equal(new URL(window.location.href).searchParams.get('settings'), 'general');
  assert.equal(document.querySelector('[data-settings-page="run-capacity"]'), null);
  const limit = document.querySelector('[name="limit"]');
  assert.equal(limit.value, '4');
  assert.match(document.querySelector('[data-saved-run-capacity]').textContent, /4$/);
  limit.value = '';
  submit();
  await tick();
  assert.deepEqual(writes, [{ action: 'save-run-capacity', limit: null }]);
  assert.equal(document.querySelector('[name="autoRestart"]').checked, true);
  assert.equal(document.querySelector('[name="limit"]').value, '');
  assert.match(document.querySelector('[data-saved-run-capacity]').textContent, /Unlimited$/);
});

test('General restart preferences can be saved while Run capacity is unavailable', async (t) => {
  const writes = [];
  const { document, submit } = await settings(
    t,
    async (path, options) => {
      if (options) {
        writes.push(JSON.parse(options.body));
        return { autoRestart: true, updateSupported: false };
      }
      if (path === '/api/project-run-capacity') throw Error('Coordination store offline');
      return { autoRestart: false, updateSupported: false };
    },
    { page: 'general' }
  );
  assert.match(document.querySelector('[aria-label="Run capacity"]').textContent, /Coordination store offline/);
  document.querySelector('[name="autoRestart"]').checked = true;
  submit();
  await tick();
  assert.deepEqual(writes, [{ action: 'save-auto-restart', autoRestart: true }]);
});

test('a named S3 bucket is assigned separately under Artifact storage', async (t) => {
  const fixture = storageFixture(t);
  const { document, ui, submit } = await settings(t, fixture.request, { page: 's3' });
  assert.equal(document.querySelector('[data-settings-references], [data-saved-connection]'), null);
  document.querySelector('[data-store-add]').click();
  document.activeElement.value = 'Team evidence';
  const bucket = document.querySelector('[name$=":bucketEnv"]');
  assert.equal(bucket.value, 'FACTORY_ARTIFACTS_BUCKET');
  bucket.value = 'TEAM_EVIDENCE_BUCKET';
  const region = document.querySelector('[name$=":regionEnv"]');
  region.value = 'TEAM_EVIDENCE_REGION';
  assert.ok(bucket.checkValidity() && region.checkValidity());
  submit();
  await tick();
  const registered = fixture.read();
  const store = registered.stores.at(-1);
  assert.equal(store.bucketEnv, 'TEAM_EVIDENCE_BUCKET');
  assert.equal(store.regionEnv, 'TEAM_EVIDENCE_REGION');
  assert.equal(registered.profiles[0].artifactStore, 'git');
  ui.open('storage-artifacts');
  await tick();
  const choice = document.querySelector('[name="profile:git:artifactStore"]');
  assert.equal([...choice.options].find((option) => option.value === store.id).textContent, 'Team evidence · S3');
  choice.value = store.id;
  submit();
  await tick();
  const assigned = fixture.read();
  assert.equal(assigned.profiles[0].artifactStore, store.id);
  assert.equal(assigned.profiles[0].issueStore, registered.profiles[0].issueStore);
  assert.equal(assigned.artifacts, registered.artifacts);
});

test('a confirmed settings save can close without waiting for another settings read', async (t) => {
  let saved = false;
  const view = await settings(t, async (_path, options) => {
    if (options) {
      saved = true;
      return { ...preferences(), revision: 'two' };
    }
    if (saved) return new Promise(() => {});
    return preferences();
  });
  view.document.querySelector('[name="newNote"]').value = 'Alt+M';
  view.submit();
  await tick();
  assert.equal(saved, true);
  assert.equal(
    view.document.querySelector('#project-settings-view').inert,
    false,
    'confirmed save must release the settings UI'
  );
  view.close();
  assert.equal(view.document.querySelector('#settings-unsaved-dialog').open, false);
  assert.equal(view.document.querySelector('#project-settings-view').hidden, true);
});

test('unchanged settings save closes without writing configuration', async (t) => {
  const posts = [];
  const view = await settings(t, async (_path, options) => {
    if (options) posts.push(JSON.parse(options.body));
    return preferences();
  });
  view.submit();
  await tick();
  view.close();
  assert.equal(posts.length, 0);
  assert.equal(view.document.querySelector('#project-settings-view').hidden, true);
});

test('hotkey refresh failure cannot turn a confirmed save into an unsaved edit', async (t) => {
  const view = await settings(t, async () => preferences(), {
    hotkeys: {
      refresh: async () => {
        throw Error('Hotkey refresh unavailable');
      },
    },
  });
  view.document.querySelector('[name="newNote"]').value = 'Alt+M';
  view.submit();
  await tick();
  assert.match(view.document.querySelector('[data-settings-status]').textContent, /Saved/);
  view.close();
  assert.equal(view.document.querySelector('#project-settings-view').hidden, true);
  assert.equal(view.document.querySelector('#settings-unsaved-dialog').open, false);
});

test('rejected settings retain their draft and still ask before closing', async (t) => {
  const view = await settings(t, async (_path, options) => {
    if (options) throw Error('Settings changed on another runner.');
    return preferences();
  });
  view.document.querySelector('[name="newNote"]').value = 'Alt+M';
  view.submit();
  await tick();
  assert.equal(view.document.querySelector('[name="newNote"]').value, 'Alt+M');
  assert.match(view.document.querySelector('#project-settings-error').textContent, /another runner/);
  view.close();
  assert.equal(view.document.querySelector('#settings-unsaved-dialog').open, true);
});

test('confirmed canonical values and revisions are reused for the next save', async (t) => {
  const posts = [];
  const applied = [];
  let saved = preferences();
  const view = await settings(
    t,
    async (_path, options) => {
      if (options) {
        const input = JSON.parse(options.body);
        posts.push(input);
        saved = {
          ...saved,
          revision: 'two',
          hotkeys: { ...saved.hotkeys, values: { newNote: 'Alt+M' } },
        };
      }
      return saved;
    },
    { hotkeys: { apply: (values) => applied.push(values) } }
  );
  view.document.querySelector('[name="newNote"]').value = 'alt+m';
  view.submit();
  await tick();
  assert.equal(view.document.querySelector('[name="newNote"]').value, 'Alt+M');
  assert.equal(applied[0].newNote, 'Alt+M');
  view.document.querySelector('[name="newNote"]').value = 'Alt+O';
  view.submit();
  await tick();
  assert.equal(posts[1].revision, 'two');
  view.close();
  assert.equal(view.document.querySelector('#settings-unsaved-dialog').open, false);
});

function storageSettings() {
  const store = (id) => ({
    id,
    label: id,
    kind: 'git',
    roles: ['issue', 'coordination', 'artifact'],
  });
  return {
    version: 2,
    projectId: 'fixture',
    revision: 'one',
    mode: 'remote',
    coordination: 'git',
    artifacts: 'git',
    profileDefault: 'git',
    stores: [store('git'), store('other')],
    profiles: [{ id: 'git', label: 'Git', issueStore: 'git', artifactStore: 'git', retired: false }],
  };
}

function storageOverview() {
  return { storage: { configuration: {}, editableFields: [], provider: 'files' } };
}

test('changing only coordination storage skips configuration writes and retains blocked migration drafts', async (t) => {
  const registry = storageSettings();
  const posts = [];
  const view = await settings(
    t,
    async (path, options) => {
      if (options) {
        const input = JSON.parse(options.body);
        posts.push(input);
        if (input.action === 'move-role') throw Error('Finish active issue claims before moving storage.');
        return registry;
      }
      return path.startsWith('/api/issue-stores') ? registry : storageOverview();
    },
    { page: 'storage' }
  );
  view.window.confirm = () => false;
  view.document.querySelector('[name="role:coordination"]').value = 'other';
  view.submit();
  await tick();
  assert.equal(posts.length, 0);
  view.window.confirm = () => true;
  view.submit();
  await tick();
  assert.deepEqual(
    posts.map(({ action }) => action),
    ['move-role']
  );
  assert.equal(view.document.querySelector('[name="role:coordination"]').value, 'other');
  assert.match(view.document.querySelector('[data-settings-status]').textContent, /Not saved/);
  view.close();
  assert.equal(view.document.querySelector('#settings-unsaved-dialog').open, true);
});

test('a rejected storage configuration is written again on retry before it can be called saved', async (t) => {
  let registry = storageSettings();
  let attempts = 0;
  const view = await settings(
    t,
    async (path, options) => {
      if (options) {
        attempts++;
        if (attempts === 1) throw Error('Configuration write unavailable.');
        registry = { ...JSON.parse(options.body).config, revision: 'two' };
        return registry;
      }
      return path.startsWith('/api/issue-stores') ? registry : storageOverview();
    },
    { page: 'storage' }
  );
  view.document.querySelector('[name="profile:git:label"]').value = 'Renamed';
  view.submit();
  await tick();
  view.submit();
  await tick();
  assert.equal(attempts, 2);
  assert.equal(registry.profiles[0].label, 'Renamed');
  assert.match(view.document.querySelector('[data-settings-status]').textContent, /Saved/);
  view.close();
  assert.equal(view.document.querySelector('#project-settings-view').hidden, true);
});

test('Setup guide supports all sign-ins, optional Postgres and saved storage without mutations', async (t) => {
  const calls = [];
  const registry = {
    mode: 'remote',
    stores: [
      { id: 'db', kind: 'postgres', label: 'Team DB' },
      { id: 'bucket', kind: 's3', label: 'Evidence <private>' },
    ],
    profiles: [{ id: 'default', label: 'Team profile', issueStore: 'db', artifactStore: 'bucket' }],
    profileDefault: 'default',
    coordination: 'db',
  };
  const { document, window } = await settings(
    t,
    async (path, options) => {
      calls.push([path, options?.method]);
      if (path === '/api/issue-stores') return registry;
      return {};
    },
    { page: 'setup' }
  );
  const find = (selector) => document.querySelector('[data-setup-guide] ' + selector);
  const text = () => find('h3').parentNode.textContent;
  const choose = (name, index) => find(`[data-guide-choice="${name}"][value="${index}"]`).click();
  const step = (i) => find(`nav [data-guide-step="${i}"]`).click();
  for (const [index, login, key] of [
    [0, 'codex login', 'FACTORY_OPENAI_API_KEY'],
    [1, 'claude auth login', 'FACTORY_ANTHROPIC_API_KEY'],
    [2, 'gemini', 'FACTORY_GEMINI_API_KEY'],
  ]) {
    choose('provider', index);
    choose('method', 0);
    assert.ok(text().includes(login));
    choose('method', 1);
    assert.ok(text().includes(key));
  }
  step(1);
  assert.doesNotMatch(text(), /FACTORY_STORAGE_POSTGRES_URL/);
  choose('database', 1);
  assert.match(text(), /FACTORY_STORAGE_POSTGRES_URL/);
  assert.ok(find('[data-settings-page="postgres"]'));
  document.querySelector('#settings-navigation [data-settings-page="general"]').click();
  await tick();
  document.querySelector('#settings-navigation [data-settings-page="setup"]').click();
  await tick();
  assert.match(text(), /Test connection/);
  step(2);
  assert.match(text(), /Evidence <private>/);
  assert.equal(find('private'), null);
  assert.match(text(), /DynamoDB/);
  assert.match(text(), /S3/);
  for (const page of ['git-storage', 'postgres', 's3', 'dynamodb', 'storage'])
    assert.ok(find('[data-settings-page="' + page + '"]'));
  step(3);
  assert.match(text(), /Google/);
  find('[data-settings-close]').click();
  assert.equal(window.location.search, '');
  assert.ok(calls.every(([, method]) => !method));
});

test('Setup guide remains usable when the store cannot be read', async (t) => {
  const { document } = await settings(
    t,
    async () => {
      throw Error('offline');
    },
    { page: 'setup' }
  );
  document.querySelector('[data-setup-guide] nav [data-guide-step="2"]').click();
  assert.match(document.querySelector('[data-setup-guide]').textContent, /Couldn’t read storage settings/);
});

test('guide can enable a provider, check and install Codex, start login and retest a newly configured key', async (t) => {
  const calls = [];
  const provider = {
    id: 'codex',
    name: 'OpenAI',
    active: false,
    environmentVariables: [{ name: 'FACTORY_OPENAI_API_KEY', present: false }],
  };
  const state = {
    terminalAvailable: true,
    browserLoginAvailable: true,
    revision: 'one',
    providers: [provider],
  };
  const { document } = await settings(
    t,
    async (path, options) => {
      if (path === '/api/issue-stores') return storageSettings();
      if (!options) return state;
      const input = JSON.parse(options.body);
      assert.equal(input.provider, 'codex');
      if (path === '/api/ai-provider-enabled') {
        provider.active = true;
        return state;
      }
      calls.push(input.action);
      if (input.action === 'check-cli')
        return {
          installed: false,
          setup: { step: 'install', canInstall: true, command: 'npm install -g @openai/codex' },
          message: 'Missing',
        };
      return { message: 'Checked ' + input.action };
    },
    { page: 'setup' }
  );
  const button = (name) => document.querySelector(`[data-guide-action="${name}"]`);
  const click = async (name) => {
    assert.equal(button(name).disabled, false);
    button(name).click();
    await tick();
  };
  assert.equal(button('check-cli').disabled, true);
  await click('enable');
  await click('check-cli');
  assert.match(document.body.textContent, /npm install -g @openai\/codex/);
  await click('install');
  await click('login');
  assert.match(document.querySelector('[data-guide-result]').textContent, /Checked login/);
  document.querySelector('[data-guide-choice="method"][value="1"]').click();
  assert.equal(button('test-key').disabled, true);
  assert.match(document.body.textContent, /FACTORY_OPENAI_API_KEY · Missing/);
  provider.environmentVariables[0].present = true;
  await click('recheck');
  await click('test-key');
  assert.match(document.body.textContent, /FACTORY_OPENAI_API_KEY · Found/);
  assert.deepEqual(calls, ['check-cli', 'install', 'login', 'test-key']);
});

test('local ChatGPT sign-in opens OpenAI and tracks completion even with a project key', async (t) => {
  const provider = { id: 'codex', active: true, environmentVariables: [{ present: true }] };
  const authUrl = 'https://auth.openai.com/oauth/authorize?state=test&client_id=test';
  const calls = [];
  const { document, window } = await settings(
    t,
    async (path, options) => {
      if (path === '/api/issue-stores') return storageSettings();
      if (!options) return { browserLoginAvailable: true, providers: [provider] };
      const input = JSON.parse(options.body);
      calls.push(input);
      if (input.action === 'login') return { installed: true, authUrl, loginId: 'abc', message: 'Continue on OpenAI' };
      if (calls.length < 4) return { status: 'pending', message: 'Waiting for sign-in' };
      return { status: 'completed', message: 'ChatGPT sign-in complete' };
    },
    { page: 'setup' }
  );
  let poll;
  window.setTimeout = (callback) => {
    poll = callback;
    return 1;
  };
  const opened = [];
  window.open = (...args) => {
    opened.push(args);
    return null;
  };
  const button = (name) => document.querySelector(`[data-guide-action="${name}"]`);
  button('login').click();
  await tick();
  assert.deepEqual(opened, [[authUrl, '_blank', 'noopener,noreferrer']]);
  assert.equal(document.querySelector('[data-setup-guide] a').href, authUrl);
  assert.equal(button('cancel-login').disabled, false);
  button('login-status').click();
  await tick();
  assert.deepEqual(calls.at(-1), { provider: 'codex', action: 'login-status', loginId: 'abc' });
  assert.match(document.querySelector('[data-guide-result]').textContent, /Waiting for sign-in/);
  const cancel = button('cancel-login');
  await poll();
  assert.equal(button('cancel-login'), cancel);
  await poll();
  assert.equal(document.querySelector('[data-setup-guide] a'), null);
  assert.match(document.querySelector('[data-guide-result]').textContent, /sign-in complete/);
  assert.match(document.body.textContent, /Use project API key/);
});

function storageFixture(t, overview = storageOverview(), config = storageSettings()) {
  const root = mkdtempSync(join(tmpdir(), 'factory-connections-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.issues'));
  delete config.revision;
  writeFileSync(join(root, '.issues/stores.json'), JSON.stringify(config));
  const writes = [];
  async function request(path, options) {
    if (!options) {
      if (path.startsWith('/api/issue-stores')) return safeStoreView(root);
      if (path.startsWith('/api/project-asset-storage')) {
        const stores = safeStoreView(root).stores.filter((store) => store.kind === 's3');
        const assets = stores.map(({ id, label }) => ({
          id,
          name: label + ' artifact',
          stores: [id],
          bytes: 10,
          mediaType: 'text/plain',
          references: [],
        }));
        return {
          phase: 'ready',
          inventory: { assets, stores: stores.map((store) => ({ ...store, available: true })) },
        };
      }
      if (path.startsWith('/api/issue-store-disk-usage')) return { total: '0', tables: [] };
      return overview;
    }
    const input = JSON.parse(options.body);
    writes.push(input);
    if (input.action === 'test') return { message: 'Tested ' + input.storeId };
    if (input.action === 'test-draft-connection') return { message: 'Draft connection verified.' };
    if (input.action === 'remove-connection') {
      const { revision, s3Environment, ...before } = safeStoreView(root);
      before.stores = before.stores.filter(({ id }) => id !== input.storeId).map(({ references, ...store }) => store);
      writeStoreConfig(root, before, { expectedRevision: revision, removedStoreId: input.storeId });
      return safeStoreView(root);
    }
    if (input.action === 'test-postgres-server') return { database: 'factory_test', exists: true };
    assert.equal(input.action, 'configure');
    writeStoreConfig(root, input.config, { expectedRevision: input.revision });
    return safeStoreView(root);
  }
  return { request, writes, read: () => safeStoreView(root) };
}
for (const [page, kind, key, value] of [
  ['postgres', 'postgres', 'urlEnv', 'FACTORY_TEAM_1_URL'],
  ['s3', 's3', 'bucketEnv', 'TEAM_1_BUCKET'],
  ['dynamodb', 'dynamodb', 'table', 'team-1'],
  ['git-storage', 'git', 'branch', 'team-1'],
]) {
  test(page + ' saves two separate connections and tests the selected one without moving data', async (t) => {
    const fixture = storageFixture(t);
    const before = fixture.read();
    const { document, submit, window } = await settings(t, fixture.request, { page });
    const find = (s) => document.querySelector(s);
    if (kind === 'git') {
      assert.equal(find('#settings-page-title').textContent, 'Git storage');
      assert.equal(find('[data-settings-tabs]'), null);
    } else {
      assert.equal(find('#settings-page-title').textContent, 'Data Connections');
      assert.deepEqual(
        [...document.querySelectorAll('[data-settings-tabs] a')].map((link) => link.textContent),
        ['Postgres', 'S3', 'DynamoDB']
      );
      assert.equal(new URL(window.location.href).searchParams.get('settings'), 'data-connections');
      assert.equal(find('#settings-navigation [aria-current="page"]').textContent, 'Data Connections');
    }
    assert.equal(Boolean(find('[data-storage-connections] [data-settings-page="storage"]')), false);
    for (const n of [1, 2]) {
      find('[data-store-add]').click();
      const input = document.activeElement;
      assert.match(input.name, /:label$/);
      input.value = 'Team ' + n;
      find('[name="' + input.name.replace(/label$/, key) + '"]').value = value.replace('1', String(n));
    }
    const draftTest = document.querySelectorAll('[data-test-draft-connection]')[1];
    draftTest.click();
    await tick();
    assert.equal(fixture.writes[0].action, 'test-draft-connection');
    assert.equal(fixture.writes[0].draft.label, 'Team 2');
    assert.deepEqual(fixture.read().stores, before.stores);
    fixture.writes.length = 0;
    submit();
    await tick();
    assert.equal(find('#project-settings-error').textContent, '');
    if (kind === 'postgres') {
      assert.doesNotMatch(
        find('[data-storage-connections]').textContent,
        /Choose where data is saved|Adding a connection does not move data|Use a dedicated database/
      );
      assert.equal(find('[data-postgres-create], [data-store-usage]'), null);
      assert.deepEqual(
        [...document.querySelectorAll('[data-saved-connection] summary')].map((summary) => summary.textContent),
        ['Team 1', 'Team 2']
      );
    }
    const after = fixture.read();
    assert.deepEqual(after.profiles, before.profiles);
    assert.equal(after.coordination, before.coordination);
    assert.equal(after.artifacts, before.artifacts);
    assert.deepEqual(after.stores.slice(0, 2), before.stores);
    const added = after.stores.slice(2);
    assert.equal(added.length, 2);
    for (const [i, store] of added.entries()) {
      assert.equal(store.kind, kind);
      assert.equal(store[key], value.replace('1', String(i + 1)));
      assert.equal(store.label, 'Team ' + (i + 1));
    }
    if (kind === 'postgres') {
      const test = find('[data-postgres-server-test="' + added[1].id + '"]');
      test.click();
      await tick();
      assert.match(
        test.closest('section').querySelector('[data-postgres-server-result]').textContent,
        /database factory_test already exists/
      );
    } else {
      find('[data-store-test="' + added[1].id + '"]').click();
      await tick();
      assert.equal(find('[data-store-result="' + added[1].id + '"]').textContent, 'Tested ' + added[1].id);
    }
    assert.equal(fixture.writes.at(-1).storeId, added[1].id);
    if (kind === 's3') {
      const browse = [...document.querySelectorAll('[data-browse-artifact-store]')];
      assert.deepEqual(
        browse.map((button) => button.dataset.browseArtifactStore),
        added.map((store) => store.id)
      );
      browse[1].click();
      await tick();
      assert.equal(new URL(window.location.href).searchParams.get('artifactStore'), added[1].id);
      assert.equal(find('#settings-page-title').textContent, 'Bucket: Team 2');
      assert.doesNotMatch(find('#project-settings-content').textContent, /Manage S3 buckets/);
      assert.equal(find('select[name="store"]').value, added[1].id);
      assert.match(find('[data-asset-table]').textContent, /Team 2 artifact/);
      assert.doesNotMatch(find('[data-asset-table]').textContent, /Team 1 artifact/);
    }
    if (kind === 's3') {
      find('#settings-navigation [data-settings-page="data-connections"]').click();
      await tick();
      find('[data-settings-tabs] [data-settings-page="s3"]').click();
      await tick();
      find('[data-remove-connection="' + added[0].id + '"]').click();
      await tick();
      assert.equal(fixture.writes.pop().action, 'remove-connection');
      assert.equal(
        fixture.read().stores.some(({ id }) => id === added[0].id),
        false
      );
    }
    find('#settings-navigation [data-settings-page="storage"]').click();
    await tick();
    for (const role of ['issue', 'artifact', 'coordination']) {
      const name = role === 'coordination' ? 'role:coordination' : 'profile:git:' + role + 'Store';
      const field = find('[name="' + name + '"]');
      assert.equal(field.value, 'git');
      assert.equal(
        [...field.options].some((o) => o.value === added[1].id),
        added[1].roles.includes(role)
      );
    }
    if (kind === 'git') {
      const manage = find('[data-manage-storage-connection="profile:git:issueStore"]');
      manage.click();
      await tick();
      assert.equal(find('#settings-navigation [aria-current="page"]').textContent, 'Git');
      assert.equal(find('#settings-page-title').textContent, 'Git storage');
    }
    assert.equal(fixture.writes.length, 2);
  });
}

test('Storage changes defaults independently and keeps draft changes across profile edits', async (t) => {
  const f = storageFixture(t);
  const { window, document, submit } = await settings(t, f.request, { page: 'storage' });
  const field = (name) => document.querySelector('[name="' + name + '"]');
  field('profile:git:artifactStore').value = 'other';
  document.querySelector('[data-profile-add]').click();
  const next = [...document.querySelectorAll('[data-storage-profile]')].at(-1);
  const id = next.dataset.storageProfile;
  field('profile:' + id + ':issueStore').value = 'other';
  field('profile:' + id + ':artifactStore').value = 'git';
  submit();
  await tick();
  assert.equal(f.read().profiles[0].artifactStore, 'other');
  field('profileDefault').value = id;
  field('profileDefault').dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(document.querySelector('[data-storage-choices] select').value, 'other');
  submit();
  await tick();
  assert.equal(f.read().profileDefault, id);
  assert.equal(f.read().profiles[0].issueStore, 'git');
  assert.equal(f.read().coordination, 'git');
  assert.deepEqual(
    f.writes.map((w) => w.action),
    ['configure', 'configure']
  );
});

test('local file choices survive adding a profile and recovery only scans on request', async (t) => {
  const registry = storageSettings();
  registry.mode = 'local';
  for (const store of registry.stores) store.kind = 'files';
  const calls = [];
  const { document } = await settings(
    t,
    async (path) => {
      calls.push(path);
      return path.startsWith('/api/issue-stores')
        ? { ...registry, pendingMigrations: [], pendingUpdates: [], pendingDeletions: [] }
        : storageOverview();
    },
    { page: 'storage' }
  );
  const find = (s) => document.querySelector(s);
  assert.equal(find('[data-storage-recovery]').open, false);
  assert.equal(calls.filter((p) => p.startsWith('/api/issue-stores')).length, 1);
  find('[data-store-discover]').click();
  await tick();
  assert.match(find('[data-store-discovery-status]').textContent, /No unfinished/);
  assert.equal(calls.filter((p) => p.startsWith('/api/issue-stores')).length, 2);
  find('[data-store-add]').click();
  const name = document.activeElement.name;
  assert.match(name, /^store:.*:label$/);
  document.activeElement.value = 'Files on this Mac';
  find('[data-profile-add]').click();
  assert.match(document.activeElement.name, /^profile:.*:label$/);
  assert.equal(find('[name="' + name + '"]').value, 'Files on this Mac');
});

test('saving issue defaults leaves Git publishing rules alone', async (t) => {
  const f = storageFixture(t, {
    storage: {
      provider: 'github',
      configuration: {
        branch: 'queue',
        sharedIssueQueueDirect: true,
        sharedIssueQueueReviewRequired: false,
      },
      editableFields: ['sharedIssueQueueDirect', 'sharedIssueQueueReviewRequired'],
    },
  });
  const { document, submit } = await settings(t, f.request, { page: 'storage' });
  document.querySelector('[name="profile:git:issueStore"]').value = 'other';
  submit();
  await tick();
  assert.equal(f.read().profiles[0].issueStore, 'other');
  assert.deepEqual(
    f.writes.map((w) => w.action),
    ['configure']
  );
});

test('preparing an S3 bucket keeps local storage active', async (t) => {
  const config = storageSettings();
  config.mode = 'local';
  for (const store of config.stores) store.kind = 'files';
  const f = storageFixture(t, storageOverview(), config);
  const before = f.read();
  const { document, submit } = await settings(t, f.request, { page: 's3' });
  document.querySelector('[data-store-add]').click();
  document.querySelector('[name$=":bucketEnv"]').value = 'TEAM_EVIDENCE_BUCKET';
  submit();
  await tick();
  const after = f.read();
  assert.equal(after.stores.at(-1).bucketEnv, 'TEAM_EVIDENCE_BUCKET');
  assert.equal(after.mode, 'local');
  assert.equal(after.coordination, before.coordination);
  assert.equal(after.artifacts, before.artifacts);
  assert.deepEqual(after.profiles, before.profiles);
});
