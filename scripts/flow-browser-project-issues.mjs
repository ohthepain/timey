import {
  importBrowserIssue,
  importBrowserIssues,
  installBrowserHumanInput,
  removeBrowserIssues,
} from './flow-browser-fixture.mjs';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stringify } from 'yaml';
import { requestBlock } from './factory-ui/flow-block-data.mjs';
import { activeGroupRequest, childRequestSection } from './factory-ui/flow-group-scope.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { git } from './factory-ui/common.mjs';
import { confirmPermanentDelete, permanentDeleteAction } from './flow-browser-permanent-delete.mjs';

async function createFixtures(project, root) {
  const configuration = ['triage-labels.md', 'preferences.json', 'issue-numbers.json'].map((file) => {
    const path = join(project, '.issues', file);
    return { path, content: existsSync(path) ? readFileSync(path, 'utf8') : null };
  });
  const titles = {
    '20261120-bulk-closed-one': 'First completed report',
    '20261120-bulk-closed-two': 'Second completed report',
    '20261120-bulk-closed-untouched': 'Unselected report',
    '20261120-bulk-archive-success': 'Archive the completed report',
    '20261120-bulk-archive-busy': 'Report with an active operation',
  };
  const closed = Object.keys(titles);
  const open = '20261120-bulk-open';
  const proposals = ['20261120-bulk-proposal-one', '20261120-bulk-proposal-two'];
  mkdirSync(join(project, '.issues/closed'), { recursive: true });
  writeFileSync(join(project, '.issues/preferences.json'), '{"commit":true}');
  copyFileSync(join(root, '.issues/triage-labels.md'), join(project, '.issues/triage-labels.md'));
  installBrowserHumanInput(project, root);
  await importBrowserIssues(project, [
    ...closed.map((id) => ({
      id,
      location: 'closed',
      report: `---\nid: ${id}\ntitle: ${titles[id]}\nstate: closed\n---\n\nClosed fixture.\n`,
    })),
    {
      id: open,
      report: `---\nid: ${open}\ntitle: Open this normal issue\nstate: backlog\n---\n\nOpen the normal issue view.\n`,
    },
    ...proposals.map((id) => ({
      id,
      report: `---\nid: ${id}\ntitle: ${id}\nstate: needs-approval\n---\n\nProposal fixture.\n`,
    })),
  ]);
  return { closed, titles, open, proposals, configuration };
}

function restoreConfiguration(files) {
  for (const { path, content } of files) {
    if (content === null) rmSync(path, { force: true });
    else writeFileSync(path, content);
  }
}

async function assertArchiveLocations(frame, project, archived, failed) {
  for (const id of archived) {
    assert.equal(existsSync(join(project, '.issues/archive', id + '.md')), true);
    assert.equal(existsSync(join(project, '.issues/closed', id + '.md')), false);
    await frame.locator(`[data-select-issue="${id}"]`).waitFor({ state: 'detached' });
  }
  for (const id of failed) {
    assert.equal(existsSync(join(project, '.issues/closed', id + '.md')), true);
    assert.equal(await frame.locator(`[data-select-issue="${id}"]`).isChecked(), true);
  }
}

async function observeArchiveBatch({ page, frame, project, output, titles, archived, failed = [] }) {
  const status = frame.locator('#archive-progress-status');
  await status.evaluate((node) => {
    const updates = [];
    node.progressUpdates = updates;
    new MutationObserver((records) => {
      const dialog = node.closest('dialog');
      const control = dialog.querySelector('#archive-progress-dismiss');
      const body = dialog.querySelector('#archive-progress-result');
      const geometry = {
        height: dialog.getBoundingClientRect().height,
        controlTop: control.getBoundingClientRect().top,
        resultScroll: getComputedStyle(body).overflowY,
      };
      for (const record of records) {
        for (const child of record.addedNodes) updates.push({ ...geometry, text: child.textContent });
      }
    }).observe(node, { childList: true });
  });
  const dialog = frame.getByRole('dialog', { name: 'Archive selected issues' });
  await frame.locator('[data-archive-project-issues]').click();
  const summary = `Archived ${archived.length} ${archived.length === 1 ? 'issue' : 'issues'}.`;
  await dialog.getByText(summary, { exact: true }).waitFor();

  const selected = [...archived, ...failed];
  const layout = await status.evaluate((node) => node.progressUpdates);
  const progress = layout.map(({ text }) => text);
  const sizes = layout.map(({ height, controlTop }) => [height, controlTop]);
  assert.ok(sizes.length >= 2 && sizes[0][0] > 0);
  assert.ok(sizes.every(([height, top]) => height === sizes[0][0] && top === sizes[0][1]));
  assert.ok(layout.every(({ resultScroll }) => resultScroll === 'auto'));
  const issueUpdates = progress.filter((update) => update.includes('Archiving'));
  assert.deepEqual(
    issueUpdates.map((update) => update.split(' processed. ')[0]),
    selected.map((_, index) => `${index} of ${selected.length}`)
  );
  assert.deepEqual(
    issueUpdates.map((update) => update.split('Archiving ')[1]).sort(),
    selected.map((id) => titles[id]).sort()
  );
  assert.equal(await status.textContent(), `${selected.length} of ${selected.length} processed.`);
  const failures = await dialog.getByRole('listitem').allTextContents();
  assert.deepEqual(
    failures,
    failed.map((id) => `${titles[id]}: Wait for the current issue operation to finish.`)
  );
  await assertArchiveLocations(frame, project, archived, failed);
  assert.equal(await dialog.isVisible(), true);
  const screenshot = join(output, failed.length ? 'closed-archive-partial-failure.png' : 'closed-archive-success.png');
  await page.screenshot({ path: screenshot, fullPage: true });
  await dialog.locator('#archive-progress-dismiss').click();
  await dialog.waitFor({ state: 'hidden' });
  return { progress, layout, summary, failures, screenshot, stayedOpenAfterRefresh: true, dismissed: true };
}

async function confirmProjectIssueDeletion(page, dialog, target, summary) {
  await confirmPermanentDelete(page, dialog);
  const action = await permanentDeleteAction(page, target, 'completed');
  await action.card.getByText(summary, { exact: true }).waitFor();
  await action.close();
}

async function assertProjectIssueDeletion({ page, frame, project, open, proposals, archive, archiveTitle, deleted }) {
  const select = (id) => frame.locator(`[data-select-issue="${id}"]`);
  const button = frame.getByRole('button', { name: 'Delete selected', exact: true });
  const dialog = frame.getByRole('dialog', { name: 'Permanently delete selected issues' });

  await select(proposals[0]).check();
  await button.waitFor();
  await select(open).check();
  assert.equal(await button.count(), 1);
  await select(open).uncheck();
  const rejected = await select(proposals[0]).evaluate(
    async (_node, { proposal, open }) => {
      const post = (input) =>
        fetch('/api/project-issue-deletion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Factory-Action': 'manual' },
          body: JSON.stringify(input),
        });
      const selected = [{ id: proposal, location: 'open' }];
      const { basis } = await (await post({ action: 'preview', selected })).json();
      const response = await post({ action: 'delete', basis, selected: [...selected, { id: open, location: 'open' }] });
      return { status: response.status, ...(await response.json()) };
    },
    { proposal: proposals[0], open }
  );
  assert.equal(rejected.status, 400);
  assert.match(rejected.error, /The selected issues changed/);
  assert.ok(existsSync(join(project, '.issues', proposals[0] + '.md')));
  await select(proposals[0]).uncheck();
  const search = frame.getByRole('searchbox', { name: 'Search issues' });
  await search.fill('20261120-bulk-proposal');
  await frame.getByRole('combobox', { name: 'Filter by badge' }).selectOption('needs-approval');
  const selectAll = frame.getByRole('checkbox', { name: 'Select all', exact: true });
  await selectAll.check();
  await frame.getByText('Edit shared fields across the selection.', { exact: true }).waitFor();
  await search.fill(proposals[0]);
  await select(proposals[1]).waitFor({ state: 'detached' });
  await selectAll.uncheck();
  await search.fill('20261120-bulk-proposal');
  await select(proposals[1]).waitFor();
  assert.equal(await select(proposals[0]).isChecked(), false);
  assert.equal(await select(proposals[1]).isChecked(), false);
  assert.equal(await button.count(), 0);
  await selectAll.check();
  const editor = frame.getByText('Edit shared fields across the selection.', { exact: true });
  const approvalError = frame.getByText('Approve this issue before starting work.', { exact: true });
  await editor.or(approvalError).first().waitFor();
  assert.equal(await approvalError.count(), 0);
  assert.ok(await select(proposals[1]).isChecked());
  await search.fill(proposals[0]);
  await select(proposals[1]).waitFor({ state: 'detached' });
  await button.click();
  await dialog.getByText(proposals[1], { exact: true }).waitFor();
  await dialog.getByText(/Evidence still in use is kept/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.ok(proposals.every((id) => existsSync(join(project, '.issues', id + '.md'))));

  await button.click();
  await confirmProjectIssueDeletion(page, dialog, proposals[0], 'Deleted 2 issues.');
  assert.ok(proposals.every((id) => !existsSync(join(project, '.issues', id + '.md'))));
  for (const id of proposals) deleted.add(id);
  assert.equal(existsSync(join(project, '.issues', open + '.md')), true);
  await search.clear();
  await frame.getByRole('combobox', { name: 'Filter by badge' }).selectOption('');

  await frame.getByRole('button', { name: 'Archived', exact: true }).click();
  for (const id of archive) await select(id).check();
  await button.click();
  await confirmProjectIssueDeletion(page, dialog, archiveTitle, 'Deleted 2 issues.');
  assert.ok(archive.every((id) => !existsSync(join(project, '.issues', 'archive', id + '.md'))));
  for (const id of archive) deleted.add(id);
  await frame.getByRole('button', { name: 'Open', exact: true }).click();
}

async function assertOpenChildDeletion({ page, frame, project, service }) {
  const master = '20261120-bulk-master';
  const child = '20261120-bulk-child';
  const sibling = '20261120-bulk-sibling';
  const children = [
    {
      id: child,
      title: 'Selected child',
      wording: 'Delete this part of the scope.',
      requestedProof: 'Show its result.',
    },
    {
      id: sibling,
      title: 'Unselected sibling',
      wording: 'Keep this part of the scope.',
      requestedProof: 'Show its result.',
    },
  ];
  await importBrowserIssues(
    project,
    [child, sibling].map((id) => ({
      id,
      report: `---\nid: ${id}\ntitle: ${id}\nstate: backlog\n---\n\nOpen child.\n`,
    }))
  );
  const select = frame.locator(`[data-select-issue="${child}"]`);
  const refresh = Promise.withResolvers();
  const queueUrl = '**/api/project-issues';
  const delayQueueRefresh = async (route) => {
    await refresh.promise;
    await route.continue();
  };
  try {
    await select.waitFor();
    await page.route(queueUrl, delayQueueRefresh);
    await importBrowserIssue(
      project,
      master,
      '---\n' +
        stringify({ id: master, title: 'Master for open deletion', state: 'backlog', issue_group: { children } }) +
        '---\n\nMaster scope.\n'
    );
    const flow = service.flows.read(service.flows.selected(master));
    const request = requestBlock(flow);
    request.data = {
      wording: 'Master scope\n\n' + children.map(childRequestSection).join('\n\n'),
      fields: { type: 'feature', goal: 'Group scope' },
    };
    await service.flows.store.save(flow, flow.revision);
    await select.check();
    assert.equal(await frame.locator(`[data-issue-row="${master}"]`).count(), 0);
    await frame.getByRole('button', { name: 'Delete selected' }).click();
    const dialog = frame.getByRole('dialog', { name: 'Permanently delete selected issues' });
    await dialog.getByText(/Removed from Master for open deletion/).waitFor();
    refresh.resolve();
    await confirmProjectIssueDeletion(page, dialog, child, 'Deleted 1 issue.');
    await select.waitFor({ state: 'detached' });
    const view = await service.flows.view(master, { selectedOnly: true });
    assert.deepEqual(
      view.grouping.children.map(({ id }) => id),
      [sibling]
    );
    assert.deepEqual(view.grouping.detachedChildren, []);
    assert.ok(existsSync(join(project, '.issues', sibling + '.md')));
    const savedMaster = service.flows.selected(master);
    const savedFlow = service.flows.read(savedMaster);
    assert.equal(requestBlock(savedFlow).data.fields, null);
    assert.doesNotMatch(activeGroupRequest(savedMaster, savedFlow).wording, /Delete this part/);

    await assertProgressedGroupDeleted({ page, frame, dialog, project, service, flow: savedFlow, sibling });
  } finally {
    refresh.resolve();
    await page.unroute(queueUrl, delayQueueRefresh);
    const remaining = [master, child, sibling].filter((id) => existsSync(join(project, '.issues', id + '.md')));
    if (remaining.length) await removeBrowserIssues(project, remaining);
  }
}

async function assertProgressedGroupDeleted({ page, frame, dialog, project, service, flow, sibling }) {
  const master = flow.issueId;
  const branch = 'codex/issue-' + master;
  const checkout = join(project, '.issues/issue-work', master);
  git(project, 'worktree', 'add', '-qb', branch, checkout);
  try {
    flow.workspace = { checkout, branch, base: git(project, 'rev-parse', 'HEAD') };
    await service.flows.store.save(flow, flow.revision);
    const draft = join(checkout, 'uncommitted.txt');
    writeFileSync(draft, 'Keep these changes.');
    await frame.locator(`[data-select-issue="${master}"]`).check();
    await frame.getByRole('button', { name: 'Delete selected' }).click();
    await dialog.getByText(/uncommitted.txt/).waitFor();
    await dialog.locator('#delete-issues-dismiss').click();
    assert.equal(readFileSync(draft, 'utf8'), 'Keep these changes.');
    rmSync(draft);
    await assertSelectedGroupDeleted({ page, frame, dialog, project, ids: [sibling, master] });
    assert.equal(existsSync(checkout), false);
    assert.equal(git(project, 'branch', '--list', branch), '');
  } finally {
    if (existsSync(checkout)) git(project, 'worktree', 'remove', checkout);
  }
}

async function assertSelectedGroupDeleted({ page, frame, dialog, project, ids }) {
  for (const id of ids) await frame.locator(`[data-select-issue="${id}"]`).check();
  await frame.getByRole('button', { name: 'Delete selected' }).click();
  await confirmProjectIssueDeletion(page, dialog, ids[0], 'Deleted 2 issues.');
  for (const id of ids) assert.equal(existsSync(join(project, '.issues', id + '.md')), false);
}

async function assertProjectIssuesPolling(page, frame, issueId, response) {
  const { issues, runs } = await response.json();
  const row = issues.find(({ id }) => id === issueId);
  assert.ok(row);
  assert.equal(Object.hasOwn(row, 'content'), false);
  assert.equal(Object.hasOwn(row, 'accepted_result'), false);
  assert.equal(runs, undefined);
  const search = frame.getByRole('searchbox', { name: 'Search issues' });
  await search.fill('Open the normal issue view.');
  await frame.locator(`[data-issue-row="${issueId}"]`).waitFor();
  await search.clear();
  const queuePath = (request) => new URL(request.url()).pathname === '/api/project-issues';
  const visiblePoll = page.waitForRequest(queuePath);
  await visiblePoll;
  await page.locator('[data-project-tab="home"]').click();
  await page.locator('#project-issues').waitFor({ state: 'hidden' });
  const hiddenRequests = [];
  const observe = (request) => {
    if (queuePath(request)) hiddenRequests.push(request.url());
  };
  page.on('request', observe);
  try {
    await delay(4250);
    assert.deepEqual(hiddenRequests, []);
  } finally {
    page.off('request', observe);
  }
  const resumed = page.waitForResponse(queuePath, { timeout: 3500 });
  await page.locator('[data-project-tab="issues"]').click();
  assert.equal((await resumed).status(), 200);
}

export async function projectIssuesBrowserChecks({ page, project, root, output, service }) {
  await ensureProjectStores(service);
  const { closed, titles, open, proposals, configuration } = await createFixtures(project, root);
  const deleted = new Set();
  try {
    const list = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/project-issues');
    await page.goto('/?projectTab=issues');
    const frame = page.frameLocator('#project-issues iframe');
    await frame.locator('[data-project-issue-mode="open"]').waitFor();
    await assertProjectIssuesPolling(page, frame, open, await list);
    assert.equal(await frame.locator('#queue-direction').isVisible(), false);
    await frame.locator('#queue-sort').selectOption('created');
    assert.equal(await frame.locator('#queue-direction').isVisible(), true);
    await frame.locator('#queue-direction').click();
    await frame.locator('#queue-sort').selectOption('statusOrder');
    assert.equal(await frame.locator('#queue-direction').isVisible(), false);
    await frame.locator(`[data-select-issue="${open}"]`).check();
    await frame.getByText('Edit shared fields across the selection.', { exact: true }).waitFor();
    await frame.locator('[data-project-issue-mode="closed"]').click();
    await frame.locator(`[data-select-issue="${closed[0]}"]`).waitFor();
    assert.equal(await frame.locator(`[data-select-issue="${open}"]`).count(), 0);
    assert.equal(await frame.locator('.issue-workspace-content').count(), 0);
    await frame.locator('[data-project-issue-mode="open"]').click();
    await frame.locator(`[data-select-issue="${open}"]`).waitFor();
    assert.equal(await frame.locator(`[data-select-issue="${open}"]`).isChecked(), false);
    assert.equal(await frame.locator('.issue-workspace-content').count(), 0);
    await frame.locator('[data-project-issue-mode="closed"]').click();
    await frame.locator(`[data-select-issue="${closed[0]}"]`).check();
    await frame.locator(`[data-select-issue="${closed[1]}"]`).check();
    assert.equal(await frame.getByRole('button', { name: 'Delete selected', exact: true }).count(), 0);
    assert.equal(await frame.locator(`[data-issue-row="${closed[0]}"] small`).textContent(), 'Closed');
    assert.equal(await frame.locator('.issue-workspace-content').count(), 0);
    assert.equal(await frame.locator('[data-project-issue-resizer]').count(), 0);
    assert.equal(await frame.locator('[data-project-issue-bulk-field]').count(), 0);
    await page.screenshot({ path: join(output, 'closed-issues-selected.png'), fullPage: true });
    const archiveLabel = await frame.locator('[data-archive-project-issues]').textContent();
    writeFileSync(
      join(output, 'closed-issues-action.json'),
      JSON.stringify(
        { archiveLabel, selectedCount: 2, screenshot: join(output, 'closed-issues-selected.png') },
        null,
        2
      ) + '\n'
    );
    assert.equal(archiveLabel, 'Archive selected');
    const success = await observeArchiveBatch({ page, frame, project, output, titles, archived: closed.slice(0, 2) });
    assert.equal(existsSync(join(project, '.issues/closed', closed[2] + '.md')), true);
    assert.equal(existsSync(join(project, '.issues', open + '.md')), true);
    await frame.locator(`[data-select-issue="${closed[3]}"]`).check();
    await frame.locator(`[data-select-issue="${closed[4]}"]`).check();
    const cleanup = Promise.withResolvers();
    service.issueCleanupTasks.set(closed[4], cleanup.promise);
    let partialFailure;
    try {
      partialFailure = await observeArchiveBatch({
        page,
        frame,
        project,
        output,
        titles,
        archived: [closed[3]],
        failed: [closed[4]],
      });
    } finally {
      service.issueCleanupTasks.delete(closed[4]);
      cleanup.resolve();
    }
    writeFileSync(
      join(output, 'closed-issues-archive-progress.json'),
      JSON.stringify({ success, partialFailure }, null, 2) + '\n'
    );
    await frame.locator('[data-project-issue-mode="open"]').click();
    await assertProjectIssueDeletion({
      page,
      frame,
      project,
      open,
      proposals,
      archive: closed.slice(0, 2),
      archiveTitle: titles[closed[0]],
      deleted,
    });
    await assertOpenChildDeletion({ page, frame, project, service });
    await frame.locator(`[data-select-issue="${open}"]`).check();
    await frame.getByText('Edit shared fields across the selection.', { exact: true }).waitFor();
    assert.equal(await frame.locator('.issue-workspace-content').count(), 1);
    await frame.locator(`[data-issue-row="${open}"] .issue-sidebar-link`).click();
    await page.waitForURL((url) => url.searchParams.get('issue') === String(service.flows.selected(open).issueNumber));
    await page.getByRole('heading', { name: 'Open this normal issue', exact: true }).waitFor();
    assert.equal(await page.locator('#graph-scroll').isVisible(), true);
    await page.screenshot({ path: join(output, 'issue-opened-from-issues.png'), fullPage: true });
  } finally {
    await page.goto('about:blank');
    await removeBrowserIssues(
      project,
      [...closed, ...proposals, open].filter((id) => !deleted.has(id))
    );
    restoreConfiguration(configuration);
  }
}
