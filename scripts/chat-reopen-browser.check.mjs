import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';

const command = ['node', '--test', 'scripts/chat-reopen-browser.check.mjs'];
const title = 'Harbour survey';
const phrase = 'red lighthouse';
const followUp = 'What did we decide?';
const context = 'Use the east jetty.';

function installAgent(service, activity) {
  const discuss = new ProjectDiscuss(service, {
    flows: () => service.flows,
    modelSettings: () => ({
      defaults: { model: 'fixture', effort: 'high' },
      models: [{ id: 'fixture', name: 'Fixture' }],
      efforts: ['high'],
    }),
    skills: async () => [],
    createProvider: () => ({
      async turn(session, message) {
        const saved = readFileSync(session.contextPath, 'utf8');
        activity.push({ conversation: session.id, thread: session.threadId, saved, text: message.text });
        return { text: 'Survey reply: ' + saved };
      },
      answer() {
        activity.push('approval');
      },
      steer() {
        activity.push('steer');
      },
      close() {},
    }),
  });
  service.projectDiscuss = discuss;
  return discuss;
}

async function restart(host, page, activity) {
  const { port } = host.server.address();
  const { root } = host.service;
  await stop(host);
  host.service = new FactoryUI(root);
  await ensureProjectStores(host.service);
  const discuss = installAgent(host.service, activity);
  host.server = createFactoryServer(host.service, { projectAccountOrigin: '' });
  host.server.listen(port, '127.0.0.1');
  await once(host.server, 'listening');
  await page.reload();
  await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
  return discuss;
}

async function stop({ service, server }) {
  server.closeAllConnections();
  if (server.listening) await new Promise((done) => server.close(done));
  service.close();
}

function seed(discuss) {
  const other = discuss.createSession('other', {}, { title });
  other.draft.text = 'Keep this other draft';
  discuss.save(other);
  const chat = discuss.createSession('original', {}, { title });
  const attach = (name, data) => discuss.attachments(chat.id, [{ name, data: Buffer.from(data).toString('base64') }]);
  chat.threadId = 'fixture-' + randomUUID();
  chat.contextPath = join(discuss.service.root, '.issues', 'survey-context.txt');
  writeFileSync(chat.contextPath, context);
  chat.messages = Array.from({ length: 40 }, (_, index) => ({
    id: randomUUID(),
    createdAt: chat.createdAt,
    role: index % 2 ? 'assistant' : 'user',
    text: index === 2 ? 'Check the ' + phrase : 'Survey log ' + index,
    attachments: index === 2 ? attach('sent.txt', 'Tide table') : [],
  }));
  chat.draft = { text: 'Unsent notes\n  for tomorrow', attachments: attach('draft.txt', 'Chart notes') };
  discuss.save(chat);
  return { chat, other: discuss.read(other.id) };
}

function reopen(page, conversationId) {
  const { origin } = new URL(page.url());
  return page.request.post(origin + '/api/project-discuss-action', {
    headers: { origin, 'X-Factory-Action': 'manual' },
    data: { action: 'reopen', conversationId },
  });
}

async function checkRevocation(page, discuss, id) {
  for (const key of ['projectId', 'operatorId']) {
    discuss.change(id, (s) => {
      s.executionConnection = { [key]: 'different' };
    });
    const denied = await reopen(page, id);
    assert.equal(denied.status(), 400);
    assert.match(await denied.text(), /unavailable/i);
    assert.ok(discuss.read(id).closedAt);
    discuss.change(id, (s) => {
      delete s.executionConnection;
    });
  }
}

const tabFor = (page, id) => page.locator('[data-discuss-conversation="' + id + '"]');

async function verifyFocus(page, chat) {
  const tab = tabFor(page, chat.id);
  await tab.and(page.locator(':focus[aria-selected="true"]')).waitFor();
  assert.equal(await tab.count(), 1);
  const message = page.locator('#discuss-messages [data-discuss-message="' + chat.messages[2].id + '"]');
  await message.waitFor();
  assert.ok(
    await message.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })
  );
}

async function recover(page, discuss, chat) {
  const result = page.locator('[data-search-chat="' + chat.id + '"]');
  const control = page.locator('[data-reopen-chat="' + chat.id + '"]');
  await page.locator('#issue-search').fill(phrase);
  await result.click();
  await page.locator('#chat-search-history mark').first().waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#issue-search:focus').waitFor();
  assert.ok(discuss.read(chat.id).closedAt);
  await checkRevocation(page, discuss, chat.id);
  await result.focus();
  await page.keyboard.press('Tab');
  assert.ok(await control.evaluate((node) => node === document.activeElement));
  return captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Press Enter on Reopen beside the closed Harbour survey chat.',
      expected: 'The original tab is focused at the red lighthouse message with the unsent draft intact.',
      async act() {
        await control.press('Enter');
        await verifyFocus(page, chat);
        await control.waitFor({ state: 'detached' });
        assert.doesNotMatch(await result.innerText(), /Closed/i);
        assert.equal(await page.locator('#discuss-draft').inputValue(), chat.draft.text);
      },
    },
  ]);
}

async function checkFiles(page) {
  assert.equal(await page.locator('#project-discuss .discuss-attachment img').count(), 0);
  for (const [name, contents] of [
    ['sent.txt', 'Tide table'],
    ['draft.txt', 'Chart notes'],
  ]) {
    const url = await page.getByRole('link', { name, exact: true }).getAttribute('href');
    const response = await page.request.get(new URL(url, page.url()).href);
    assert.equal(await response.text(), contents);
  }
}

async function missingThread(page, discuss) {
  const lost = discuss.createSession('lost', {}, { title });
  lost.threadId = 'anthropic:' + randomUUID();
  lost.messages = [
    { id: randomUUID(), role: 'user', text: 'Lost compass', createdAt: lost.createdAt, attachments: [] },
  ];
  lost.draft.text = 'Recover this draft';
  discuss.save(lost);
  discuss.closeConversation(lost);
  await page.locator('#issue-search').fill('Lost compass');
  const control = page.locator('[data-reopen-chat="' + lost.id + '"]');
  await control.waitFor();
  assert.ok((await reopen(page, lost.id)).ok());
  const before = discuss.read(lost.id);
  await control.click();
  await tabFor(page, lost.id).and(page.locator(':focus[aria-selected="true"]')).waitFor();
  await page
    .getByText(/original agent thread is unavailable/i)
    .first()
    .waitFor();
  assert.equal(await page.locator('#discuss-draft').inputValue(), lost.draft.text);
  assert.deepEqual(discuss.read(lost.id), before);
  assert.equal(before.threadId, lost.threadId);
  assert.deepEqual(before.messages, lost.messages);
  assert.equal(await tabFor(page, lost.id).count(), 1);
}

test('Reopen restores the matching chat across server restarts without agent activity', async (t) => {
  const host = await flowChromeFixture(t);
  const activity = [];
  copyFileSync('.issues/triage-labels.md', join(host.service.root, '.issues/triage-labels.md'));
  await ensureProjectStores(host.service);
  const initial = installAgent(host.service, activity);
  const { chat, other } = seed(initial);
  const page = await host.browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(7000);
  await page.goto('http://127.0.0.1:' + host.server.address().port);
  await initial.action({ action: 'close', conversationId: chat.id });
  try {
    const discuss = await restart(host, page, activity);
    const recording = await recover(page, discuss, chat);
    await checkFiles(page);
    const restored = discuss.read(chat.id);
    assert.equal(restored.id, chat.id);
    assert.deepEqual(restored.messages, chat.messages);
    assert.deepEqual(restored.draft, chat.draft);
    assert.deepEqual(discuss.read(other.id), other);
    const repeat = await reopen(page, chat.id);
    const view = await repeat.json();
    assert.equal(view.selected.id, chat.id);
    assert.equal(view.conversations.filter((c) => c.id === chat.id).length, 1);
    assert.deepEqual(discuss.read(chat.id), restored);
    const recoveryActivity = activity.slice();
    assert.deepEqual(recoveryActivity, []);
    await page.locator('#discuss-draft').fill(followUp);
    await page.locator('#discuss-send').click();
    await page
      .locator('#discuss-messages')
      .getByText('Survey reply: ' + context)
      .waitFor();
    assert.deepEqual(activity, [{ conversation: chat.id, thread: chat.threadId, saved: context, text: followUp }]);
    const again = await restart(host, page, activity);
    await tabFor(page, chat.id).waitFor();
    assert.equal(await tabFor(page, chat.id).getAttribute('aria-selected'), 'true');
    assert.ok(!again.read(chat.id).closedAt);
    await missingThread(page, again);
    assert.equal(activity.length, 1);
    assert.deepEqual(again.read(other.id), other);
    mkdirSync('.issues/evidence', { recursive: true });
    writeFileSync(
      '.issues/evidence/chat-reopen.json',
      JSON.stringify({ walkthroughs: [{ ...recording, command }], activity, recoveryActivity, restored })
    );
  } finally {
    await stop(host);
  }
});
