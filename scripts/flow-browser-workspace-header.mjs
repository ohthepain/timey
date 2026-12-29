import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { InvestigationReports } from './factory-ui/investigation-reports.mjs';
import { createIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

const issueId = '20261202-workspace-header-fixture';
const issueTitle = 'Check the shared workspace header';
const updatedTitle = 'Issue title updated automatically';

async function observeLayout(page, selector) {
  const panel = page.locator(selector);
  await panel.waitFor();
  const observation = {
    headingCount: await page.locator('#flow-heading, .breadcrumb, [aria-label="Breadcrumb" i]').count(),
    refreshCount: await page.locator('.flow-main').getByRole('button', { name: 'Refresh', exact: true }).count(),
    contentOffset: await panel.evaluate((node) => {
      const mainTop = node.closest('.flow-main').getBoundingClientRect().top;
      return node.getBoundingClientRect().top - mainTop;
    }),
  };
  assert.deepEqual(observation, { headingCount: 0, refreshCount: 0, contentOffset: 0 }, selector);
  assert.equal(await page.locator('#refresh').count(), 0, selector);
  return observation;
}

async function checkAppButtons(page, id) {
  const launch = page.getByRole('button', { name: 'Open app with chat', exact: true, includeHidden: true });
  assert.equal(await launch.count(), 1, id);
  const app = page.locator('.factory-header').getByRole('button', { name: 'App', exact: true });
  const left = await app.boundingBox();
  const right = await launch.boundingBox();
  assert.ok(right.x >= left.x + left.width && right.y < left.y + left.height && right.y + right.height > left.y, id);
  assert.equal(await app.evaluate((node) => node.nextElementSibling.textContent.trim()), 'Open app with chat');
}

async function observeTabs(page, capture) {
  await page.goto('/');
  const devMode = page.getByRole('switch', { name: 'Dev mode' });
  const wasEnabled = await devMode.isChecked();
  await devMode.check();
  await page.locator('#project-tab-publish').waitFor();
  const tabs = page.locator('.factory-header').getByRole('tab');
  const controls = await tabs.evaluateAll((elements) =>
    elements.map((tab) => ({ id: tab.id, panel: tab.getAttribute('aria-controls') }))
  );
  for (const { id, panel } of controls) {
    await page.locator('#' + id).click();
    await page.locator('#' + id + '[aria-selected="true"]').waitFor({ state: 'attached' });
    if (panel === 'project-issues') {
      await page.frameLocator('#project-issues iframe').locator('[data-project-issue-mode="open"]').waitFor();
    }
    await page.locator('#' + panel).waitFor();
    await checkAppButtons(page, id);
    await capture(id, panel === 'app' ? '#project-investigate' : '#project-home');
  }
  await devMode.setChecked(wasEnabled);
}

async function observeAutomaticRefresh(page, capture) {
  await page.goto('/?issue=' + issueId);
  const title = page.locator('#issue-title');
  await title.getByText(issueTitle, { exact: true }).waitFor();
  await capture('issue-detail', '#issue-heading');
  const url = page.url();
  const saved = await page.request.get('/api/flow?issue=' + issueId);
  assert.ok(saved.ok());
  const { flow } = await saved.json();
  const request = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/flow' &&
      url.searchParams.get('issue') === issueId &&
      !url.searchParams.has('refresh') &&
      response.ok()
    );
  });
  const changed = await page.request.post('/api/flow-action', {
    headers: { origin: new URL(url).origin, 'x-factory-action': 'manual' },
    data: { action: 'rename-issue', issueId, revision: flow.revision, title: updatedTitle, previousTitle: issueTitle },
  });
  assert.equal(changed.status(), 200, await changed.text());
  await title.getByText(updatedTitle, { exact: true }).waitFor();
  assert.equal(page.url(), url);
  await capture('issue-detail-auto-updated', '#issue-heading');
  return { before: issueTitle, after: updatedTitle, automaticRead: new URL((await request).url()).search, url };
}

export async function workspaceHeaderBrowserChecks({
  page,
  project,
  output,
  candidate,
  screenshot,
  sourceEnvironment,
}) {
  const reports = new InvestigationReports(project);
  const path = join(project, '.issues/workspace-header-report.md');
  writeFileSync(path, '# Retained report\n');
  const folder = createIssueFolderSettings(project, 'Workspace header folder');
  const report = reports.publish({
    publicationId: issueId,
    attemptId: issueId,
    source: {
      issueId,
      blockId: 'investigate',
      attemptId: issueId,
      revision: git(project, 'rev-parse', 'HEAD'),
      evidence: [],
    },
    title: 'Workspace header report',
    report: path,
  });
  const pages = {};
  async function capture(name, selector) {
    pages[name] = await observeLayout(page, selector);
    await screenshot(name);
  }
  try {
    await writeBrowserIssue(project, { id: issueId, title: issueTitle, body: 'Observe the saved issue.' });
    await observeTabs(page, capture);
    await page.locator('#project-tab-home').click();
    await page.getByRole('link', { name: 'View reports', exact: true }).click();
    await page.locator('[data-report-open]').filter({ hasText: 'Workspace header report' }).click();
    await page.locator('.report-reading').waitFor();
    await capture('report-detail', '#project-home');
    await page.goto('/?folder=' + encodeURIComponent(folder.name));
    await capture('issue-folder', '#folder-workspace');
    const automaticRefresh = await observeAutomaticRefresh(page, capture);
    writeFileSync(
      join(output, 'workspace-header-proof.json'),
      JSON.stringify(
        {
          sourceCommit: candidate.revision,
          sourceTree: candidate.tree,
          sourceClean: candidate.clean,
          sourceEnvironment,
          pages,
          automaticRefresh,
        },
        null,
        2
      )
    );
  } finally {
    reports.deleteReports([report.id]);
    await removeBrowserIssue(project, issueId);
    rmSync(folder.directory, { recursive: true });
    rmSync(path);
  }
}
