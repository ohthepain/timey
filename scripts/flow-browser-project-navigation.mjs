import { LocalNotes } from './factory-ui/local-notes.mjs';
import { randomUUID } from 'node:crypto';
import { captureTutorial } from './capture-tutorial.mjs';
import { fixtureRoute, observeFlowRefresh } from './flow-browser-routes.mjs';
import { assertControlText, readyControl } from './browser-controls.mjs';
import { savedIssueNumbers } from './factory-ui/issue-numbers.mjs';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  importBrowserIssue,
  installBrowserHumanInput,
  removeBrowserIssue,
  writeBrowserIssue,
} from './flow-browser-fixture.mjs';

const projectTabs = [
  { name: 'Home', route: null, target: '#home-title', screenshot: 'project-navigation' },
  {
    name: 'Issues',
    route: 'issues',
    target: 'iframe[title="Project issues"]',
    screenshot: 'project-navigation-issues',
  },
  { name: 'Review', route: 'review', target: 'h1' },
  {
    name: 'Discuss',
    visibleLabel: '',
    iconTitle: 'Project chat',
    route: 'discuss',
    target: '#discuss-new',
    screenshot: 'project-navigation-discuss',
  },
  { name: 'Reports', route: 'reports', target: '.reports-heading h1' },
  { name: 'Night Run', visibleLabel: '☾', route: 'night', target: 'h2' },
  { name: 'Admin', route: 'admin', target: '#admin-prune-worktrees' },
  { name: 'Publish', route: 'publish', target: '#release-form' },
];

async function checkHeaderBounds(page, header) {
  const bounds = await header.boundingBox();
  const workspace = await page.locator('.workspace').boundingBox();
  const viewport = page.viewportSize();
  assert.ok(Math.abs(bounds.x) <= 1 && Math.abs(bounds.y) <= 1, 'The header starts at the top left.');
  assert.ok(Math.abs(bounds.width - viewport.width) <= 1, 'The header spans the viewport.');
  assert.ok(bounds.y + bounds.height <= workspace.y + 1, 'The header sits above the workspace.');
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    'The page fits the viewport.'
  );
  return { viewport, header: bounds, workspaceTop: workspace.y };
}

function adjacent(left, right) {
  return right.left >= left.right && right.left - left.right < 10;
}

async function checkHeaderPositions(page, header) {
  const layout = await header.evaluate((element) => {
    const bounds = (selector) => element.querySelector(selector).getBoundingClientRect().toJSON();
    return {
      header: element.getBoundingClientRect().toJSON(),
      rightPadding: parseFloat(getComputedStyle(element).paddingRight),
      publish: bounds('#project-tab-publish'),
      tabs: [...element.querySelectorAll('.project-workspace-tabs [role="tab"]')].map((tab) => ({
        name: tab.getAttribute('aria-label') || tab.textContent.trim(),
        ...tab.getBoundingClientRect().toJSON(),
      })),
      revision: bounds('#factory-revision'),
      chat: bounds('[aria-label="Floating Factory chat"]'),
      gear: bounds('#project-settings'),
      developer: bounds('#factory-developer'),
      appearance: bounds('.factory-theme'),
      github: bounds('#github-calls-button'),
      postgres: bounds('#postgres-calls-button'),
      codex: bounds('#diagnostics-trigger'),
    };
  });
  const { header: bounds, rightPadding, tabs, revision, gear, developer, appearance, github, postgres, codex } = layout;
  const centerY = ({ top, bottom }) => (top + bottom) / 2;
  const [night, admin] = tabs.slice(-2);
  assert.deepEqual([night.name, admin.name], ['Night Run', 'Admin']);
  assert.ok(adjacent(night, admin), 'Admin follows Night Run.');
  assert.ok(
    Math.abs(tabs[0].left + admin.right - bounds.left - bounds.right) <= 2,
    'The tabs are centered across the full header.'
  );
  assert.ok(
    tabs.every((tab) => Math.abs(centerY(tab) - centerY(gear)) <= 2),
    'The project workspace tab list occupies the top row.'
  );
  assert.ok(Math.abs(centerY(revision) - centerY(gear)) <= 1, 'The Git hash and gear share a row.');
  assert.ok(adjacent(revision, layout.chat), 'Chat follows the Git hash.');
  assert.ok(adjacent(layout.chat, appearance), 'The theme choices follow Chat.');
  assert.ok(adjacent(gear, developer), 'The developer account follows the gear.');
  assert.ok(adjacent(appearance, gear), 'The gear follows the theme choices.');
  assert.ok(
    Math.abs(developer.right + rightPadding - bounds.right) <= 1,
    'The developer account is at the right edge.'
  );
  assert.ok(
    github.top >= Math.max(gear.bottom, ...tabs.map((tab) => tab.bottom)),
    'The monitors are below the top row.'
  );
  assert.ok(Math.abs(centerY(github) - centerY(codex)) <= 1, 'The monitors share the second row.');
  assert.ok(Math.abs(centerY(github) - centerY(postgres)) <= 1, 'PostgreSQL shares the second row.');
  assert.ok(Math.abs(centerY(layout.publish) - centerY(github)) <= 1, 'Publish shares the second row.');
  assert.ok(Math.abs(layout.publish.right + rightPadding - bounds.right) <= 1, 'Publish is at the right edge.');
  assert.ok(adjacent(github, postgres), 'PostgreSQL follows GitHub.');
  assert.ok(adjacent(postgres, codex), 'Codex follows PostgreSQL.');
  return { viewport: page.viewportSize(), ...layout };
}

async function checkTab(page, tablist, { name, route, target }) {
  const selector = '#project-tab-' + (route ?? 'home');
  const tab = await readyControl(tablist, { selector, action: 'Switch project tab', view: 'Factory header' });
  await tab.click();
  await page
    .locator('[aria-labelledby="' + selector.slice(1) + '"]')
    .locator(target)
    .waitFor();
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  assert.equal(await tablist.locator('[data-project-tab][aria-selected="true"]').count(), 1);
  const url = new URL(page.url());
  assert.equal(url.searchParams.get('projectTab'), route);
  return { tab: name, active: (await tab.innerText()).trim(), url: url.pathname + url.search };
}

async function checkProjectControls(page, header, poll) {
  const controls = [];
  for (const [trigger, panel] of [
    ['#diagnostics-trigger', '#diagnostics-panel'],
    ['#github-calls-button', '#github-calls'],
    ['#postgres-calls-button', '#postgres-calls'],
  ]) {
    const button = header.locator(trigger);
    await button.click();
    await page.locator(`${panel}:popover-open`).waitFor();
    await button.click();
    await page.locator(panel).waitFor({ state: 'hidden' });
    controls.push({ trigger, result: `Opened and closed ${panel}` });
  }
  for (const [trigger, dialog, close] of [
    ['#project-settings', '#project-settings-view', '[data-settings-close]'],
    ['#project-actions', '#server-actions-dialog', '[data-actions-close]'],
  ]) {
    await header.locator(trigger).click();
    const popup = page.locator(dialog);
    await popup.waitFor();
    await (await readyControl(popup, { selector: close, action: 'Close', view: dialog })).click();
    await popup.waitFor({ state: 'hidden' });
    controls.push({ trigger, result: `Opened and closed ${dialog}` });
  }
  assert.equal(await header.getByRole('searchbox').count(), 0);
  const search = page.locator('.sidebar').getByRole('searchbox', { name: 'Search notes, issues and chats' });
  assert.ok((await search.boundingBox()).y < (await page.locator('#local-notes').boundingBox()).y);
  const folders = page.locator('#open-issues .issue-folder');
  const count = await poll(() => folders.count(), Boolean, 'Issue folders did not load.');
  await search.fill('no-matching-project-header-issue');
  await page.getByText('No matching notes, issues or chats.').waitFor();
  await search.clear();
  await poll(
    () => folders.count(),
    (value) => value === count,
    'Clearing search did not restore the folder list.'
  );
  controls.push({ trigger: 'Sidebar search', result: 'Showed no matches and restored the issue list' });
  return controls;
}

async function checkServerControls(page, header, project) {
  const response = await page.request.get('/api/server-status');
  assert.equal(response.status(), 200);
  const manualIssue = '20261209-queue-manual-start';
  await writeBrowserIssue(project, {
    id: manualIssue,
    title: 'Manual Start while Factory is running',
    body: '## Original request\n\nAn approved issue for manual Start.',
  });
  const idle = {
    ...(await response.json()),
    phase: 'idle',
    mode: 'running',
    restartPhase: null,
    actions: 0,
    supported: true,
    pauseSupported: true,
  };
  let state = idle;
  const playbackMode = (mode) => ({
    ...state,
    mode,
    phase: state.restartPhase ?? (mode === 'paused' ? 'paused' : 'idle'),
  });
  const endpoints = new Map([
    ['server-status', () => state],
    ['server-pause', () => playbackMode('paused')],
    ['server-play', () => playbackMode('running')],
    ['server-cancel-restart', () => ({ ...playbackMode(state.mode), restartPhase: null, phase: 'idle', actions: 0 })],
    ['server-restart', () => ({ ...state, phase: 'draining', restartPhase: 'draining', actions: 1 })],
  ]);
  const removeRoutes = [];
  for (const [endpoint, next] of endpoints) {
    removeRoutes.push(
      await fixtureRoute(page, '**/api/' + endpoint, (route) => {
        state = next();
        return route.fulfill({ json: state });
      })
    );
  }
  try {
    await page.goto('/?issue=' + manualIssue);
    const pause = header.getByRole('button', { name: 'Pause Factory', exact: true });
    const play = header.getByRole('button', { name: 'Play Factory', exact: true });
    await page.locator('#issue-playback[data-playback-mode="start"]:enabled').waitFor({ timeout: 5000 });
    await pause.filter({ hasText: 'Running' }).click();
    await header.getByText('No actions running. New work is paused.', { exact: true }).waitFor();
    await page.reload();
    await play.filter({ hasText: 'Paused' }).click();
    await header.getByText('No actions running. New work is paused.', { exact: true }).waitFor({ state: 'hidden' });
    await header.getByRole('button', { name: 'Restart server', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Restart server' })
      .getByRole('button', { name: 'Restart', exact: true })
      .click();
    const draining = header.getByText('Restart is waiting for current actions to finish.', { exact: true });
    const startIssue = page.locator('#issue-playback[data-playback-mode="start"]');
    await draining.waitFor();
    await startIssue.waitFor();
    assert.equal(await startIssue.isDisabled(), true);
    await pause.filter({ hasText: 'Running' }).click();
    await play.filter({ hasText: 'Paused' }).click();
    await draining.waitFor();
    await pause.filter({ hasText: 'Running' }).waitFor();
    assert.equal(await startIssue.isDisabled(), true);
    await header.getByRole('button', { name: 'Cancel restart', exact: true }).click();
    await pause.filter({ hasText: 'Running' }).waitFor();
  } finally {
    await Promise.all(removeRoutes.map((remove) => remove()));
    await page.goto('/');
    await removeBrowserIssue(project, manualIssue);
  }
  return [
    { trigger: 'Start issue', result: 'Manual Start was available while Factory was running' },
    {
      trigger: 'Play/Pause Factory',
      result: 'Paused queue dispatch, restored Pause on reload, and played',
    },
    { trigger: 'Restart server', result: 'Restart held issue starts while Play and Pause remained independent' },
  ];
}

async function checkProjectTab(page, tablist, tab, firstVisit) {
  if (tab.route !== 'issues') return checkTab(page, tablist, tab);
  const queue =
    firstVisit && page.waitForResponse((response) => new URL(response.url()).pathname === '/api/project-issues');
  const destination = await checkTab(page, tablist, tab);
  if (queue) {
    const response = await queue;
    assert.equal(response.status(), 200, await response.text());
  }
  await page.frameLocator('#project-issues iframe').locator('[data-project-issue-mode="open"]').waitFor();
  return destination;
}

async function captureTab(screenshot, name, suffix) {
  if (!name) return null;
  const image = name + suffix;
  await screenshot(image);
  return image + '.png';
}

async function checkTabsAtViewport({ page, header, tablist, screenshot }, viewport, suffix = '') {
  await page.setViewportSize(viewport);
  const observations = [];
  for (const tab of projectTabs) {
    const destination = await checkProjectTab(page, tablist, tab, !suffix);
    observations.push({
      ...destination,
      ...(await checkHeaderBounds(page, header)),
      screenshot: await captureTab(screenshot, tab.screenshot, suffix),
    });
  }
  await checkHomePages(page, header, screenshot, suffix);
  return observations;
}

async function checkHomePages(page, header, screenshot, suffix) {
  await header.locator('#project-tab-home').click();
  const home = page.locator('#project-home-content');
  await home.waitFor();
  assert.deepEqual(await home.locator('.home-operations h2').allTextContents(), [
    'Investigate',
    'Review',
    'Reports',
    'Tests',
    'Automate me',
    'Metrics',
  ]);
  assert.doesNotMatch(await header.textContent(), /Investigate|Automate me/);
  const card = home
    .locator('.home-operation')
    .filter({ has: page.getByRole('heading', { name: 'Reports', exact: true }) });
  await card.locator('.home-operation-icon').waitFor();
  assert.match(await card.locator('p').innerText(), /investigations/);
  await card.locator('.primary-button').scrollIntoViewIfNeeded();
  const bounds = await card.boundingBox();
  const workspace = await page.locator('#project-home').boundingBox();
  assert.ok(bounds.x >= workspace.x && bounds.x + bounds.width <= workspace.x + workspace.width);
  await screenshot('home-pages' + suffix);
  await checkReportsPage(page, header, home, suffix);
  for (const route of ['tests', 'automate', 'metrics']) await checkToolPage(page, header, home, route, suffix);
}

async function followPageLinks(page, suffix, issueId, steps) {
  if (suffix) {
    for (const step of steps) await step.act();
    return;
  }
  await captureTutorial(
    'Factory',
    steps.map((step) => ({ screen: page.locator('body'), ...step })),
    issueId
  );
}

async function checkReportsPage(page, header, home, suffix) {
  const open = home.getByRole('link', { name: 'View reports' });
  const back = page.getByRole('link', { name: 'Back to Home' });
  await followPageLinks(page, suffix, '20261223T153809246-48890d2cdfb45bd3', [
    {
      control: open,
      instruction: 'Choose View reports on Project Home.',
      expected: 'The Reports tab opens.',
      async act() {
        await open.click();
        await page.locator('.reports-heading h1').waitFor();
        assert.equal(new URL(page.url()).searchParams.get('projectTab'), 'reports');
        await header.locator('#project-tab-reports[aria-selected="true"]').waitFor();
      },
    },
    {
      control: back,
      instruction: 'Choose Back to Home.',
      expected: 'The project cards return.',
      async act() {
        await back.click();
        await home.waitFor();
      },
    },
  ]);
}

async function checkToolPage(page, header, home, route, suffix) {
  const open = home.locator('[data-open-page="' + route + '"]');
  const panel = page.locator('#project-' + route);
  const close = panel.getByRole('button', { name: 'Close', exact: true });
  await open.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  const scroll = () => page.locator('#project-home').evaluate((node) => node.scrollTop);
  const top = await scroll();
  if (suffix) assert.ok(top > 0);
  const name = await panel.getAttribute('aria-label');
  await followPageLinks(page, suffix, '20261223T163110709-80a260bc3f3760cb', [
    {
      control: open,
      instruction: 'Choose Open ' + name + ' on Project Home.',
      expected: name + ' opens in the same window under the Factory header.',
      async act() {
        await open.click();
        await panel.locator('h2').first().waitFor();
        assert.equal(new URL(page.url()).searchParams.get('projectTab'), route);
        await header.waitFor();
        await home.waitFor({ state: 'hidden' });
      },
    },
    {
      control: close,
      instruction: 'Choose Close to leave ' + name + '.',
      expected: 'Home returns to the same scroll position.',
      async act() {
        await close.click();
        await home.waitFor();
        assert.equal(await scroll(), top);
        await header.locator('#project-tab-home[aria-selected="true"]').waitFor();
      },
    },
  ]);
}

async function checkDirectPages(page) {
  for (const route of ['tests', 'metrics', 'automate']) {
    const fresh = await page.context().newPage();
    try {
      await fresh.goto('/?projectTab=' + route);
      const panel = fresh.locator('#project-' + route);
      await panel.waitFor();
      if (route === 'automate') {
        await fresh.reload();
        await panel.getByRole('heading', { name: 'Automate me sessions' }).waitFor();
        await panel.locator('[data-project-home="automate"]').click();
        await fresh.locator('[data-home-close="automate"]').click();
      }
      await panel.getByRole('button', { name: 'Close', exact: true }).click();
      await fresh.locator('#project-home-content').waitFor();
      assert.equal(new URL(fresh.url()).searchParams.has('projectTab'), false);
    } finally {
      await fresh.close();
    }
  }
}

export const unavailableNavigationIssue = '20261125-navigation-second';

function importInvestigation(project, id, title) {
  return importBrowserIssue(
    project,
    id,
    `---\nid: ${id}\ntitle: ${title}\nstate: backlog\nrequest_type: investigation\n---\n\n## Original request\n\n${title}.\n`
  );
}

async function navigationFixtures(project, service) {
  const first = '20261125-navigation-first';
  const second = unavailableNavigationIssue;
  const investigation = '20261125-navigation-investigation';
  await writeBrowserIssue(project, { id: first, title: 'Fix login', body: '## Original request\n\nFix login.' });
  await writeBrowserIssue(project, { id: second, title: 'Fix search', body: '## Original request\n\nFix search.' });
  await importInvestigation(project, investigation, 'Trace navigation');
  const issue = service.flows.selected(first);
  const flow = service.flows.read(issue);
  const request = flow.blocks.find(({ kind }) => kind === 'request');
  const work = flow.blocks.find(({ kind }) => kind === 'work');
  assert.ok(request && work, 'The fixture must have Request and Work blocks.');
  return { first, second, investigation, request, work };
}

async function investigateLayout(page, header, workspace) {
  const { viewport, header: headerBounds } = await checkHeaderBounds(page, header);
  const bounds = await workspace.boundingBox();
  const main = await workspace.locator('main').boundingBox();
  const inspector = await workspace.getByRole('complementary', { name: 'Block inspector' }).boundingBox();
  assert.ok(bounds, 'The investigation workspace is visible.');
  assert.ok(main, 'The graph column is visible.');
  assert.ok(inspector, 'The block inspector is visible.');
  assert.ok(Math.abs(bounds.x) <= 1, 'The workspace begins at the left edge of the viewport.');
  assert.ok(Math.abs(bounds.width - viewport.width) <= 1, 'The workspace spans the viewport.');
  assert.ok(Math.abs(bounds.y - headerBounds.y - headerBounds.height) <= 1, 'The workspace starts below the header.');
  assert.ok(Math.abs(bounds.y + bounds.height - viewport.height) <= 1, 'The workspace extends to the viewport bottom.');
  assert.ok(Math.abs(main.x - bounds.x) <= 1, 'The investigation begins at the left edge of the workspace.');
  assert.ok(Math.abs(main.x + main.width - inspector.x) <= 1, 'The inspector sits beside the graph column.');
  assert.ok(
    Math.abs(inspector.x + inspector.width - bounds.x - bounds.width) <= 1,
    'The inspector extends to the right edge of the workspace.'
  );
  return { viewport, header: headerBounds, workspace: bounds, main, inspector };
}

async function inspectInvestigationBlock(page, workspace) {
  await workspace.locator('#graph [data-block="generate-report"]').click();
  await workspace.locator('#graph [data-block="generate-report"][aria-pressed="true"]').waitFor();
  const url = page.url();
  assert.equal(new URL(url).searchParams.get('block'), 'generate-report');
  assert.equal(new URL(url).searchParams.get('projectTab'), 'investigate');
  return url;
}

async function createInvestigation(page, workspace) {
  await workspace.getByRole('button', { name: 'Start an investigation' }).click();
  const dialog = page.getByRole('dialog').filter({ hasText: 'Investigate project' });
  await dialog.getByLabel('Focus').selectOption('Architecture');
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().postDataJSON()?.action === 'investigation-create' &&
        response.url().endsWith('/api/project-home-action')
    ),
    dialog.getByRole('button', { name: 'Create investigation' }).click(),
  ]);
  assert.ok(response.ok(), await response.text());
  return (await response.json()).issueId;
}

async function checkReportsTabOrder(header, tablist, discuss, reports) {
  const tabOrder = await tablist
    .getByRole('tab')
    .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('aria-label') || tab.textContent.trim()));
  const discussPosition = tabOrder.indexOf('Discuss');
  assert.notEqual(discussPosition, -1);
  assert.equal(tabOrder[discussPosition + 1], 'Reports');
  assert.equal(await header.getByRole('tab', { name: 'Investigate', exact: true }).count(), 0);
  const discussBounds = await discuss.boundingBox();
  const reportsBounds = await reports.boundingBox();
  assert.ok(discussBounds);
  assert.ok(reportsBounds);
  assert.equal(reportsBounds.y, discussBounds.y);
  assert.ok(reportsBounds.x >= discussBounds.x + discussBounds.width);
  return { tabOrder, discussBounds, reportsBounds };
}

export async function projectInvestigateBrowserChecks({ page, project, output, candidate, screenshot }) {
  const first = { id: '20261129-investigate-layout', title: 'Trace workspace layout' };
  await importInvestigation(project, first.id, first.title);
  const issueIds = [first.id];
  const viewport = page.viewportSize();
  assert.ok(viewport);
  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto('/');
    const header = page.locator('.factory-header');
    const tablist = header.getByRole('tablist');
    const discuss = tablist.getByRole('tab', { name: 'Discuss', exact: true });
    const home = tablist.getByRole('tab', { name: 'Home', exact: true });
    const investigate = page.getByRole('link', { name: 'Manage investigations' });
    const tabs = await checkReportsTabOrder(header, tablist, discuss, tablist.getByRole('tab', { name: 'Reports' }));
    const workspace = page.getByRole('tabpanel', { name: 'Investigate', exact: true });
    const picker = workspace.getByRole('combobox', { name: 'Investigation', exact: true });
    await investigate.click();
    await picker.selectOption(first.id);
    await workspace.getByRole('heading', { name: first.title, exact: true }).waitFor();
    const secondId = await createInvestigation(page, workspace);
    issueIds.push(secondId);
    const heading = workspace.getByRole('heading', { name: 'Architecture investigation', exact: true });
    await heading.waitFor();
    await picker.selectOption(first.id);
    await picker.selectOption(secondId);
    await heading.waitFor();
    await workspace.locator('#graph [data-block="generate-report"]').waitFor();
    await workspace.getByRole('complementary', { name: 'Factory sidebar' }).waitFor({ state: 'hidden' });
    const layout = await investigateLayout(page, header, workspace);
    assert.equal(await home.getAttribute('aria-selected'), 'true');
    const selectionState = async () => {
      const url = new URL(page.url());
      url.searchParams.sort();
      return { url: url.href, selection: await picker.inputValue(), title: await heading.innerText() };
    };
    const before = await selectionState();
    assert.equal(before.selection, secondId);
    assert.equal(
      new URL(before.url).searchParams.get('issue'),
      String(savedIssueNumbers(project, [secondId])[secondId])
    );
    assert.equal(new URL(before.url).searchParams.get('projectTab'), 'investigate');
    await screenshot('project-investigate');

    await discuss.click();
    await page.locator('#discuss-new').waitFor();
    await workspace.waitFor({ state: 'hidden' });
    assert.equal(await discuss.getAttribute('aria-selected'), 'true');
    const discussUrl = page.url();
    await home.click();
    await investigate.click();
    await heading.waitFor();
    assert.equal(await home.getAttribute('aria-selected'), 'true');
    const after = await selectionState();
    assert.deepEqual(after, before, 'Returning from Discuss restores the selected investigation.');
    await screenshot('project-investigate-restored');
    const inspectionUrl = await inspectInvestigationBlock(page, workspace);
    writeFileSync(
      join(output, 'project-investigate.json'),
      JSON.stringify({ candidate, tabs, layout, before, discussUrl, after, inspectionUrl }, null, 2) + '\n'
    );
  } finally {
    await page.goto('about:blank');
    await page.setViewportSize(viewport);
    for (const id of issueIds) await removeBrowserIssue(project, id);
  }
}

function expectedTitle(service, destination, title) {
  if (destination.projectTab === 'discuss') return 'project';
  if (!destination.issue) return title + ' · Factory';
  const { issueNumber } = service.flows.selected(destination.issue);
  return issueNumber == null ? title : `#${issueNumber} - ${title}`;
}

function observeNavigation(page, poll, numbers) {
  const observations = [];
  const expect = async (destination, title, locator) => {
    const target = destination.issue ? { ...destination, issue: String(numbers[destination.issue]) } : destination;
    await poll(
      () => page.url(),
      (href) => {
        const { searchParams } = new URL(href);
        return ['projectTab', 'folder', 'issue', 'block'].every(
          (key) => searchParams.get(key) === (target[key] || null)
        );
      },
      `Unexpected browser history URL for ${JSON.stringify(target)}.`
    );
    await poll(() => locator.isVisible(), Boolean, `Browser history destination did not show ${locator}.`);
    await poll(
      () => page.title(),
      (value) => value === title,
      'Unexpected browser history title'
    );
    observations.push({ url: page.url(), title: await page.title() });
  };
  return { expect, observations };
}

async function checkFreshBlock(page, copiedURL, block) {
  const fresh = await page.context().newPage();
  try {
    const card = fresh.locator(`#graph [data-block="${block}"][aria-pressed="true"]`);
    await fresh.goto(copiedURL);
    await card.waitFor();
    const length = await fresh.evaluate(() => history.length);
    await fresh.reload();
    await card.waitFor();
    assert.equal(await fresh.evaluate(() => history.length), length, 'Reload must not add history.');
    return { url: fresh.url(), selected: block, reloadLength: length };
  } finally {
    await fresh.close();
  }
}

async function checkHistoryDraft(page, destinations, wording) {
  const draft = 'Unsaved login request entered before navigating';
  await page.locator('#tab-details').click();
  await wording.fill(draft);
  await destinations.work.open();
  await destinations.request.open();
  await wording.waitFor();
  const inApp = await wording.inputValue();
  await page.goBack();
  await destinations.work.check();
  await page.goBack();
  await destinations.request.check();
  await page.locator('#tab-details').click();
  const browser = await wording.inputValue();
  assert.deepEqual({ inApp, browser }, { inApp: draft, browser: draft });
  return { inApp, browser };
}

async function checkSidebarSearch({ page, project, service, screenshot }, first) {
  const { issueNumber } = service.flows.selected(first);
  assert.ok(issueNumber);
  const store = new LocalNotes(project);
  const id = randomUUID();
  const text = `Reminder. Check login for ${issueNumber}`;
  store.action({ action: 'create', id, text });
  try {
    await page.goto('/');
    await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
    const screen = page.locator('.sidebar');
    const search = screen.getByRole('searchbox', { name: 'Search notes, issues and chats' });
    const results = screen.getByRole('navigation', { name: 'Search results' });
    const note = results.getByRole('button', { name: 'Note · ' + text });
    const title = `#${issueNumber} - Fix login`;
    const observations = {};
    await captureTutorial(
      'Factory',
      [
        {
          screen,
          control: search,
          instruction: 'Type LOGIN in Search at the top of the left column.',
          expected: 'The reminder note and the Fix login issue appear together.',
          async act() {
            await search.click();
            await search.fill('LOGIN');
            await note.waitFor();
            await results.getByRole('link', { name: title, exact: true }).waitFor();
            observations.shared = await results.innerText();
            await screenshot('sidebar-search-shared');
          },
        },
        {
          screen,
          control: search,
          instruction: `Replace LOGIN with the issue number ${issueNumber}.`,
          expected: 'The matching issue comes first, above the note containing that number.',
          async act() {
            await search.click();
            await search.fill(String(issueNumber));
            await note.waitFor();
            observations.numeric = await results.innerText();
            assert.equal(observations.numeric.split('\n')[0], title);
            await screenshot('sidebar-search-number');
          },
        },
      ],
      '20261208T101957000-e260e34a09e547b2'
    );
    await note.click();
    await page.locator('#local-note-text').waitFor();
    assert.equal(await page.locator('#local-note-text').inputValue(), text);
    await page.locator('#local-note-edit-cancel').click();
    return observations;
  } finally {
    store.action({ action: 'delete', id, basis: store.view().basis });
  }
}

async function checkNativeHistory({ page, poll, tablist, project, service, screenshot }) {
  const fixtures = await navigationFixtures(project, service);
  const { first, second, investigation, request, work } = fixtures;
  const search = await checkSidebarSearch({ page, project, service, screenshot }, first);
  await page.evaluate(() => {
    // Exercise history eviction even when this scenario runs on its own.
    for (let index = 0; index < 50; index++) history.pushState(null, '', location.href);
  });
  const numbers = savedIssueNumbers(project, [first, second, investigation]);
  const { expect, observations } = observeNavigation(page, poll, numbers);
  const openIssue = (id) => page.locator(`#open-issues [data-issue="${id}"]`).click();
  const blockCard = (id) => page.locator(`#graph [data-block="${id}"]`);
  const visit = (open, target, title, locator) => ({
    open,
    check: () => expect(target, expectedTitle(service, target, title), locator),
  });
  const byTab = (name, projectTab, title) => {
    const selector = '#project-tab-' + (projectTab ?? 'home');
    const selected = tablist.locator(selector + '[aria-selected="true"]');
    const open = async () => {
      await (await readyControl(tablist, { selector, action: 'Switch project tab', view: 'Factory header' })).click();
      if (projectTab === 'issues')
        await page.frameLocator('#project-issues iframe').locator('[data-project-issue-mode="open"]').waitFor();
    };
    return visit(open, { projectTab }, title || name, selected);
  };
  const folderButton = page.locator('#open-issues [data-folder]').first();
  await folderButton.waitFor();
  const folder = await folderButton.getAttribute('data-folder');
  const issueHeading = (title) => page.locator('#issue-title').filter({ hasText: title });
  const entries = {
    home: byTab('Home', undefined, 'Project Home'),
    reports: visit(
      () => page.getByRole('link', { name: 'View reports' }).click(),
      { projectTab: 'reports' },
      'Reports',
      page.locator('.reports-heading h1')
    ),
    issues: byTab('Issues', 'issues'),
    discuss: byTab('Discuss', 'discuss'),
    folder: visit(() => folderButton.click(), { folder }, folder, page.locator('#folder-workspace-title')),
    first: visit(() => openIssue(first), { issue: first }, 'Fix login', issueHeading('Fix login')),
    request: visit(
      () => blockCard(request.id).click(),
      { issue: first, block: request.id },
      'Fix login',
      page.locator(`#graph [data-block="${request.id}"][aria-pressed="true"]`)
    ),
    work: visit(
      () => blockCard(work.id).click(),
      { issue: first, block: work.id },
      'Fix login',
      page.locator(`#graph [data-block="${work.id}"][aria-pressed="true"]`)
    ),
    second: visit(() => openIssue(second), { issue: second }, 'Fix search', issueHeading('Fix search')),
    investigation: visit(
      () => openIssue(investigation),
      { issue: investigation },
      'Trace navigation',
      issueHeading('Trace navigation')
    ),
  };
  const history = await page.context().newCDPSession(page);
  try {
    await entries.home.check();
    const initial = await history.send('Page.getNavigationHistory');
    for (const entry of Object.values(entries).slice(1)) {
      await entry.open();
      await entry.check();
    }
    const final = await history.send('Page.getNavigationHistory');
    const homeEntryId = initial.entries[initial.currentIndex].id;
    const start = final.entries.findIndex(({ id }) => id === homeEntryId);
    assert.ok(start >= 0, 'The Project Home history entry was lost.');
    const recorded = final.entries.slice(start, final.currentIndex + 1);
    assert.deepEqual(
      recorded.map(({ title }) => title),
      observations.map(({ title }) => title)
    );
    const order = Object.values(entries);
    for (const entry of order.slice(0, -1).reverse()) {
      await page.goBack();
      await entry.check();
    }
    for (const entry of order.slice(1)) {
      await page.goForward();
      await entry.check();
    }
    const workEntry = recorded.find(({ url }) => new URL(url).searchParams.get('block') === work.id);
    await history.send('Page.navigateToHistoryEntry', { entryId: workEntry.id });
    await entries.work.check();
    const copied = await checkFreshBlock(page, page.url(), work.id);
    const beforeRefresh = await history.send('Page.getNavigationHistory');
    await page.locator('#tab-artifacts').click();
    await page.locator('#issue-search').fill('filter-navigation-proof');
    await page.getByText('No matching notes, issues or chats.').waitFor();
    await page.locator('#issue-search').clear();
    const inboxFilters = page.getByRole('button', { name: 'Inbox filters', exact: true });
    await inboxFilters.click();
    const badges = page.locator('#issue-badge-controls [data-issue-badge-filter]');
    await badges.selectOption({ index: 1 });
    await badges.selectOption('');
    await inboxFilters.click();
    assert.ok((await observeFlowRefresh(page, service)).ok());
    const afterRefresh = await history.send('Page.getNavigationHistory');
    assert.deepEqual(afterRefresh, beforeRefresh, 'Inspector tabs, filters and refresh must retain native history.');
    await page.goBack();
    await entries.request.check();
    const drafts = await checkHistoryDraft(page, entries, page.locator('[data-field="wording"]'));
    await screenshot('project-native-history');

    await entries.work.open();
    await entries.work.check();
    await entries.second.open();
    await entries.second.check();
    await entries.home.open();
    await entries.home.check();
    const flow = service.flows.read(service.flows.selected(first));
    await service.flows.action({ action: 'remove', issueId: first, revision: flow.revision, blockId: work.id });
    await removeBrowserIssue(project, second);
    const unavailable = () =>
      expect(
        { issue: second },
        'Issue unavailable · Factory',
        page.getByText('Issue #' + numbers[second] + ' not found', { exact: false })
      );
    await page.goBack();
    await unavailable();
    await page.goBack();
    await entries.first.check();
    await page.goForward();
    await unavailable();
    await page.goForward();
    await entries.home.check();
    return { search, recorded, observations, copied, drafts, historyIndexAfterRefresh: afterRefresh.currentIndex };
  } finally {
    await history.detach();
    await removeBrowserIssue(project, first);
    await removeBrowserIssue(project, investigation);
  }
}

export async function projectNavigationBrowserChecks({
  page,
  poll,
  screenshot,
  output,
  candidate,
  project,
  service,
  root,
}) {
  installBrowserHumanInput(project, root);
  const desktop = { width: 1440, height: 960 };
  const narrow = { width: 390, height: 844 };
  const header = page.locator('.factory-header');
  const tablist = header;
  const navigation = { page, header, tablist, screenshot };
  await page.setViewportSize(desktop);
  await page.goto('/');
  await page.getByRole('switch', { name: 'Dev mode' }).check();
  await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
  assert.deepEqual(
    await tablist.locator('[data-project-tab]').evaluateAll((tabs) => tabs.map((tab) => tab.dataset.projectTab)),
    projectTabs.map(({ route }) => route ?? 'home')
  );
  for (const { visibleLabel, name, iconTitle } of projectTabs) {
    const tab = tablist.getByRole('tab', { name, exact: true });
    await assertControlText(tab, visibleLabel ?? name);
    if (iconTitle) {
      assert.equal(await tab.getAttribute('title'), iconTitle);
      const icon = tab.locator('img');
      await icon.waitFor({ state: 'visible' });
      assert.ok(await icon.evaluate((element) => element.naturalWidth > 0), `${iconTitle} icon did not load.`);
    }
  }
  try {
    const positions = await checkHeaderPositions(page, header);
    const themes = header.getByRole('radiogroup', { name: 'Factory appearance' });
    assert.deepEqual(await themes.getByRole('radio').evaluateAll((nodes) => nodes.map((node) => node.value)), [
      'dark',
      'light',
      'system',
    ]);
    await header.screenshot({ path: join(output, 'project-header.png') });
    const observations = [
      ...(await checkTabsAtViewport(navigation, desktop)),
      ...(await checkTabsAtViewport(navigation, narrow, '-narrow')),
    ];
    await page.setViewportSize(desktop);
    await checkDirectPages(page);
    const controls = await checkProjectControls(page, header, poll);
    controls.push({ trigger: 'Project home', result: 'Returned to Home and cleared the selected-tab URL' });
    controls.push(...(await checkServerControls(page, header, project)));
    writeFileSync(
      join(output, 'project-header-proof.json'),
      JSON.stringify({ candidate, positions, observations, controls }, null, 2)
    );
    const native = await checkNativeHistory({ page, poll, tablist, project, service, screenshot });
    writeFileSync(join(output, 'project-native-history.json'), JSON.stringify({ candidate, ...native }, null, 2));
  } finally {
    await page.setViewportSize(desktop);
  }
}
