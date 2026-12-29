import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { importBrowserIssue } from './flow-browser-fixture.mjs';

async function checkClose(page, project, url, number, title) {
  const id = '20261229-close-' + number;
  await importBrowserIssue(
    project,
    id,
    `---\nid: ${id}\ntitle: ${title}\nstate: backlog\n---\n\nReview the change.\n`,
    'open',
    number
  );
  await page.goto(url + '/?issue=' + id);
  await page
    .locator('#issue-number')
    .filter({ hasText: '#' + number })
    .waitFor();
  const control = page.locator('#close-with-reason');
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Select Close in the issue header.',
      expected: 'The dialog shows the full issue number and title.',
      async act() {
        await control.click();
        const heading = page.getByRole('heading', { name: `Close #${number} — ${title}`, exact: true });
        await heading.waitFor();
        await page.locator('#closure-reason').waitFor();
        const layout = await heading.evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const box = node.getBoundingClientRect();
          return {
            wrapped: range.getClientRects().length > 1,
            fits:
              node.scrollWidth <= node.clientWidth &&
              node.scrollHeight <= node.clientHeight &&
              box.top >= 0 &&
              box.bottom <= innerHeight,
          };
        });
        assert.ok(layout.fits);
        if (number === 124) assert.ok(layout.wrapped);
      },
    },
  ]);
  await page.locator('#cancel-issue-closure').click();
}

test('Factory header connects the selected chat from Home and Close identifies each issue', async (t) => {
  const { service, project, url, context, appUrl } = await connectedChatFixture(t);
  copyFileSync('.issues/triage-labels.md', join(project, '.issues/triage-labels.md'));
  const issues = await context.newPage();
  await ensureProjectStores(service);
  await checkClose(issues, project, url, 123, 'Update the release notes');
  await checkClose(
    issues,
    project,
    url,
    124,
    'Keep the full issue title visible when reviewing changes to the release notes for ' + 'a'.repeat(105)
  );
  await issues.close();
  const page = await context.newPage();
  await page.goto(url);
  const screen = page.locator('body');
  const control = page.getByRole('button', { name: 'Open app with chat' });
  const header = page.locator('.factory-header');
  const home = page.locator('#project-tab-home[aria-selected=true]');
  const selected = page.locator('[data-discuss-conversation][aria-selected=true]');
  await page.locator('#project-tab-home').click();
  await home.waitFor();
  await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction: 'Choose Open app with chat before selecting a conversation.',
      expected: 'The header asks you to choose a conversation and Home stays open.',
      async act() {
        await control.click();
        await header.getByText('Choose a conversation first.', { exact: true }).waitFor();
        assert.ok(await home.isVisible());
        assert.equal(await selected.count(), 0);
        assert.equal(context.pages().length, 1);
      },
    },
  ]);
  await page.locator('#project-tab-discuss').click();
  await page.locator('#discuss-new').click();
  const draft = page.locator('#discuss-draft');
  await draft.fill('Review the release notes');
  const conversation = await selected.getAttribute('data-discuss-conversation');
  await page.locator('#project-tab-home').click();
  await home.waitFor();
  await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction: 'With a conversation selected in Discuss, choose Open app with chat from Home.',
      expected: 'The header confirms the connection and Timey opens the selected conversation.',
      async act() {
        const app = await openFromFactory(page);
        const message = app.getByLabel('Project Chat message');
        await message.waitFor();
        await app.waitForFunction((input) => input.value === 'Review the release notes', await message.elementHandle());

        await page.bringToFront();
        await header.getByText('Connected to ' + new URL(appUrl).origin).waitFor();
        assert.ok(await home.isVisible());
        assert.equal(await selected.getAttribute('data-discuss-conversation'), conversation);
        assert.equal(await draft.inputValue(), 'Review the release notes');
      },
    },
  ]);
});
