import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync } from 'node:fs';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

test('New issue and N create in the default folder beside the issue filters and count', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(9000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const screen = page.locator('body');
  const heading = page.locator('.sidebar-heading');
  const create = heading.locator('#new-issue');
  const filters = heading.locator('#inbox-filter-toggle');
  const count = heading.locator('#inbox-count');
  const dialog = page.locator('#capture-dialog');
  const issues = page.locator('.factory-header #project-tab-issues');
  const waitForCount = (number) => count.filter({ hasText: new RegExp('^' + number + '$') }).waitFor();
  await waitForCount(0);
  assert.equal(await heading.locator('a,h2').count(), 0);
  assert.doesNotMatch(await heading.innerText(), /Inbox/);
  assert.equal(await page.locator('.factory-header #new-issue').count(), 0);
  const button = await create.boundingBox();
  for (const item of [filters, count]) {
    const box = await item.boundingBox();
    assert.ok(box.x >= button.x + button.width && Math.abs(box.y + box.height / 2 - button.y - button.height / 2) < 2);
  }
  await captureTutorial('Factory', [
    {
      screen,
      control: create,
      instruction: 'Click New issue beside the filters or press N.',
      expected: 'The issue form opens with Inbox selected.',
      async act() {
        await create.click();
        await dialog.waitFor();
        assert.equal(await page.locator('#capture-folder').inputValue(), 'Inbox');
      },
    },
  ]);
  for (const [i, title] of ['Add a metronome', 'Save a practice session'].entries()) {
    if (i) await page.keyboard.press('n');
    await dialog.waitFor();
    assert.equal(await page.locator('#capture-folder').inputValue(), 'Inbox');
    await page.locator('#capture-description').fill(title);
    await page.locator('#capture-submit').click();
    await dialog.waitFor({ state: 'hidden' });
    await waitForCount(i + 1);
    assert.ok(service.flows.issues().some((issue) => issue.title === title));
  }
  const badge = page.getByRole('combobox', { name: 'Filter by badge' });
  await captureTutorial('Factory', [
    {
      screen,
      control: filters,
      instruction: 'Open the filters beside the issue count.',
      expected: 'Filter by badge and Attention first appear.',
      async act() {
        await filters.click();
        await badge.waitFor();
        await page.getByRole('checkbox', { name: 'Attention first' }).waitFor();
      },
    },
  ]);
  const attention = page.getByRole('checkbox', { name: 'Attention first' });
  const previous = await attention.isChecked();
  await attention.click();
  assert.equal(await attention.isChecked(), !previous);
  await badge.selectOption('not-ready');
  await waitForCount(0);
  await badge.selectOption('');
  await waitForCount(2);
  await captureTutorial('Factory', [
    {
      screen,
      control: issues,
      instruction: 'Click Issues in the header.',
      expected: 'The project issue list opens.',
      async act() {
        await issues.click();
        await page.frameLocator('#project-issues iframe').locator('[data-project-issue-mode="open"]').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('projectTab'), 'issues');
      },
    },
  ]);
});
