import assert from 'node:assert/strict';
import { copyFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function openIssues({ browser, server, service }) {
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/project-issues');
  await page.locator('#search').waitFor();
  return page;
}

async function checkField(field, value, start, end = start) {
  assert.deepEqual(
    await field.evaluate((el) => [el.value, document.activeElement === el, el.selectionStart, el.selectionEnd]),
    [value, true, start, end]
  );
}

async function delaySearch(page, query) {
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    (url) => url.pathname === '/api/project-issues' && url.searchParams.get('search') === query,
    async (route) => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  return { held: held.promise, release: release.resolve };
}

const command = ['node', '--test', 'scripts/project-issues-actions-browser.check.mjs'];
const walkthroughs = [];
async function record(page, control, instruction, expected, act) {
  const recording = await captureTutorial('Factory', [
    { screen: page.locator('body'), control, instruction, expected, act },
  ]);
  walkthroughs.push({ ...recording, command });
  writeFileSync('.issues/evidence/issues-actions.json', JSON.stringify({ walkthroughs }));
}

test('Search issues retains the caret and selection across delayed matches and respects blur', async (t) => {
  const app = await flowChromeFixture(t);
  await savedIssue(app.service, 'orchid');
  await savedIssue(app.service, 'other');
  await writeBrowserIssue(app.service, { id: 'report-only', title: 'Flower notes', body: 'orchid' });
  const page = await openIssues(app);
  const field = page.getByRole('searchbox');
  const notes = page.locator('[data-issue-row="report-only"]');
  const delayed = await delaySearch(page, 'orchid');
  await record(
    page,
    field,
    'Type in Search issues and edit the middle of the query.',
    'Title matches appear first. Report matches arrive without changing the selection.',
    async () => {
      await field.click();
      await page.keyboard.type('orcidz');
      await checkField(field, 'orcidz', 6);
      await page.keyboard.press('Backspace');
      await checkField(field, 'orcid', 5);
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.type('h');
      await checkField(field, 'orchid', 4);
      assert.deepEqual(
        await page
          .locator('[data-issue-row]')
          .allTextContents()
          .then((rows) => rows.map((row) => row.includes('Switch to orchid'))),
        [true]
      );
      await page.keyboard.press('Shift+ArrowLeft');
      await delayed.held;
      await checkField(field, 'orchid', 3, 4);
      delayed.release();
      await notes.waitFor();
      await checkField(field, 'orchid', 3, 4);
    }
  );
  const next = await delaySearch(page, 'orch');
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await next.held;
  await notes.waitFor({ state: 'hidden' });
  const other = page.locator('[data-queue-refresh]');
  await other.focus();
  next.release();
  await notes.waitFor();
  assert.ok(await other.evaluate((el) => el === document.activeElement));
  assert.equal(await field.inputValue(), 'orch');
});
