import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { factoryGitFixture } from './git-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const command = ['node', '--test', 'scripts/shared-notes-browser.check.mjs'];

async function withDeployment(browser, root, exercise) {
  const service = new FactoryUI(root);
  const server = createFactoryServer(service, { projectAccountOrigin: '' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1280 } });
  page.setDefaultTimeout(12000);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.locator('#home-title').waitFor();
    await exercise(page);
  } finally {
    await page.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    service.close();
  }
}

const title = (page, text) => page.locator('#local-note-list').getByRole('button', { name: text, exact: true });
const field = (page) => page.locator('#local-note-text');
const save = (page) => page.locator('#local-note-form').getByRole('button', { name: 'Save', exact: true });

async function add(page, text) {
  await page.locator('#local-note-quick').click();
  await field(page).fill(text);
  await save(page).click();
  await title(page, text).waitFor();
}

async function folderField(page) {
  await page.locator('#project-settings').click();
  const input = page.getByRole('textbox', { name: 'Local notes folder', exact: true });
  await input.waitFor();
  return input;
}

async function configure(page, folder, merge, recordings) {
  const input = await folderField(page);
  assert.equal(await input.inputValue(), '');
  await input.fill(folder);
  const choice = page.getByRole('checkbox', { name: 'Merge existing notes into this folder' });
  const control = page.locator('#project-settings-content [data-settings-save] button');
  const act = async () => {
    await control.click();
    await page
      .locator('[data-settings-status]')
      .filter({ hasText: /^Saved$/ })
      .waitFor();
  };
  if (merge) {
    const screen = page.locator('#project-settings-content');
    await choice.scrollIntoViewIfNeeded();
    recordings.push(
      await captureTutorial('Factory', [
        {
          screen,
          control: choice,
          instruction: 'In General, enter the shared Local notes folder and select Merge existing notes.',
          expected: 'The checkbox shows that existing notes will be copied into the selected folder.',
          async act() {
            await choice.click();
            assert.ok(await choice.isChecked());
            await control.scrollIntoViewIfNeeded();
          },
        },
        {
          screen,
          control,
          act,
          instruction: 'Select Save to use the shared folder on this deployment.',
          expected: 'Saved appears beside the button.',
        },
      ])
    );
  } else {
    await choice.uncheck();
    await act();
  }
  await page.locator('[data-settings-close]').click();
}

async function verifyRestart(page, folder) {
  const input = await folderField(page);
  assert.equal(await input.inputValue(), folder);
  await page.locator('[data-settings-close]').click();
  await title(page, 'Shared plan').waitFor();
  assert.equal(await title(page, 'Private plan').count(), 0);
}

async function verifyChanges(a, b) {
  await add(a, 'Other idea');
  await title(b, 'Other idea').waitFor();
  const rows = b.locator('#local-note-list > li');
  assert.equal(await rows.first().locator('.local-note-title').innerText(), 'Other idea');
  await rows.first().getByRole('button', { name: 'Reorder note' }).press('Alt+ArrowDown');
  await a.locator('#local-note-list > li:first-child').getByText('Shared plan').waitFor();
  const row = a.locator('#local-note-list > li').filter({ hasText: 'Other idea' });
  await row.getByRole('checkbox').check();
  await b.locator('#local-note-list input:checked').waitFor();
  assert.ok(await rows.last().getByRole('checkbox').isChecked());
  await rows.last().getByRole('button', { name: 'Delete note' }).click();
  await title(a, 'Other idea').waitFor({ state: 'detached' });
}

async function verifyConflict(a, b, recordings) {
  await title(a, 'Shared plan').click();
  await field(a).fill('My draft');
  await title(b, 'Shared plan').click();
  await field(b).fill('Updated plan');
  await save(b).click();
  await title(a, 'Updated plan').waitFor();
  assert.equal(await field(a).inputValue(), 'My draft');
  const control = a.getByRole('button', { name: 'Save as new note' });
  await control.waitFor();
  assert.equal(await field(a).inputValue(), 'My draft');
  recordings.push(
    await captureTutorial('Factory', [
      {
        screen: a.locator('#local-notes'),
        control,
        instruction: 'Save the draft as a new note after someone edits the original.',
        expected: 'The sidebar shows both the draft and the updated original.',
        async act() {
          await control.click();
          await title(a, 'My draft').waitFor();
          await title(a, 'Updated plan').waitFor();
        },
      },
    ])
  );
  await title(b, 'My draft').waitFor();
  await title(b, 'Updated plan').waitFor();
}

async function verifyOutage(a, b, folder) {
  await title(a, 'Updated plan').click();
  await field(a).fill('Retry after reconnecting');
  renameSync(folder, folder + '-offline');
  await save(a).click();
  await a
    .locator('#local-note-status')
    .filter({ hasText: /unavailable|ENOENT|not found|missing|folder|directory/i })
    .waitFor();
  assert.equal(await field(a).inputValue(), 'Retry after reconnecting');
  renameSync(folder + '-offline', folder);
  await save(a).click();
  await title(b, 'Retry after reconnecting').waitFor();
}

async function verifyReset(a, b, recordings) {
  await b.locator('#local-note-quick').click();
  await field(b).fill('Draft before reset');
  const input = await folderField(b);
  await input.clear();
  const control = b.locator('#project-settings-content [data-settings-save] button');
  recordings.push(
    await captureTutorial('Factory', [
      {
        screen: b.locator('#project-settings-content'),
        control,
        instruction: 'Clear the Local notes folder and save with merge off to return to this deployment’s notes.',
        expected: 'The folder field stays blank and Saved appears.',
        async act() {
          await control.click();
          await b
            .locator('[data-settings-status]')
            .filter({ hasText: /^Saved$/ })
            .waitFor();
          assert.equal(await input.inputValue(), '');
        },
      },
    ])
  );
  await b.locator('[data-settings-close]').click();
  await title(b, 'Private plan').waitFor();
  assert.equal(await field(b).inputValue(), 'Draft before reset');
  await save(b).click();
  await b.getByText('Local notes folder changed. Your draft is still here.', { exact: true }).waitFor();
  await b.getByRole('button', { name: 'Save as new note' }).click();
  await title(b, 'Draft before reset').waitFor();
  assert.equal(await title(b, 'Retry after reconnecting').count(), 0);
  await title(a, 'Retry after reconnecting').waitFor();
}

test('two restarted deployments share notes and preserve drafts through conflict and outage', async (t) => {
  const roots = ['alpha', 'beta'].map((name) => {
    const { root, git } = factoryGitFixture(t, 'notes-' + name + '-', 'dev');
    git('branch', '-M', 'dev');
    git('commit', '-qm', 'Disposable project');
    return root;
  });
  const folder = join(roots[0], 'shared');
  mkdirSync(folder);
  const recordings = [];
  const browser = await chromium.launch({ channel: 'chrome' });
  const both = (exercise) =>
    withDeployment(browser, roots[0], (a) => withDeployment(browser, roots[1], (b) => exercise(a, b)));
  try {
    await both(async (a, b) => {
      await add(a, 'Shared plan');
      await add(b, 'Private plan');
      await configure(a, folder, true, recordings);
      await configure(b, folder, false, recordings);
      await title(b, 'Shared plan').waitFor();
    });
    await both(async (a, b) => {
      await verifyRestart(a, folder);
      await verifyRestart(b, folder);
      await verifyChanges(a, b);
      await verifyConflict(a, b, recordings);
      await verifyOutage(a, b, folder);
      await verifyReset(a, b, recordings);
    });
  } finally {
    await browser.close();
  }
  mkdirSync('.issues/evidence', { recursive: true });
  const walkthroughs = recordings.map((recording) => ({ ...recording, command }));
  writeFileSync('.issues/evidence/notes-walk.json', JSON.stringify({ walkthroughs }));
});
