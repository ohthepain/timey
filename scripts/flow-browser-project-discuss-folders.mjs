import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initializeFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { removeBrowserIssue } from './flow-browser-fixture.mjs';
import { withBrowserScenarioFixture } from './flow-browser-scenario-fixture.mjs';

const buttonFolder = 'Discuss button folder';
const chatFolder = 'Discuss chat folder';
const request = 'Create an issue folder called ' + chatFolder + '.';
const tool = 'issue_folder_create';
const defaults = { branch: 'recent', effort: 'high', selection_strategy: 'different-blast-radii' };

function folderConnection() {
  const threadId = 'discuss-folder-fixture';
  return {
    turns: new Map(),
    async ready() {},
    async call(method, params) {
      if (method === 'skills/list') return { data: [] };
      assert.equal(method, 'thread/start');
      assert.ok(
        params.dynamicTools.some(({ name }) => name === tool),
        'Folder creation is missing from Project Discuss.'
      );
      return { thread: { id: threadId } };
    },
    async turn(_thread, _cwd, prompt, _schema, _inputs, _settings, receipt) {
      assert.ok(prompt.includes('Current request:\n' + request));
      const turnId = randomUUID();
      this.turns.set(threadId, { started: Promise.resolve({ turn: { id: turnId } }) });
      receipt.accepted({ turnId });
      try {
        const result = await this.toolHandler({
          tool,
          arguments: { name: chatFolder },
          turnId,
          threadId,
          callId: randomUUID(),
        });
        assert.ok(result.success, result.contentItems[0].text);
        const { folder } = JSON.parse(result.contentItems[0].text);
        assert.equal(folder.name, chatFolder);
        assert.ok(folder.id);
        return 'Created ' + folder.name + '.';
      } finally {
        this.turns.delete(threadId);
      }
    },
    close() {},
  };
}

async function folderSettings(page, query) {
  const response = await page.request.get('/api/folder-settings?' + query);
  const view = await response.json();
  assert.equal(response.status(), 200, JSON.stringify(view));
  assert.deepEqual(view.errors, []);
  return view;
}

export async function discussFoldersBrowserChecks({
  page,
  service,
  project,
  output,
  screenshot,
  candidate,
  clickAction,
}) {
  return withBrowserScenarioFixture({ project, service }, async () => {
    const rootSettings = join(project, 'folder.md');
    const inboxSettings = join(project, 'user/Inbox/folder.md');
    const savedSettings = [rootSettings, inboxSettings].map((path) => ({
      path,
      content: existsSync(path) ? readFileSync(path) : null,
    }));
    const createdFolders = [buttonFolder, chatFolder].map((name) => join(project, 'user', name));
    assert.deepEqual(createdFolders.filter(existsSync), [], 'Folder proof requires unused folder names.');
    const originalOptions = service.projectDiscussOptions;
    const originalDiscuss = service.projectDiscuss;
    const model = 'gpt-6-luna';
    const issueIds = [];
    let conversationId;
    let initialNavigation;
    const proof = {
      sourceCommit: candidate.revision,
      sourceTree: candidate.tree,
      sourceClean: candidate.clean,
      request,
      observations: [],
    };
    const siblings = page.locator('#factory-issue-folders > .issue-folder');
    const sidebarFolder = (name) => siblings.filter({ has: page.locator(`[data-folder="${name}"]`) });
    const tab = page.locator('#project-tab-discuss');

    async function checkFolder(entryPoint, name) {
      assert.equal(await tab.getAttribute('aria-selected'), 'true');
      await sidebarFolder(name).locator('[data-folder]').waitFor();
      await sidebarFolder('Inbox').locator('[data-folder]').waitFor();
      const beforeAssignment = await siblings.locator('.issue-folder-name').allTextContents();
      const view = await folderSettings(page, new URLSearchParams({ folder: name }));
      const inherited = await folderSettings(page, 'project=true');
      assert.equal(view.kind, 'configured');
      assert.equal(view.folder.projectPath, 'user/' + name);
      assert.equal(view.isDefaultFolder, false);
      for (const [key, { value, source }] of Object.entries(inherited.settings)) {
        assert.deepEqual(view.settings[key], { raw: 'default', value, source });
      }
      for (const [key, value] of Object.entries(defaults)) {
        assert.deepEqual(view.settings[key], { raw: 'default', value, source: 'folder.md' });
      }
      await screenshot('discuss-folder-' + entryPoint);

      await sidebarFolder(name)
        .getByRole('button', { name: 'Create issue in ' + name })
        .click();
      const selectedFolder = await page.locator('#capture-folder').inputValue();
      assert.equal(selectedFolder, name);
      const title = 'Issue in ' + name;
      await page.locator('#capture-description').fill(title + '\n\nDisposable Project Discuss folder proof.');
      const { issue, flow } = await clickAction(page.locator('#capture-submit'));
      issueIds.push(issue.id);
      assert.equal(flow.folder, name);
      const folderId = service.flows.selected(issue.id).folder_id;
      assert.equal(folderId, view.folder.id);
      const disclosure = sidebarFolder(name).locator('[data-toggle-folder]');
      if ((await disclosure.getAttribute('aria-expanded')) === 'false') await disclosure.click();
      const assigned = sidebarFolder(name).locator(`[data-issue="${issue.id}"] .issue-title-text`);
      await assigned.waitFor();
      assert.equal(await page.evaluate(() => performance.timeOrigin), initialNavigation);
      await screenshot('discuss-folder-' + entryPoint + '-issue');
      proof.observations.push({
        entryPoint,
        folder: { id: view.folder.id, name, projectPath: view.folder.projectPath },
        sidebarFoldersBeforeAssignment: beforeAssignment,
        settings: view.settings,
        selectedFolder,
        issue: { id: issue.id, title: await assigned.textContent(), folder: flow.folder, folderId },
      });
    }

    try {
      initializeProjectLifecycle(service, { digest: readProjectSettings(project).lifecycle.digest });
      initializeFolderSettings(project);
      writeFileSync(
        rootSettings,
        '---\n' +
          Object.entries(defaults)
            .map(([key, value]) => key + ': ' + value)
            .join('\n') +
          '\n---\n'
      );
      service.projectDiscuss = null;
      service.projectDiscussOptions = {
        connection: folderConnection(),
        modelSettings: () => ({ defaults: { model, effort: 'high' }, models: [{ id: model }], efforts: ['high'] }),
        skills: async () => [],
      };
      await page.goto('/?projectTab=discuss');
      initialNavigation = await page.evaluate(() => performance.timeOrigin);
      const newFolder = page.locator('#new-folder');
      await newFolder.waitFor();
      assert.equal((await newFolder.textContent()).trim(), 'New folder');
      await newFolder.click();
      await page.locator('#folder-name').fill(buttonFolder);
      await clickAction(page.locator('#folder-form').getByRole('button', { name: 'Create folder' }));
      await page.locator('#folder-dialog').waitFor({ state: 'hidden' });
      await checkFolder('button', buttonFolder);

      await tab.click();
      const [created] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === '/api/project-discuss-action' &&
            response.request().postDataJSON().action === 'create'
        ),
        page.locator('#discuss-new').click(),
      ]);
      assert.equal(created.status(), 200);
      conversationId = (await created.json()).selected.id;
      await page.waitForURL((url) => url.searchParams.get('conversation') === conversationId);
      await page.locator('#discuss-draft').fill(request);
      await page.locator('#discuss-send[data-discuss-action="send"]').click();
      await page
        .locator('#discuss-messages')
        .getByText('Created ' + chatFolder + '.', { exact: true })
        .waitFor();
      await checkFolder('chat', chatFolder);
      assert.notEqual(proof.observations[0].folder.id, proof.observations[1].folder.id);
    } finally {
      writeFileSync(join(output, 'project-discuss-folders.json'), JSON.stringify(proof, null, 2) + '\n');
      if (conversationId) service.projectDiscuss.closeConversation(service.projectDiscuss.read(conversationId));
      service.projectDiscuss?.close();
      service.projectDiscuss = originalDiscuss;
      service.projectDiscussOptions = originalOptions;
      savedSettings.forEach(({ path, content }) => {
        if (content === null) rmSync(path, { force: true });
        else writeFileSync(path, content);
      });
      for (const id of issueIds) await removeBrowserIssue(project, id);
      createdFolders.forEach((folder) => rmSync(folder, { force: true, recursive: true }));
    }
  });
}
