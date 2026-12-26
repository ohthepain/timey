import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { importBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';

async function groupedIssues(flows) {
  const folder = 'Navigation';
  await flows.action({ action: 'create-folder', name: folder });
  const issueIds = [];
  for (const description of ['Update the sidebar', 'Review the heading']) {
    const { issue } = await flows.action({
      action: 'capture',
      description,
      folder,
      storageProfile: 'files',
      requestId: randomUUID(),
    });
    issueIds.push(issue.id);
  }
  const preview = await flows.action({ action: 'folder-group-preview', folder, issueIds });
  const { issue } = await flows.action({
    action: 'folder-group-create',
    previewId: preview.id,
    wording: preview.wording,
    requestId: randomUUID(),
  });
  return { child: flows.selected(issueIds[0]), master: flows.selected(issue.id) };
}

function numberedUrl(page, issue) {
  assert.ok(Number.isSafeInteger(issue.issueNumber));
  return new URL('/?issue=' + issue.issueNumber, page.url()).href;
}

async function selected(page, issue) {
  await page.locator('#issue-heading:not([inert]) #issue-title').filter({ hasText: issue.title }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('issue'), String(issue.issueNumber));
}

async function directLinks(page, issues) {
  for (const issue of issues) {
    await page.goto(numberedUrl(page, issue));
    await selected(page, issue);
    await page.locator('#graph[data-issue="' + issue.id + '"]').waitFor({ state: 'attached' });
    await page.reload();
    await selected(page, issue);
    await page.locator('#graph[data-issue="' + issue.id + '"]').waitFor({ state: 'attached' });
  }
  const [open] = issues;
  const suffix = '&tag=one&tag=two#details';
  await page.goto(new URL('/?issue=' + open.id + suffix, page.url()).href);
  await selected(page, open);
  assert.equal(page.url(), numberedUrl(page, open) + suffix);
  const requests = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/flow' && url.searchParams.has('issue')) requests.push(url.searchParams.get('issue'));
  });
  await page.goto(new URL('/?issue=999999', page.url()).href);
  await page
    .getByText(/Issue #999999 not found/i)
    .first()
    .waitFor();
  assert.equal(await page.locator('#graph[data-issue]:visible').count(), 0);
  assert.deepEqual(requests, []);
}

async function queueWork(page, dependent) {
  await page.locator('#graph [data-block="' + dependent.blocks[1] + '"]').click();
  const action = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/flow-action');
  await page.locator('#run-block').click();
  const response = await action;
  assert.equal(response.status(), 200);
  assert.equal(response.request().postDataJSON().issueId, dependent.id);
}

async function walkthrough(page, prerequisite, child, master) {
  const row = page.locator('#open-issues a[data-issue="' + child.id + '"]');
  const chat = page
    .locator('[data-sidebar-issue-shortcuts]')
    .filter({ has: page.locator('[data-issue="' + child.id + '"]') })
    .locator('[data-sidebar-issue-chat]');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const links = [];
  const step = (control, target, instruction, expected, next) => ({
    screen: page.locator('body'),
    control,
    instruction,
    expected,
    async act() {
      const href = await control.evaluate(async (anchor) => {
        await navigator.clipboard.writeText(anchor.href);
        return navigator.clipboard.readText();
      });
      const isChat = control === chat;
      assert.equal(href, numberedUrl(page, target) + (isChat ? '&chat=issue' : ''));
      links.push({ href, target });
      await control.click();
      await selected(page, target);
      if (isChat) {
        await page.locator('#issue-discuss-panel').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('chat'), 'issue');
      }
      if (target === master) await row.hover();
      if (next) await next.hover();
    },
  });
  const dependency = page.locator('#open-issues [data-prerequisite]');
  const masterLink = page.locator('#issue-master a');
  await dependency.hover();
  const tutorial = await captureTutorial('Factory', [
    step(dependency, prerequisite, 'Open the queued prerequisite.', 'The prerequisite opens at its issue number.', row),
    step(row, child, 'Select the child issue in Navigation.', 'The child opens with a link to its master.', masterLink),
    step(masterLink, master, 'Follow the master issue link.', 'The numbered master issue opens.', chat),
    step(chat, child, 'Choose Chat beside the child issue.', 'The child’s chat opens at its numbered URL.'),
  ]);
  for (const { href, target } of links) {
    await page.goto(href);
    await selected(page, target);
  }
  return tutorial;
}

test('Factory links use numbers while flow requests and storage keep the issue ID', async (t) => {
  const app = await flowChromeFixture(t);
  const { service } = app;
  const prerequisite = await savedIssue(service, 'prerequisite');
  const dependent = await savedIssue(service, 'dependent', { prerequisite });
  const { child, master } = await groupedIssues(service.flows);
  const reports = [service.flows.selected(prerequisite.id)];
  for (const location of ['closed', 'archive']) {
    const id = '20261218-flow-' + location;
    const report = `---\nid: ${id}\ntitle: Navigation ${location}\nstate: closed\nclosure: {"reason":"fixed","at":"2026-12-18T11:00:00Z"}\n---\n`;
    await importBrowserIssue(service.root, id, report, location);
    reports.push(service.flows.selected(id));
  }
  await service.flows.runCapacity.queue().configure(1);
  const { page, errors } = await issuePage(app, dependent);
  page.on('pageerror', (error) => t.diagnostic(page.url() + ' ' + error.stack));
  page.setDefaultTimeout(14000);
  await queueWork(page, dependent);
  const tutorial = await walkthrough(page, reports[0], child, master);
  const stored = await service.projectStores.readIssue(dependent.id);
  assert.equal(stored.flow.issueId, dependent.id);
  assert.ok(stored.report.includes('id: ' + dependent.id));
  await directLinks(page, reports);
  assert.deepEqual(errors, []);
  mkdirSync('.issues/evidence', { recursive: true });
  const command = ['node', '--test', 'scripts/issue-links-browser.check.mjs'];
  writeFileSync(
    '.issues/evidence/issue-links.json',
    JSON.stringify({
      walkthroughs: [{ ...tutorial, command }],
      reloaded: reports.map(({ location, id, issueNumber }) => ({ location, id, issueNumber })),
      actionIssueId: dependent.id,
    })
  );
});
