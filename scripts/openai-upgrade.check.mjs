import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { captureTutorial } from './capture-tutorial.mjs';
import { codexSchemaFixture } from './codex-schema-fixture.mjs';
import {
  openAiAction,
  openAiOperator,
  checkedOpenAiView,
  currentOperatorConnection,
} from './factory-ui/openai-operator.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const source = (name) => readFileSync(new URL('./factory-ui/' + name, import.meta.url), 'utf8');
const operator = { operatorId: 'fixture', browserId: 'fixture' };
const cli = `import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2);
${codexSchemaFixture}`;

async function fixture(t, machine) {
  mkdirSync('.cache', { recursive: true });
  const root = mkdtempSync(resolve('.cache/upgrade-'));
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(() => {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  });
  const key = (available) => writeFileSync(resolve(root, '.env'), available ? 'FACTORY_OPENAI_API_KEY=fixture' : '');
  key(true);
  const device = {
    runnerId: 'fixture',
    label: 'Paired computer',
    online: true,
    credentials: { apiKey: { available: true, credentialRef: 'fixture' } },
  };
  const service = { root, codexDevices: { local: () => device } };
  const action = (input) => openAiOperator.run(operator, () => openAiAction(service, { machine, ...input }));
  if (machine === 'local') {
    await action({ action: 'save', method: 'apiKey' });
    await action({ action: 'select' });
  }
  function upgrade(required) {
    if (machine === 'local')
      device.credentials.upgrade = required ? 'Install or upgrade Codex CLI on the paired computer.' : undefined;
    else
      writeFileSync(resolve(root, 'codex'), '#!' + process.execPath + '\n' + (required ? 'process.exit(1)' : cli), {
        mode: 0o700,
      });
  }
  upgrade(true);
  return {
    action,
    upgrade,
    device,
    key,
    view: () => openAiOperator.run(operator, () => checkedOpenAiView(service)),
    launch: () => openAiOperator.run(operator, () => currentOperatorConnection(service)),
  };
}

test('Remote rejects an incompatible CLI before the first inspection', async (t) => {
  const runner = await fixture(t, 'remote');
  assert.throws(runner.launch, /upgrade Codex CLI/);
  runner.upgrade(false);
  assert.equal(runner.launch().method, 'apiKey');
});

test('Remote rechecks CLI replacements between polls', async (t) => {
  const runner = await fixture(t, 'remote');
  runner.upgrade(false);
  assert.equal((await runner.view()).upgrade, undefined);
  assert.equal(runner.launch().machine, 'remote');
  runner.upgrade(true);
  assert.throws(runner.launch, /upgrade Codex CLI/);
  runner.upgrade(false);
  assert.equal(runner.launch().machine, 'remote');
});

async function browserPage(t, runner, initial) {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.clock.install();
  const html = source('flow.html');
  await page.route('https://factory.example/**', async (route) => {
    const request = route.request();
    if (request.isNavigationRequest())
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body:
          '<!doctype html><style>html{min-height:100vh}' +
          source('flow.css') +
          source('factory-header.css') +
          '</style>' +
          '<header class="factory-header">' +
          html.match(/<div id="openai-header"[\s\S]*?<\/div>\s*<\/div>/)[0] +
          '</header>' +
          html.match(/<dialog id="openai-dialog"[\s\S]*?<\/dialog>/)[0] +
          '<aside id="provider-status-banner"><span data-provider-status-text></span></aside>' +
          '<script type="application/json" id="openai-initial">' +
          JSON.stringify(initial) +
          '</script>',
      });
    if (request.url().includes('/api/ai-provider-status'))
      return route.fulfill({ json: { providers: [], openAi: await runner.view() } });
    if (request.method() === 'POST') return route.fulfill({ json: await runner.action(request.postDataJSON()) });
    return route.abort();
  });
  await page.goto('https://factory.example/');
  await page.addScriptTag({ content: source('openai-connection-ui.js') });
  await page.addScriptTag({ content: source('provider-settings-ui.js') });
  return page;
}

async function captureRecovery(page, label, expected) {
  const control = page.getByRole('button', { name: 'Cancel' });
  await captureTutorial('Factory', [
    {
      screen: page.locator('html'),
      control,
      instruction: 'Review the recovery instructions and click Cancel.',
      expected,
      act: async () => {
        await control.click();
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
        assert.equal(await page.locator('#openai-health').innerText(), label);
      },
    },
  ]);
}

async function checkRecovery(page, runner, machine, status) {
  if (machine === 'local') {
    runner.device.online = false;
    await page.clock.fastForward(10000);
    await status('Offline');
    await page.getByText(/Reconnect it/).waitFor();
    assert.throws(runner.launch, /offline/);
    await captureRecovery(page, 'Offline', 'The header still shows Offline until the paired computer reconnects.');
    await page.locator('#openai-settings').click();
    await status('Offline');
    runner.device.online = true;
    runner.device.credentials.apiKey = { available: false };
  } else runner.key(false);
  runner.upgrade(false);
  await page.clock.fastForward(10000);
  await status('Setup required');
  await page.getByText(/FACTORY_OPENAI_API_KEY · Missing/).waitFor();
  await page.getByText(/Configure the/).waitFor();
  assert.throws(runner.launch, /Configure/);
  await captureRecovery(page, 'Setup required', 'The ' + machine + ' runner still needs a credential.');
}

for (const machine of ['local', 'remote'])
  test(machine + ' fixture rejects an outdated runner and recovers after Check again', async (t) => {
    const runner = await fixture(t, machine);
    const initial = await runner.view();
    assert.ok(initial.credentials.apiKey.available);
    assert.match(initial.upgrade, /upgrade Codex CLI/);
    assert.throws(runner.launch, /upgrade Codex CLI/);
    await assert.rejects(runner.action({ action: 'select' }), /upgrade Codex CLI/);
    const page = await browserPage(t, runner, initial);
    const panel = page.getByRole('dialog');
    const settings = page.locator('#openai-settings');
    const again = panel.getByRole('button', { name: 'Check again' });
    const screen = page.locator('html');
    async function status(label) {
      await panel.getByText(label, { exact: true }).waitFor();
      assert.equal(await page.locator('#openai-health').innerText(), label);
    }
    assert.equal(await page.locator('#openai-health').innerText(), 'Upgrade required');
    await captureTutorial('Factory', [
      {
        screen,
        control: settings,
        instruction: 'Open OpenAI settings for the ' + machine + ' runner.',
        expected: 'Upgrade required appears with Codex instructions.',
        act: async () => {
          await settings.click();
          await status('Upgrade required');
          await panel.getByText(/upgrade Codex CLI/).waitFor();
          await panel.getByText(/^npm install -g/).waitFor();
          assert.ok(await panel.getByRole('button', { name: 'Save settings' }).isDisabled());
        },
      },
      {
        screen,
        control: again,
        instruction: 'After upgrading Codex, click Check again.',
        expected: 'Settings and the header show Connected.',
        act: async () => {
          runner.upgrade(false);
          await again.click();
          await status('Connected');
          assert.equal(runner.launch().machine, machine);
          assert.ok(await panel.getByRole('button', { name: 'Save settings' }).isEnabled());
        },
      },
    ]);
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await settings.click();
    await status('Connected');
    runner.upgrade(true);
    await page.clock.fastForward(10000);
    await status('Upgrade required');
    assert.throws(runner.launch, /upgrade Codex CLI/);
    await checkRecovery(page, runner, machine, status);
  });
