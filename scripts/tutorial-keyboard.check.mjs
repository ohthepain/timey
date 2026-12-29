import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

test('Keyboard selection advances a live tutorial once and keydown still requires the recorded key', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 360 } });
  await page.setContent(`<style>body{margin:0;padding:48px;font:18px system-ui}select,input{display:block;font:inherit;width:240px;margin:10px 0}</style>
    <label for="view">View</label>
    <select id="view" size="2"><option selected>All</option><option>Open</option></select>
    <label for="search">Search</label><input id="search">`);
  await page.addScriptTag({ type: 'module', path: 'scripts/factory-ui/tutorial-guide.js' });
  const screen = page.locator('html');
  const view = page.getByLabel('View');
  const search = page.getByLabel('Search');
  const guide = page.getByLabel('Live tutorial');
  function steps(replay) {
    return [
      {
        screen,
        control: view,
        instruction: 'Select All and press ArrowDown.',
        expected: 'Open is selected.',
        async act() {
          await view.click({ position: { x: 10, y: 10 } });
          if (replay) assert.match(await guide.innerText(), /Step 1 of 2/);
          await view.press('ArrowDown');
          assert.equal(await view.inputValue(), 'Open');
          if (replay) assert.match(await guide.innerText(), /Step 2 of 2/);
        },
      },
      {
        screen,
        control: search,
        instruction: 'Click Search and press Enter.',
        expected: 'The tutorial finishes.',
        async act() {
          await search.click();
          if (replay) {
            await search.press('ArrowUp');
            assert.match(await guide.innerText(), /Step 2 of 2/);
          }
          await search.press('Enter');
          if (replay) assert.match(await guide.innerText(), /Walkthrough complete/);
        },
      },
    ];
  }
  const recording = await captureTutorial('Factory', steps(false), undefined, null);
  const [change, keydown] = recording.steps.map((step) => step.live);

  await t.test('Only the final keydown saves a key', () => {
    assert.equal(change.event, 'change');
    assert.ok(!Object.hasOwn(change, 'key'));
    assert.equal(keydown.event, 'keydown');
    assert.equal(keydown.key, 'Enter');
  });
  for (const stale of [false, true]) {
    await t.test(stale ? 'Replay with a stale key' : 'Replay as recorded', async () => {
      await view.selectOption('All');
      await page.evaluate(
        (items) =>
          window.startLiveGuide({
            steps: items.map(({ live, instruction, expected }) => ({
              ...live,
              instruction,
              expected,
              away: () => false,
              resolve: () => window.liveControl(document, live),
            })),
            complete() {},
          }),
        recording.steps.map(({ live, instruction, expected }) => ({
          live: stale && live === change ? { ...live, key: 'ArrowDown' } : live,
          instruction,
          expected,
        }))
      );
      await captureTutorial('Factory', steps(true), undefined, stale ? null : undefined);
    });
  }
});
