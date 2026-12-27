import { installCodexFixture } from './codex-schema-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { captureTutorial } from './capture-tutorial.mjs';
import { gitFixture } from './git-fixture.mjs';
import { initializeProviderConfig, readProviderConfig } from './factory-ui/provider-config.mjs';
import { createRequire, registerHooks } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const source = (name) => readFileSync(new URL('./factory-ui/' + name, import.meta.url), 'utf8');

function headerFixture(view) {
  const html = source('flow.html');
  const dialog = html.match(/<dialog id="openai-dialog"[\s\S]*?<\/dialog>/)[0];
  const header = html.match(/<header class="factory-header"[\s\S]*?<\/header>/)[0];
  return (
    '<meta charset="utf-8"><base href="https://factory.example/"><style>' +
    source('flow.css') +
    source('factory-header.css') +
    'body{min-height:100vh}</style>' +
    dialog +
    header +
    '<script type="application/json" id="openai-initial">' +
    JSON.stringify(view) +
    '</script>'
  );
}

test('hosted header selects by keyboard, cancels setup, and tests the requested method without saving', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let paired = false;
  let selected = 'remote';
  let pending;
  const calls = [];
  const idle = [];
  page.on('request', (req) => {
    if (['fetch', 'xhr'].includes(req.resourceType())) idle.push(req.method() + ' ' + req.url());
  });
  await page.clock.install();
  const profile = (machine) => ({
    machine,
    selected,
    method: 'apiKey',
    selectedMethod: 'apiKey',
    online: machine === 'remote' || paired,
    paired: machine === 'remote' || paired,
    name: machine === 'remote' ? 'Remote Factory server' : 'Paired laptop',
    credentials: { apiKey: { available: true }, chatgpt: { available: paired } },
    version: 'v1',
  });
  const fixture = headerFixture(profile('remote'));
  await page.route('https://factory.example/**', async (route) => {
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: fixture });
    if (route.request().method() !== 'POST') return route.abort();
    const action = route.request().postDataJSON();
    calls.push(action);
    if (action.action === 'select' && !paired)
      return route.fulfill({ status: 400, json: { error: 'Connect this machine' } });
    if (action.action === 'select') selected = action.machine;
    if (action.action === 'test') {
      pending = route;
      return;
    }
    await route.fulfill({ json: profile(action.machine) });
  });
  await page.goto('https://factory.example/');
  await page.addScriptTag({ content: source('openai-connection-ui.js') });
  const local = page.getByRole('button', { name: 'Local', exact: true });
  const remote = page.getByRole('button', { name: 'Remote', exact: true });
  const panel = page.getByRole('dialog');
  assert.equal(await remote.getAttribute('aria-pressed'), 'true');
  await page.clock.fastForward(30000);
  assert.deepEqual(idle, []);
  assert.deepEqual(calls, []);
  const headerBounds = await page.locator('#openai-header').boundingBox();
  assert.ok(headerBounds.x >= 0 && headerBounds.x + headerBounds.width <= 390);
  await local.focus();
  await page.keyboard.press('Enter');
  await panel.getByRole('heading', { name: 'Connect this machine' }).waitFor();
  await panel.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await remote.getAttribute('aria-pressed'), 'true');
  paired = true;
  await local.focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(
    () => document.querySelector('[data-openai-machine=local]').getAttribute('aria-pressed') === 'true'
  );
  await page.getByRole('button', { name: /OpenAI settings/ }).click();
  await panel.getByRole('radio', { name: 'ChatGPT' }).check();
  await panel.getByRole('button', { name: 'Test API key' }).click();
  await panel.getByText('Testing API key…', { exact: true }).waitFor();
  assert.equal(calls.at(-1).method, 'apiKey');
  await pending.fulfill({ json: { checkedAt: new Date().toISOString(), version: 'v1' } });
  await panel.getByText(/^Passed ·/).waitFor();
  assert.ok(await panel.getByRole('radio', { name: 'ChatGPT' }).isChecked());
  const bounds = await panel.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
  mkdirSync('.cache/openai-work', { recursive: true });
  await page.screenshot({ path: resolve('.cache/openai-work/header-mobile.png') });
  await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('factory-openai-status', { detail })), {
    ...profile('local'),
    online: false,
    version: 'v2',
    credentials: { chatgpt: { available: false }, apiKey: { available: false } },
  });
  await panel.getByText(/FACTORY_OPENAI_API_KEY · Unknown/).waitFor();
  assert.equal(await panel.getByText(/^Passed ·/).count(), 0);
  assert.ok(await panel.getByRole('button', { name: 'Test API key' }).isDisabled());
  await page.keyboard.press('Escape');
  assert.equal(await local.getAttribute('aria-pressed'), 'true');
  assert.ok(!calls.some(({ action }) => action === 'save'));
});

test('Settings follows the draft method through provider polls while the header waits for Save', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  let method = 'apiKey';
  let available = false;
  const profile = () => ({
    machine: 'remote',
    selected: 'remote',
    method,
    selectedMethod: method,
    online: true,
    paired: true,
    name: 'Remote Factory server',
    version: String(available),
    credentials: { apiKey: { available: true }, chatgpt: { available } },
  });
  await page.route('https://factory.example/**', async (route) => {
    const request = route.request();
    if (request.isNavigationRequest())
      return route.fulfill({
        contentType: 'text/html',
        body:
          headerFixture(profile()) +
          '<aside id="provider-status-banner"><span data-provider-status-text></span></aside>',
      });
    if (request.url().includes('/api/ai-provider-status'))
      return route.fulfill({ json: { providers: [], openAi: profile() } });
    if (request.method() !== 'POST') return route.abort();
    const input = request.postDataJSON();
    if (input.action === 'save') method = input.method;
    return route.fulfill({ json: profile() });
  });
  await page.goto('https://factory.example/');
  await page.addScriptTag({ content: source('openai-connection-ui.js') });
  await page.addScriptTag({ content: source('provider-settings-ui.js') });
  const poll = async () => {
    await page.evaluate(() => {
      window.polled = false;
      window.addEventListener(
        'factory-openai-status',
        () => {
          window.polled = true;
        },
        { once: true }
      );
    });
    await page.clock.fastForward(10000);
    await page.waitForFunction(() => window.polled);
  };
  const screen = page.locator('html');
  const panel = page.getByRole('dialog');
  const settings = page.locator('#openai-settings');
  const save = panel.getByRole('button', { name: 'Save settings' });
  const cancel = panel.getByRole('button', { name: 'Cancel' });
  const chat = panel.getByRole('radio', { name: 'ChatGPT' });
  const key = panel.getByRole('radio', { name: 'API key' });
  const header = async (label) => {
    assert.equal(await settings.locator('span').innerText(), label);
    assert.equal(await page.locator('#openai-health').innerText(), 'Connected');
  };
  const check = async (radio, status) => {
    assert.ok(await radio.isChecked());
    assert.ok(await panel.getByText(status, { exact: true }).isVisible(), status);
    assert.equal(await save.isEnabled(), status === 'Connected');
    await header('API key');
  };
  const select = (control, instruction, expected, status) => ({
    screen,
    control,
    instruction,
    expected,
    act: async () => {
      await control.click();
      await check(control, status);
      await poll();
      await check(control, status);
    },
  });
  await settings.click();
  await key.waitFor();
  await captureTutorial(
    'Factory',
    [
      select(
        chat,
        'Choose ChatGPT before signing in.',
        'Settings shows Setup required and disables Save. The header still shows API key.',
        'Setup required'
      ),
      select(key, 'Switch back to API key.', 'Settings shows Connected and enables Save.', 'Connected'),
      select(chat, 'Select ChatGPT again.', 'The saved API key remains connected.', 'Setup required'),
      {
        screen,
        control: cancel,
        instruction: 'Cancel without saving.',
        expected: 'The header keeps the saved API key.',
        act: async () => {
          await cancel.click();
          await panel.waitFor({ state: 'hidden' });
          await header('API key');
        },
      },
    ],
    '20261226T165643796-fa6b90ad4e418f70'
  );
  await settings.click();
  await chat.click();
  available = true;
  await poll();
  await check(chat, 'Connected');
  await captureTutorial(
    'Factory',
    [
      {
        screen,
        control: save,
        instruction: 'Once ChatGPT is connected, save settings.',
        expected: 'The header switches to ChatGPT.',
        act: async () => {
          await save.click();
          await panel.waitFor({ state: 'hidden' });
          await header('ChatGPT');
        },
      },
    ],
    '20261226T165643796-fa6b90ad4e418f70'
  );
});

test('Remote ChatGPT requires explicit save and keeps API-key billing available', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const calls = [];
  const callback = 'http://127.0.0.1:14555/auth/callback';
  const authorization = new URL('https://auth.openai.com/api/accounts/authorize');
  authorization.search = new URLSearchParams({ state: 'expected', redirect_uri: callback });
  let available = false;
  let method = 'apiKey';
  const accounts = [];
  const signedOut = new Set();
  let active;
  const profile = () => ({
    machine: 'remote',
    selected: 'remote',
    method,
    selectedMethod: method,
    online: true,
    paired: true,
    name: 'Remote Factory server',
    version: String(available),
    credentials: {
      apiKey: { available: true },
      chatgpt: {
        plan: true,
        available,
        maskedIdentity: 'p•••@example.org',
        accounts: accounts.map((id) => ({
          id,
          active: id === active,
          available: !signedOut.has(id),
          label: 'Account ' + id + ' · p•••@example.org',
        })),
      },
    },
  });
  await page.route('https://factory.example/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: headerFixture(profile()),
    })
  );
  await page.goto('https://factory.example/');
  await page.context().route('https://auth.openai.com/**', (route) => route.fulfill({ body: 'Mock consent' }));
  await page.route('https://factory.example/api/openai-connection', async (route) => {
    const input = route.request().postDataJSON();
    calls.push(input.action);
    if (input.action === 'plan-add') return route.fulfill({ json: { url: authorization.href } });
    if (input.action === 'plan-finish') {
      if (input.receipt === 'expired') return route.fulfill({ status: 400, json: { error: 'Receipt expired.' } });
      assert.deepEqual(JSON.parse(Buffer.from(input.receipt, 'base64url').toString()), {
        state: 'expected',
        code: 'ac.1.fixture',
        client_id: 'oaiapp_fixture',
      });
      available = true;
      active = accounts.push(accounts.length + 1);
      return route.fulfill({ json: { connected: true, firstUse: true } });
    }
    if (input.action === 'save') method = input.method;
    if (input.action === 'plan-switch') active = input.accountId;
    if (input.action === 'plan-disconnect') {
      signedOut.add(input.accountId);
      available = !signedOut.has(active);
      return route.fulfill({ json: { revoked: true } });
    }
    await route.fulfill({ json: profile() });
  });
  await page.addScriptTag({ content: source('openai-connection-ui.js') });
  const panel = page.getByRole('dialog');
  const click = (name) => panel.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
  const settings = page.getByRole('button', { name: /OpenAI settings/ });
  await page.evaluate(() => window.openFactoryConnection(true));
  assert.ok(!calls.includes('plan-add'));
  await panel.getByText('node scripts/factory-chatgpt.mjs').waitFor({ timeout: 5000 });
  await panel.getByText(/Wait for .*Ready/).waitFor({ timeout: 5000 });
  await click('Continue with ChatGPT');
  await panel.getByText(/127\.0\.0\.1:14555/).waitFor({ timeout: 5000 });
  await panel.getByText(/copy the entire address/).waitFor({ timeout: 5000 });
  await panel.getByLabel('One-time sign-in receipt').fill('expired', { timeout: 5000 });
  await click('Finish sign-in');
  await panel.getByText('Receipt expired.').waitFor({ timeout: 5000 });
  assert.equal(await panel.getByLabel('One-time sign-in receipt').count(), 0);
  await click('Continue with ChatGPT');
  const field = panel.getByLabel('One-time sign-in receipt');
  const returned =
    callback +
    '?code=ac.1.fixture&scope=ignored&state=expected&iss=https%3A%2F%2Fauth.openai.com&client_id=oaiapp_fixture';
  for (const invalid of [
    returned.replace('expected', 'other'),
    returned + '&code=other',
    returned.replace('14555', '1455'),
    returned.replace('auth.openai.com', 'example.org'),
  ]) {
    await field.fill(invalid);
    await click('Finish sign-in');
    assert.equal(calls.filter((action) => action === 'plan-finish').length, 1);
    assert.equal(await field.inputValue(), '');
  }
  await field.fill(returned);
  await click('Finish sign-in');
  await click('Got it');
  await panel.getByText(/Selected · Account 1 .*Signed in/).waitFor({ timeout: 5000 });
  assert.equal(await panel.getByRole('checkbox').count(), 0);
  assert.equal(
    await panel.getByRole('link', { name: 'Manage usage' }).getAttribute('href'),
    'https://chatgpt.com/settings/usage'
  );
  assert.equal(await panel.getByLabel('One-time sign-in receipt').count(), 0);
  assert.equal(method, 'apiKey');
  await click('Save settings');
  await settings.getByText('ChatGPT plan').waitFor({ timeout: 5000 });
  await settings.click();
  await click('Add account');
  await field.fill(returned);
  await click('Finish sign-in');
  await click('Got it');
  await panel.getByText(/Selected · Account 2/).waitFor({ timeout: 5000 });
  await click('Switch account');
  await panel.getByText(/Selected · Account 1/).waitFor({ timeout: 5000 });
  await panel.getByRole('button', { name: 'Sign out', exact: true }).last().click();
  await panel.getByText(/Account 2 .*Signed out/).waitFor({ timeout: 5000 });
  assert.equal(active, 1);
  assert.equal(available, true);
  await click('Sign out');
  await panel.getByText('ChatGPT disconnected.').waitFor({ timeout: 5000 });
  await panel.getByRole('radio', { name: 'API key' }).check();
  await click('Save settings');
  await settings.getByText('API key').waitFor({ timeout: 5000 });
  assert.equal(method, 'apiKey');
  assert.ok(!calls.includes('login'));
});

async function simulatedOperator() {
  const fixtures = {
    './codex-host-isolation.mjs': 'export const isolatedHostedCodex = () => true',
    './codex-runner-settings.mjs': `export const cachedRunnerChat = () => ({status:'signed-in'});
      export async function codexRunnerSettings() {}`,
    './codex-authentication.mjs': 'export const codexCredentialRef = (_, profile) => "remote-" + profile.method',
  };
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL?.endsWith('/openai-operator.mjs?fixture') && fixtures[name])
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(fixtures[name]) };
      return next(name, context);
    },
  });
  try {
    return await import('./factory-ui/openai-operator.mjs?fixture');
  } finally {
    hooks.deregister();
  }
}

test('saving either OpenAI connection leaves the header and next dispatch on the selected machine', async (t) => {
  const { root } = gitFixture(t, 'openai-selection-');
  installCodexFixture(t, root);
  const provider = initializeProviderConfig(root);
  const { openAiOperator, openAiAction, openAiView, currentOperatorConnection } = await simulatedOperator();
  const device = {
    label: 'Local computer',
    runnerId: 'desktop',
    online: true,
    credentials: {
      chatgpt: { available: true, credentialRef: 'local-chatgpt' },
      apiKey: { available: true, credentialRef: 'local-apiKey' },
    },
  };
  const service = { root, codexDevices: { local: () => device } };
  const run = (fn) => openAiOperator.run({ operatorId: 'example', browserId: 'desktop' }, fn);
  const dispatch = () => run(() => currentOperatorConnection(service));
  const view = (machine) => run(() => openAiView(service, machine));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(5000);
  await page.route('https://factory.example/', (route) =>
    route.fulfill({ contentType: 'text/html', body: headerFixture(view()) })
  );
  await page.route('https://factory.example/api/openai-connection', async (route) => {
    const json = await run(() => openAiAction(service, route.request().postDataJSON()));
    await route.fulfill({ json });
  });
  const reopen = async () => {
    await page.goto('https://factory.example/');
    await page.addScriptTag({ content: source('openai-connection-ui.js') });
  };
  const panel = page.getByRole('dialog');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const screen = page.locator('body');
  const header = (machine) => page.locator('[data-openai-machine=' + machine + '][aria-pressed=true]');
  const settings = page.locator('#openai-settings');
  const checkTarget = async (before) => {
    await header(before.machine).waitFor();
    assert.equal(await settings.locator('span').innerText(), before.method === 'chatgpt' ? 'ChatGPT' : 'API key');
    assert.equal(await page.locator('#openai-health').innerText(), 'Connected');
    assert.deepEqual(dispatch(), before);
  };
  await reopen();
  for (const [active, other] of [
    ['Local', 'Remote'],
    ['Remote', 'Local'],
  ]) {
    const target = active.toLowerCase();
    const control = button(active);
    await captureTutorial('Factory', [
      {
        screen,
        control,
        instruction: 'Select ' + active + ' in the header.',
        expected: 'New work runs on ' + active + '.',
        act: async () => {
          await control.click();
          await header(target).waitFor();
          assert.equal(dispatch().machine, target);
        },
      },
    ]);
    const before = dispatch();
    const original = view(target);
    await reopen();
    await checkTarget(before);
    const configure = button('Configure ' + other);
    const inspectOther = async () => {
      await configure.click();
      await panel.getByRole('heading', { name: new RegExp(other) }).waitFor();
      assert.deepEqual(dispatch(), before);
    };
    for (const method of ['chatgpt', 'apiKey']) {
      await settings.click();
      await configure.waitFor();
      await captureTutorial('Factory', [
        {
          screen,
          control: configure,
          instruction: 'Choose Configure ' + other + ' in OpenAI settings.',
          expected: other + ' settings open while ' + active + ' stays selected.',
          act: inspectOther,
        },
      ]);
      const radio = panel.getByRole('radio', { name: method === 'chatgpt' ? 'ChatGPT' : 'API key' });
      await radio.check();
      const credits = panel.getByRole('checkbox');
      if (method === 'chatgpt') await credits.check();
      const save = button('Save settings');
      await captureTutorial('Factory', [
        {
          screen,
          control: save,
          instruction: 'Save the ' + other + ' connection.',
          expected: active + ' stays selected in the header.',
          act: async () => {
            await save.click();
            await panel.waitFor({ state: 'hidden' });
            await checkTarget(before);
          },
        },
      ]);
      await reopen();
      await checkTarget(before);
      await settings.click();
      await inspectOther();
      assert.ok(await radio.isChecked());
      assert.equal(await credits.isChecked(), method === 'chatgpt');
      assert.deepEqual(view(target), original);
      assert.deepEqual(readProviderConfig(root), provider);
      await button('Cancel').click();
    }
  }
});
