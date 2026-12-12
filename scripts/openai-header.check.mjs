import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const source = (name) => readFileSync(new URL('./factory-ui/' + name, import.meta.url), 'utf8');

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
  const html = source('flow.html');
  const dialog = html.match(/<dialog id="openai-dialog"[\s\S]*?<\/dialog>/)[0];
  const header = html.match(/<header class="factory-header"[\s\S]*?<\/header>/)[0];
  const fixture =
    '<meta charset="utf-8"><base href="https://factory.example/"><style>' +
    source('flow.css') +
    source('factory-header.css') +
    '</style>' +
    dialog +
    header +
    '<script type="application/json" id="openai-initial">' +
    JSON.stringify(profile('remote')) +
    '</script>';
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
