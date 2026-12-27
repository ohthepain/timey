import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { FactoryUI } from './factory-ui/service.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import {
  ProjectDiscuss,
  discussChatIndex,
  hideChatNotification,
  recordFixerMessage,
} from './factory-ui/project-discuss.mjs';
import { answerBoss, recordDeliveryMessage } from './factory-ui/boss-chat.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const expiryIssue = '20261227T022146324-e9c1fc7cfafe1a07';

function reply(id, text, role = 'assistant') {
  return { id, text, role, status: 'completed', createdAt: new Date().toISOString() };
}

async function prepare(service, answers, page, url) {
  const issue = await savedIssue(service, 'pending');
  const { coordination } = await ensureProjectStores(service);
  const discuss = new ProjectDiscuss(service, {
    flows: () => service.flows,
    createProvider: () => ({ answer: (_, id) => answers.push(id), close() {} }),
  });
  service.projectDiscuss = discuss;
  const owner = { kind: 'issue', issueId: issue.id };
  const { selected } = await discuss.action(
    { action: 'create', requestId: 'issue-' + issue.id },
    { ownership: owner, title: 'Issue decision' }
  );
  await page.goto(url);
  await page.waitForResponse((response) => response.url().endsWith('/api/chat-index'));
  await onlyPinned(page);
  discuss.change(selected.id, (s) =>
    s.messages.push({ ...reply('decision', 'A destination is needed.'), needsInput: true })
  );
  recordFixerMessage(
    discuss,
    { id: 'recovery', issueId: issue.id, issueTitle: 'Recovery' },
    reply('fix', 'Can you confirm this fix?')
  );
  const project = discuss.projectDiscussion();
  project.messages.push(reply('project', 'Should we continue?'));
  discuss.save(project);
  await recordDeliveryMessage(coordination, {
    attempt: 'needs-input',
    scope: { kind: 'project', conversation: project.id },
    summary: 'Please approve this delivery.',
    operation: '/?issue=' + issue.id,
  });
  const note = await discuss.prepareNote({ id: 'questions', text: 'A very long title for the discussion '.repeat(6) });
  const id = note.selected.id;
  discuss.change(id, (s) =>
    s.approvals.push(
      { requestId: 'question', params: { questions: [{ id: 'dest', question: 'Where?' }] } },
      { requestId: 'permission', params: { reason: 'Run the check?' } }
    )
  );
  discuss.active.set(id, { controller: new AbortController(), issueDecisionRequests: new Map() });
  await discuss.prepareNote({ id: 'ordinary', text: 'Newest ordinary chat' });
  return { discuss, coordination, issueId: selected.id, owner: issue.id, noteId: id };
}

async function onlyPinned(page) {
  await page.locator('#sidebar-chat-list a').first().waitFor({ state: 'detached' });
  assert.deepEqual(await page.locator('#sidebar-chats a').allTextContents(), ['Project Discussion', 'The Boss']);
}

async function sidebarLayout(page) {
  await page.addStyleTag({ content: '#sidebar-chats { width: 210px; }' });
  const buttons = page.locator('#sidebar-chats .warning');
  await buttons.nth(4).waitFor();
  assert.deepEqual(await page.locator('#sidebar-chat-shortcuts a').allTextContents(), [
    'Project Discussion',
    'The Boss',
  ]);
  const layout = await buttons.evaluateAll((nodes) =>
    nodes.map((button) => {
      const title = button.parentElement.querySelector('span');
      return {
        right: button.getBoundingClientRect().right,
        fits:
          button.scrollWidth <= button.clientWidth &&
          button.getBoundingClientRect().right <= button.closest('nav').getBoundingClientRect().right,
        ellipsis: title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis',
        color: getComputedStyle(button).backgroundColor,
      };
    })
  );
  assert.equal(new Set(layout.map((row) => row.right)).size, 1);
  assert.ok(
    layout.every((row) => row.fits && row.color !== 'rgba(0, 0, 0, 0)'),
    JSON.stringify(layout)
  );
  assert.ok(layout.some((row) => row.ellipsis));
  assert.equal(await page.locator('#sidebar-chat-list a').count(), 3);
  return layout;
}

async function visitFlags(page) {
  const rows = page.locator('[data-chat-input-row]');
  for (const [name, message] of [
    ['Project Discussion', 'project'],
    ['The Boss', null],
    ['Issue decision', 'decision'],
    ['Fixer', 'fix'],
  ]) {
    await rows.filter({ hasText: name }).getByRole('button').click();
    const key = message ?? new URL(page.url()).searchParams.get('operation');
    const target = page.locator(`[data-discuss-message="${key}"]:visible`);
    await target.waitFor();
    assert.ok(await target.evaluate((node) => node === document.activeElement), name);
  }
}

async function answerNote(page, answers) {
  const note = page.locator('[data-chat-input-row]').filter({ hasText: 'A very long' }).getByRole('button');
  await note.click();
  const question = page.locator('#discuss-approvals [data-discuss-answer="question"]');
  await question.waitFor();
  assert.ok(await question.evaluate((node) => node === document.activeElement));
  await page.locator('#sidebar-chat-shortcuts a').first().click();
  await page.locator('[data-discuss-message="project"]').waitFor();
  await note.click();
  await inboxScreenshot(page, 'question');
  await question.locator('input').fill('Here');
  await question.getByRole('button').click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(answers, ['question']);
  await page.reload();
  await note.waitFor();
  const control = page.locator('[data-discuss-approval="permission"]').first();
  await control.waitFor();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'Answer the last request in the local note.',
        expected: 'The note disappears from Chats while the conversation stays open.',
        async act() {
          await control.click();
          await note.waitFor({ state: 'detached' });
          assert.equal(await page.locator('#sidebar-chat-list a').count(), 2);
        },
      },
    ],
    expiryIssue
  );
  assert.deepEqual(answers, ['question', 'permission']);
}

test('Questions, approvals and decisions stay pinned or prioritized until answered', async (t) => {
  const { browser, server, service } = await flowChromeFixture(t);
  const answers = [];

  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { discuss, coordination, issueId, owner, noteId } = await prepare(
    service,
    answers,
    page,
    origin + '/?projectTab=boss'
  );
  t.diagnostic(JSON.stringify(await sidebarLayout(page)));
  await inboxScreenshot(page.locator('#sidebar-chats'), 'flagged');
  discuss.change(issueId, (s) =>
    s.messages.push(reply('context-request', '$catch-up', 'user'), reply('summary', 'Here is the current status.'))
  );
  await page.reload();
  await visitFlags(page);
  await answerNote(page, answers);
  discuss.change(issueId, (s) => s.messages.push(reply('answer', 'Yes', 'user')));
  discuss.change('project-discussion', (s) => s.messages.push(reply('proceed', 'Yes', 'user')));
  await answerBoss(
    coordination,
    { kind: 'project', conversation: 'project-discussion' },
    { ...reply('response', '@boss approved', 'user'), identity: { name: 'You', icon: 'chat_notes.png' } }
  );
  const chats = await discussChatIndex(discuss);
  assert.ok(
    chats.every((chat) => !chat.input),
    JSON.stringify(chats)
  );
  assert.deepEqual(
    chats.map((chat) => chat.updatedAt),
    chats
      .map((chat) => chat.updatedAt)
      .sort()
      .reverse()
  );
  await onlyPinned(page);
  await page.locator('#sidebar-chats .warning').first().waitFor({ state: 'detached' });
  await page.goto(origin + '/?issue=' + owner + '&chat=issue');
  await page.locator('[data-discuss-message="answer"]').waitFor();
  await page.getByRole('navigation', { name: 'Issue conversations' }).getByRole('link', { name: /Fixer/ }).click();
  await page.locator('[data-discuss-message="fix"]').waitFor();
  await page.goto(origin + '/?projectTab=discuss&conversation=' + noteId);
  await page
    .locator('#discuss-messages')
    .getByText(/A very long title/)
    .waitFor();
  await onlyPinned(page);
});

const postpone = 'Postpone for 24 hours';
const day = 86_400_000;

function flag(page, name) {
  return page.locator('[data-chat-input-row]').filter({ hasText: name }).getByRole('button', { name: 'Needs input' });
}

async function hideFlag(page, name, action, pinned) {
  const screen = page.locator('body');
  const control = flag(page, name);
  const menu = page.getByRole('menu');
  const choice = menu.getByText(action, { exact: true });
  const expected = pinned ? 'The chat stays pinned without its flag.' : 'The chat disappears from the sidebar.';
  return captureTutorial(
    'Factory',
    [
      {
        screen,
        control,
        instruction: 'Right-click Needs input beside ' + name + '.',
        expected: 'Dismiss and Postpone for 24 hours appear.',
        async act() {
          const url = page.url();
          await control.click({ button: 'right' });
          await menu.getByText('Dismiss', { exact: true }).waitFor();
          await menu.getByText(postpone, { exact: true }).waitFor();
          assert.equal(page.url(), url);
        },
      },
      {
        screen,
        control: choice,
        instruction: 'Choose ' + action + '.',
        expected,
        async act() {
          await choice.click();
          await control.waitFor({ state: 'detached' });
          assert.equal(await page.locator('#sidebar-chats a').filter({ hasText: name }).count(), Number(pinned));
        },
      },
    ],
    expiryIssue
  );
}

async function loadIndex(page, url) {
  const navigation = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame());
  const index = navigation.then(() => page.waitForResponse('**/api/chat-index'));
  if (url) await page.goto(url);
  else await page.reload();
  return (await index).json();
}

async function hideRequests(page) {
  const before = Date.now();
  const walkthroughs = [
    await hideFlag(page, 'Project Discussion', postpone, true),
    await hideFlag(page, 'The Boss', 'Dismiss', true),
    await hideFlag(page, 'Fixer', postpone, false),
    await hideFlag(page, 'Issue decision', postpone, false),
    await hideFlag(page, 'A very long', 'Dismiss', false),
    await hideFlag(page, 'Temporary request', postpone, false),
  ];
  const after = Date.now();
  const entries = await loadIndex(page);
  await onlyPinned(page);
  assert.equal(await page.locator('#sidebar-chats .warning').count(), 0);
  const deadlines = Object.fromEntries(
    entries.filter((chat) => chat.input).map(({ input }) => [input.id, input.hiddenUntil])
  );
  assert.equal(Object.keys(deadlines).length, 6);
  assert.equal(deadlines.question, null);
  assert.equal(entries.find((chat) => chat.kind === 'boss').input.hiddenUntil, null);
  for (const id of ['project', 'fix', 'decision', 'temporary']) {
    assert.ok(deadlines[id] >= before + day && deadlines[id] <= after + day);
  }
  return { walkthroughs, deadlines };
}

async function checkHidden(page, deadlines, url) {
  const entries = await loadIndex(page, url);
  for (const [id, until] of Object.entries(deadlines)) {
    assert.equal(entries.find((chat) => chat.input?.id === id)?.input.hiddenUntil, until, id);
  }
  await onlyPinned(page);
  assert.equal(await page.locator('#sidebar-chats .warning').count(), 0);
}

async function restartedPages({ service, server }, pages, deadlines, clock) {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  service.close();
  const fresh = new FactoryUI(service.root);
  await ensureProjectStores(fresh);
  const replacement = createFactoryServer(fresh, { projectAccountOrigin: '' });
  replacement.listen(0, '127.0.0.1');
  await once(replacement, 'listening');
  try {
    const url = 'http://127.0.0.1:' + replacement.address().port + '/?projectTab=boss';
    for (const page of pages) await checkHidden(page, deadlines, url);
    const discuss = fresh.projectDiscuss;
    const entries = await discussChatIndex(discuss);
    const chatId = (id) => entries.find((chat) => chat.input?.id === id).id;
    discuss.change(chatId('decision'), (s) => s.messages.push(reply('new-decision', 'What is the new destination?')));
    discuss.change(chatId('question'), (s) =>
      s.approvals.push({
        requestId: 'next',
        notificationId: 'new-generation',
        params: { reason: 'Run another check?' },
      })
    );
    discuss.change(chatId('temporary'), (s) => s.messages.push(reply('done', 'Yes', 'user')));
    clock.setTime(deadlines.project - 2000);
    for (const page of pages) {
      const current = await loadIndex(page);
      assert.equal(current.find((chat) => chat.input?.id === 'project').input.remainingMs, 2000);
      await checkChanges(page, current, chatId);
    }
    clock.setTime(deadlines.project - 1);
    for (const page of pages) {
      await page.clock.fastForward(1999);
      assert.equal(await flag(page, 'Project Discussion').count(), 0);
    }
    clock.setTime(deadlines.project);
    for (const page of pages) {
      await page.clock.fastForward(1);
      await flag(page, 'Project Discussion').waitFor();
    }
    clock.setTime(deadlines.temporary);
    for (const page of pages) {
      await checkChanges(page, await loadIndex(page), chatId);
      await flag(page, 'Fixer').waitFor();
      assert.equal(await page.locator('#sidebar-chats .warning').count(), 4);
    }
  } finally {
    replacement.closeAllConnections();
    await new Promise((done) => replacement.close(done));
    fresh.close();
  }
}

async function checkChanges(page, current, chatId) {
  const pending = (id) => current.find((entry) => entry.id === chatId(id)).input?.id;
  assert.equal(pending('temporary'), undefined);
  assert.equal(pending('decision'), 'new-decision');
  assert.equal(pending('question'), 'next');
  for (const name of ['Issue decision', 'A very long']) await flag(page, name).waitFor();
  assert.equal(await flag(page, 'The Boss').count(), 0);
  assert.equal(await flag(page, 'Temporary request').count(), 0);
}

test('Chat notification choices persist across restart and expire only for the pending request', async (t) => {
  const fixture = await flowChromeFixture(t);
  const { service, server, browser, executions } = fixture;
  const answers = [];
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const behind = await browser.newPage();
  behind.setDefaultTimeout(10000);
  await page.clock.install({ time: Date.now() + 2 * day });
  await behind.clock.install({ time: Date.now() - 2 * day });
  const { discuss, noteId } = await prepare(
    service,
    answers,
    page,
    'http://127.0.0.1:' + server.address().port + '/?projectTab=boss'
  );
  const { selected } = await discuss.prepareNote({ id: 'temporary', text: 'Temporary request' });
  discuss.change(selected.id, (s) => s.messages.push(reply('temporary', 'Is this still needed?')));
  await loadIndex(behind, page.url());
  await flag(behind, 'Project Discussion').waitFor();
  const approvals = discuss.read(noteId).approvals;
  const { walkthroughs, deadlines } = await hideRequests(page);
  assert.deepEqual(discuss.read(noteId).approvals, approvals);
  assert.deepEqual(answers, []);
  assert.deepEqual(executions, []);
  await flag(behind, 'Project Discussion').waitFor({ state: 'detached' });
  const pages = [page, behind];
  for (const contextPage of pages) {
    await contextPage.clock.pauseAt(await contextPage.evaluate(() => Date.now() + 60000));
    await checkHidden(contextPage, deadlines);
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await restartedPages(fixture, pages, deadlines, t.mock.timers);
  const command = ['node', '--test', 'scripts/sidebar-chat-input.check.mjs'];
  await mkdir('.issues/evidence', { recursive: true });
  await writeFile(
    '.issues/evidence/chat-proof.json',
    JSON.stringify({ deadlines, walkthroughs: walkthroughs.map((recording) => ({ ...recording, command })) })
  );
});

test('A repeated workflow question belongs to the new attempt even when the decision ID is reused', async (t) => {
  const { service, executions } = await flowChromeFixture(t);
  const { flows } = service;
  const issue = await savedIssue(service, 'repeat');
  const discuss = new ProjectDiscuss(service, { flows: () => flows });
  const pending = async () => (await discussChatIndex(discuss)).find((entry) => entry.owner === issue.id).input;
  async function ask(id) {
    const flow = flows.read(flows.selected(issue.id));
    const work = flow.blocks.find((block) => block.kind === 'work');
    work.attempts.push({
      id,
      status: 'blocked',
      blocker: 'human-input',
      summary: 'Should we keep or archive reports?',
    });
    await flows.store.save(flow, flow.revision);
    return pending();
  }
  const first = await ask('first');
  const choice = { notificationKey: first.notificationKey, action: 'postpone' };
  const saved = await hideChatNotification(discuss, choice);
  assert.deepEqual(await hideChatNotification(discuss, choice), saved);
  assert.equal((await pending()).hiddenUntil, saved.hiddenUntil);
  const second = await ask('second');
  assert.equal(second.id, first.id);
  assert.equal(second.hiddenUntil, undefined);
  await assert.rejects(hideChatNotification(discuss, choice), /request has changed/);
  assert.deepEqual(await pending(), second);
  assert.deepEqual(executions, []);
});
