import { captureTutorial } from './capture-tutorial.mjs';
import { githubRunClaimFixture } from './github-run-claim-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { readProjectSettings } from './factory-ui/project-settings.mjs';
import { importBrowserIssue, installBrowserHumanInput, removeBrowserIssue } from './flow-browser-fixture.mjs';
import { dragSidebarIssue } from './flow-browser-issue-folders.mjs';
import { fixtureRoute } from './flow-browser-routes.mjs';

export const gitHubRefreshFailure = 'GitHub returned an incomplete issue list.';
const folder = 'GitHub issues fixture';
const repository = 'fixture/issues';
const otherFolder = 'Second repository fixture for cross-team release planning and triage';
const otherRepository = 'fixture/second';
const localFolder = 'GitHub transfer destination';
const localId = '20261206-github-issue-transfer-fixture';
const secondLocalId = '20261208-second-github-transfer-fixture';
const githubWorkflowId = '20261206-github-issue-workflow-fixture';
const localWorkflowId = '20261208-factory-sidebar-workflow-fixture';
const parentTitle = 'Native parent';
const localWorkflowTitle = 'Factory sidebar workflow';
const childTitle = 'Native child';
const standaloneTitle = 'Another open issue';
const failedMove = 'The local copy could not be saved.';
const row = (page, number) => page.locator(`#github-issue-list [data-issue="github-issue:${number}"]`);

function sample(number, title, state = 'open', children = []) {
  return { number, title, state, children, body: 'Original description', labels: [], assignees: [] };
}

function moveFixture(input, issues) {
  if (input.sourceFolder) return remoteMoveFixture(input, issues);
  const { issueIds } = input;
  return input.action === 'move'
    ? { results: issueIds.map((id) => ({ id })) }
    : {
        links:
          issueIds.length > 1 ? [{ parent: 'Local issue for GitHub', child: 'Second local issue for GitHub' }] : [],
        deletions: [],
        issueIds,
        basis: 'local-move',
      };
}

function remoteMoveFixture(input, issues) {
  const selected = input.includeRelated ? [...input.numbers, 12] : input.numbers;
  const numbers = [...issues.keys()].filter((number) => selected.includes(number));
  if (input.action === 'preview-move') {
    return {
      numbers,
      links: numbers.includes(12) ? [] : [{ parent: '#11 ' + issues.get(11).title, child: '#12 ' + childTitle }],
      relatedNumbers: [12],
      deletions: numbers.map((number) => ({ number, title: issues.get(number).title, repository })),
      basis: 'move-' + numbers.join('-'),
    };
  }
  assert.equal(input.basis, 'move-' + numbers.join('-'));
  assert.equal(input.confirmed, true);
  return {
    results: numbers.map((number) => {
      const result = { id: String(number), title: issues.get(number).title };
      if (number === 12) return { ...result, error: failedMove };
      issues.delete(number);
      return result;
    }),
  };
}

function issueFixture() {
  const parent = sample(11, parentTitle);
  const child = sample(12, childTitle, 'closed');
  const issues = new Map([
    [11, parent],
    [12, child],
    [99, sample(99, 'Stale issue')],
  ]);
  const comments = [{ id: 21, user: { login: 'octocat' }, body: 'Original comment' }];
  const calls = [];
  let refreshes = 0;
  const other = { repository: otherRepository, issues: [] };
  const snapshots = () => ({ folders: { [folder]: view(), [otherFolder]: other } });
  const view = () => ({ repository, issues: [...issues.values()] });
  const commands = {
    view: (input) => (input.folder === otherFolder ? { repository: otherRepository, issues: [] } : view()),
    'open-workflow': ({ number }) => {
      assert.equal(number, 11);
      return { issueId: githubWorkflowId };
    },
    'view-all': snapshots,
    'refresh-all'() {
      other.issues = [sample(16, 'Refreshed second repository')];
      issues.set(15, sample(15, 'Refreshed from the sidebar'));
      return { ...snapshots(), errors: [] };
    },
    create({ fields }) {
      issues.set(14, { ...sample(14, fields.title), ...fields });
      return view();
    },
    refresh() {
      issues.delete(99);
      issues.set(13, sample(13, standaloneTitle));
      return view();
    },
    details: ({ number }) => ({ issue: issues.get(number), comments }),
    edit({ number, fields }) {
      const issue = issues.get(number);
      Object.assign(issue, {
        ...fields,
        labels: fields.labels?.map((name) => ({ name })) ?? issue.labels,
        assignees: fields.assignees?.map((login) => ({ login })) ?? issue.assignees,
      });
      return view();
    },
    comment({ body }) {
      comments.push({ id: 22, user: { login: 'octocat' }, body });
      return view();
    },
    'edit-comment'({ commentId, body }) {
      comments.find(({ id }) => id === commentId).body = body;
      return view();
    },
    attach({ number, childNumber }) {
      issues.get(number).children.push(childNumber);
      return view();
    },
    detach({ number, childNumber }) {
      const issue = issues.get(number);
      issue.children = issue.children.filter((child) => child !== childNumber);
      return view();
    },
    'preview-move': (input) => moveFixture(input, issues),
    move: (input) => moveFixture(input, issues),
  };

  return {
    calls,
    async route(route) {
      const input = route.request().postDataJSON();
      calls.push(input);
      if (input.action === 'refresh' && !refreshes++) {
        return route.fulfill({ status: 503, json: { error: gitHubRefreshFailure } });
      }
      return route.fulfill({ json: commands[input.action](input) });
    },
  };
}

async function refreshIssues(page) {
  const sidebar = page.locator('#issue-list');
  const link = sidebar.getByRole('link', { name: folder, exact: true });
  assert.equal(await link.locator('em').evaluate((node) => getComputedStyle(node).fontStyle), 'italic');
  const caret = sidebar.getByRole('button', { name: 'Expand ' + folder, exact: true });
  const factoryFolder = sidebar.getByRole('link', { name: new RegExp('^' + localFolder) });
  const factoryName = await factoryFolder.locator('.issue-folder-name').boundingBox();
  assert.equal((await link.getByRole('img', { name: 'GitHub folder' }).boundingBox()).x, factoryName.x);
  await caret.click();
  const sidebarIssue = sidebar.getByRole('link', { name: /#11 Native parent/ });
  await sidebarIssue.waitFor();
  const scroll = sidebar.getByRole('button', { name: 'Scroll within ' + folder });
  const initial = await scroll.getAttribute('aria-pressed');
  await scroll.click();
  assert.notEqual(await scroll.getAttribute('aria-pressed'), initial);
  await scroll.click();
  assert.equal(await scroll.getAttribute('aria-pressed'), initial);
  const githubMark = sidebarIssue.getByRole('img', { name: 'GitHub issue' });
  await githubMark.waitFor();
  const title = sidebarIssue.locator('.issue-title-text');
  assert.equal((await title.textContent()).trim(), '#11 Native parent');
  const { lastWord, follows, sameLine } = await githubMark.evaluate((mark) => {
    const word = mark.previousSibling;
    const range = document.createRange();
    range.selectNode(word);
    const wordBounds = range.getBoundingClientRect();
    const markBounds = mark.getBoundingClientRect();
    return {
      lastWord: word.textContent.trim(),
      follows: wordBounds.right <= markBounds.left,
      sameLine: wordBounds.bottom > markBounds.top && markBounds.bottom > wordBounds.top,
    };
  });
  assert.deepEqual({ lastWord, follows, sameLine }, { lastWord: 'parent', follows: true, sameLine: true });
  await sidebar
    .getByRole('link', { name: /#12 Native child/ })
    .locator(':scope > .status-icon[aria-label="closed"]')
    .waitFor();
  await sidebar
    .getByRole('link', { name: /#99 Stale issue/ })
    .locator(':scope > .status-icon[aria-label="open"]')
    .waitFor();
  await sidebar.getByRole('button', { name: 'Collapse ' + folder, exact: true }).click();
  assert.equal(await sidebarIssue.isVisible(), false);
  await caret.click();
  await sidebarIssue.click();
  await sidebar.locator('.issue-row[aria-current="page"]').filter({ hasText: '#11 Native parent' }).waitFor();
  await page
    .locator('#issue-heading')
    .getByRole('heading', { name: /Native parent/ })
    .waitFor();
  await page.getByRole('tab', { name: 'Flow', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Chat', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Issue settings', exact: true }).click();
  await page.locator('#issue-settings').waitFor();
  await page.getByRole('tab', { name: 'Flow', exact: true }).click();
  await page.getByRole('button', { name: 'Rebuild flow' }).waitFor();
  await page.locator('#issue-playback').getByText('Start').waitFor();
  assert.equal(
    await page.getByRole('link', { name: 'Open on GitHub' }).getAttribute('href'),
    'https://github.com/fixture/issues/issues/11'
  );
  assert.equal(await page.locator('#github-issue-list').isVisible(), false);
  await page.locator('#issue-list').getByRole('link', { name: folder, exact: true }).click();
  const panel = page.getByRole('region', { name: 'GitHub issues', exact: true });
  await row(page, 99).waitFor();
  assert.equal(await page.locator('#issue-folder-content').isVisible(), false);
  assert.match(await row(page, 11).innerText(), /Open/);
  assert.equal(await row(page, 12).count(), 0);
  const all = panel.getByLabel('Select all');
  await all.check();
  assert.equal(await panel.locator('#github-issue-list input:checked').count(), 2);
  assert.equal(await panel.getByRole('button', { name: 'Start all' }).isEnabled(), true);
  assert.equal(await panel.getByRole('button', { name: 'Delete selected' }).isEnabled(), true);
  assert.equal(await panel.getByRole('button', { name: 'Create master issue' }).isEnabled(), true);
  await panel.getByRole('button', { name: 'Plan Night Run' }).waitFor();
  await panel.getByLabel('Show', { exact: true }).selectOption('closed');
  assert.equal(await row(page, 11).count(), 0);
  assert.equal(await all.isChecked(), false);
  assert.equal(await panel.locator('#github-issue-move').isVisible(), false);
  assert.match(await row(page, 12).innerText(), /Closed/);
  await row(page, 12).getByRole('img', { name: 'GitHub issue' }).waitFor();

  const refresh = panel.getByRole('button', { name: 'Refresh GitHub issues' });
  await refresh.click();
  await panel.getByRole('alert').filter({ hasText: gitHubRefreshFailure }).waitFor();
  assert.equal(await row(page, 12).isVisible(), true);
  await refresh.click();
  await page.locator('#github-issue-folder[aria-busy="false"]').waitFor();
  assert.equal(await row(page, 13).count(), 0);
  await panel.getByLabel('Show', { exact: true }).selectOption('open');
  await row(page, 13).waitFor();
  await row(page, 99).waitFor({ state: 'detached' });
  await page.locator('#github-issue-folder[aria-busy="false"]').waitFor();
  assert.equal(await panel.getByRole('alert').isVisible(), false);
  assert.equal(await row(page, 12).count(), 0);
  await row(page, 11).getByRole('checkbox').check();
  await panel.getByRole('button', { name: 'Start selected (1)' }).click();
  await panel.locator('#folder-bulk-preview li').filter({ hasText: parentTitle }).waitFor();
  await panel.locator('[data-folder-command="cancel-bulk"]').click();
  await panel.getByRole('button', { name: 'Delete selected' }).click();
  const deletion = page.locator('#folder-delete-issues');
  await deletion.getByText(/GitHub issues will remain/).waitFor();
  await deletion.locator('#folder-delete-dismiss').click();
}

async function openWorkflow(page) {
  await row(page, 11)
    .getByRole('link', { name: '#11 ' + parentTitle })
    .click();
  const heading = page.locator('#issue-heading');
  await heading.getByRole('heading', { name: parentTitle }).waitFor();
  await heading.getByText('GitHub status · Todo', { exact: true }).waitFor();
  const start = page.getByRole('button', { name: 'Start issue' });
  await start.waitFor();
  assert.equal(await start.isDisabled(), true);
  assert.equal(
    await heading.getByRole('link', { name: 'Open on GitHub' }).getAttribute('href'),
    'https://github.com/fixture/issues/issues/11'
  );
  assert.equal(await page.locator('#github-issue-list').isVisible(), false);
}

function workflowRunFixture() {
  const author = { id: 21, login: 'octocat' };
  const viewer = { id: 22, login: 'factory' };
  const remote = {
    ...sample(11, parentTitle),
    id: 11,
    node_id: 'I_native_parent',
    html_url: `https://github.com/${repository}/issues/11`,
    updated_at: '2026-12-06T14:01:00Z',
    status: { name: 'Todo', category: 'open', id: 'todo' },
  };
  const context = [];
  const makeComment = (id, body, user) => ({
    id,
    body,
    user,
    html_url: `${remote.html_url}#issuecomment-${id}`,
    created_at: '2026-12-06T14:00:00Z',
    updated_at: '2026-12-06T14:01:00Z',
  });
  const comments = [makeComment(40, 'Original comment', author)];
  const client = {
    ...githubRunClaimFixture(),
    async get() {
      return structuredClone(remote);
    },
    async comments() {
      return structuredClone(comments);
    },
    async viewer() {
      return viewer;
    },
    async update(_number, fields) {
      if (fields.status) remote.status = { name: fields.status, category: 'open', id: fields.status };
      return structuredClone(remote);
    },
    async comment(_number, body) {
      const saved = makeComment(comments.length + 100, body, viewer);
      comments.push(saved);
      return saved;
    },
    async updateComment(id, body) {
      const saved = comments.find((comment) => comment.id === id);
      saved.body = body;
      return saved;
    },
  };
  return {
    client,
    context,
    advance(body, edited, added, id) {
      remote.body = body;
      comments[0].body = edited;
      comments.push(makeComment(id, added, author));
    },
  };
}

async function prepareWorkflow(service, issueId) {
  const { flows } = service;
  const flow = flows.read(flows.selected(issueId));
  flow.blocks = flow.blocks.filter(({ kind }) => ['request', 'work'].includes(kind));
  flow.blocks.find(({ kind }) => kind === 'request').data.fields = {
    type: 'feature',
    goal: 'Run the saved issue route',
  };
  await flows.store.save(flow, flow.revision);
}

async function retainConversation(page, service, issueId, message) {
  const response = await page.request.post('/api/issue-discuss-action', {
    headers: { Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' },
    data: { action: 'create', issueId },
  });
  assert.ok(response.ok(), await response.text());
  const { selected } = await response.json();
  service.projectDiscuss.change(selected.id, (session) => {
    session.messages.push({
      ...service.projectDiscuss.envelope(session, { text: message }),
      status: 'sent',
    });
  });
  return selected.id;
}

function sidebarWorkflowRow(page, container, title) {
  return page
    .locator(`#open-issues > .issue-folder:has([data-folder="${container}"]) [data-sidebar-issue-shortcuts]`)
    .filter({ has: page.getByRole('link', { name: title }) });
}

async function hoverShortcuts({ page, poll, screenshot }, issueRow, source) {
  const shortcutVisibility = () =>
    issueRow
      .locator('[aria-label="Chat"], [aria-label="Play"]')
      .evaluateAll((controls) => controls.map((control) => control.checkVisibility({ checkOpacity: true })));
  await issueRow.waitFor();
  await page.mouse.move(0, 0);
  const hidden = await shortcutVisibility();
  assert.deepEqual(hidden, [false, false]);
  await issueRow.locator('.issue-row').hover();
  const revealed = await poll(
    shortcutVisibility,
    (visible) => visible.length === 2 && visible.every(Boolean),
    `${source} row hover did not reveal Chat and Play.`
  );
  await screenshot(`sidebar-issue-shortcuts-${source}`);
  return { hidden, revealed };
}

async function useSidebarWorkflow(
  { page, service, poll, screenshot },
  { source, issueId, container, title },
  beforePlay
) {
  const { flows } = service;
  const issueRow = sidebarWorkflowRow(page, container, title);
  const chat = issueRow.getByRole('link', { name: 'Chat', exact: true });
  const play = issueRow.getByRole('button', { name: 'Play', exact: true });
  const attempts = () => flows.read(flows.selected(issueId)).blocks.find(({ kind }) => kind === 'work').attempts;
  const folderLink = page.locator('#issue-list [data-folder]').filter({ hasText: container });
  const message = 'Previously saved conversation for ' + issueId;
  const conversationId = await retainConversation(page, service, issueId, message);
  await folderLink.click();
  const folderContent = page.locator(source === 'github' ? '#github-issue-list' : '#folder-member-list');
  await folderContent.getByRole('link', { name: title }).waitFor();
  await issueRow.locator('.issue-row > .status-icon[aria-label="needs approval"]').waitFor();
  await issueRow.getByText('Needs approval', { exact: true }).waitFor();
  assert.equal(await folderContent.getByRole('link', { name: 'Chat', includeHidden: true }).count(), 0);
  assert.equal(await folderContent.getByRole('button', { name: 'Play', includeHidden: true }).count(), 0);
  const hover = await hoverShortcuts({ page, poll, screenshot }, issueRow, source);
  const folderUrl = page.url();

  await play.scrollIntoViewIfNeeded();
  await issueRow.locator('.issue-row').hover();
  await play.click();
  await page
    .locator('#error-message')
    .filter({ hasText: /Approve this issue/ })
    .waitFor();
  assert.equal(attempts().length, 0);
  assert.equal(page.url(), folderUrl);

  await issueRow.locator('.issue-row').hover();
  await chat.click();
  await page.getByRole('tabpanel', { name: 'Chat', exact: true }).getByText(message, { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('issue'), String(flows.selected(issueId).issueNumber));
  await page.getByRole('tab', { name: 'Flow', exact: true }).click();
  await page.locator('#approve-issue').click();
  await page.locator('#approve-issue').waitFor({ state: 'hidden' });
  await folderLink.click();

  const playWhileBrowsing = async (count) => {
    await play.press('Enter');
    const recorded = await poll(
      attempts,
      (rows) => rows.length === count && rows.at(-1).status === 'blocked',
      `${source} Play did not ${count === 1 ? 'start' : 'resume'} Work.`
    );
    await poll(
      () => flows.autoplay.get(issueId).mode,
      (mode) => mode === 'paused',
      `${source} Work did not pause after the fixture block.`
    );
    assert.equal(page.url(), folderUrl);
    assert.equal(await folderContent.isVisible(), true);
    return recorded;
  };
  beforePlay?.(1);
  await playWhileBrowsing(1);
  const paused = await flows.action({ action: 'pause', issueId });
  assert.equal(paused.autoplay.userPaused, true);
  await issueRow.locator('.issue-row > .status-icon[aria-label="paused"]').waitFor();
  beforePlay?.(2);
  const recorded = await playWhileBrowsing(2);
  assert.equal(Boolean(flows.autoplay.get(issueId).userPaused), false);
  assert.equal(
    await page.locator('#issue-list > :not(#open-issues) :is([aria-label="Chat"], [aria-label="Play"])').count(),
    0
  );
  return {
    issueId,
    conversationId,
    hover,
    folderUrl,
    approvalBlocked: true,
    resumedManualPause: true,
    attempts: recorded,
  };
}

async function exerciseSidebarWorkflows({ page, service, poll, screenshot }, fixture) {
  const { flows } = service;
  const executor = flows.executor;
  flows.executor = {
    ...executor,
    async run(input) {
      if (input.issue.id === localWorkflowId) return { status: 'blocked', summary: 'Waiting for fixture input.' };
      if (input.issue.id !== githubWorkflowId) return executor.run(input);
      fixture.context.push(input.attempt.details.find(({ key }) => key === 'githubContext').value);
      return { status: 'blocked', summary: 'Waiting for the revised requirements.' };
    },
  };
  try {
    const browser = { page, service, poll, screenshot };
    const github = await useSidebarWorkflow(
      browser,
      { source: 'github', issueId: githubWorkflowId, container: folder, title: /#11 Native parent/ },
      (count) => {
        if (count === 1) fixture.advance('Edited before Start', 'Edited opening comment', 'New before Start', 41);
        else fixture.advance('Edited before Resume', 'Edited again', 'New before Resume', 42);
      }
    );
    const factory = await useSidebarWorkflow(browser, {
      source: 'factory',
      issueId: localWorkflowId,
      container: localFolder,
      title: new RegExp(localWorkflowTitle),
    });
    const receipts = github.attempts.map(({ details }) => details.find(({ key }) => key === 'githubContext').value);
    assert.deepEqual(receipts, fixture.context);
    const humanText = receipts.map(({ body, comments }) => [
      body,
      comments.filter(({ author }) => author === 'octocat').map(({ body }) => body),
    ]);
    assert.deepEqual(humanText, [
      ['Edited before Start', ['Edited opening comment', 'New before Start']],
      ['Edited before Resume', ['Edited again', 'New before Start', 'New before Resume']],
    ]);
    return { receipts, sidebarShortcuts: { github, factory } };
  } finally {
    flows.executor = executor;
  }
}

async function recoverWorkflowClaim({ page, service, poll }, { client }) {
  const { flows } = service;
  await poll(
    () => flows.canStopGitHubClaim(flows.selected(githubWorkflowId)),
    Boolean,
    'The blocked route did not finish pausing.'
  );
  const dialog = page.getByRole('dialog', { name: 'GitHub issue ownership' });
  const button = page.getByRole('button', { name: 'Ownership', exact: true });
  await button.click();
  await dialog.getByText(/holds this claim/).waitFor();
  await dialog.getByRole('button', { name: 'Stop paused run' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await poll(
    () => client.readRunClaim('I_native_parent'),
    (claim) => claim === null,
    'Paused run did not stop.'
  );
  const retained = await client.acquireRunClaim('I_native_parent', { runId: 'crashed-run', runner: 'fixture peer' });
  await button.click();
  await dialog.getByText('Run crashed-run on fixture peer holds this claim.').waitFor();
  const clear = dialog.getByRole('button', { name: 'Recover ownership' });
  await dialog.getByText(/older claim has no heartbeat/).waitFor();
  await dialog.getByText(/Claim created/).waitFor();
  assert.equal(await dialog.getByRole('checkbox').count(), 0);
  page.once('dialog', (warning) => warning.dismiss());
  await clear.click();
  assert.equal((await client.readRunClaim('I_native_parent')).oid, retained.oid);
  page.once('dialog', (warning) => warning.accept());
  await clear.click();
  await dialog.getByText('This issue has no run claim.').waitFor();
  await dialog.getByRole('button', { name: 'Done' }).click();
  assert.equal(await client.readRunClaim('I_native_parent'), null);
  return { recoveredRun: retained.runId, runner: retained.runner };
}

async function checkSharedIssueViews(page) {
  const panel = page.getByRole('region', { name: 'GitHub issues', exact: true });
  const detail = page.getByRole('region', { name: 'GitHub issue details' });
  await row(page, 11).getByRole('checkbox').check();
  await row(page, 11).getByRole('button').click();
  await detail.getByRole('heading', { name: '#11 ' + parentTitle }).waitFor();
  await panel.getByRole('button', { name: 'New GitHub issue' }).click();
  const draft = page.locator('#github-issue-draft');
  assert.equal(await draft.getByLabel('Title').inputValue(), 'Keep this draft');
  await draft.getByLabel('Title').fill('Created in Timey');
  const original = page.url();
  await draft.getByRole('button', { name: 'Create issue' }).click();
  const sidebar = page.locator('#issue-list');
  await sidebar.getByRole('link', { name: /Created in Timey/ }).waitFor();
  await detail.getByRole('heading', { name: '#11 ' + parentTitle }).waitFor();
  assert.equal(page.url(), original);
  assert.equal(await row(page, 11).getByRole('checkbox').isChecked(), true);
  await draft.waitFor({ state: 'hidden' });
  await row(page, 11).getByRole('checkbox').uncheck();

  await page.locator('[data-open-project-issues]').click();
  const issues = page.frameLocator('iframe[title="Project issues"]');
  await issues
    .getByRole('link', { name: /Local issue for GitHub/ })
    .getByRole('img', { name: 'Factory issue' })
    .waitFor();
  await issues
    .getByRole('link', { name: /Created in Timey/ })
    .getByRole('img', { name: 'GitHub issue' })
    .waitFor();
  const refresh = sidebar
    .locator(`[data-issue-folder-drop="${folder}"]`)
    .getByRole('button', { name: 'Refresh all GitHub folders' });
  const second = sidebar.locator(`[data-issue-folder-drop="${otherFolder}"]`);
  await second.getByRole('button', { name: 'Refresh all GitHub folders' }).waitFor();
  assert.equal(await sidebar.getByRole('button', { name: 'Refresh all GitHub folders' }).count(), 2);
  assert.equal(await refresh.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)');
  await refresh.click();
  await sidebar.getByRole('link', { name: /Refreshed from the sidebar/ }).waitFor();
  await issues.getByRole('link', { name: /Refreshed from the sidebar/ }).waitFor();
  await second.getByRole('button', { name: 'Expand ' + otherFolder }).click();
  await sidebar.getByRole('link', { name: /Refreshed second repository/ }).waitFor();
  await sidebar.getByRole('link', { name: folder, exact: true }).click();
}

async function editIssue(page, calls) {
  await row(page, 11)
    .getByRole('button', { name: 'Manage #11 ' + parentTitle })
    .click();
  await page.locator('#github-issue-folder[aria-busy="false"]').waitFor();
  const detail = page.getByRole('region', { name: 'GitHub issue details' });
  const newTitle = 'Edited GitHub parent';
  const fields = {
    title: newTitle,
    body: 'Edited description',
    labels: ['bug, urgent', 'priority'],
    assignees: ['octocat'],
  };
  await detail.getByLabel('Title').fill(fields.title);
  await detail.getByLabel('Description').fill(fields.body);
  await detail.getByLabel('Labels (one per line)').fill(fields.labels.join('\n'));
  await detail.getByLabel('Assignees (one username per line)').fill(fields.assignees.join('\n'));
  await detail.getByRole('button', { name: 'Save issue' }).click();
  await detail.getByRole('heading', { name: '#11 ' + newTitle }).waitFor();
  assert.deepEqual(
    calls.find(({ action }) => action === 'edit'),
    { action: 'edit', folder, number: 11, fields }
  );

  await detail.getByLabel('New comment').fill('Comment sent from Factory');
  await detail.getByRole('button', { name: 'Add comment' }).click();
  const comments = detail.locator('[data-github-comment]');
  await comments.filter({ hasText: /^Comment sent from Factory$/ }).waitFor();
  await detail.getByText('Edit comment', { exact: true }).first().click();
  const edit = detail.locator('form[data-comment-id="21"]');
  await edit.getByRole('textbox').fill('Edited first comment');
  await edit.getByRole('button', { name: 'Save comment' }).click();
  await comments.filter({ hasText: /^Edited first comment$/ }).waitFor();
  assert.equal(calls.find(({ action }) => action === 'comment').body, 'Comment sent from Factory');
  assert.equal(calls.find(({ action }) => action === 'edit-comment').commentId, 21);

  const attach = async () => {
    await detail.getByLabel('Sub-issue', { exact: true }).selectOption('12');
    await detail.getByRole('button', { name: 'Attach sub-issue' }).click();
    await detail.getByRole('button', { name: /Detach #12/ }).waitFor();
  };
  await attach();
  await page.locator('#folder-issue-view').selectOption('closed');
  assert.match(await row(page, 12).innerText(), /Sub-issue of #11/);
  await detail.getByRole('button', { name: /Detach #12/ }).click();
  await detail.getByRole('button', { name: /Detach #12/ }).waitFor({ state: 'detached' });
  assert.doesNotMatch(await row(page, 12).innerText(), /Sub-issue of/);
  await attach();

  assert.match(await row(page, 12).innerText(), /Closed · Sub-issue of #11/);
  await page.locator('#folder-issue-view').selectOption('open');
  return newTitle;
}

async function reviewDeliveredIssue(page) {
  const stop = await fixtureRoute(page, /\/api\/flow\?issue=20261206-github-issue-workflow-fixture&/, async (route) => {
    const response = await route.fetch();
    const view = await response.json();
    Object.assign(view.issue, { status: 'resolved', readOnly: true, executionStatus: 'delivered' });
    view.closurePreview.resolved = true;
    await route.fulfill({ response, json: view });
  });
  try {
    await page
      .locator('#issue-list')
      .getByRole('link', { name: /#11 Native parent/ })
      .click();
    const heading = page.locator('#issue-heading');
    await heading.getByRole('heading', { name: parentTitle }).waitFor();
    await heading.getByText('Delivered', { exact: true }).waitFor();
    assert.equal(
      await heading.getByRole('link', { name: 'Open on GitHub' }).getAttribute('href'),
      `https://github.com/${repository}/issues/11`
    );
    await page.locator('#issue-playback').getByText('Close', { exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Close this issue' });
    await dialog.locator('option[value="fixed"]:enabled').waitFor({ state: 'attached' });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('#issue-list').getByRole('link', { name: folder, exact: true }).click();
  } finally {
    await stop();
  }
}

async function reviewRemoteMoves(page, calls, newTitle, screenshot) {
  const target = page.locator(`#issue-list [data-issue-folder-drop="${localFolder}"]`);
  const dialog = page.getByRole('dialog', { name: 'Review issue move' });
  const confirm = dialog.getByRole('button', { name: 'Save locally and delete from GitHub' });
  const removals = dialog.locator('#github-issue-move-deletions li');
  const link = '#11 ' + newTitle + ' → #12 ' + childTitle;
  await row(page, 11).dragTo(target);
  await confirm.waitFor();
  await dialog.getByText(link, { exact: true }).waitFor();
  const canceledReview = await removals.allTextContents();
  assert.deepEqual(canceledReview, [repository + ' #11 ' + newTitle]);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(
    calls.some(({ action }) => action === 'move'),
    false
  );
  await page.locator('#folder-issue-view').selectOption('closed');
  assert.match(await row(page, 12).innerText(), /Sub-issue of #11/);
  await page.locator('#folder-issue-view').selectOption('open');

  await row(page, 11).getByRole('checkbox').check();
  await row(page, 13).getByRole('checkbox').check();
  await row(page, 13).dragTo(target);
  await confirm.waitFor();
  assert.deepEqual(await removals.allTextContents(), [
    repository + ' #11 ' + newTitle,
    repository + ' #13 ' + standaloneTitle,
  ]);
  await dialog.getByLabel('Include related issues').check();
  await dialog.getByText(repository + ' #12 ' + childTitle, { exact: true }).waitFor();
  const finalReview = await removals.allTextContents();
  assert.deepEqual(finalReview, [
    repository + ' #11 ' + newTitle,
    repository + ' #12 ' + childTitle,
    repository + ' #13 ' + standaloneTitle,
  ]);
  assert.equal(await page.getByRole('dialog').count(), 1);
  await screenshot('github-issues-move-review');
  await confirm.click();
  await dialog.getByText(failedMove, { exact: false }).waitFor();
  assert.equal(calls.filter(({ action }) => action === 'move').length, 1);
  await screenshot('github-issues-move-result');
  await dialog.getByRole('button', { name: 'Dismiss' }).click();
  await row(page, 11).waitFor({ state: 'detached' });
  await page.locator('#folder-issue-view').selectOption('closed');
  assert.equal(await row(page, 12).isVisible(), true);
  await page.locator('#folder-issue-view').selectOption('open');
  assert.equal(await row(page, 13).count(), 0);
  return { canceledReview, finalReview };
}

async function dragLocalIssue(page, calls) {
  await page.locator(`#issue-list [data-folder="${localFolder}"]`).click();
  const issue = page.locator(`#folder-member-list [data-issue="${localId}"]`);
  const target = page.locator(`#issue-list [data-issue-folder-drop="${folder}"]`);
  await issue.dragTo(target);
  await page.getByText('Moved 1 issue to ' + folder + '.', { exact: true }).waitFor();
  const move = calls.filter(({ action }) => action === 'move').at(-1);
  assert.deepEqual(move.issueIds, [localId]);
  assert.equal(move.folder, folder);
  assert.equal(move.confirmed, false);
}

async function checkLocalIssueGroup({ page, project, folderId, calls, poll }) {
  await importBrowserIssue(
    project,
    secondLocalId,
    `---\nid: ${secondLocalId}\ntitle: Second local issue for GitHub\nstate: backlog\nfolder_id: ${folderId}\n---\n\nBrowser fixture.\n`
  );
  try {
    await page.reload();
    return await dragLocalIssueGroup(page, calls, poll);
  } finally {
    await removeBrowserIssue(project, secondLocalId);
  }
}

async function dragLocalIssueGroup(page, calls, poll) {
  const sidebar = page.locator('#open-issues');
  const ids = [localId, secondLocalId];
  const row = (id) => sidebar.locator(`[data-issue="${id}"]`);
  const target = sidebar.locator(`[data-issue-folder-drop="${folder}"]`);
  const dialog = page.getByRole('dialog', { name: 'Review issue move' });
  const confirm = dialog.getByRole('button', { name: 'Move issues to GitHub' });
  const selected = sidebar.locator('[data-drag-selected]');
  for (const id of ids) await row(id).click({ modifiers: ['Shift'] });
  const before = calls.filter(({ action }) => action === 'move').length;
  await dragSidebarIssue(page, row(localId), target);
  await confirm.waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await selected.count(), 2);
  assert.equal(calls.filter(({ action }) => action === 'move').length, before);
  await dragSidebarIssue(page, row(secondLocalId), target);
  await confirm.click();
  await page.getByText('Moved 2 issues to ' + folder + '.', { exact: true }).waitFor();
  await poll(
    () => selected.count(),
    (count) => count === 0,
    'GitHub folder selection stayed after success'
  );
  const move = calls.filter(({ action }) => action === 'move').at(-1);
  assert.deepEqual([...move.issueIds].sort(), ids);
  assert.equal(move.folder, folder);
  return { canceledSelection: ids, confirmedIssueIds: move.issueIds };
}

async function checkRepository(page, name, repo, screenshot) {
  const folderRow = page.locator(`#issue-list [data-issue-folder-drop="${name}"]`);
  await folderRow.scrollIntoViewIfNeeded();
  assert.ok(!(await folderRow.innerText()).includes(repo));
  if (name === otherFolder) {
    const label = folderRow.locator('.issue-folder-name');
    await label.hover();
    assert.equal(await label.getAttribute('title'), name);
    assert.ok((await folderRow.boundingBox()).width <= 264);
    assert.ok(await label.evaluate((node) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth));
    const bounds = await label.boundingBox();
    const scroll = await folderRow.getByRole('button', { name: 'Scroll within ' + name }).boundingBox();
    assert.ok(Math.abs(scroll.x - bounds.x - bounds.width) <= 5);
  }
  await folderRow.getByRole('img', { name: 'GitHub folder' }).waitFor();
  const control = folderRow.getByRole('link', { name, exact: true });
  const workspace = page.locator('#folder-workspace');
  const title = workspace.getByRole('heading', { name, exact: true });
  const link = workspace.getByRole('link', { name: repo, exact: true });
  async function act() {
    await control.click();
    await link.waitFor();
    assert.equal(await workspace.locator('h1 + a').textContent(), repo);
  }
  if (name === otherFolder)
    await captureTutorial(
      'Factory',
      [
        {
          screen: page.locator('body'),
          control,
          instruction: 'Select the GitHub folder by name in the sidebar.',
          expected: 'The repository link appears beneath the full folder name.',
          act,
        },
      ],
      '20261223T163523095-830d5330f06cfbf2'
    );
  else await act();
  assert.equal((await workspace.innerText()).split(repo).length, 2);
  const heading = await title.boundingBox();
  assert.ok((await link.boundingBox()).y >= heading.y + heading.height);
  await screenshot('repository-' + repo.split('/')[1]);
  const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  assert.equal(popup.url(), 'https://github.com/' + repo);
  await popup.close();
}

async function checkFolderLinks(page, screenshot) {
  const stop = await fixtureRoute(page.context(), 'https://github.com/**', (route) =>
    route.fulfill({ body: 'Repository fixture', contentType: 'text/html' })
  );
  try {
    await checkRepository(page, folder, repository, screenshot);
    await checkRepository(page, otherFolder, otherRepository, screenshot);
  } finally {
    await stop();
  }
}

async function createIssueFolders(page, project, screenshot) {
  await page.goto('/');
  const sidebar = page.locator('#issue-list');
  const folders = sidebar.locator('#open-issues > .issue-folder');
  const dialog = page.locator('#folder-dialog');
  const repositoryField = dialog.getByLabel('GitHub repository');
  await sidebar.getByRole('button', { name: 'New GitHub folder' }).click();
  assert.equal(await sidebar.locator('[data-toggle-issue-source]').count(), 0);
  assert.equal(await repositoryField.inputValue(), 'test/fixture');
  await repositoryField.fill(repository);
  await dialog.getByLabel('Folder name').fill(folder);
  await dialog.getByRole('button', { name: 'Create folder' }).click();
  const link = folders.getByRole('link', { name: folder, exact: true });
  const icon = link.getByRole('img', { name: 'GitHub folder' });
  await icon.waitFor();
  const box = await icon.boundingBox();
  assert.ok(box.width > 0 && box.x + box.width <= (await link.locator('.issue-folder-name').boundingBox()).x);
  await sidebar.getByRole('button', { name: 'New GitHub folder' }).click();
  await repositoryField.fill(otherRepository);
  await dialog.getByLabel('Folder name').fill(otherFolder);
  await dialog.getByRole('button', { name: 'Create folder' }).click();
  await folders.getByRole('link', { name: otherFolder, exact: true }).waitFor();
  await sidebar.locator('#in-progress-issues > summary').waitFor();
  await sidebar.locator('#closed-issues > summary').waitFor();
  await sidebar.getByRole('button', { name: 'New folder', exact: true }).click();
  assert.equal(await repositoryField.isVisible(), false);
  await dialog.getByLabel('Folder name').fill(localFolder);
  await dialog.getByRole('button', { name: 'Create folder' }).click();
  const localLink = folders.getByRole('link', { name: localFolder });
  await localLink.waitFor();
  assert.equal(await localLink.getByRole('img', { name: 'GitHub folder' }).count(), 0);
  assert.equal(await link.isVisible(), true);
  await checkFolderLinks(page, screenshot);
  await localLink.click();
  await page.getByRole('heading', { name: localFolder, exact: true }).waitFor();
  assert.equal(await page.locator('#github-issue-repository').isVisible(), false);
  const settings = readIssueFolderSettings(project);
  assert.equal(settings.find(({ name }) => name === folder).githubRepository, repository);
  assert.match(readFileSync(join(project, 'user', folder, 'folder.md'), 'utf8'), /Issues in this folder come from/);
  const local = settings.find(({ name }) => name === localFolder);
  assert.equal(local.githubRepository, undefined);
  assert.match(readFileSync(join(local.directory, 'folder.md'), 'utf8'), /This folder contains Factory issues/);
  return local.id;
}

function prepareIssuesPage(project) {
  const { lifecycle } = readProjectSettings(project);
  const files = [
    [lifecycle.path, lifecycle.content],
    ['.issues/preferences.json', '{"commit":true}'],
  ];
  const created = [];
  for (const [file, content] of files) {
    const path = join(project, file);
    if (existsSync(path)) continue;
    writeFileSync(path, content);
    created.push(path);
  }
  return () => created.forEach((path) => rmSync(path));
}

export async function gitHubIssuesBrowserChecks({
  page,
  project,
  root,
  service,
  output,
  candidate,
  runner,
  poll,
  screenshot,
}) {
  const fixture = issueFixture();
  const run = workflowRunFixture();
  installBrowserHumanInput(project, root);
  const restoreQueue = prepareIssuesPage(project);
  const stop = await fixtureRoute(page, '**/api/github-issues', fixture.route);
  const githubIssueFolders = service.githubIssueFolders;
  service.githubIssueFolders = { client: () => run.client };
  try {
    const folderId = await createIssueFolders(page, project, screenshot);
    await importBrowserIssue(
      project,
      localId,
      `---\nid: ${localId}\ntitle: Local issue for GitHub\nstate: backlog\nfolder_id: ${folderId}\n---\n\nBrowser fixture.\n`
    );
    await importBrowserIssue(
      project,
      localWorkflowId,
      `---\nid: ${localWorkflowId}\ntitle: ${localWorkflowTitle}\nstate: needs-approval\nfolder_id: ${folderId}\n---\n\nBrowser fixture.\n`
    );
    const githubFolder = readIssueFolderSettings(project).find(({ name }) => name === folder);
    await importBrowserIssue(
      project,
      githubWorkflowId,
      `---\nid: ${githubWorkflowId}\ntitle: ${parentTitle}\nstate: needs-approval\nfolder_id: ${githubFolder.id}\ngithub_issue:\n  workflow: true\n  id: I_native_parent\n  number: 11\n  repository: ${repository}\n  body: Original description\n  state: open\n  status: Todo\n---\n\nOriginal description.\n`
    );
    await prepareWorkflow(service, githubWorkflowId);
    await prepareWorkflow(service, localWorkflowId);
    await page.goto('/');
    await refreshIssues(page);
    await openWorkflow(page);
    const playbackProof = await exerciseSidebarWorkflows({ page, service, poll, screenshot }, run);
    await sidebarWorkflowRow(page, folder, /#11 Native parent/)
      .getByRole('link', { name: /#11 Native parent/ })
      .click();
    const claimRecovery = await recoverWorkflowClaim({ page, service, poll }, run);
    await page.getByRole('button', { name: 'Create GitHub issue in ' + folder }).click();
    const titleField = page.locator('#github-issue-draft input[name="title"]');
    await titleField.waitFor();
    assert.equal(await titleField.evaluate((input) => input === document.activeElement), true);
    await titleField.fill('Keep this draft');
    await checkSharedIssueViews(page);
    assert.equal(fixture.calls.filter((call) => call.action === 'refresh-all').length, 1);
    await screenshot('github-shared-issue-views');
    await reviewDeliveredIssue(page);
    const title = await editIssue(page, fixture.calls);
    const moves = await reviewRemoteMoves(page, fixture.calls, title, screenshot);
    await dragLocalIssue(page, fixture.calls);
    const groupMove = await checkLocalIssueGroup({ page, project, folderId, calls: fixture.calls, poll });
    writeFileSync(
      join(output, 'github-issues.json'),
      JSON.stringify(
        {
          candidate,
          environment: runner,
          sharedViews: { creationPreservedSelection: true, sourceIcons: true, refreshUpdatedBothViews: true },
          ...moves,
          groupMove,
          ...playbackProof,
          claimRecovery,
          requests: fixture.calls,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    try {
      await page.goto('about:blank');
      await stop();
      await removeBrowserIssue(project, localId);
      await removeBrowserIssue(project, localWorkflowId);
      await removeBrowserIssue(project, githubWorkflowId);
      restoreQueue();
      rmSync(join(project, 'user', folder), { recursive: true, force: true });
      rmSync(join(project, 'user', otherFolder), { recursive: true, force: true });
      rmSync(join(project, 'user', localFolder), { recursive: true, force: true });
    } finally {
      service.githubIssueFolders = githubIssueFolders;
    }
  }
}
