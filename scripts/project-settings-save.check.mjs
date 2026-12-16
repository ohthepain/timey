import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  for (const file of ['issue-store-ui.js', 'project-settings-ui.js'])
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
        saved = { ...saved, revision: 'two', hotkeys: { ...saved.hotkeys, values: { newNote: 'Alt+M' } } };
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
  const store = (id) => ({ id, label: id, kind: 'git', roles: ['issue', 'coordination', 'artifact'] });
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
  view.document.querySelector('[name="role:coordination"]').value = 'other';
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
  assert.match(text(), /Test server connection/);
  step(2);
  assert.match(text(), /Evidence <private>/);
  assert.equal(find('private'), null);
  assert.match(text(), /DynamoDB/);
  assert.match(text(), /S3/);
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
  const state = { terminalAvailable: true, browserLoginAvailable: true, revision: 'one', providers: [provider] };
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
