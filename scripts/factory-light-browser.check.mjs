import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import test from 'node:test';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

const primary = 'rgb(23, 99, 108)';
const selected = 'rgb(219, 232, 235)';

async function background(control) {
  await control.waitFor();
  return control.evaluate((element) => getComputedStyle(element).backgroundColor);
}

test('Factory light appearance follows navigation across the issue frame and workspaces', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
  const issue = await savedIssue(service, 'validation', { blocked: true });
  const page = await browser.newPage({ colorScheme: 'dark' });
  page.setDefaultTimeout(8000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const appearance = page.getByRole('radiogroup', { name: 'Factory appearance' });
  await appearance.getByRole('radio', { name: 'Light' }).check();
  const tabs = page.getByRole('tablist', { name: 'Project workspace' });
  await tabs.locator('[data-project-tab="home"]').click();
  assert.equal(await background(page.locator('.home-operation .primary-button').first()), primary);
  await tabs.locator('[data-project-tab="discuss"]').click();
  assert.equal(await background(page.locator('.project-discuss-main .discuss-empty')), 'rgb(226, 239, 241)');
  await tabs.locator('[data-project-tab="issues"]').click();
  assert.equal(await background(tabs.locator('[aria-selected="true"]')), selected);
  const issues = page.frameLocator('#project-issues iframe');
  const row = issues.getByRole('link', { name: new RegExp(issue.title) });
  await row.waitFor();
  assert.equal(await background(issues.getByRole('button', { name: 'Open', exact: true })), selected);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await issues.locator('html').evaluate((root) => root.scrollWidth <= root.clientWidth), true);
  await page.setViewportSize(desktop);
  await row.click();
  await page.locator('#graph [data-block="work"]').click();
  assert.equal(await background(page.locator('#graph .block-card.selected')), selected);
  assert.match(await page.locator('.recent-error').innerText(), /Check failed\./);
  await page.locator('#project-settings').click();
  assert.equal(await background(page.locator('#settings-navigation [aria-current="page"]')), selected);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.locator('[data-settings-close]').click();
  await page.emulateMedia({ colorScheme: 'light' });
  await appearance.getByRole('radio', { name: 'Dark' }).check();
  assert.equal(await background(page.locator('html')), 'rgb(22, 22, 22)');
});
