import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installBroFixture(service, project, rewrites) {
  const skills = join(project, 'user/skills/bro');
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(skills, 'SKILL.md'), readFileSync(new URL('../.agents/skills/bro/SKILL.md', import.meta.url)));
  const calls = [];
  service.aiTextOptions = {
    modelSettings: () => ({ model: 'fixture', effort: 'low' }),
    createConnection: () => ({
      async ready() {},
      async call(method) {
        return method === 'skills/list' ? { data: [] } : { thread: { id: 'bro-fixture' } };
      },
      async turn(thread, cwd, prompt, schema, inputs) {
        const { text } = JSON.parse(prompt);
        const rewritten = rewrites.get(text);
        assert.ok(rewritten, 'Unexpected reply sent to Bro: ' + text);
        assert.match(inputs[0].text, /Selected project skill: bro/);
        calls.push({ text, rewritten, skillInputs: inputs });
        return rewritten;
      },
      close() {},
    }),
  };
  return calls;
}

export function messageMenu(page) {
  return page.locator('[data-chat-message-menu]:popover-open');
}

function clipboardText(page) {
  return page.evaluate(() => navigator.clipboard.readText());
}

async function copySelectedMessage(page, button, expected, poll, label) {
  await page.evaluate(() => navigator.clipboard.writeText('Previous clipboard contents'));
  await button.click();
  return poll(
    () => clipboardText(page),
    (text) => text === expected,
    label + ' copied the wrong message.'
  );
}

async function messageCopyActions({ page, message, source, poll, actions }) {
  const inline = message
    .getByRole('button', { name: /^(Dictate|Bro|Copy|Explain simply)$/, includeHidden: true })
    .and(message.locator('button:not([data-chat-message-menu] button)'));
  assert.equal(await inline.count(), 0, 'Message has an inline action.');
  const hoverCopy = message.getByRole('button', { name: 'Copy message', exact: true, includeHidden: true });
  const body = message.locator('[data-chat-body]');
  const copyVisible = () =>
    hoverCopy.evaluate((node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  await page.mouse.move(0, 0);
  await poll(copyVisible, (visible) => !visible, 'Copy message was visible without hover.');
  await body.hover();
  await poll(copyVisible, Boolean, 'Copy message was hidden on hover.');
  const hoverClipboard = await copySelectedMessage(page, hoverCopy, source, poll, 'Hover Copy');
  const menu = messageMenu(page);
  assert.equal(await menu.count(), 0, 'Hover Copy opened the message menu.');
  await body.click();
  await menu.waitFor();
  const labels = await menu.getByRole('button').allTextContents();
  assert.deepEqual(labels, actions);
  const menuClipboard = await copySelectedMessage(
    page,
    menu.getByRole('button', { name: 'Copy', exact: true }),
    source,
    poll,
    'Menu Copy'
  );
  await menu.waitFor({ state: 'hidden' });
  return { source, appearsOnHover: true, hoverClipboard, menuClipboard, actions: labels };
}

export async function assertChatMessageActions({
  page,
  log,
  prompt,
  source,
  rewritten,
  laterReply,
  poll,
  screenshot,
  name,
}) {
  const user = log.locator('article.user').filter({ hasText: prompt });
  const assistant = log.locator('article.assistant').filter({ hasText: source });
  const later = log.locator('article.assistant').filter({ hasText: laterReply });
  await later.waitFor();
  const userCopy = await messageCopyActions({ page, message: user, source: prompt, poll, actions: ['Copy'] });
  const assistantCopy = await messageCopyActions({
    page,
    message: assistant,
    source,
    poll,
    actions: ['Copy', 'Explain simply'],
  });
  const body = assistant.locator('[data-chat-body]');
  const menu = messageMenu(page);
  await body.click();
  await screenshot(name + '-message-menu');
  await menu.getByRole('button', { name: 'Explain simply', exact: true }).click();
  const explanation = await poll(
    () => body.innerText(),
    (text) => text.trim() === rewritten,
    'The selected reply did not display its Bro rewrite.'
  );
  const laterBody = await later.locator('[data-chat-body]').innerText();
  assert.equal(laterBody.trim(), laterReply);
  await screenshot(name + '-message-explanation');
  return {
    user: userCopy,
    assistant: { ...assistantCopy, explanation: explanation.trim() },
    laterReply: laterBody.trim(),
  };
}
