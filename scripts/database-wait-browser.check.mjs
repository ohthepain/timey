import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { fixtureProject, startFactory, waitFor } from './fixer-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');

test('Pause holds automatic recovery while Waiting for database', async (t) => {
  const issue = { id: '20261229-example', number: 49, title: 'Review a sample report' };
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const fixture = fixtureProject(t, [issue]);
  let calls = 0;
  const { service, url } = await startFactory(fixture, async () => {
    calls++;
    throw Object.assign(Error('Factory timed out opening a database connection.'), {
      code: 'STORE_UNAVAILABLE',
      postgresReason: 'connection-timeout',
    });
  });
  await service.flows.action({ action: 'play', issueId: issue.id });
  await waitFor(() => service.fixer.databaseWait(issue.id) && !service.flows.active.has(issue.id), 'database wait');
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.goto(url + '/?issue=' + issue.id);
  const status = page.locator('#playback-status');
  await page.locator('#issue-execution-status').filter({ hasText: 'Waiting for database' }).waitFor();
  await status.filter({ hasText: 'Retrying automatically' }).waitFor();
  assert.equal(await page.locator('#run-block').isVisible(), false);
  const control = page.getByRole('button', { name: 'Pause issue', exact: true });
  await control.waitFor();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Select Pause to hold this issue while Factory waits for the database.',
      expected: 'Factory pauses the issue and stops automatic retries.',
      async act() {
        await control.click();
        await page.getByRole('button', { name: 'Resume issue', exact: true }).waitFor();
        assert.doesNotMatch(await status.innerText(), /Waiting for database/);
        await service.fixer.tick();
        assert.equal(service.fixer.assignments()[0].status, 'paused');
        assert.equal(calls, 1);
      },
    },
  ]);
});
