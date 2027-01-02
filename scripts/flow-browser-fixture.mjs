import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { registeredProjectStores } from './factory-ui/stores/report-access.mjs';
import { storedIssuePath } from './factory-ui/issue-report-storage.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

export function installBrowserHumanInput(project, root) {
  const helper = '.agents/skills/issues/scripts';
  mkdirSync(join(project, helper), { recursive: true });
  for (const file of ['human-input.mjs', 'human-input-version.json'])
    copyFileSync(join(root, helper, file), join(project, helper, file));
}

export async function writeBrowserIssue(project, { id, title, body, number }) {
  if (typeof project !== 'string') {
    const service = project;
    await ensureProjectStores(service);
    project = service.root;
  }
  const report = `---\nid: ${id}\ntitle: ${title}\nstate: backlog\n---\n\n${body}\n`;
  return importBrowserIssue(project, id, report, 'open', number);
}

export function importBrowserIssue(project, id, report, location = 'open', number) {
  return importBrowserIssues(project, [{ id, report, location, number }]);
}

export async function importBrowserIssues(project, issues) {
  const stores = registeredProjectStores(project);
  if (!stores) {
    for (const { id, report, location = 'open' } of issues) {
      const path = storedIssuePath(project, id, location);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, report);
    }
    return;
  }
  const { storeId, artifactStoreId } = resolveIssueStorage(project);
  for (const { id, report, location = 'open', number } of issues)
    await stores.importIssue({ id, number, report, location, storeId, artifactStoreId, operationId: 'fixture-' + id });
  await stores.refresh({ issueIds: issues.map(({ id }) => id) });
}

export async function removeBrowserIssue(project, id) {
  return removeBrowserIssues(project, [id]);
}

export async function removeBrowserIssues(project, ids) {
  const stores = registeredProjectStores(project);
  if (!stores) {
    for (const id of ids) {
      for (const location of ['open', 'closed', 'archive'])
        rmSync(storedIssuePath(project, id, location), { force: true });
      rmSync(join(project, '.issues/flows', id), { recursive: true, force: true });
    }
    return;
  }
  for (const id of ids) {
    const current = await stores.readIssue(id);
    const result = await stores.deleteIssue({
      issueId: id,
      expectedRevision: current.revision,
      operationId: 'delete-fixture-' + id,
      purpose: current.location === 'archive' ? 'archive' : 'pending',
    });
    assert.equal(result.status, 'confirmed');
  }
  await stores.refresh({ issueIds: ids });
}

export function inboxRowSelector({ id }) {
  return '#open-issues [data-issue="' + id + '"]';
}

export async function revealInboxRow(page, fixture) {
  const row = page.locator(inboxRowSelector(fixture));
  await row.waitFor({ state: 'attached' });
  const list = page
    .locator('#open-issues [data-sidebar-list-region]')
    .filter({ has: page.locator(`[data-issue="${fixture.id}"]`) });
  await list.waitFor();
  const more = list.getByRole('button', { name: 'Show more…', exact: true });
  while (await more.isVisible()) await more.click();
  await row.waitFor();
  return row;
}

export async function submitClose(dialog) {
  const [response] = await Promise.all([
    dialog.page().waitForResponse((response) => response.url().endsWith('/api/issue-decision')),
    dialog.getByRole('button', { name: 'Close issue', exact: true }).click(),
  ]);
  assert.ok(response.ok(), await response.text());
  await dialog.waitFor({ state: 'hidden' });
}

export async function openLatestMatchingIssueError(page, text) {
  await page.locator('#issue-tab-errors').click();
  await page
    .locator('#issue-error-list li')
    .filter({ hasText: text })
    .first()
    .getByRole('button', { name: 'Open block details' })
    .click();
}
