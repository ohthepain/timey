import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { assertChatHeaderHidden } from './flow-browser-chat-style.mjs';
import { importBrowserIssue } from './flow-browser-fixture.mjs';

async function send(page, prefix, text) {
  await page.locator('#' + prefix + 'discuss-draft').fill(text);
  await page.locator('#' + prefix + 'discuss-send').click();
}

function sidebarChat(page, title) {
  return page.locator('#sidebar-chat-list').getByRole('link', { name: title, exact: true });
}

async function prepareChatOwners(service, folder, runId) {
  await service.flows.action({ action: 'create-folder', name: folder });
  const { issue } = await service.flows.action({
    action: 'capture',
    requestId: randomUUID(),
    description: 'Boss coordination browser fixture',
    folder,
    storageProfile: 'default',
  });
  const overnight = service.flows.overnight;
  overnight.save({
    id: runId,
    project: true,
    strategy: 'same-blast-radius',
    status: 'completed',
    issues: [{ id: issue.id, title: issue.title, status: 'completed' }],
  });
  const night = await service.projectDiscuss.action(
    { action: 'create', requestId: runId },
    { ownership: { kind: 'night', runId }, title: 'Boss browser Night Run' }
  );
  return { issue, runId, night: night.selected.id };
}

async function prepareChats(service) {
  const owners = await prepareChatOwners(service, 'Boss fixture', 'boss-browser-night');
  for (let index = 1; index <= 6; index++) {
    await service.projectDiscuss.prepareNote({ id: 'boss-browser-note-' + index, text: 'Older note ' + index });
  }
  const note = await service.projectDiscuss.prepareNote({ id: 'boss-browser-note', text: 'Boss browser note.' });
  return { ...owners, note: note.selected.id };
}

async function sidebarDisclosure(page, poll, screenshot) {
  const chats = page.locator('#sidebar-chats summary');
  const caret = chats.locator('.folder-disclosure');
  const rotation = () => caret.evaluate((node) => getComputedStyle(node, '::before').transform);
  assert.notEqual(await rotation(), 'none');
  await chats.click();
  await poll(rotation, (value) => value === 'none', 'The collapsed caret did not point right.');
  assert.equal(await sidebarChat(page, 'Project Discussion').isVisible(), false);
  await chats.press('Enter');
  await poll(rotation, (value) => value !== 'none', 'The expanded caret did not point down.');

  const nav = page.locator('#sidebar-chat-list');
  const links = nav.getByRole('link');
  const more = nav.getByRole('button', { name: 'Show more', exact: true });
  await more.waitFor();
  assert.equal(await links.count(), 8);
  assert.deepEqual((await links.allTextContents()).slice(0, 2), ['Project Discussion', 'The Boss']);
  assert.ok((await links.filter({ hasText: 'Note: Older note' }).count()) < 6);
  assert.equal(await more.locator('img').count(), 0);
  await screenshot('sidebar-chats');
  await more.press('Enter');
  assert.equal(await more.count(), 0);
  assert.equal(await links.filter({ hasText: 'Note: Older note' }).count(), 6);
  assert.equal(await sidebarChat(page, 'Boss browser Night Run').count(), 0);
  assert.equal(await links.nth(8).evaluate((node) => node === document.activeElement), true);
}

async function identityProof(page, service, poll) {
  const conversation = 'project-discussion';
  for (const [skill, question, speaker] of [
    ['poteto-mode', 'Poteto identity fixture', 'Poteto Mode'],
    ['hillclimb', 'Hill Climb identity fixture', 'Hill Climb'],
  ]) {
    await service.projectDiscuss.action({
      action: 'send',
      conversationId: conversation,
      text: question,
      settings: { skills: [skill] },
    });
    await page.locator('#discuss-messages').getByText(speaker, { exact: true }).waitFor();
    await poll(
      () => service.projectDiscuss.read(conversation).status,
      (status) => status === 'idle',
      'Fixture reply did not finish.'
    );
  }
  await page.reload();
  const log = page.locator('#discuss-messages');
  await log.getByText('Hill Climb', { exact: true }).waitFor();
  const identities = await log.locator('article.assistant[data-speaker]').evaluateAll((entries) =>
    entries.map((entry) => ({
      name: entry.querySelector('strong').textContent,
      icon: entry.querySelector('[data-speaker-icon]').getAttribute('src'),
      iconLoaded: entry.querySelector('img').naturalWidth > 0,
      bubble: getComputedStyle(entry).backgroundColor,
      tail: getComputedStyle(entry, '::before').borderRightColor,
    }))
  );
  assert.deepEqual(
    identities.map(({ name, icon }) => [name, icon.split('/').at(-1)]),
    [
      ['Poteto Mode', 'chat_potato.png'],
      ['Hill Climb', 'chat_hill-climb.png'],
    ]
  );
  assert.ok(identities.every(({ iconLoaded, bubble, tail }) => iconLoaded && bubble === tail));
  return identities;
}

async function observeBossWake(store, watcher, sendMessage) {
  const release = Promise.withResolvers();
  const original = store.commit;
  store.commit = async function (id, ...args) {
    if (id.startsWith('boss/messages/') && id.endsWith('/complete')) await release.promise;
    return original.call(this, id, ...args);
  };
  try {
    await sendMessage();
    const status = watcher.locator('#boss-status');
    await status.getByText('Awake', { exact: true }).waitFor();
    return status.textContent();
  } finally {
    store.commit = original;
    release.resolve();
  }
}

async function issueMirror(page, fixture, wake) {
  await page.goto('/?issue=' + encodeURIComponent(fixture.issue.id) + '&chat=issue');
  const awake = await wake(() => send(page, 'issue-', '@boss status from the issue'));
  const issue = page.locator('#issue-discuss-messages');
  await issue.getByRole('link', { name: 'Coordination outcome' }).waitFor();
  const issueOutcome = await issue.getByRole('link', { name: 'Coordination outcome' }).getAttribute('href');
  const query = new URLSearchParams({ issue: fixture.issue.id, chat: 'issue' });
  const issueLink = page.locator(`#sidebar-chat-list a[href$="?${query}"]`);
  await issueLink.waitFor();
  assert.equal(await issueLink.textContent(), 'Issue Discuss');
  await page.goto('/?' + new URLSearchParams({ projectTab: 'night', run: fixture.runId, nightChat: fixture.night }));
  const night = page.locator('#night-discuss-messages');
  await night.getByRole('link', { name: 'Coordination outcome' }).waitFor();
  assert.equal(await night.getByRole('link', { name: 'Coordination outcome' }).getAttribute('href'), issueOutcome);
  await page.reload();
  await night.getByText('@boss status from the issue', { exact: true }).waitFor();
  return { issueOutcome, awake };
}

async function checkBossSettings(page) {
  await page.goto('/?projectTab=admin#boss-settings');
  const settings = page.locator('#boss-settings');
  const targets = settings.getByRole('combobox', { name: 'Managed target' });
  await targets.locator('option[value="recent"]').waitFor({ state: 'attached' });
  assert.equal(await targets.locator('option[value="HEAD"], option[value="same-tip"]').count(), 0);
  const [target, reason, morning] = await Promise.all([
    targets.boundingBox(),
    settings.getByLabel('Reason', { exact: true }).boundingBox(),
    settings.getByLabel('Morning handoff', { exact: true }).boundingBox(),
  ]);
  assert.ok(target.y < reason.y && reason.y < morning.y);
  await targets.selectOption('recent');
  await settings.getByRole('button', { name: 'Enable coordination' }).click();
  await settings.getByRole('status').getByText('Coordination saved.').waitFor();
}

async function checkQueueRemoval(page, service) {
  const issueId = '20261130-boss-paused-entry';
  const report = `---\nid: ${issueId}\ntitle: Paused Boss entry\nstate: backlog\n---\n\nOpen fixture issue.\n`;
  await importBrowserIssue(service.root, issueId, report);
  const boss = new BossDelivery(service.projectStores.coordination, 'test/fixture', 'recent');
  assert.equal(await boss.requestSlot({ issueId, issueNumber: 115, attempt: 'paused-merge', blockId: 'merge' }), true);
  await boss.finish('paused-merge', { paused: true });
  await page.goto('/?projectTab=boss');
  const chat = page.locator('#boss-messages');
  const request = chat.locator('article.user[data-speaker]').filter({ hasText: 'Please queue my merge into' });
  await request.getByText('Issue #115', { exact: true }).waitFor();
  assert.equal(await request.locator('img').getAttribute('src'), '/assets/chat-icons/chat_issue.png');
  await request.getByRole('link', { name: 'Merge operation' }).waitFor();
  const reply = chat
    .locator('article.assistant[data-speaker]')
    .filter({ hasText: 'You have the merge slot for recent.' });
  await reply.getByText('The Boss', { exact: true }).waitFor();
  for (const bubble of [request, reply]) {
    assert.equal(
      await bubble.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const viewport = element.closest('#project-boss').getBoundingClientRect();
        return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
      }),
      true,
      'The latest Boss exchange should be inside the scrollable pane.'
    );
  }
  const queue = page.locator('#boss-targets');
  const remove = queue.getByRole('button', { name: 'Remove issue ' + issueId + ' from Boss queue' });
  await remove.waitFor();
  assert.equal(await remove.evaluate((node) => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
  await remove.click();
  await queue.getByRole('link', { name: issueId }).waitFor({ state: 'detached' });
  assert.equal(await request.count(), 1, 'The issue request should remain in the transcript after a refresh.');
  assert.equal(await reply.count(), 1, 'The Boss reply should remain in the transcript after a refresh.');
  await page.locator('#boss-status').getByText('Sleeping', { exact: true }).waitFor();
}

async function setFixtureRunCapacity(page) {
  await page.goto('/?settings=run-capacity');
  const settings = page.locator('#project-settings-view');
  await settings.getByRole('spinbutton', { name: 'Simultaneous issue runs' }).fill('1');
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await settings.getByRole('status').getByText('Saved', { exact: true }).waitFor();
}

async function observeRunQueue(page) {
  const panel = page.locator('#boss-run-queue');
  await panel.getByText('1 of 1 Run slots granted', { exact: true }).waitFor();
  const running = panel.locator('li').filter({ hasText: 'Run slot granted' });
  const queued = panel.getByText('Waiting for Run capacity.', { exact: false });
  await running.waitFor();
  await queued.waitFor();
  return { running: await running.textContent(), queued: await queued.textContent() };
}

export async function bossQueueMessageBrowserChecks({
  page,
  service,
  output,
  screenshot,
  candidate,
  sourceEnvironment,
}) {
  await ensureProjectStores(service);
  const coordination = service.projectStores.coordination;
  const run = bossRunQueue(coordination);
  const { limit } = await run.read();
  const boss = new BossDelivery(coordination, 'test/fixture', 'boss-queue-proof');
  const admitted = { issueId: 'boss-cache', issueNumber: 215, issueTitle: 'Refresh cache & drafts', attempt: 'cache' };
  const queued = { issueId: 'boss-tabs', issueNumber: 216, issueTitle: 'Preserve pinned tabs', attempt: 'tabs' };
  try {
    await setFixtureRunCapacity(page);
    const request = await run.request({ issueId: 'running-issue', title: 'Run fixture with capacity' });
    assert.ok(await run.grant(request, service.flows.runCapacity.session));
    await run.request({ issueId: 'queued-issue', title: 'Run fixture waiting' });
    await boss.enable();
    assert.equal(await boss.requestSlot({ ...admitted, blockId: 'merge' }), true);
    assert.equal(await boss.requestSlot({ ...queued, blockId: 'merge' }), false);
    await page.goto('/?projectTab=boss');
    const chat = page.locator('#boss-messages article.assistant[data-speaker]');
    const replies = [];
    for (const [status, message] of [
      ['admitted', 'You have the merge slot for Issue #215 (Refresh cache & drafts) on boss-queue-proof.'],
      ['queued', 'You’re queued for Issue #216 (Preserve pinned tabs) on boss-queue-proof.'],
    ]) {
      const reply = chat.getByText(message, { exact: true });
      await reply.waitFor({ state: 'visible' });
      replies.push({ status, message: await reply.textContent() });
    }
    const runQueue = await observeRunQueue(page);
    await screenshot('boss-queue-messages');
    writeFileSync(
      join(output, 'boss-queue-messages.json'),
      JSON.stringify({ candidate, sourceEnvironment, runQueue, replies }, null, 2) + '\n'
    );
  } finally {
    await run.cancel('queued-issue');
    await run.cancel('running-issue');
    await run.configure(limit);
    await boss.finish(queued.attempt);
    await boss.finish(admitted.attempt);
  }
}

export async function bossChatBrowserChecks({ page, service, poll, output, screenshot, calls }) {
  const fixture = await prepareChats(service);
  const before = calls.length;
  await sidebarDisclosure(page, poll, screenshot);
  await sidebarChat(page, 'The Boss').click();
  await page.locator('#boss-status').getByText('Sleeping', { exact: true }).waitFor();
  assert.match(await page.locator('#connection-status').textContent(), /Watching for changes/);
  assert.equal(await page.locator('#boss-messages textarea').count(), 0);
  await sidebarChat(page, 'Note: Boss browser note.').click();
  await page.locator('#discuss-draft').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('conversation'), fixture.note);

  await sidebarChat(page, 'Project Discussion').click();
  await page.locator('#discuss-draft').fill('Boss browser unsent draft');
  await page.reload();
  await poll(
    () => page.locator('#discuss-draft').inputValue(),
    (value) => value === 'Boss browser unsent draft',
    'Pinned draft was lost.'
  );
  assert.equal(calls.length, before, 'Opening and reloading chats must not start work.');
  const identities = await identityProof(page, service, poll);
  const watcher = await page.context().newPage();
  await watcher.goto('/?projectTab=boss');
  const wake = (submit) => observeBossWake(service.projectStores.coordination, watcher, submit);
  const projectAwake = await wake(() => send(page, '', '@boss status from Project Discussion'));
  await page.locator('#discuss-messages').getByRole('link', { name: 'Coordination outcome' }).waitFor();
  const { issueOutcome, awake: issueAwake } = await issueMirror(page, fixture, wake);
  await watcher.close();
  assert.equal(
    calls.length,
    before + 2,
    'Addressed status messages use Boss coordination without starting provider work.'
  );

  await page.goto(issueOutcome);
  await page.locator('#boss-messages').getByText('@boss status from the issue', { exact: true }).waitFor();
  await page.locator('#boss-messages').getByText('@boss status from Project Discussion', { exact: true }).waitFor();
  await page.locator('#boss-status').getByText('Sleeping', { exact: true }).waitFor();
  await screenshot('boss-chat');
  await checkBossSettings(page);
  await checkQueueRemoval(page, service);
  writeFileSync(
    join(output, 'boss-chat-proof.json'),
    JSON.stringify(
      {
        openedWithoutProviderCalls: true,
        pinnedDraftSurvivedReload: true,
        noteRoute: fixture.note,
        nightRoute: fixture.night,
        issueMirrorOutcome: issueOutcome,
        idleStatus: await page.locator('#boss-status').textContent(),
        projectAwake,
        issueAwake,
        identities,
      },
      null,
      2
    ) + '\n'
  );
}

function conversationRoutes({ issue, runId, night }) {
  return {
    issue: '/?' + new URLSearchParams({ issue: issue.id, chat: 'issue' }),
    night: '/?' + new URLSearchParams({ projectTab: 'night', run: runId, nightChat: night }),
    project: '/?projectTab=discuss&conversation=project-discussion',
    boss: '/?projectTab=boss',
  };
}

const composerPrefixes = { issue: 'issue-', night: 'night-', project: '' };
const transcriptSelector = (chat) =>
  chat === 'boss' ? '#boss-messages' : '#' + composerPrefixes[chat] + 'discuss-messages';

async function displayedExchange(page, poll, chat, { request, sender, greeting, summary }) {
  const transcript = page.locator(transcriptSelector(chat));
  await transcript.waitFor();
  const pair = await poll(
    () =>
      transcript.locator('article.discuss-message').evaluateAll((entries, requestText) => {
        const messages = entries.map((entry) => ({
          sender: entry.querySelector('.discuss-message-heading strong').textContent,
          role: entry.classList.contains('user') ? 'user' : 'assistant',
          paragraphs: Array.from(entry.querySelectorAll('.discuss-message-body p'), (paragraph) =>
            paragraph.innerText.trim()
          ),
        }));
        const index = messages.findIndex(({ role, paragraphs }) => role === 'user' && paragraphs[0] === requestText);
        if (index >= 0 && messages[index + 1]?.role === 'assistant') return messages.slice(index, index + 2);
      }, request),
    Boolean,
    'The request and its reply were not adjacent in ' + chat + ': ' + request
  );
  assert.equal(pair[0].sender, sender);
  assert.equal(pair[1].sender, 'The Boss');
  const reply = pair[1].paragraphs;
  assert.equal(reply[0]?.startsWith('Hello ') ? reply[0] : '', greeting);
  assert.ok(reply.includes(summary), JSON.stringify(reply));
  return pair;
}

function statusExchange(chat, request, greeting = '') {
  const summary = 'test/fixture / boss-conversation · delivery slot open · 0 waiting';
  return { chat, request, sender: 'You', greeting, summary };
}

async function sendStatusExchanges(page, poll, routes, exchanges) {
  for (const exchange of exchanges) {
    await page.goto(routes[exchange.chat]);
    await send(page, composerPrefixes[exchange.chat], exchange.request);
    await displayedExchange(page, poll, exchange.chat, exchange);
  }
}

async function reopenTranscripts(page, poll, routes, exchanges, screenshot) {
  const transcripts = {};
  const headerVisibility = {};
  for (const chat of Object.keys(routes)) {
    await page.goto(routes[chat]);
    await page.reload();
    transcripts[chat] = [];
    for (const exchange of exchanges.filter((exchange) => chat === 'boss' || exchange.chat === chat)) {
      transcripts[chat].push(await displayedExchange(page, poll, chat, exchange));
    }
    headerVisibility[chat] = await assertChatHeaderHidden(page);
    await screenshot('boss-conversation-' + chat);
  }
  return { transcripts, headerVisibility };
}

export async function bossConversationBrowserChecks({ page, service, poll, output, screenshot, sourceCommit }) {
  await page.goto('/?projectTab=discuss&conversation=project-discussion');
  await page.locator('#discuss-draft').waitFor();
  const fixture = await prepareChatOwners(service, 'Boss conversation fixture', 'boss-conversation-night');
  const { id: issueId, issueNumber } = fixture.issue;
  assert.ok(Number.isSafeInteger(issueNumber));
  const routes = conversationRoutes(fixture);
  const issueGreeting = 'Hello issue #' + issueNumber + '.';
  const exchanges = [
    statusExchange('issue', '@boss status', issueGreeting),
    statusExchange('issue', '@boss status for the consecutive greeting fixture'),
    statusExchange('night', '@boss status for the Night Run greeting fixture', 'Hello Night Run.'),
    statusExchange('project', '@boss status for the Project Discussion greeting fixture', 'Hello Project Project.'),
  ];
  const boss = new BossDelivery(service.projectStores.coordination, 'test/fixture', 'boss-conversation');
  await boss.enable();
  await sendStatusExchanges(page, poll, routes, exchanges);
  assert.equal(
    await boss.requestSlot({ issueId, issueNumber, attempt: 'boss-conversation-merge', blockId: 'merge' }),
    true
  );
  exchanges.push({
    chat: 'issue',
    request: 'Please queue my merge into boss-conversation.',
    sender: 'Issue #' + issueNumber,
    greeting: issueGreeting,
    summary: 'You have the merge slot for boss-conversation.',
  });
  await boss.finish('boss-conversation-merge');
  const retained = await reopenTranscripts(page, poll, routes, exchanges, screenshot);
  writeFileSync(
    join(output, 'boss-conversation-proof.json'),
    JSON.stringify({ sourceCommit, ...retained }, null, 2) + '\n'
  );
}
