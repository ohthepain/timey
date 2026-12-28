import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

async function simulateJobs(page) {
  const jobs = new Map();
  await page.route('**/api/project-issue-deletion', (route) => {
    const { action, selected } = route.request().postDataJSON();
    if (action !== 'delete') return route.continue();
    const id = selected[0].id;
    return route.fulfill({ json: { accepted: [id], actionId: id } });
  });
  await page.route('**/api/background-job?*', (route) => {
    const id = new URL(route.request().url()).searchParams.get('id');
    return route.fulfill({ json: jobs.get(id) });
  });
  return jobs;
}

async function review(screen, issue, project) {
  if (project) {
    await screen.locator(`[data-select-issue="${issue.id}"]`).check();
    await screen.getByRole('button', { name: 'Delete selected', exact: true }).click();
  } else {
    await screen.locator(`#open-issues [data-issue="${issue.id}"]`).click();
    await screen.locator('#issue-title').filter({ hasText: issue.title }).waitFor();
    await screen.locator('#delete-issue').click();
  }
  const dialog = screen.locator(project ? '#delete-issues' : '#folder-delete-issues');
  await dialog.getByText(issue.title, { exact: false }).waitFor();
  return screen.getByRole('button', { name: 'Delete permanently', exact: true });
}

for (const name of ['Flow', 'Project Issues']) {
  test(name + ' clears Permanent Delete warnings independently', async (t) => {
    const { browser, server, service } = await flowChromeFixture(t);
    service.serverControl.play();
    copyFileSync('.issues/triage-labels.md', service.root + '/.issues/triage-labels.md');
    const first = await savedIssue(service, 'first');
    const second = await savedIssue(service, 'second');
    const third = await savedIssue(service, 'third');
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(7000);
    const jobs = await simulateJobs(page);
    const project = name === 'Project Issues';
    await page.goto('http://127.0.0.1:' + server.address().port + (project ? '/?projectTab=issues' : '/'));
    const screen = project ? page.frameLocator('#project-issues iframe') : page;
    const feedback = screen.locator('.deletion-feedback');
    const alerts = feedback.getByRole('alert');
    const lock = 'Project storage is locked.';
    jobs.set(first.id, { waiting: lock });
    const control = await review(screen, first, project);
    await captureTutorial('Factory', [
      {
        screen: screen.locator('body'),
        control,
        instruction: 'Confirm Permanent Delete on ' + name + ' for the disposable issue.',
        expected: 'The storage warning clears automatically when deletion resumes.',
        async act() {
          await control.click();
          await alerts.filter({ hasText: lock }).waitFor();
          jobs.set(first.id, {});
          await feedback.waitFor({ state: 'detached' });
          const done = page.waitForResponse((response) => response.url().endsWith('background-job?id=' + first.id));
          jobs.set(first.id, { results: [{ id: first.id }] });
          await (await done).finished();
          assert.equal(await feedback.count(), 0);
        },
      },
    ]);
    jobs.set(second.id, { waiting: lock });
    await (await review(screen, second, project)).click();
    await alerts.filter({ hasText: lock }).waitFor();
    jobs.set(third.id, { waiting: lock });
    await (await review(screen, third, project)).click();
    await alerts.filter({ hasText: lock }).nth(1).waitFor();
    jobs.set(third.id, { waiting: 'Another storage lock.' });
    const other = alerts.filter({ hasText: 'Another storage lock.' });
    await other.waitFor();
    assert.equal(await alerts.filter({ hasText: lock }).count(), 1);
    jobs.set(second.id, { results: [{ id: second.id, reason: 'Evidence is still in use.' }] });
    const failure = alerts.filter({ hasText: second.title }).filter({ hasText: 'Evidence is still in use.' });
    await failure.waitFor();
    assert.equal(await alerts.count(), 2);
    assert.ok(await other.isVisible());
    jobs.set(third.id, { results: [{ id: third.id }] });
    await other.waitFor({ state: 'detached' });
    assert.equal(await alerts.count(), 1);
    assert.ok(await failure.isVisible());
  });
}
