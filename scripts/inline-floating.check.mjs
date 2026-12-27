import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { serveFloatingChat } from './design-integration.mjs';

const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const prompts = [
  'Which event invalidates the saved filter when I reopen this page?',
  'Trace that event through the filter reset handler.',
  'Show me the smallest fix that preserves my selection.',
  'Check what happens if a second tab deletes that filter.',
];

function bindChat(suggestions) {
  const reply = (index) => ({
    id: 'response-' + index,
    role: 'assistant',
    status: 'completed',
    suggestion: suggestions[index],
    text: suggestions[index] ? 'Opening the page resets its filter.' : 'The saved filter is restored.',
  });
  const empty = () => ({ text: '', attachments: [] });
  const conversations = ['filters', 'archive'].map((id, i) => ({
    id,
    title: id,
    status: 'idle',
    queue: [],
    messages: [reply(i ? -1 : 0)],
    designSkills: [],
    draft: empty(),
  }));
  window.sent = [];
  const snapshot = (id) => structuredClone({ conversations, selected: conversations.find((item) => item.id === id) });
  const request = async (path) =>
    snapshot(new URL(path, location.origin).searchParams.get('conversation') || 'filters');
  const post = async (_, input) => {
    const { conversationId, action, text, suggestionId, clientId } = input;
    const session = conversations.find((item) => item.id === conversationId);
    if (action === 'draft') session.draft = input.draft;
    else {
      window.sent.push([conversationId, action, text, suggestionId ?? null]);
      session.messages.push({ id: clientId, role: 'user', text }, reply(window.sent.length));
      session.draft = empty();
    }
    return snapshot(conversationId);
  };
  window.approval = (waiting) => {
    conversations[0].approvals = waiting ? [{ requestId: 'read', params: { reason: 'Read this file?' } }] : [];
  };
  window.bindFloatingChat({
    request,
    post,
    discuss: { composer: { conversation: () => ({ conversationId: 'filters' }) } },
  });
}

async function openChat(page) {
  let bundle;
  await serveFloatingChat({}, null, {
    setHeader() {},
    end(value) {
      bundle = value;
    },
  });
  await page.route('https://example.test/', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><div class="factory-preferences"></div>' })
  );
  await page.route('https://example.test/floating-chat.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: bundle })
  );
  await page.goto('https://example.test/');
  for (const file of ['view-state', 'chat-bridge-ui'])
    await page.addScriptTag({ path: 'scripts/factory-ui/' + file + '.js' });
  await page.evaluate(bindChat, prompts);
  await page.getByRole('button', { name: 'Floating Factory chat' }).click();
}

async function exercise(page, popup) {
  const screen = popup ? page.locator('body') : page.getByLabel('Factory Project Chat');
  const draft = page.getByLabel('Project Chat message');
  const send = page.getByRole('button', { name: 'Send', exact: true });
  const hint = page.locator('.chat-draft span');
  const source = popup ? await page.opener() : page;
  const expected = [];
  const check = async () => assert.deepEqual(await source.evaluate(() => window.sent), expected);
  async function sent(text, id = null) {
    expected.push(['filters', 'send', text, id]);
    await page.locator('.chat-send:enabled').waitFor();
    await check();
    assert.equal(await draft.inputValue(), '');
  }
  async function prompt(index) {
    await hint.waitFor();
    assert.equal(await hint.innerText(), prompts[index]);
    assert.equal(await draft.inputValue(), '');
    return prompts[index];
  }
  await prompt(0);
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: draft,
      instruction: 'Click the empty chat field and press Return.',
      expected: 'Factory receives the visible request once.',
      act: async () => {
        await draft.click();
        await draft.press('Enter');
        await sent(prompts[0], 'response-0');
        await prompt(1);
      },
    },
    {
      screen,
      control: send,
      instruction: 'Click Send to use the next prompt.',
      expected: 'The conversation includes that request once.',
      act: async () => {
        await send.click();
        await sent(prompts[1], 'response-1');
        await prompt(2);
      },
    },
    {
      screen,
      control: draft,
      instruction: 'Click the message field and press Tab.',
      expected: 'The prompt becomes editable without sending.',
      act: async () => {
        await draft.click();
        await draft.press('Tab');
        assert.equal(await draft.inputValue(), prompts[2]);
        assert.ok(await hint.isHidden());
        await check();
      },
    },
  ]);
  const edit = prompts[2] + ' Keep the existing layout.';
  await draft.fill(edit);
  await send.click();
  await sent(edit);
  await prompt(3);
  await draft.press('K');
  assert.ok(await hint.isHidden());
  await draft.fill('Keep my filter');
  const conversation = page.getByRole('combobox', { name: 'Conversation', exact: true });
  await conversation.selectOption('archive');
  await page.getByText('The saved filter is restored.', { exact: false }).first().waitFor();
  assert.equal(await draft.inputValue(), '');
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  await check();
  await conversation.selectOption('filters');
  await page.waitForFunction(() => document.querySelector('.chat-draft textarea')?.value === 'Keep my filter');
  await draft.clear();
  await prompt(3);
  await source.evaluate(() => window.approval(true));
  await page.getByText('Waiting for input').waitFor();
  assert.ok(await hint.isHidden());
  await send.click();
  await check();
  await source.evaluate(() => window.approval(false));
  await prompt(3);
  const own = 'Inspect the filter ID.';
  await draft.fill(own);
  await draft.press('Enter');
  await sent(own);
  assert.ok(await hint.isHidden());
  await draft.press('Enter');
  await send.click();
  await check();
  const normal = 'Show the saved name.';
  await draft.fill(normal);
  await send.click();
  await sent(normal);
  return { tutorial, sent: expected };
}

test('Floating Factory chat keeps next prompts bound to the visible reply', async (t) => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const walkthroughs = [];
  const results = {};
  for (const mode of ['floating', 'detached']) {
    await t.test(mode, async (sub) => {
      const source = await browser.newPage();
      sub.after(() => source.close());
      source.context().setDefaultTimeout(6500);
      await openChat(source);
      let page = source;
      if (mode === 'detached') {
        const opened = source.waitForEvent('popup');
        await source.getByRole('button', { name: 'Pop out' }).click();
        page = await opened;
      }
      const { tutorial, sent } = await exercise(page, page !== source);
      results[mode] = sent;
      walkthroughs.push({ ...tutorial, command: ['node', '--test', 'scripts/inline-floating.check.mjs'] });
    });
  }
  await mkdir('.issues', { recursive: true });
  await writeFile('.issues/inline-floating.json', JSON.stringify({ walkthroughs, results }));
});
