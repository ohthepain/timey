import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { openAiOperator } from './factory-ui/openai-operator.mjs';
import { ProjectDiscuss, searchChats } from './factory-ui/project-discuss.mjs';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';

const title = 'Coastal survey';
const reportTitle = title + ' · İstanbul report';
const passage = 'Our group is ready to share the latest İstanbul report';
const phrase = 'amber lighthouse';
const label = 'Search notes, issues and chats';
const command = ['node', '--test', 'scripts/chat-search-browser.check.mjs'];

function savedChats(service) {
  const discuss = new ProjectDiscuss(service, {
    flows: () => service.flows,
    modelSettings: () => ({
      defaults: { model: 'fixture', effort: 'high' },
      models: [{ id: 'fixture', name: 'Fixture' }],
      efforts: ['high'],
    }),
  });
  service.projectDiscuss = discuss;
  const open = discuss.save(discuss.createSession('open', {}, { title: reportTitle }));
  const old = discuss.createSession('old', {}, { title });
  const attachments = discuss.attachments(old.id, [
    { name: 'map.txt', data: Buffer.from('Trail map').toString('base64') },
  ]);
  const messages = Array.from({ length: 50 }, (_, index) => ({
    id: randomUUID(),
    role: index % 2 ? 'assistant' : 'user',
    text: 'Survey entry ' + index,
    createdAt: old.createdAt,
    attachments: [],
  }));
  messages[22].text = 'Earlier: ' + passage;
  Object.assign(messages[21], { text: 'Follow the trail past the ' + phrase + '.', attachments });
  discuss.save({ ...old, closedAt: old.createdAt, messages, draft: { text: 'Unsent directions', attachments } });
  return { discuss, open, old, attachment: attachments[0].path };
}

async function checkAccess({ discuss, old }, service, page) {
  const restricted = discuss.save({
    ...discuss.createSession('private', {}, { title: 'Private cove' }),
    creator: 'alice',
    executionConnection: { operatorId: 'alice' },
    messages: [{ id: randomUUID(), role: 'user', text: 'Hidden inlet' }],
    closedAt: old.createdAt,
  });
  await openAiOperator.run({ operatorId: 'alice' }, async () => {
    const hits = await searchChats(discuss, new URLSearchParams({ q: 'Hidden inlet' }));
    assert.equal(hits[0].id, restricted.id);
  });
  const other = new ProjectDiscuss({ root: join(service.root, 'other') });
  const search = (source, params) => searchChats(source, new URLSearchParams(params));
  await openAiOperator.run({ operatorId: 'bob' }, async () => {
    for (const q of ['Private cove', 'Hidden inlet']) assert.deepEqual(await search(discuss, { q }), []);
    await assert.rejects(async () => search(discuss, { conversation: restricted.id }), /unavailable/i);
  });
  assert.deepEqual(await search(other, { q: phrase }), []);
  await assert.rejects(async () => search(other, { conversation: old.id }), /unavailable/i);
  const api = new URL('/api/chat-search', page.url());
  api.searchParams.set('q', 'Hidden inlet');
  assert.deepEqual(await (await page.request.get(api.href)).json(), []);
  api.search = new URLSearchParams({ conversation: restricted.id }).toString();
  const denied = await page.request.get(api.href);
  assert.equal(denied.status(), 400);
  assert.doesNotMatch(await denied.text(), /Hidden inlet|Private cove/);
}

async function keyboardSelect(search, query, result) {
  await search.fill(query);
  await result.waitFor();
  await search.press('Tab');
  assert.ok(await result.evaluate((node) => node === document.activeElement));
  await result.press('Enter');
}
async function checkNavigation(page, search, issue) {
  await keyboardSelect(search, 'Seacliff', page.locator('[data-search-note]'));
  const note = page.locator('#local-note-text');
  await note.waitFor();
  assert.ok(await note.evaluate((node) => node === document.activeElement));
  assert.equal(await note.inputValue(), 'Seacliff reminder');
  await page.locator('#local-note-edit-cancel').click();
  await keyboardSelect(search, 'Harbour', page.locator('[data-search-issue]'));
  await page.getByRole('heading', { name: issue.title, exact: true }).waitFor();
  assert.equal(await search.inputValue(), '');
  assert.ok(await page.locator('#sidebar-search-results').isHidden());
}

async function checkChats(page, search, old, open) {
  const rows = page.locator('[data-search-chat]');
  await search.fill(title);
  await rows.nth(1).waitFor();
  const active = page.locator('[data-search-chat="' + open.id + '"]');
  assert.match(await active.innerText(), /Chat.*Coastal survey/is);
  assert.doesNotMatch(await active.innerText(), /closed/i);
  const closed = page.locator('[data-search-chat="' + old.id + '"]');
  const preview = page.locator('#chat-search-preview');
  await active.click();
  await preview.locator('h2 mark').waitFor();
  await preview.getByRole('button', { name: 'Close' }).click();
  await page.locator('#issue-search:focus').waitFor();
  await keyboardSelect(search, phrase, closed);
  await preview.locator('mark').waitFor();
  assert.match(await preview.innerText(), /amber lighthouse/);
  await page.keyboard.press('Escape');
  await page.locator('#issue-search:focus').waitFor();
  await page.reload();
  await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
  const screen = page.locator('body');
  return captureTutorial('Factory', [
    {
      screen,
      control: search,
      instruction: 'Search for “amber lighthouse” in the sidebar.',
      expected: 'The closed chat shows the matching passage.',
      async act() {
        await search.click();
        await search.fill(phrase);
        await closed.waitFor();
        assert.equal(await rows.count(), 1);
        const row = await closed.innerText();
        for (const pattern of [/Chat/i, /Closed/i, /Coastal survey/, /amber lighthouse/]) assert.match(row, pattern);
      },
    },
    {
      screen,
      control: closed,
      instruction: 'Select the closed Coastal survey chat.',
      expected: 'The preview shows the older message and its attachment without reopening the chat.',
      async act() {
        await closed.click();
        const mark = preview.locator('mark').first();
        await mark.waitFor();
        assert.match(await mark.innerText(), /amber lighthouse/);
        assert.ok(
          await mark.evaluate(
            (node) =>
              node.checkVisibility() &&
              document
                .elementFromPoint(node.getBoundingClientRect().x + 2, node.getBoundingClientRect().y + 2)
                ?.closest('mark') === node
          )
        );
        const history = await preview.innerText();
        for (const text of ['Survey entry 0', 'map.txt', 'Survey entry 49']) assert.ok(history.includes(text), text);
      },
    },
  ]);
}

async function checkUnicode(page, search, open, old) {
  const screen = page.locator('body');
  const active = page.locator('[data-search-chat="' + open.id + '"]');
  const closed = page.locator('[data-search-chat="' + old.id + '"]');
  const preview = page.locator('#chat-search-preview');
  const close = preview.getByRole('button', { name: 'Close' });
  return captureTutorial('Factory', [
    {
      screen,
      control: search,
      instruction: 'Search for “report” in the sidebar.',
      expected: 'Both chat excerpts preserve “İstanbul report”.',
      async act() {
        await search.click();
        await search.fill('report');
        await active.waitFor();
        assert.equal(await active.locator('span').textContent(), reportTitle);
        assert.equal(await closed.locator('span').textContent(), '…' + passage);
      },
    },
    {
      screen,
      control: active,
      instruction: 'Select the open chat.',
      expected: 'Only “report” is highlighted in the title.',
      async act() {
        await active.click();
        assert.equal(await preview.locator('h2 mark').textContent(), 'report');
        assert.equal(await preview.locator('h2').textContent(), reportTitle);
      },
    },
    {
      screen,
      control: close,
      instruction: 'Close the preview.',
      expected: 'The search results remain available.',
      async act() {
        await close.click();
        assert.ok(await closed.isVisible());
      },
    },
    {
      screen,
      control: closed,
      instruction: 'Select the closed chat.',
      expected: 'Only “report” is highlighted in the message.',
      async act() {
        await closed.click();
        assert.equal(await preview.locator('p mark').textContent(), 'report');
        assert.equal(await preview.locator('p:has(mark)').textContent(), 'Earlier: ' + passage);
      },
    },
  ]);
}

test('Sidebar search previews saved chats and preserves keyboard navigation and access', async (t) => {
  const { service, browser, server, executions } = await flowChromeFixture(t);
  const issue = await savedIssue(service, 'Harbour');
  new LocalNotes(service.root).action({ action: 'create', id: randomUUID(), text: 'Seacliff reminder' });
  const chats = savedChats(service);
  const { discuss, open, old, attachment } = chats;
  const snapshot = () => [open, old].map((chat) => readFileSync(discuss.file(chat.id), 'utf8'));
  const before = snapshot();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(7000);
  const writes = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /discuss-action|flow-action/.test(request.url())) writes.push(request.url());
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.locator('#connection-status').filter({ hasText: 'Live' }).waitFor();
  const search = page.getByRole('searchbox', { name: label, exact: true });
  assert.equal(await search.getAttribute('placeholder'), label);
  await checkAccess(chats, service, page);
  const tutorial = await checkChats(page, search, old, open);
  await page.keyboard.press('Escape');
  const unicode = await checkUnicode(page, search, open, old);
  await page.keyboard.press('Escape');
  await checkNavigation(page, search, issue);
  assert.deepEqual(snapshot(), before);
  assert.equal(readFileSync(attachment, 'utf8'), 'Trail map');
  assert.deepEqual(
    discuss.records().filter((record) => record.id === old.id),
    []
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(executions, []);
  mkdirSync('.issues/evidence', { recursive: true });
  writeFileSync(
    '.issues/evidence/chat-search.json',
    JSON.stringify({
      walkthroughs: [tutorial, unicode].map((recording) => ({ ...recording, command })),
      writes,
      executions,
      unchanged: [open.id, old.id],
    })
  );
});
