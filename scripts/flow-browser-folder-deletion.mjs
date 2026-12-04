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

export async function folderDeletionBrowserChecks({ page, project, service, output, candidate, runner, command }) {
  const folder = 'Delete selection fixture';
  const { id: folderId } = createIssueFolderSettings(project, folder);
  const first = proposal('first', 'First reviewed proposal');
  const confirmed = proposal('confirm', 'Proposal confirmed from a mixed selection');
  const changed = proposal('changed', 'Proposal that becomes busy after review');
  const regular = proposal('regular', 'Open backlog issue confirmed from a mixed selection', 'backlog');
  const withWorkspace = {
    ...proposal('workspace', 'Issue kept because its workspace needs cleanup', 'backlog'),
    reason: 'This issue has a workspace that needs cleanup first.',
  };
  const busy = {
    ...proposal('busy', 'Proposal with a pending operation'),
    reason: 'Wait for this issue’s active operation to finish.',
  };
  const untouched = proposal('untouched', 'Unselected eligible proposal');
  const issues = [first, confirmed, changed, regular, withWorkspace, busy, untouched];
  const checkout = join(project, '.issues/issue-work', withWorkspace.id);
  const branch = 'codex/' + withWorkspace.id;
  const exists = ({ id }) => existsSync(storedIssuePath(project, id, 'open'));
  const storedTitles = () => issues.filter(exists).map(({ title }) => title);
  const operation = Promise.resolve();
  git(project, 'worktree', 'add', '-qb', branch, checkout);
  try {
    for (const { id, title, state } of issues)
      await importBrowserIssue(
        project,
        id,
        `---\nid: ${id}\ntitle: ${title}\nstate: ${state}\nfolder_id: ${folderId}\n---\n\nDisposable browser fixture.\n`
      );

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
    await dialog.getByText('Deleted 1 issue.', { exact: true }).waitFor();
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
    await checkbox(withWorkspace).check();
    await checkbox(busy).check();
    await action.click();
    await confirm.waitFor();
    const mixedReview = await eligibleTitles();
    assert.deepEqual([...mixedReview].sort(), [confirmed.title, changed.title, regular.title].sort());
    const keyboardReasons = await readBlockedReasons(page, dialog, cancel, [withWorkspace, busy]);
    await page.screenshot({ path: join(output, 'folder-delete-selection-review.png') });

    service.lifecycleTasks.delete(busy.id);
    service.lifecycleTasks.set(changed.id, operation);
    await confirm.click();
    await dialog.getByText('Deleted 2 issues.', { exact: true }).waitFor();
    await dismiss.waitFor();
    const kept = dialog.getByRole('listitem').filter({ hasText: changed.title });
    await kept.locator('summary').press('Enter');
    await kept.getByText(busy.reason, { exact: true }).waitFor();
    const result = await dialog.innerText();
    await page.screenshot({ path: join(output, 'folder-delete-selection-result.png') });
    await dismiss.click();
    await checkbox(confirmed).waitFor({ state: 'detached' });
    await checkbox(regular).waitFor({ state: 'detached' });
    for (const issue of [withWorkspace, busy, changed]) assert.ok(await checkbox(issue).isChecked());
    assert.equal(await checkbox(untouched).isChecked(), false);
    const afterConfirm = storedTitles();
    assert.deepEqual(
      afterConfirm,
      [changed, withWorkspace, busy, untouched].map(({ title }) => title)
    );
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
    await page.goto('about:blank');
    git(project, 'worktree', 'remove', checkout);
    for (const { id } of issues.filter(exists)) await removeBrowserIssue(project, id);
  }
}
