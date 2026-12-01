import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIssueFolderSettings } from './factory-ui/issue-folder-settings.mjs';
import { importBrowserIssue, removeBrowserIssue } from './flow-browser-fixture.mjs';

export async function folderChatBrowserChecks({ page, project, service, output, candidate, screenshot }) {
  const first = 'Release fixture';
  const second = 'Planning fixture';
  const issueId = '20261129-folder-chat-fixture';
  const firstFolder = createIssueFolderSettings(project, first);
  const secondFolder = createIssueFolderSettings(project, second);
  const providerOptions = service.projectDiscussOptions;
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  service.projectDiscussOptions = {
    createProvider: () => ({
      async turn(session) {
        return { text: 'Reply for ' + session.ownership.path };
      },
      close() {},
    }),
    skills: async () => [],
    modelSettings: () => ({
      defaults: { model: 'fixture', effort: 'high' },
      models: [{ id: 'fixture', name: 'Fixture' }],
      efforts: ['high'],
    }),
  };
  try {
    await importBrowserIssue(
      project,
      issueId,
      `---\nid: ${issueId}\ntitle: Release checklist\nstate: backlog\nfolder_id: ${firstFolder.id}\n---\n\nCheck the release.\n`
    );
    await page.goto('/');
    const workspace = page.locator('#folder-workspace');
    const panel = workspace.getByRole('region', { name: 'Folder chat', exact: true });
    const toggle = workspace.getByRole('button', { name: 'Chat', exact: true });
    const openChat = async (folder) => {
      await page.locator(`#issue-list [data-folder="${folder}"]`).click();
      await page.getByRole('heading', { name: folder, exact: true }).waitFor();
      await panel.waitFor({ state: 'hidden' });
      await toggle.click();
      const draft = panel.getByRole('textbox', { name: 'Message about ' + folder, exact: true });
      await draft.waitFor();
      return draft;
    };
    const draft = await openChat(first);
    const contents = workspace.locator('#folder-contents');
    const divider = workspace.getByRole('separator');
    const list = workspace.getByRole('list', { name: 'Issues in this folder', exact: true });
    const issue = list.getByRole('link', { name: /Release checklist/ });
    await issue.waitFor();

    const measure = async () => {
      const [chat, folder, handle] = await Promise.all([
        panel.boundingBox(),
        contents.boundingBox(),
        divider.boundingBox(),
      ]);
      for (const box of [chat, folder, handle]) {
        assert.ok(box, 'Both panes and the resize handle are visible.');
        assert.ok(box.height > 0);
        assert.ok(box.y >= 0);
        assert.ok(box.y + box.height <= page.viewportSize().height + 1);
      }
      assert.ok(Math.abs(folder.y + folder.height - handle.y) < 2);
      assert.ok(Math.abs(handle.y + handle.height - chat.y) < 2);
      return { chat: chat.height, folder: folder.height };
    };
    const initial = await measure();
    assert.ok(Math.abs(initial.chat - initial.folder) <= 2, JSON.stringify(initial));
    const drag = async (delta) => {
      const { x, y, width, height } = await divider.boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      await page.mouse.move(x + width / 2, y + height / 2 + delta, { steps: 8 });
      await page.mouse.up();
      return measure();
    };
    const up = await drag(-80);
    const down = await drag(160);
    assert.ok((up.chat - initial.chat) * (down.chat - initial.chat) < 0);
    assert.ok(Math.abs(up.chat - initial.chat) >= 40);
    assert.ok(Math.abs(down.chat - initial.chat) >= 40);
    await divider.press('ArrowUp');
    const keyboard = await measure();
    assert.ok(keyboard.chat > down.chat);

    const filter = workspace.getByRole('combobox', { name: 'Show', exact: true });
    await filter.selectOption('closed');
    await issue.waitFor({ state: 'hidden' });
    await filter.selectOption('open');
    await issue.waitFor();
    await draft.fill('Discuss the release checklist');
    await panel.locator('[data-discuss-action="send"]').click();
    const reply = panel.getByText('Reply for user/' + first, { exact: true });
    await reply.waitFor();
    await screenshot('folder-chat');

    const planningDraft = await openChat(second);
    assert.equal(await reply.isVisible(), false);
    await planningDraft.fill('Discuss planning');
    await panel.locator('[data-discuss-action="send"]').click();
    await panel.getByText('Reply for user/' + second, { exact: true }).waitFor();
    await openChat(first);
    await reply.waitFor();
    assert.equal(await panel.getByText('Reply for user/' + second, { exact: true }).isVisible(), false);

    writeFileSync(
      join(output, 'folder-chat.json'),
      JSON.stringify(
        {
          candidate,
          initial,
          draggedUp: up,
          draggedDown: down,
          keyboardUp: keyboard,
          folderControl:
            'When Show changed to Closed issues the open issue disappeared. Selecting Open issues restored it.',
          discussions: ['user/' + first, 'user/' + second],
          restoredFirstDiscussion: true,
          screenshot: 'folder-chat.png',
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    await page.goto('/');
    service.projectDiscuss?.close();
    service.projectDiscuss = null;
    service.projectDiscussOptions = providerOptions;
    await removeBrowserIssue(project, issueId);
    for (const { directory } of [firstFolder, secondFolder]) rmSync(directory, { recursive: true, force: true });
  }
}
