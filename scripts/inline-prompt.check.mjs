import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const variants = [
  ['Project', 'project-discuss', '', 'project'],
  ['Note', 'project-discuss', '', 'project'],
  ['Issue', 'issue-discuss', 'issue-', 'issue'],
  ['Folder', 'folder-discuss', 'folder-', 'folder'],
  ['Night Run', 'night-conversation', 'night-', 'night'],
  ['Pinned', 'pinned-chat-transcript', 'pinned-', 'project'],
  ['Folder chat', 'folder-chat', 'folder-chat-'],
  ['Investigation report', 'report-discussion', 'report-'],
  ['Markdown', 'markdown-chat', 'markdown-chat-'],
];
const prompts = [
  'Trace the empty-list path. Which selection survives when I remove the last item?',
  'Compare the selection after a refresh with the saved item ID.',
  'Show me the first event that changes the saved selection.',
  'Which test would catch a lost selection after reload?',
];

async function mount([[name, rootId, idPrefix, kind], suggestions]) {
  const template = document.querySelector('#shared-discuss-template');
  const dockNode = document.querySelector('#chat-composer-dock');
  const root =
    rootId === 'report-discussion'
      ? document.querySelector('#report-reader-template').content.getElementById(rootId)
      : document.getElementById(rootId);
  const pinned = name === 'Pinned';
  const project = rootId === 'project-discuss';
  document.body.replaceChildren(template, ...(pinned ? [] : [root]), dockNode);
  const reply = (index) => ({
    id: 'reply-' + index,
    role: 'assistant',
    status: 'completed',
    text: suggestions[index] ? 'The list restores selection by position.' : 'The saved ID matched after reloading.',
    suggestion: suggestions[index],
  });
  const sessions = ['first', 'second'].map((id, index) => ({
    id,
    title: name + (index ? ' archive' : ' selection'),
    status: 'idle',
    settings: {},
    noteContext: name === 'Note',
    messages: [reply(index ? -1 : 0)],
  }));
  const response = (id) =>
    structuredClone({
      selected: sessions.find((item) => item.id === id),
      conversations: sessions,
      models: [],
      efforts: [],
      clarificationSkills: [],
    });
  const request = async (path) =>
    path.includes('skills') ? [] : response(new URL(path, location.origin).searchParams.get('conversation'));
  window.sent = [];
  const post = async (_, input) => {
    const { conversationId, action, text, draft } = input;
    const session = sessions.find((item) => item.id === conversationId);
    if (action === 'draft') session.draft = draft;
    else {
      window.sent.push({ conversationId, action, text });
      session.messages.push({ id: input.clientId, role: 'user', text }, reply(window.sent.length));
    }
    return response(conversationId);
  };
  const dock = window.createChatComposerDock({ request, post });
  const controls = document.querySelector('#chat-composer-controls');
  let ui;
  window.openSession = async (id) => {
    if (ui && project) return ui.openConversation(id);
    if (ui) {
      await ui.composer.flush();
      ui.setVisible(false);
      ui.destroy();
    }
    const workspaceChat = kind && { kind, ownerId: id };
    ui = window.createProjectDiscussUI({
      ...(kind ? window.workspaceDiscussion(workspaceChat, request, post) : { request, post }),
      rootId,
      idPrefix,
      workspaceChat,
      dock: kind && !pinned ? dock : undefined,
      fixedConversation: !project,
      initialConversation: id,
      exactConversation: pinned || kind === 'night' ? id : undefined,
    });
    if (pinned) ui.composer.show(dockNode, controls);
    dockNode.hidden = !kind;
    await ui.setVisible(true);
  };
  window.changeSession = async (fields) => {
    Object.assign(sessions[0], fields);
    await ui.refresh();
  };
  await window.openSession('first');
}

async function prepare(page, variant) {
  const path = (file) => 'scripts/factory-ui/' + file;
  const html = await readFile(path('flow.html'), 'utf8');
  await page.route('**/*', (route) =>
    route.request().isNavigationRequest()
      ? route.fulfill({
          contentType: 'text/html',
          body: html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, ''),
        })
      : route.abort()
  );
  await page.route('**/assets/chat-icons/*.png', (route) =>
    route.fulfill({ path: path(new URL(route.request().url()).pathname.slice(1)) })
  );
  await page.goto('https://example.test/?conversation=first');
  for (const sheet of ['flow', 'project-discuss', 'chat-progress', 'ai-text'])
    await page.addStyleTag({ path: path(sheet + '.css') });
  for (const script of [
    'hotkeys-ui',
    'view-state',
    'activity-indicator-ui',
    'ai-text-ui',
    'issue-chat-ui',
    'skill-select',
    'chat-context-ui',
    'chat-composer-dock',
    'project-discuss-ui',
  ])
    await page.addScriptTag({ path: path(script + '.js') });
  await page.evaluate(mount, [variant, prompts]);
}

async function exercise(page, name) {
  const draft = page.locator('[id$="discuss-draft"]');
  const send = page.locator('[id$="discuss-send"]');
  const hint = page.locator('[id$="discuss-suggestion"]');
  const expected = [];
  const check = async () => assert.deepEqual(await page.evaluate(() => window.sent), expected, name);
  const sent = async (text) => {
    expected.push({ action: 'send', conversationId: 'first', text });
    await check();
    assert.equal(await draft.inputValue(), '');
  };
  async function visible(index) {
    assert.ok(await hint.isVisible(), name + ' suggestion ' + index);
    const text = await hint.innerText();
    assert.equal(text, prompts[index]);
    assert.equal(await draft.inputValue(), '');
    return text;
  }
  const screen = page.locator('body');
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: draft,
      instruction: 'Click the empty ' + name + ' composer and press Return.',
      expected: 'The faint prompt appears once in the conversation.',
      act: async () => {
        const text = await visible(0);
        await draft.click();
        await draft.press('Enter');
        await sent(text);
      },
    },
    {
      screen,
      control: send,
      instruction: 'Click Send while the next prompt is visible.',
      expected: 'The next prompt sends once without filling the draft.',
      act: async () => {
        const text = await visible(1);
        await send.click();
        await sent(text);
      },
    },
    {
      screen,
      control: draft,
      instruction: 'Click the composer and press Tab.',
      expected: 'The suggestion becomes an editable draft. Nothing sends.',
      act: async () => {
        const text = await visible(2);
        await draft.click();
        await draft.press('Tab');
        assert.equal(await draft.inputValue(), text);
        assert.ok(await hint.isHidden());
        await check();
      },
    },
  ]);
  const edited = prompts[2] + ' Include timestamps.';
  await draft.press('End');
  await draft.pressSequentially(' Include timestamps.');
  await send.click();
  await sent(edited);
  await visible(3);
  await draft.press('x');
  assert.ok(await hint.isHidden());
  await draft.fill('Keep this draft');
  await page.evaluate(() => window.openSession('second'));
  assert.ok(await hint.isHidden());
  assert.equal(await draft.inputValue(), '');
  await draft.press('Enter');
  await check();
  await page.evaluate(() => window.openSession('first'));
  assert.equal(await draft.inputValue(), 'Keep this draft');
  await draft.clear();
  await visible(3);
  await page.evaluate(() => window.changeSession({ flowLocked: true }));
  assert.ok(await send.isDisabled());
  await draft.press('Enter');
  await check();
  await draft.clear();
  await page.evaluate(() =>
    window.changeSession({
      flowLocked: false,
      approvals: [
        { requestId: 'permission', params: { reason: 'Read another file?' } },
        { requestId: 'confirm', method: 'factory/issueDeletion', params: { title: 'Example' } },
      ],
    })
  );
  assert.ok(await hint.isHidden());
  assert.ok(await page.getByText('Allow once').isVisible());
  assert.ok(await page.getByText('Delete permanently').isVisible());
  await check();
  await draft.press('Enter');
  await check();
  await draft.clear();
  await page.evaluate(() => window.changeSession({ approvals: [] }));
  await visible(3);
  const own = 'Check only the saved item.';
  await draft.fill(own);
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  await sent(own);
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  if (await send.isEnabled()) await send.click();
  await check();
  const normal = 'Where is that ID stored?';
  await draft.fill(normal);
  await send.click();
  await sent(normal);
  return { tutorial, sent: expected };
}

test('Factory Discuss composers send only the visible prompt or the edited draft', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const walkthroughs = [];
  const results = {};
  for (const variant of variants) {
    const [name] = variant;
    await t.test(name, async (sub) => {
      const page = await browser.newPage({ viewport: { width: 900, height: 850 } });
      sub.after(() => page.close());
      page.setDefaultTimeout(3000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await prepare(page, variant);
      const { tutorial, sent } = await exercise(page, name);
      assert.deepEqual(errors, []);
      walkthroughs.push({ ...tutorial, command: ['node', '--test', 'scripts/inline-prompt.check.mjs'] });
      results[name] = sent;
    });
  }
  await mkdir('.issues', { recursive: true });
  await writeFile('.issues/inline-discuss.json', JSON.stringify({ walkthroughs, results }));
});
