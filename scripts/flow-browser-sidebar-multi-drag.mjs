import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { importBrowserIssues, installBrowserHumanInput, removeBrowserIssues } from './flow-browser-fixture.mjs';
import { withQueueConfiguration } from './flow-browser-queue-configuration.mjs';
import { fixtureRoute, withHealthyBrowserFixture } from './flow-browser-routes.mjs';

export const sidebarGroupMoveFailure = 'Fixture rejected the second folder move';

const source = 'Multi-drag source';
const other = 'Multi-drag other source';
const destination = 'Multi-drag destination';
const master = '20261208-multi-drag-master';
const open = '20261208-multi-drag-open';
const across = '20261208-multi-drag-across';
const ordered = ['20261208-multi-drag-third', '20261208-multi-drag-second', '20261208-multi-drag-first'];
const folders = new Map([[master, destination], [open, other], [across, other], ...ordered.map((id) => [id, source])]);

export function sidebarMultiDragBrowserChecks({ page, project, root, output, service, poll }) {
  const { flows } = service;
  return withHealthyBrowserFixture(page, () =>
    withQueueConfiguration({ page, project, root }, async () => {
      installBrowserHumanInput(project, root);
      for (const name of new Set(folders.values())) await flows.action({ action: 'create-folder', name });
      await importBrowserIssues(
        project,
        [...folders.keys()].map((id, index) => ({
          id,
          report: `---\nid: ${id}\ntitle: ${id}\nstate: backlog\ncreated: 2026-12-08T12:0${folders.size - index}:00Z\n${id === master ? 'issue_group: { children: [] }\n' : ''}---\n\n${id} wording.\n`,
        }))
      );
      try {
        for (const [issueId, folder] of folders) {
          const flow = flows.read(flows.selected(issueId));
          await flows.action({ action: 'folder', issueId, revision: flow.revision, folder });
        }
        await page.goto('/?issue=' + open);
        const gestures = await checkSelection(page, output, flows);
        const drops = await checkDrops({ page, flows, poll });
        writeFileSync(join(output, 'sidebar-multi-drag.json'), JSON.stringify({ gestures, drops }, null, 2) + '\n');
      } finally {
        await page.goto('about:blank');
        await removeBrowserIssues(project, [...folders.keys()]);
      }
    })
  );
}

function readSidebar(page) {
  const sidebar = page.locator('#open-issues');
  const row = (id) => sidebar.locator(`[data-issue="${id}"]`);
  const heading = (name) => sidebar.locator(`[data-issue-folder-drop="${name}"]`);
  const selection = () =>
    sidebar.locator('[data-drag-selected]').evaluateAll((rows) => rows.map((row) => row.dataset.issue).sort());
  return { row, heading, selection };
}

async function checkSelection(page, output, flows) {
  const { row, heading, selection } = readSidebar(page);
  const title = page.locator('#issue-title');
  const wording = page.locator('#request-form [name="wording"]');
  const draft = 'Open issue draft stays in the inspector.';
  await wording.fill(draft);
  await row(open).waitFor();
  const observations = {};
  async function check(name, ids) {
    const selected = await selection();
    assert.deepEqual(selected, [...ids].sort(), name);
    assert.equal(new URL(page.url()).searchParams.get('issue'), String(flows.selected(open).issueNumber));
    assert.match(await title.innerText(), new RegExp(open));
    assert.equal(await row(open).getAttribute('aria-current'), 'page');
    assert.equal(await wording.isVisible(), true);
    assert.equal(await wording.inputValue(), draft);
    observations[name] = selected;
  }

  const [first, middle, last] = ordered;
  await row(first).click({ modifiers: ['Shift'] });
  await row(across).click({ modifiers: ['Shift'] });
  await check('Shift-click across folders', [first, across]);
  await row(first).click({ modifiers: ['Shift'] });
  await check('Shift-click toggles off', [across]);
  await page.locator('#inspector-block-name').click();
  await check('Click outside clears', []);

  const displayed = await heading(source)
    .locator('xpath=..')
    .locator('[data-issue]')
    .evaluateAll((rows) => rows.map((row) => row.dataset.issue));
  assert.deepEqual(displayed, ordered);
  await row(first).click({ modifiers: ['Control'] });
  await row(last).click({ modifiers: ['Control'] });
  await check('Control-click selects displayed inclusive range', [first, middle, last]);
  await page.screenshot({ path: join(output, 'sidebar-multi-drag-range.png') });
  await row(across).click({ modifiers: ['Control'] });
  await check('Control-click starts a fresh range across folders', [across]);
  await heading(source).locator('[data-toggle-folder]').click();
  await check('Click on a folder disclosure clears', []);
  await heading(source).locator('[data-toggle-folder]').click();
  return { openIssue: open, inspectorDraft: draft, displayed, selections: observations };
}

async function cancelDrag(page, sourceRow) {
  await sourceRow.hover();
  const box = await sourceRow.boundingBox();
  assert.ok(box);
  const drag = await page.evaluateHandle(() => {
    const state = { started: false, ended: false };
    document.addEventListener(
      'dragstart',
      () => {
        state.started = true;
      },
      { once: true }
    );
    document.addEventListener(
      'dragend',
      () => {
        state.ended = true;
      },
      { once: true }
    );
    return state;
  });
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 25, box.y + box.height / 2, { steps: 4 });
  assert.equal((await drag.jsonValue()).started, true);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal((await drag.jsonValue()).ended, true);
  await drag.dispose();
}

async function checkDrops({ page, flows, poll }) {
  const { row, heading, selection } = readSidebar(page);
  const [first, middle] = ordered;
  const group = [first, across];
  const target = heading(destination);
  const destinationRow = (id) => target.locator('xpath=..').locator(`[data-issue="${id}"]`);
  for (const id of group) await row(id).click({ modifiers: ['Shift'] });

  const folderOf = (id) => flows.read(flows.selected(id)).folder;
  const placements = () => Object.fromEntries(group.map((id) => [id, folderOf(id)]));
  const selectedGroup = [...group].sort();
  const original = placements();
  await cancelDrag(page, row(first));
  assert.deepEqual(await selection(), selectedGroup);
  assert.deepEqual(placements(), original);
  await row(first).dragTo(heading(source));
  assert.deepEqual(await selection(), selectedGroup);
  assert.deepEqual(placements(), original);

  let rejected;
  const removeRoute = await fixtureRoute(page, '**/api/flow-action', async (route) => {
    const input = route.request().postDataJSON();
    if (input.action !== 'folder' || input.folder !== destination || input.issueId !== across) return route.fallback();
    rejected = input.issueId;
    await route.fulfill({ status: 409, json: { error: sidebarGroupMoveFailure } });
  });
  let partial;
  try {
    await row(first).dragTo(target);
    await page.getByText(sidebarGroupMoveFailure, { exact: true }).waitFor();
    assert.equal(rejected, across);
    assert.deepEqual(await selection(), selectedGroup);
    partial = placements();
    assert.deepEqual(partial, { [first]: destination, [across]: other });
  } finally {
    await removeRoute();
  }

  await destinationRow(first).waitFor();
  await row(across).dragTo(target);
  await poll(selection, (ids) => ids.length === 0, 'Folder drop did not clear selection');
  for (const id of group) {
    await destinationRow(id).waitFor();
    assert.equal(folderOf(id), destination);
  }
  const moved = placements();
  assert.equal(folderOf(middle), source);

  for (const id of group) await row(id).click({ modifiers: ['Shift'] });
  await row(across).dragTo(row(master));
  await poll(selection, (ids) => ids.length === 0, 'Master drop did not clear selection');
  const owners = Object.fromEntries(group.map((id) => [id, flows.groups.masterId(id)]));
  assert.deepEqual(owners, { [first]: master, [across]: master });
  assert.equal(flows.groups.masterId(middle), null);
  assert.equal(new URL(page.url()).searchParams.get('issue'), String(flows.selected(open).issueNumber));
  return {
    selectionAfterEscapeAndIneligibleDrop: selectedGroup,
    original,
    failure: { message: sidebarGroupMoveFailure, selection: selectedGroup, placements: partial },
    afterFolderDrop: { placements: moved, selection: [] },
    afterMasterDrop: { owners, selection: [] },
  };
}
