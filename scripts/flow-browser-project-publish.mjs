import { savedIssueNumbers } from './factory-ui/issue-numbers.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { git } from './factory-ui/common.mjs';
import { removeBrowserIssue, importBrowserIssue } from './flow-browser-fixture.mjs';

async function checkConfirmation(page, panel, issue) {
  const endpoint = '**/api/releases/confirm';
  const confirm = panel.getByRole('button', { name: 'Confirm Publish' });
  const message = 'The release comparison changed. Review a new preview.';
  let attempts = 0;
  const handler = async (route) => {
    attempts++;
    await route.fulfill({ status: 409, json: { error: message } });
  };
  await page.route(endpoint, handler);
  try {
    await panel.locator('[data-release-view="publish"]').click();
    assert.equal(await issue.count(), 1, 'Selecting Publish again must preserve the reviewed preview');
    assert.equal(attempts, 0);
    assert.equal(await panel.getByLabel('Source branch').inputValue(), 'release-source');
    assert.equal(await panel.getByLabel('Destination branch').inputValue(), 'release-stage');
    await confirm.click();
    await panel.getByText(message, { exact: true }).waitFor();
    assert.equal(attempts, 1);
    assert.ok(await issue.isVisible());
    assert.ok(await confirm.isEnabled());
  } finally {
    await page.unroute(endpoint, handler);
  }
}

export async function projectPublishBrowserCheck({ page, project, screenshot }) {
  const id = '20261218T000000000-0000000000000001';
  const title = 'Release a browser fixture';
  const source = 'refs/remotes/origin/release-source';
  const destination = 'refs/remotes/origin/release-stage';
  const remote = join(project, '.issues', 'release-origin.git');
  git(project, 'init', '--bare', remote);
  git(project, 'config', 'remote.origin.url', remote);
  const directory = join(project, '.issues', 'releases');
  mkdirSync(directory, { recursive: true });
  await importBrowserIssue(
    project,
    id,
    `---
id: ${id}
title: ${title}
state: closed
---

${title}
`,
    'archive'
  );
  try {
    git(project, 'update-ref', destination, 'HEAD');
    const commit = git(project, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'feat: ' + title + ' ' + id);
    git(project, 'update-ref', source, commit);
    git(project, 'push', 'origin', source + ':refs/heads/release-source', destination + ':refs/heads/release-stage');
    await page.goto('/');
    await page.getByRole('switch', { name: 'Dev mode' }).check();
    const header = page.locator('.factory-header-tools');
    const entry = header.getByRole('tab', { name: 'Publish' });
    assert.ok(
      await entry.evaluate(
        (el) => Math.abs(el.getBoundingClientRect().right - el.parentElement.getBoundingClientRect().right) <= 1
      )
    );
    await entry.click();
    const panel = page.getByRole('tabpanel', { name: 'Publish', exact: true });
    await panel.getByLabel('Source branch').selectOption('release-source');
    await panel.getByLabel('Destination branch').selectOption('release-stage');
    await panel.getByRole('button', { name: 'Preview release' }).click();
    const issue = panel.getByRole('link', { name: title, exact: true });
    await issue.waitFor();
    assert.equal(
      await issue.getAttribute('href'),
      new URL('/?issue=' + savedIssueNumbers(project, [id])[id], page.url()).href
    );
    await panel.getByRole('button', { name: 'Confirm Publish' }).waitFor();
    await screenshot('release-preview');
    await checkConfirmation(page, panel, issue);
    await panel.getByLabel('Version change').selectOption('major');
    assert.equal(await panel.getByRole('button', { name: 'Confirm Publish' }).count(), 0);
    const candidate = {
      id: 'stage',
      date: '2026-01-01',
      version: 'v1.0.0-rc.1',
      mode: 'publish',
      phase: 'verified',
      destination: 'release-stage',
      source: 'release-source',
      sourceSha: commit,
      mergeCommit: commit,
      issues: [{ id, title, url: '/?issue=' + id }],
    };
    for (const record of [
      candidate,
      {
        ...candidate,
        id: 'prod',
        date: '2026-01-02',
        version: 'v1.0.0',
        mode: 'promote',
        candidateId: 'stage',
        destination: 'main',
      },
    ]) {
      writeFileSync(join(directory, record.id + '.json'), JSON.stringify(record));
    }
    await panel.getByRole('button', { name: 'Preview release' }).click();
    const endpoint = '**/api/releases/confirm';
    await page.route(endpoint, (route) => route.fulfill({ json: candidate }), { times: 1 });
    await panel.getByRole('button', { name: 'Confirm Publish' }).click();
    await panel.getByRole('button', { name: 'Release History', pressed: true }).waitFor();
    const release = panel.locator('#release-prod');
    await release.getByRole('link', { name: candidate.version, exact: true }).click();
    await panel.locator('#release-stage').getByRole('link', { name: title }).click();
    await page.locator('#issue-title').getByText(title).waitFor();
    await page.locator('#issue-releases').getByRole('link', { name: 'v1.0.0', exact: true }).click();
    await panel.locator('#release-prod').waitFor();
    await panel.getByRole('button', { name: 'Promote', exact: true }).click();
    await panel.getByLabel('Verified candidate').selectOption('stage');
  } finally {
    await page.goto('/');
    for (const name of ['stage', 'prod']) {
      const path = join(directory, name + '.json');
      if (existsSync(path)) unlinkSync(path);
    }
    git(project, 'config', '--unset', 'remote.origin.url');
    git(project, 'update-ref', '-d', source);
    git(project, 'update-ref', '-d', destination);
    await removeBrowserIssue(project, id);
  }
}
