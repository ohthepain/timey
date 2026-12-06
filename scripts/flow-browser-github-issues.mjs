import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { readProjectSettings } from './factory-ui/project-settings.mjs';
import { importBrowserIssue, installBrowserHumanInput, removeBrowserIssue } from './flow-browser-fixture.mjs';
import { fixtureRoute } from './flow-browser-routes.mjs';

export const gitHubRefreshFailure = 'GitHub returned an incomplete issue list.';
const folder = 'GitHub issues fixture';
const repository = 'fixture/issues';
const localFolder = 'GitHub transfer destination';
const localId = '20261206-github-issue-transfer-fixture';
const parentTitle = 'Native parent';
const childTitle = 'Native child';
const standaloneTitle = 'Another open issue';
const failedMove = 'The local copy could not be saved.';
const row = (page, number) => page.locator(`#github-issue-list [data-issue="github-issue:${number}"]`);

function sample(number, title, state = 'open', children = []) {
  return { number, title, state, children, body: 'Original description', labels: [], assignees: [] };
}

function moveFixture(input, issues) {
  if (input.sourceFolder) return remoteMoveFixture(input, issues);
  return input.action === 'move'
    ? { results: [{ id: localId, title: 'Local issue for GitHub' }] }
    : { links: [], deletions: [], issueIds: [localId], basis: 'local-move' };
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
  const snapshots = () => ({ folders: { [folder]: view() } });
  const view = () => ({ repository, issues: [...issues.values()] });
  const commands = {
    view,
    'view-all': snapshots,
    'refresh-all'() {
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
  await link.click();
  const panel = page.getByRole('region', { name: 'GitHub issues', exact: true });
  await panel.getByText('Stale issue', { exact: false }).waitFor();
  assert.equal(await page.locator('#issue-folder-content').isVisible(), false);
  assert.match(await row(page, 11).innerText(), /Open/);
  assert.match(await row(page, 12).innerText(), /Closed/);
  await row(page, 11).getByRole('img', { name: 'GitHub issue' }).waitFor();
  await row(page, 12).getByRole('img', { name: 'GitHub issue' }).waitFor();

  const refresh = panel.getByRole('button', { name: 'Refresh GitHub issues' });
  await refresh.click();
  await panel.getByRole('alert').filter({ hasText: gitHubRefreshFailure }).waitFor();
  assert.equal(await row(page, 99).isVisible(), true);
  await refresh.click();
  await row(page, 13).waitFor();
  await row(page, 99).waitFor({ state: 'detached' });
  assert.equal(await panel.getByRole('alert').isVisible(), false);
  assert.match(await row(page, 12).innerText(), /Closed/);
}

async function checkSharedIssueViews(page) {
  const panel = page.getByRole('region', { name: 'GitHub issues', exact: true });
  const detail = page.getByRole('region', { name: 'GitHub issue details' });
  await row(page, 11).getByRole('checkbox').check();
  await row(page, 11).getByRole('button').click();
  await detail.getByRole('heading', { name: '#11 ' + parentTitle }).waitFor();
  await panel.getByRole('button', { name: 'New GitHub issue' }).click();
  const draft = page.locator('#github-issue-draft');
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
  const refresh = sidebar.getByRole('button', { name: 'Refresh GitHub issues' });
  assert.equal(await refresh.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)');
  await refresh.click();
  await sidebar.getByRole('link', { name: /Refreshed from the sidebar/ }).waitFor();
  await issues.getByRole('link', { name: /Refreshed from the sidebar/ }).waitFor();
  await sidebar.getByRole('link', { name: folder, exact: true }).click();
}

async function editIssue(page, calls) {
  await row(page, 11).getByRole('button').click();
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
  assert.match(await row(page, 12).innerText(), /Sub-issue of #11/);
  await detail.getByRole('button', { name: /Detach #12/ }).click();
  await detail.getByRole('button', { name: /Detach #12/ }).waitFor({ state: 'detached' });
  assert.doesNotMatch(await row(page, 12).innerText(), /Sub-issue of/);
  await attach();

  await detail.getByRole('button', { name: 'Close issue', exact: true }).click();
  await detail.getByRole('button', { name: 'Reopen issue', exact: true }).waitFor();
  assert.match(await row(page, 12).innerText(), /Closed · Sub-issue of #11/);
  await detail.getByRole('button', { name: 'Reopen issue', exact: true }).click();
  await detail.getByRole('button', { name: 'Close issue', exact: true }).waitFor();
  assert.deepEqual(
    calls
      .filter(({ action, fields }) => action === 'edit' && fields.state)
      .map(({ number, fields }) => [number, fields.state]),
    [
      [11, 'closed'],
      [11, 'open'],
    ]
  );
  assert.match(await row(page, 12).innerText(), /Closed · Sub-issue of #11/);
  return newTitle;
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
  assert.match(await row(page, 12).innerText(), /Sub-issue of #11/);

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
  assert.equal(await row(page, 12).isVisible(), true);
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

async function createIssueFolders(page, project) {
  await page.goto('/');
  const sidebar = page.locator('#issue-list');
  const github = sidebar.getByRole('region', { name: 'GitHub Issues', exact: true });
  const factory = sidebar.getByRole('region', { name: 'Factory Issues', exact: true });
  const dialog = page.locator('#folder-dialog');
  const repositoryField = dialog.getByLabel('GitHub repository');
  await github.getByRole('button', { name: 'Collapse GitHub Issues' }).click();
  await page.reload();
  await github.getByRole('button', { name: 'Expand GitHub Issues' }).waitFor();
  await factory.getByRole('button', { name: 'Collapse Factory Issues' }).waitFor();
  await github.getByRole('button', { name: 'New folder in GitHub Issues' }).click();
  assert.equal(await repositoryField.inputValue(), 'test/fixture');
  await repositoryField.fill(repository);
  await dialog.getByLabel('Folder name').fill(folder);
  await dialog.getByRole('button', { name: 'Create folder' }).click();
  await github.getByRole('link', { name: folder, exact: true }).waitFor();
  await github.getByText(repository, { exact: true }).waitFor();
  await factory.getByRole('button', { name: 'Collapse Factory Issues' }).click();
  assert.equal(await factory.locator('#factory-issue-folders').isVisible(), false);
  assert.equal(await github.getByRole('link', { name: folder, exact: true }).isVisible(), true);
  await sidebar.locator('#in-progress-issues > summary').waitFor();
  await sidebar.locator('#closed-issues > summary').waitFor();
  await factory.getByRole('button', { name: 'New folder in Factory Issues' }).click();
  assert.equal(await repositoryField.isVisible(), false);
  await dialog.getByLabel('Folder name').fill(localFolder);
  await dialog.getByRole('button', { name: 'Create folder' }).click();
  await factory.getByRole('link', { name: localFolder }).waitFor();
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

export async function gitHubIssuesBrowserChecks({ page, project, root, output, candidate, screenshot }) {
  const fixture = issueFixture();
  installBrowserHumanInput(project, root);
  const restoreQueue = prepareIssuesPage(project);
  const stop = await fixtureRoute(page, '**/api/github-issues', fixture.route);
  try {
    const folderId = await createIssueFolders(page, project);
    await importBrowserIssue(
      project,
      localId,
      `---\nid: ${localId}\ntitle: Local issue for GitHub\nstate: backlog\nfolder_id: ${folderId}\n---\n\nBrowser fixture.\n`
    );
    await page.goto('/');
    await refreshIssues(page);
    await checkSharedIssueViews(page);
    await screenshot('github-shared-issue-views');
    const title = await editIssue(page, fixture.calls);
    const moves = await reviewRemoteMoves(page, fixture.calls, title, screenshot);
    await dragLocalIssue(page, fixture.calls);
    writeFileSync(
      join(output, 'github-issues.json'),
      JSON.stringify(
        {
          candidate,
          sharedViews: { creationPreservedSelection: true, sourceIcons: true, refreshUpdatedBothViews: true },
          ...moves,
          requests: fixture.calls,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    await page.goto('about:blank');
    await stop();
    await removeBrowserIssue(project, localId);
    restoreQueue();
    rmSync(join(project, 'user', folder), { recursive: true, force: true });
    rmSync(join(project, 'user', localFolder), { recursive: true, force: true });
  }
}
