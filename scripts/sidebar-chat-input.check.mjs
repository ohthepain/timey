import { captureTutorial } from './capture-tutorial.mjs';
import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flowChromeFixture, savedIssue } from './flow-chrome-fixture.mjs';
import { ProjectDiscuss, discussChatIndex, recordFixerMessage } from './factory-ui/project-discuss.mjs';
import { answerBoss, recordDeliveryMessage } from './factory-ui/boss-chat.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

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
  await captureTutorial('Factory', [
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
  ]);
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
