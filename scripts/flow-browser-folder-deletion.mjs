import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { importBrowserIssue, removeBrowserIssue } from './flow-browser-fixture.mjs';
import { createIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { storedIssuePath } from './factory-ui/issue-report-storage.mjs';

function proposal(name, title, state = 'needs-approval') {
  return { id: '20261129-folder-delete-' + name, title, state };
}

async function importFolderIssues(project, folderId, issues, master, child) {
  for (const { id, title, state } of issues)
    await importBrowserIssue(
      project,
      id,
      `---\nid: ${id}\ntitle: ${title}\nstate: ${state}\nfolder_id: ${folderId}\n` +
        (id === master.id ? `issue_group:\n  children:\n    - id: ${child.id}\n      title: ${child.title}\n` : '') +
        '---\n\nDisposable browser fixture.\n'
    );
}

async function readBlockedReasons(page, dialog, cancel, blocked) {
  const summaries = dialog.locator('#folder-delete-blocked summary');
  assert.equal(await summaries.count(), blocked.length);
  assert.equal(await cancel.evaluate((button) => document.activeElement === button), true);
  const reasons = [];
  for (let index = blocked.length - 1; index >= 0; index--) {
    const summary = summaries.nth(index);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await summary.evaluate((node) => document.activeElement === node), true);
    const detail = summary.locator('..');
    const title = await summary.textContent();
    const reason = blocked.find((item) => title.includes(item.title))?.reason;
    assert.ok(reason, 'Each keyboard focus stop identifies a blocked issue.');
    assert.equal(await detail.getByText(reason).isVisible(), false);
    await page.keyboard.press('Enter');
    await detail.getByText(reason).waitFor();
    reasons.push({ title, reason: await detail.getByText(reason).textContent() });
  }
  assert.equal(new Set(reasons.map(({ title }) => title)).size, blocked.length);
  return reasons;
}

async function assertDeletionSummary(dialog, summary) {
  await dialog.getByRole('button', { name: 'Dismiss', exact: true }).waitFor({ timeout: 60_000 });
  assert.equal(await dialog.locator('#folder-delete-status').innerText(), summary);
}

export async function folderDeletionBrowserChecks({ page, project, service, output, candidate, runner, command }) {
  const folder = 'Delete selection fixture';
  const { id: folderId } = createIssueFolderSettings(project, folder);
  const first = proposal('first', 'First reviewed proposal');
  const confirmed = proposal('confirm', 'Proposal confirmed from a mixed selection');
  const changed = proposal('changed', 'Proposal that becomes busy after review');
  const regular = proposal('regular', 'Open backlog issue confirmed from a mixed selection', 'backlog');
  const child = proposal('child', 'Sub-issue selected with its master', 'backlog');
  const withWorkspace = {
    ...proposal('workspace', 'Issue with an unmanaged worktree', 'backlog'),
    reason: 'The saved worktree and branch do not belong to this issue run.',
  };
  const busy = {
    ...proposal('busy', 'Proposal with a pending operation'),
    reason: 'Wait for this issue’s active operation to finish.',
  };
  const untouched = proposal('untouched', 'Unselected open issue', 'backlog');
  const issues = [first, confirmed, changed, regular, child, withWorkspace, busy, untouched];
  const checkout = join(project, '.issues/issue-work', withWorkspace.id);
  const branch = 'codex/' + withWorkspace.id;
  const exists = ({ id }) => existsSync(storedIssuePath(project, id, 'open'));
  const storedTitles = () => issues.filter(exists).map(({ title }) => title);
  const operation = Promise.resolve();
  git(project, 'worktree', 'add', '-qb', branch, checkout);
  try {
    await importFolderIssues(project, folderId, issues, regular, child);

    const flow = service.flows.read(service.flows.selected(withWorkspace.id));
    flow.workspace = { checkout, branch, base: git(project, 'rev-parse', 'HEAD') };
    await service.flows.store.save(flow, flow.revision);

    await page.goto('/');
    await page.locator(`[data-folder="${folder}"]`).click();
    const list = page.getByRole('list', { name: 'Issues in this folder', exact: true });
    const checkbox = ({ id }) => list.locator(`input[value="${id}"]`);
    await checkbox(first).waitFor();
    service.lifecycleTasks.set(busy.id, operation);
    const action = page.getByRole('button', { name: 'Delete selected', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Permanently delete selected issues' });
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    const confirm = dialog.getByRole('button', { name: 'Delete permanently', exact: true });
    const dismiss = dialog.getByRole('button', { name: 'Dismiss', exact: true });
    const eligibleRows = dialog.locator('#folder-delete-eligible').getByRole('listitem');
    const eligibleTitles = async () =>
      (await eligibleRows.allTextContents()).map((label) => label.replace(/^#\d+\s+/, ''));

    assert.equal(await action.isEnabled(), false);
    await checkbox(first).check();
    assert.equal(await action.isEnabled(), true);
    await checkbox(first).uncheck();
    assert.equal(await action.isEnabled(), false);
    await checkbox(first).check();
    await action.click();
    await confirm.waitFor();
    const firstReview = await eligibleTitles();
    assert.deepEqual(firstReview, [first.title]);
    await confirm.click();
    await assertDeletionSummary(dialog, 'Deleted 1 issue.');
    await dismiss.click();
    await checkbox(first).waitFor({ state: 'detached' });
    assert.deepEqual(
      storedTitles(),
      issues.slice(1).map(({ title }) => title)
    );
    assert.equal(await action.isEnabled(), false);

    await checkbox(confirmed).check();
    await action.click();
    await confirm.waitFor();
    const canceledReview = await eligibleTitles();
    assert.deepEqual(canceledReview, [confirmed.title]);
    await cancel.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    const afterCancel = storedTitles();
    assert.deepEqual(
      afterCancel,
      issues.slice(1).map(({ title }) => title)
    );
    assert.ok(await checkbox(confirmed).isChecked());

    await checkbox(changed).check();
    await checkbox(regular).check();
    await checkbox(child).check();
    await checkbox(withWorkspace).check();
    await checkbox(busy).check();
    await action.click();
    await confirm.waitFor();
    const mixedReview = await eligibleTitles();
    assert.deepEqual(
      [...mixedReview].sort(),
      [
        confirmed.title,
        changed.title,
        regular.title,
        child.title + ' · Removed from ' + regular.title,
        withWorkspace.title + ' · Rewind before deletion',
      ].sort()
    );
    const keyboardReasons = await readBlockedReasons(page, dialog, cancel, [busy]);
    await page.screenshot({ path: join(output, 'folder-delete-selection-review.png') });

    service.lifecycleTasks.delete(busy.id);
    service.lifecycleTasks.set(changed.id, operation);
    await confirm.click();
    await assertDeletionSummary(dialog, 'Deleted 3 issues.');
    const kept = dialog.getByRole('listitem').filter({ hasText: changed.title });
    await kept.locator('summary').press('Enter');
    await kept.getByText(busy.reason, { exact: true }).waitFor();
    const unmanaged = dialog.getByRole('listitem').filter({ hasText: withWorkspace.title });
    await unmanaged.locator('summary').press('Enter');
    await unmanaged.getByText(withWorkspace.reason, { exact: true }).waitFor();
    assert.ok(existsSync(checkout));
    const result = await dialog.innerText();
    await page.screenshot({ path: join(output, 'folder-delete-selection-result.png') });
    await dismiss.click();
    await checkbox(confirmed).waitFor({ state: 'detached' });
    await checkbox(regular).waitFor({ state: 'detached' });
    await checkbox(child).waitFor({ state: 'detached' });
    for (const issue of [withWorkspace, busy, changed]) assert.ok(await checkbox(issue).isChecked());
    assert.equal(await checkbox(untouched).isChecked(), false);
    const afterConfirm = storedTitles();
    assert.deepEqual(
      afterConfirm,
      [changed, withWorkspace, busy, untouched].map(({ title }) => title)
    );
    await page.goto('/?issue=' + untouched.id);
    await page.getByRole('button', { name: 'Delete issue', exact: true }).click();
    const single = page.getByRole('dialog', { name: 'Permanently delete issue', exact: true });
    await single.getByText(untouched.title, { exact: false }).waitFor();
    await single.getByRole('button', { name: 'Delete permanently', exact: true }).click();
    await assertDeletionSummary(single, 'Deleted 1 issue.');
    assert.equal(exists(untouched), false);
    writeFileSync(
      join(output, 'folder-delete-selection.json'),
      JSON.stringify(
        {
          candidate,
          sourceCommit: candidate.revision,
          sourceTree: candidate.tree,
          sourceClean: candidate.clean,
          sourceEnvironment: { ...runner, platform: process.platform, arch: process.arch },
          command,
          firstReview,
          canceledReview,
          afterCancel,
          mixedReview,
          keyboardReasons,
          result,
          afterConfirm,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    service.lifecycleTasks.delete(busy.id);
    service.lifecycleTasks.delete(changed.id);
  }
  await page.goto('about:blank');
  git(project, 'worktree', 'remove', checkout);
  for (const { id } of issues.filter(exists)) await removeBrowserIssue(project, id);
}
