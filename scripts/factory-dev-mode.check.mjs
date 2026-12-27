import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { serverControl } from './factory-ui/server-control.mjs';

async function project(t, digit) {
  const { service, server, browser } = await flowChromeFixture(t);
  const revision = digit.repeat(40);
  service.runtimeIdentity = { revision, checkout: service.root, sourceChanged: false };
  service.serverControl = serverControl(service, () => assert.fail('Restart must be cancelled'));
  await browser.close();
  return { url: 'http://127.0.0.1:' + server.address().port, revision, service, chrome: browser.browserType() };
}

function step(screen, control, instruction, expected, check) {
  return {
    screen,
    control,
    instruction,
    expected,
    async act() {
      await control.click();
      await check();
    },
  };
}

async function serverSteps(page, { revision, service }) {
  const header = page.locator('.factory-header');
  const button = (name) => header.getByRole('button', { name, exact: true });
  const running = button('Pause Factory').filter({ hasText: 'Running' });
  const paused = button('Play Factory').filter({ hasText: 'Paused' });
  const restart = button('Restart server');
  const cancel = button('Cancel restart');
  const dialog = page.getByRole('dialog', { name: 'Restart server' });
  const copy = button('Copy Factory revision ' + revision);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  return [
    step(header, copy, 'Click the Git hash.', 'Factory copies the full revision.', async () => {
      await page.waitForFunction(async (value) => (await navigator.clipboard.readText()) === value, revision);
    }),
    step(header, running, 'Click Running.', 'Factory pauses new work.', async () => {
      await paused.waitFor();
      assert.equal(service.serverControl.status().mode, 'paused');
    }),
    step(header, paused, 'Click Paused.', 'Factory resumes work.', async () => {
      await running.waitFor();
      assert.equal(service.serverControl.status().mode, 'running');
    }),
    step(page.locator('body'), restart, 'Open Restart server.', 'Factory asks you to confirm the restart.', () =>
      dialog.waitFor()
    ),
    step(
      page.locator('body'),
      dialog.getByRole('button', { name: 'Restart', exact: true }),
      'Confirm Restart.',
      'Cancel restart appears while Factory drains.',
      async () => {
        await cancel.waitFor();
        assert.equal(service.serverControl.status().restartPhase, 'draining');
      }
    ),
    step(header, cancel, 'Click Cancel restart.', 'Restart server returns and Factory stays running.', async () => {
      await restart.waitFor();
      await running.waitFor();
      assert.equal(service.serverControl.status().restartPhase, null);
    }),
  ];
}

async function checkHeader(page, revision, enabled) {
  const header = page.locator('.factory-header');
  const toggle = header.getByRole('switch', { name: 'Dev mode' });
  const hash = header.getByText(revision.slice(0, 7), { exact: true });
  await header.getByRole('button', { name: 'Pause Factory' }).waitFor();
  assert.equal(await toggle.isChecked(), enabled);
  const box = await toggle.boundingBox();
  const git = await hash.boundingBox();
  assert.ok(git.x >= box.x + box.width && git.x - box.x - box.width < 10);
  for (const control of [hash, header.locator('[data-server-toggle]'), header.locator('[data-server-restart]')]) {
    const rect = await control.boundingBox();
    assert.ok(Math.abs(rect.y + rect.height / 2 - box.y - box.height / 2) <= 2, JSON.stringify({ rect, box }));
  }
  const tools = header.locator('.factory-header-tools');
  for (const selector of [
    '#project-actions',
    '#github-calls-button',
    '#postgres-calls-button',
    '#diagnostics-trigger',
    '.server-heap',
    '#project-tab-publish',
  ]) {
    assert.equal(await tools.locator(selector).isVisible(), enabled, selector);
  }
  if (enabled) {
    assert.equal(await toggle.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(255, 79, 0)');
    await tools.getByText(/^Heap [0-9]/).waitFor();
    for (const id of ['github-call-total', 'postgres-call-reads', 'postgres-call-writes', 'codex-call-total']) {
      await tools
        .locator('#' + id)
        .filter({ hasText: /[0-9]/ })
        .waitFor();
    }
  } else {
    assert.equal(await tools.boundingBox(), null);
    await header.locator('.factory-theme input:checked').focus();
    await page.keyboard.press('Tab');
    assert.equal(await tools.locator(':focus').count(), 0);
  }
  return (await header.boundingBox()).height;
}

test('Dev mode shares the Factory header preference across projects and Chrome sessions', async (t) => {
  mkdirSync('.issues/evidence', { recursive: true });
  const root = mkdtempSync(join(resolve('.issues/evidence'), 'dev-mode-'));
  const profile = join(root, 'profile');
  const stateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => {
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
    rmSync(root, { force: true, recursive: true });
  });
  const first = await project(t, 'a');
  const second = await project(t, 'b');
  const walkthroughs = [];
  const command = ['node', '--test', 'scripts/factory-dev-mode.check.mjs'];
  let compactHeight;
  for (const [session, enabled] of [false, true, false].entries()) {
    const context = await first.chrome.launchPersistentContext(profile, {
      channel: 'chrome',
      viewport: { width: 1440, height: 900 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    try {
      const page = context.pages()[0];
      page.setDefaultTimeout(6000);
      await page.goto(first.url);
      const height = await checkHeader(page, first.revision, enabled);
      await page.goto(second.url);
      await checkHeader(page, second.revision, enabled);
      t.diagnostic('Both projects opened with Dev mode ' + (enabled ? 'on' : 'off'));
      if (session === 0) compactHeight = height;
      if (session === 2) {
        assert.equal(height, compactHeight);
        break;
      }
      const screen = page.locator('.factory-header');
      const toggle = screen.getByRole('switch', { name: 'Dev mode' });
      const change = step(
        screen,
        toggle,
        enabled ? 'Turn off Dev mode.' : 'Turn on Dev mode.',
        enabled ? 'The tools row disappears.' : 'Open actions, diagnostics and Publish appear.',
        async () => {
          const next = await checkHeader(page, second.revision, !enabled);
          assert.ok(enabled ? next < height : next > height);
        }
      );
      const recording = await captureTutorial('Factory', [...(await serverSteps(page, second)), change]);
      walkthroughs.push({ ...recording, command });
    } finally {
      await context.close();
    }
  }
  writeFileSync('.issues/evidence/dev-mode.json', JSON.stringify({ walkthroughs }));
});
