import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { importBrowserIssue, removeBrowserIssue } from './flow-browser-fixture.mjs';
import { withQueueConfiguration } from './flow-browser-queue-configuration.mjs';
import { withHealthyBrowserFixture } from './flow-browser-routes.mjs';
import { updateStoredIssueMetadata } from './factory-ui/issue-report-storage.mjs';
import { requestBlock } from './factory-ui/flow-block-data.mjs';

const master = '20261124-group-master';
const children = ['20261124-group-first', '20261124-group-second'];
const unrelated = '20261124-group-unrelated';
const titles = {
  [master]: 'Improve issue navigation',
  [children[0]]: 'Keep filtered issues visible',
  [children[1]]: 'Retain the selected issue',
  [unrelated]: 'Add a practice reminder',
};
const ids = Object.keys(titles);
const removalCandidate = '20261126-removal-long-title-candidate';
const removalGroup = {
  master: '20261124-removal-master',
  children: ['20261124-removal-first', '20261124-removal-second'],
  detachable: true,
  titles: {
    '20261124-removal-master': 'Improve issue navigation',
    '20261124-removal-first': 'Keep filtered issues visible',
    '20261124-removal-second': 'Retain the selected issue',
    [removalCandidate]:
      'Closed issue with a long title so the closure actions must move to the next row and the title can use the full center column width',
  },
};

async function createGroup(project, { master, children, titles, detachable, emptyMaster }) {
  const scope = children.map((child) => ({
    id: child,
    ...(detachable && {
      title: titles[child],
      wording: titles[child] + '.',
      requestedProof: 'Show the issue behavior.',
      appended: true,
    }),
  }));
  const groupScopes = new Map([
    [master, scope],
    [emptyMaster, []],
  ]);
  for (const id of Object.keys(titles)) {
    const group = groupScopes.has(id) ? stringify({ issue_group: { children: groupScopes.get(id) } }) : '';
    await importBrowserIssue(
      project,
      id,
      `---\nid: ${id}\ntitle: ${titles[id]}\nstate: backlog\n${group}---\n\n${titles[id]}.\n`
    );
  }
}

async function checkList(rows, idAttribute, titleSelector, badgeLabel, poll) {
  const readRows = () =>
    rows.evaluateAll(
      (elements, { idAttribute, titleSelector, ids }) =>
        elements
          .filter((row) => ids.includes(row.getAttribute(idAttribute)))
          .map((row) => {
            const badge = row.querySelector('.master-badge');
            return {
              id: row.getAttribute(idAttribute),
              x: row.querySelector(titleSelector).getBoundingClientRect().x,
              badge: badge && {
                label: badge.textContent,
                background: getComputedStyle(badge).backgroundColor,
                width: badge.getBoundingClientRect().width,
              },
            };
          }),
      { idAttribute, titleSelector, ids }
    );
  const result = await poll(
    readRows,
    (observed) => observed.length === ids.length,
    'The issue list did not render all four fixture rows.'
  );
  assert.equal(result.length, ids.length);
  const position = result.findIndex(({ id }) => id === master);
  const masterRow = result[position];
  assert.ok(masterRow);
  assert.deepEqual(
    result
      .slice(position + 1, position + 3)
      .map(({ id }) => id)
      .sort(),
    [...children].sort()
  );
  assert.equal(masterRow.badge?.label, badgeLabel);
  assert.equal(masterRow.badge.background, 'rgb(250, 204, 21)');
  for (const row of result.filter(({ id }) => id !== master)) {
    assert.equal(row.badge, null, row.id);
    assert.equal(row.x - masterRow.x, children.includes(row.id) ? 16 : 0, row.id);
  }
  return result;
}

async function checkIssuesTab(page, output, poll) {
  await page.goto('/?projectTab=issues');
  const frame = page.frameLocator('#project-issues iframe');
  const rows = frame.locator('[data-issue-row]');
  await rows.filter({ hasText: titles[master] }).waitFor();
  const issues = await checkList(rows, 'data-issue-row', '.issue-sidebar-link > span', 'Master', poll);
  await frame
    .getByRole('navigation', { name: 'Issues', exact: true })
    .screenshot({ path: join(output, 'master-issue-list.png') });
  const search = frame.locator('#search');
  await search.fill(titles[children[0]]);
  await search.press('Enter');
  await rows.filter({ hasText: titles[master] }).waitFor({ state: 'detached' });
  const filteredX = await rows
    .filter({ hasText: titles[children[0]] })
    .locator('.issue-sidebar-link > span')
    .evaluate((title) => title.getBoundingClientRect().x);
  assert.equal(filteredX, issues.find(({ id }) => id === unrelated).x);
  return issues;
}

async function checkHeaderButton(page, heading, label) {
  const button = heading.getByRole('button', { name: label, exact: true });
  const background = () =>
    button.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.backgroundColor, style.backgroundImage];
    });
  const resting = await background();
  assert.deepEqual(resting, ['rgba(0, 0, 0, 0)', 'none'], label);
  await heading.locator('#rename-issue').focus();
  let tabStops = 0;
  do {
    await page.keyboard.press('Tab');
    tabStops++;
  } while (tabStops < 12 && !(await button.evaluate((element) => element === document.activeElement)));
  assert.ok(await button.evaluate((element) => element === document.activeElement), label + ' was not reached by Tab');
  const focused = await background();
  assert.deepEqual(focused, resting, label);
  return { label, tabStops, resting, focused };
}

async function checkMasterHeader(page, heading) {
  const removedButtons = Object.fromEntries(
    await Promise.all(
      ['Inspect UI', 'View index', 'Refresh'].map(async (label) => [
        label,
        await heading.getByRole('button', { name: label, exact: true }).count(),
      ])
    )
  );
  assert.deepEqual(removedButtons, { 'Inspect UI': 0, 'View index': 0, Refresh: 0 });
  const childLinks = await heading
    .getByRole('list', { name: 'Sub-issues', exact: true })
    .getByRole('link')
    .evaluateAll((links) =>
      links.map((link) => ({
        label: link.textContent,
        textAlign: getComputedStyle(link).textAlign,
        left: link.getBoundingClientRect().left,
      }))
    );
  assert.equal(childLinks.length, children.length);
  assert.ok(childLinks.every(({ textAlign, left }) => textAlign === 'left' && left === childLinks[0].left));

  const nickname = await checkHeaderButton(page, heading, 'Edit nickname');
  await page.keyboard.press('Enter');
  await heading.getByRole('textbox', { name: 'Issue nickname', exact: true }).waitFor();
  await heading.getByRole('button', { name: 'Cancel', exact: true }).click();
  return {
    removedButtons,
    childLinks,
    nickname: { ...nickname, key: 'Enter', editorOpened: true },
  };
}

async function checkIssueWorkspace(page, output, poll) {
  await page.goto('/?issue=' + master);
  const sidebar = page.locator('#open-issues [data-issue]');
  await sidebar.filter({ hasText: titles[master] }).waitFor();
  const left = await checkList(sidebar, 'data-issue', '.issue-name', 'm', poll);
  const heading = page.locator('#issue-heading');
  const center = heading.locator('.master-badge');
  await center.waitFor();
  assert.equal(await center.textContent(), 'Master');
  assert.equal(await center.evaluate((badge) => getComputedStyle(badge).backgroundColor), 'rgb(250, 204, 21)');
  const centerWidth = (await center.boundingBox()).width;
  const header = await checkMasterHeader(page, heading);
  await page.locator('#open-issues').screenshot({ path: join(output, 'master-issue-left.png') });
  await heading.screenshot({ path: join(output, 'master-issue-center.png') });

  for (const id of [...children, unrelated]) {
    await sidebar.filter({ hasText: titles[id] }).click();
    await heading.getByRole('heading', { name: titles[id], exact: true }).waitFor();
    assert.equal(await center.isVisible(), false, id);
  }
  return { left, centerWidth, header };
}

async function observeIndependentIssue(page, id, title) {
  await page.goto('/?issue=' + id);
  const heading = page.locator('#issue-heading');
  await heading.getByRole('heading', { name: title, exact: true }).waitFor();
  const activeMaster = await heading.getByRole('group', { name: 'Master issue', exact: true }).isVisible();
  const formerMaster = await page.getByText(/^Earlier work and evidence in /).isVisible();
  const removalBadge = await heading.getByText('Removed from master', { exact: true }).isVisible();
  assert.deepEqual(
    { activeMaster, formerMaster, removalBadge },
    {
      activeMaster: false,
      formerMaster: false,
      removalBadge: false,
    }
  );
  return { title, activeMaster, formerMaster, removalBadge };
}

async function removeSubIssue(page, button) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/flow-action') && response.request().postDataJSON()?.action === 'folder-detach'
    ),
    button.click(),
  ]);
  assert.equal(response.status(), 200, await response.text());
}

async function checkProgressLock(page, service, master, child) {
  const location = (selector) => page.locator(selector + ' [data-progress-lock="' + child + '"]');
  const tooltip = 'Progress is tracked on the master issue';
  await page.goto('/?issue=' + child);
  await location('#playback-status').waitFor();
  assert.equal(await location('#playback-status').getAttribute('title'), tooltip);
  await page.goto('/?issue=' + master);
  for (const selector of ['#issue-list', '#issue-sub-issues', '#issue-grouping']) {
    await location(selector).waitFor();
    assert.equal(await location(selector).getAttribute('title'), tooltip);
  }
  const control = location('#issue-sub-issues');
  await confirmLock(page, control, false);
  assert.equal(service.flows.groups.masterId(child), master);
  service.flows.autoplay.set(master, { mode: 'playing' });
  try {
    await confirmLock(page, control, true);
    await page.getByText('Wait for the master to be idle before detaching a sub-issue.', { exact: true }).waitFor();
    assert.equal(service.flows.groups.masterId(child), master);
  } finally {
    service.flows.pause(master);
  }
  return {
    tooltip,
    locked: ['Issue sidebar', 'Sub-issues list', 'Sub-issue proof', 'Issue playback'],
    cancelled: true,
    activeMasterRejected: true,
  };
}

async function confirmLock(page, control, confirmed) {
  const dialog = page.waitForEvent('dialog');
  const clicking = control.click();
  const confirmation = await dialog;
  assert.equal(confirmation.message(), 'Remove sub-issue from master?');
  await (confirmed ? confirmation.accept() : confirmation.dismiss());
  await clicking;
}

async function checkManualRemoval(page, output, { master, children, titles }, service) {
  const [first, second] = children;
  const savedFlow = service.flows.read(service.flows.selected(second));
  const savedWork = savedFlow.blocks.find(({ kind }) => kind === 'work');
  savedWork.label = 'Check retained selection';
  await service.flows.store.save(savedFlow, savedFlow.revision);
  const lockProof = await checkProgressLock(page, service, master, first);
  const subIssues = page.locator('#issue-heading').getByRole('list', { name: 'Sub-issues', exact: true });
  await page.goto('/?issue=' + master);
  await page.locator('#issue-attach-choice option[value="' + removalCandidate + '"]').waitFor({ state: 'attached' });
  const detach = subIssues.locator(`[data-detach-sub-issue="${first}"]`);
  await detach.waitFor();
  assert.equal(await detach.textContent(), '×');
  const background = await detach.evaluate((button) => getComputedStyle(button).backgroundColor);
  assert.equal(background, 'rgba(0, 0, 0, 0)');
  await page.locator('#issue-heading').screenshot({ path: join(output, 'compact-master-controls.png') });
  const lock = subIssues.locator('[data-progress-lock="' + first + '"]');
  await confirmLock(page, lock, true);
  await subIssues.locator(`[data-open-folder-issue="${first}"]`).waitFor({ state: 'hidden' });
  const remaining = await subIssues.getByRole('link').allTextContents();
  assert.equal(remaining.length, 1);
  assert.match(remaining[0], new RegExp(titles[second]));
  await page.locator('#issue-heading').screenshot({ path: join(output, 'compact-master-after-detach.png') });
  const removedFromMasterPage = await observeIndependentIssue(page, first, titles[first]);

  await page.locator('#open-issues [data-issue="' + second + '"]').click();
  await page.waitForURL((url) => url.searchParams.get('issue') === second);
  const masterRow = page.getByRole('group', { name: 'Master issue', exact: true });
  const masterLink = masterRow.locator(`[data-open-folder-issue="${master}"]`);
  await masterLink.waitFor();
  assert.ok((await masterLink.innerText()).includes(titles[master]));
  await page.getByRole('tab', { name: 'Request', exact: true }).waitFor();
  const summary = page.locator('#attached-issue-summary');
  await summary.getByRole('heading', { name: 'Request', exact: true }).waitFor();
  await summary.getByText(titles[second] + '.', { exact: true }).waitFor();
  await summary.getByText('Proof status', { exact: true }).waitFor();
  await summary.getByText('Pending', { exact: true }).waitFor();
  await page.locator('#graph').waitFor({ state: 'hidden' });
  await removeSubIssue(page, masterRow.locator('#remove-issue-master'));
  await masterRow.waitFor({ state: 'hidden' });
  await summary.waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: 'Flow', exact: true }).waitFor();
  await page.locator(`#graph [data-block="${savedWork.id}"]`).getByText(savedWork.label, { exact: true }).waitFor();
  const removedFromChildPage = await observeIndependentIssue(page, second, titles[second]);
  await page.locator('#issue-heading').screenshot({ path: join(output, 'detached-sub-issue.png') });

  await page.goto('/?issue=' + master);
  await page.getByRole('heading', { name: titles[master], exact: true }).waitFor();
  assert.equal(await subIssues.isVisible(), false);
  return {
    ...lockProof,
    confirmedDetach: true,
    remaining,
    attachedAfterBothRemovals: [],
    removedFromMasterPage,
    removedFromChildPage,
  };
}

async function withIssueGroup({ page, project, root }, group, check) {
  const helper = '.agents/skills/issues/scripts';
  mkdirSync(join(project, helper), { recursive: true });
  for (const file of ['human-input.mjs', 'human-input-version.json'])
    copyFileSync(join(root, helper, file), join(project, helper, file));
  await withQueueConfiguration({ page, project, root }, async () => {
    try {
      await createGroup(project, group);
      await check();
    } finally {
      await page.goto('about:blank');
      for (const id of Object.keys(group.titles)) await removeBrowserIssue(project, id);
    }
  });
}

export async function masterIssueBrowserChecks({ page, project, root, output, candidate, poll, sourceEnvironment }) {
  await withHealthyBrowserFixture(page, async () => {
    await withIssueGroup({ page, project, root }, { master, children, titles }, async () => {
      const { left, centerWidth, header } = await checkIssueWorkspace(page, output, poll);
      const issues = await checkIssuesTab(page, output, poll);
      const compactWidth = left.find(({ id }) => id === master).badge.width;
      assert.ok(issues.find(({ id }) => id === master).badge.width > compactWidth);
      assert.ok(centerWidth > compactWidth);
      const current = {
        sourceCommit: candidate.revision,
        sourceTree: candidate.tree,
        sourceClean: candidate.clean,
        sourceEnvironment,
        left,
        issues,
        centerWidth,
      };
      writeFileSync(join(output, 'master-issues.json'), JSON.stringify(current, null, 2) + '\n');
      writeFileSync(
        join(output, 'master-issue-header.json'),
        JSON.stringify({ sourceCommit: candidate.revision, sourceTree: candidate.tree, ...header }, null, 2) + '\n'
      );
    });
  });
}

export async function manualSubIssueRemovalBrowserChecks({ page, project, root, output, service }) {
  await withIssueGroup({ page, project, root }, removalGroup, async () => {
    const removal = await checkManualRemoval(page, output, removalGroup, service);
    writeFileSync(join(output, 'manual-sub-issue-removal.json'), JSON.stringify(removal, null, 2) + '\n');
  });
}

export async function masterDragBrowserChecks({ page, project, root, output, service, poll }) {
  const values = {
    from: '20261126-drag-master-one',
    to: '20261126-drag-master-two',
    child: '20261126-drag-child',
    sidebar: '20261126-drag-sidebar',
    folder: '20261126-drag-folder',
  };
  const names = Object.fromEntries(Object.values(values).map((id) => [id, id]));
  const source = {
    master: values.from,
    emptyMaster: values.to,
    children: [values.child],
    titles: names,
    detachable: true,
  };
  await withIssueGroup({ page, project, root }, source, async () => {
    await service.flows.action({ action: 'create-folder', name: 'Drag destination' });
    const viewport = page.viewportSize();
    try {
      await exerciseMasterDrags({ page, service, values, output, poll });
    } finally {
      await page.setViewportSize(viewport);
    }
  });
}

async function exerciseMasterDrags({ page, service, values, output, poll }) {
  const { from, to, child, sidebar, folder } = values;
  const owner = (id) => service.flows.groups.masterId(id);
  const waitOwner = (id, master) =>
    poll(
      () => owner(id),
      (value) => value === master,
      'Expected current master for ' + id
    );
  const destination = page.locator('#issue-list [data-issue-master-drop="' + to + '"]');
  const selectFolder = async () => {
    const { flow } = await service.flows.view(from);
    await page.goto('/?folder=' + encodeURIComponent(flow.folder));
  };
  await checkStartedAttachment(page, service.flows, to, sidebar);
  await prepareClarifiedProposal(service, sidebar);
  await page.setViewportSize({ width: 760, height: 600 });
  await page.goto('/?issue=' + from);
  await page.locator('#issue-attach-choice').selectOption(sidebar);
  await page.getByRole('button', { name: 'Approve and attach' }).waitFor();
  const sidebarRow = page.locator('#issue-list [data-issue="' + sidebar + '"]');
  await dragIssue(sidebarRow, destination);
  await waitOwner(sidebar, to);
  const approved = service.flows.selected(sidebar);
  assert.equal(approved.state, 'backlog');
  assert.equal(requestBlock(service.flows.read(approved)).attempts[0].status, 'completed');
  await page.getByText('Attached issue to ' + to + '.', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 960 });
  const childLink = page.locator('#issue-sub-issues [data-issue="' + child + '"]');
  service.flows.autoplay.set(to, { mode: 'playing' });
  await dragIssue(childLink, destination);
  await page.getByText('Wait for the master to be idle before moving a sub-issue.', { exact: true }).waitFor();
  assert.equal(owner(child), from);
  service.flows.pause(to);
  await dragIssue(childLink, destination);
  await waitOwner(child, to);
  await page.getByText('Attached issue to ' + to + '.', { exact: true }).waitFor();
  await page.goto('/?issue=' + to);
  await dragIssue(
    page.locator('#issue-sub-issues [data-issue="' + child + '"]'),
    page.locator('#issue-list [data-issue-folder-drop="Drag destination"]')
  );
  await waitOwner(child, null);
  await page.getByText('Moved issue to Drag destination.', { exact: true }).waitFor();
  const moved = await service.flows.view(child);
  assert.equal(moved.flow.folder, 'Drag destination');
  await selectFolder();
  const folderLink = page.locator('#folder-member-list [data-issue="' + folder + '"]');
  await dragIssue(folderLink, destination);
  await waitOwner(folder, to);
  await page.getByText('Attached issue to ' + to + '.', { exact: true }).waitFor();
  await page.goto('/?issue=' + from);
  const center = page.locator('.flow-main[data-issue-master-drop="' + from + '"] #issue-title');
  await dragIssue(page.locator('#issue-list [data-issue="' + folder + '"]'), center);
  await waitOwner(folder, from);
  writeFileSync(
    join(output, 'inbox-group-drag.json'),
    JSON.stringify(
      {
        sidebarAttached: sidebar,
        folderViewAttached: folder,
        centerMasterAccepted: from,
        rejectedTransferKept: from,
        directTransferDestination: to,
        detachedFolder: moved.flow.folder,
        explicitDiscardBeforeAttachment: sidebar,
      },
      null,
      2
    )
  );
}

async function prepareClarifiedProposal(service, id) {
  const issue = service.flows.selected(id);
  await updateStoredIssueMetadata(service.root, issue, { state: 'needs-approval' });
  const flow = service.flows.read(service.flows.selected(id));
  requestBlock(flow).attempts.push({ id: 'clarification', status: 'completed', startedAt: new Date().toISOString() });
  await service.flows.store.save(flow, flow.revision);
}

async function checkStartedAttachment(page, flows, master, child) {
  const flow = flows.read(flows.selected(child));
  requestBlock(flow).attempts.push({ id: 'started-request', status: 'stopped', startedAt: new Date().toISOString() });
  const saved = await flows.store.save(flow, flow.revision);
  await page.goto('/?issue=' + master);
  await page.locator('#issue-attach-choice').selectOption(child);
  const attach = page.getByRole('button', { name: 'Attach sub-issue', exact: true });
  for (const confirm of [false, true]) {
    const dialog = page.waitForEvent('dialog');
    await attach.click();
    const warning = await dialog;
    assert.match(warning.message(), /already started and cannot join the master/);
    assert.match(warning.message(), /Uncommitted changes in those worktrees will be lost\./);
    await (confirm ? warning.accept() : warning.dismiss());
    if (!confirm) assert.equal(flows.read(flows.selected(child)).revision, saved.revision);
  }
  await page.getByText('Issue rewound. You can try adding it to the master again.', { exact: true }).waitFor();
  assert.equal(flows.groups.masterId(child), null);
  assert.equal(requestBlock(flows.read(flows.selected(child))).attempts.length, 0);
  assert.equal(new URL(page.url()).searchParams.get('issue'), master);
}

async function dragIssue(source, destination) {
  await source.scrollIntoViewIfNeeded();
  await destination.scrollIntoViewIfNeeded();
  await source.dragTo(destination);
}
