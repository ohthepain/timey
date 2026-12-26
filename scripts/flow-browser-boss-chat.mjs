import { dragGrip } from './browser-controls.mjs';
import assert from 'node:assert/strict';
import { discussChatIndex, recordFixerMessage } from './factory-ui/project-discuss.mjs';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { recordAutoRestartAnnouncement, recordBatchMergeStart } from './factory-ui/boss-chat.mjs';
import { BossDelivery, deliverBatch } from './factory-ui/boss-delivery.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { assertChatHeaderHidden } from './flow-browser-chat-style.mjs';
import { importBrowserIssue } from './flow-browser-fixture.mjs';

async function send(page, prefix, text) {
  await page.locator('#' + prefix + 'discuss-draft').fill(text);
  await page.locator('#' + prefix + 'discuss-send').click();
}

function sidebarChat(page, title) {
  return page.locator('#sidebar-chats').getByRole('link', { name: title, exact: true });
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
  const noteIds = [];
  for (let index = 1; index <= 24; index++) {
    const { selected } = await service.projectDiscuss.prepareNote({
      id: 'boss-browser-note-' + index,
      text: 'Older note ' + index,
    });
    service.projectDiscuss.change(selected.id, (session) => {
      session.messages.push({
        id: randomUUID(),
        role: 'assistant',
        status: 'completed',
        text: 'Continue?',
        createdAt: new Date().toISOString(),
      });
    });
    noteIds.push(selected.id);
    await setImmediate();
  }
  const note = await service.projectDiscuss.prepareNote({ id: 'boss-browser-note', text: 'Boss browser note.' });

  return { ...owners, note: note.selected.id, noteIds };
}

function preparedChatIndex(discuss, noteIds, poll) {
  const hasFixtureNotes = (entries) => {
    const ids = new Set(entries.map(({ id }) => id));
    return noteIds.every((id) => ids.has(id));
  };
  return poll(() => discussChatIndex(discuss), hasFixtureNotes, 'Recent chats did not include all prepared notes.');
}

async function sidebarDisclosure(page, poll, screenshot, recent) {
  const chats = page.locator('#sidebar-chats summary');
  const caret = chats.locator('.folder-disclosure');
  const rotation = () => caret.evaluate((node) => getComputedStyle(node, '::before').transform);
  assert.notEqual(await rotation(), 'none');
  await chats.click();
  await poll(rotation, (value) => value === 'none', 'The collapsed caret did not point right.');
  assert.equal(await sidebarChat(page, 'Project Discussion').isVisible(), false);
  await chats.press('Enter');
  await poll(rotation, (value) => value !== 'none', 'The expanded caret did not point down.');

  const nav = page.getByRole('navigation', { name: 'Recent chats' });
  const links = nav.getByRole('link');
  const grip = page.getByRole('separator', { name: 'Resize chat list' });
  const scrolling = page.getByRole('button', { name: 'Scroll within Chats', exact: true });
  assert.equal(await scrolling.getAttribute('aria-pressed'), 'false');
  assert.equal(await grip.isVisible(), false);
  await scrolling.click();
  assert.equal(await scrolling.getAttribute('aria-pressed'), 'true');
  const expectedTitles = recent.map(({ title }) => title);
  const titlesMatch = (titles) =>
    titles.length === expectedTitles.length && titles.every((title, index) => title === expectedTitles[index]);
  await poll(
    () => links.allTextContents(),
    titlesMatch,
    'Recent chats did not list the current notes and discussions.\nExpected ' + JSON.stringify(expectedTitles)
  );
  await grip.waitFor();
  assert.deepEqual(await links.allTextContents(), expectedTitles);
  assert.deepEqual(await page.locator('#sidebar-chat-shortcuts a').allTextContents(), [
    'Project Discussion',
    'The Boss',
  ]);
  assert.equal(await sidebarChat(page, 'Boss browser Night Run').count(), 0);
  assert.equal(await page.getByRole('button', { name: /^(Show more|Show less)$/ }).count(), 0);
  assert.equal(await page.getByRole('slider', { name: 'Chat list height' }).count(), 0);
  const dimensions = await nav.evaluate((node) => ({
    row: node.firstElementChild.offsetHeight,
    viewport: node.clientHeight,
    content: node.scrollHeight,
  }));
  assert.equal(dimensions.viewport / dimensions.row, 5);
  assert.ok(dimensions.content > dimensions.viewport);
  await screenshot('sidebar-chats');
  await checkChatListScroll(page, poll, nav);
  await checkChatListHeight(page, nav, grip, dimensions.row);
  await screenshot('sidebar-chats-expanded');
}

async function checkChatListHeight(page, list, grip, rowHeight) {
  const size = () => list.evaluate((node) => ({ width: node.offsetWidth, height: node.clientHeight }));
  const initial = await size();
  await dragGrip(page, grip, 0, -45);
  assert.deepEqual(await size(), initial, 'A horizontal drag leaves the size unchanged');
  await dragGrip(page, grip, rowHeight * 3, -45);
  assert.deepEqual(await size(), { ...initial, height: initial.height + rowHeight * 3 });
  await dragGrip(page, grip, -rowHeight * 4, -45);
  assert.deepEqual(await size(), { ...initial, height: initial.height - rowHeight });
  await grip.press('ArrowDown');
  assert.deepEqual(await size(), initial);
  await grip.press('End');
  const large = await size();
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: viewport.width, height: 540 });
  try {
    assert.ok((await size()).height < large.height, 'The list is capped in a short window');
  } finally {
    await page.setViewportSize(viewport);
  }
  assert.deepEqual(await size(), large);
  await grip.press('Home');
  assert.deepEqual(await size(), { ...initial, height: rowHeight * 2 });
  await grip.press('End');
}

async function checkChatListScroll(page, poll, list) {
  const sidebar = page.locator('.sidebar-content');
  const scrollTop = (locator) => locator.evaluate((node) => node.scrollTop);
  await list.getByRole('link').first().hover();
  const before = await scrollTop(sidebar);
  await page.mouse.wheel(0, 100);
  await poll(
    () => scrollTop(list),
    (top) => top > 0,
    'Recent chats did not scroll'
  );
  assert.equal(await scrollTop(sidebar), before);
}

async function browserLinkActions(page) {
  const issueRow = '#issue-list a[data-issue]';
  const links = [
    '.brand',
    '#project-tab-review',
    '.sidebar-issues-link',
    '#sidebar-file-tree a[data-file-root]',
    '#issue-list a[data-folder]',
    issueRow,
    '#sidebar-chat-shortcuts a',
    '#sidebar-chat-list a',
  ];
  const inspect = page.locator('#view-inspect');
  const menu = page.locator('#view-source-menu');
  await inspect.click();
  try {
    for (const selector of links) {
      const link = page.locator(selector).first();
      const expected = await link.evaluate((node) => {
        document.addEventListener(
          'contextmenu',
          (event) => {
            queueMicrotask(() => {
              node.dataset.nativeMenu = String(!event.defaultPrevented && event.target.closest('a[href]') === node);
            });
          },
          { capture: true, once: true }
        );
        return node.href;
      });
      await link.click({ button: 'right' });
      assert.equal(await link.getAttribute('data-native-menu'), 'true', selector);
      assert.equal(await menu.isVisible(), false, selector);

      const newTabClick = selector === issueRow ? { button: 'middle' } : { modifiers: ['ControlOrMeta'] };
      const [tab] = await Promise.all([page.context().waitForEvent('page'), link.click(newTabClick)]);
      try {
        await tab.waitForURL(expected);
      } finally {
        await tab.close();
      }
    }
  } finally {
    await inspect.click();
  }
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
  await issue.getByRole('link', { name: 'The Boss', exact: true }).waitFor();
  const issueOutcome = await issue.getByRole('link', { name: 'The Boss', exact: true }).getAttribute('href');
  const query = new URLSearchParams({ issue: fixture.issue.issueNumber, chat: 'issue' });
  const issueLink = page.locator(`#sidebar-chat-list a[href$="?${query}"]`);
  assert.equal(await issueLink.count(), 0);
  await page.goto('/?' + new URLSearchParams({ projectTab: 'night', run: fixture.runId, nightChat: fixture.night }));
  const night = page.locator('#night-discuss-messages');
  await night.getByRole('link', { name: 'The Boss', exact: true }).waitFor();
  assert.equal(await night.getByRole('link', { name: 'The Boss', exact: true }).getAttribute('href'), issueOutcome);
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
  await settings.getByText('Boss coordination is always on.', { exact: false }).waitFor();
  assert.equal(await settings.getByRole('button', { name: 'Enable coordination' }).count(), 0);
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
  await page.goto('/?settings=general');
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
  await setFixtureRunCapacity(page);
  const coordination = service.projectStores.coordination;
  const run = bossRunQueue(coordination);
  const request = await run.request({ issueId: 'running-issue', issueNumber: 214, title: 'Run fixture with capacity' });
  const slot = await run.grant(request, service.flows.runCapacity.session);
  assert.ok(slot);
  await run.request({ issueId: 'queued-issue', title: 'Run fixture waiting' });
  const boss = new BossDelivery(coordination, 'test/fixture', 'boss-queue-proof');
  await boss.enable();
  const admitted = { issueId: 'boss-cache', issueNumber: 215, issueTitle: 'Refresh cache & drafts', attempt: 'cache' };
  const queued = { issueId: 'boss-tabs', issueNumber: 216, issueTitle: 'Preserve pinned tabs', attempt: 'tabs' };
  try {
    assert.equal(await boss.requestSlot({ ...admitted, blockId: 'merge' }), true);
    assert.equal(await boss.requestSlot({ ...queued, blockId: 'merge' }), false);
    await page.goto('/?projectTab=boss');
    const messages = page.locator('#boss-messages');
    const chat = messages.locator('article.assistant[data-speaker]');
    const runGrant = chat.filter({ hasText: 'I granted you a Run slot.' });
    await runGrant.getByText('Hello issue #214.', { exact: true }).waitFor();
    assert.deepEqual(await runGrant.locator('[data-chat-body] p').allTextContents(), [
      'Hello issue #214.',
      'I granted you a Run slot.',
    ]);
    for (const [number, id] of [
      [214, request.issueId],
      [215, admitted.issueId],
      [216, queued.issueId],
    ]) {
      const link = messages.getByRole('link', { name: 'Issue #' + number, exact: true });
      assert.equal(await link.getAttribute('href'), '/?issue=' + id + (number === 214 ? '' : '&block=merge'));
    }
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
    await run.transition(slot);
    await boss.finish(queued.attempt);
    await boss.finish(admitted.attempt);
  }
}

export async function bossChatBrowserChecks({ page, service, poll, output, screenshot, calls }) {
  const fixture = await prepareChats(service);
  const before = calls.length;
  const recent = await preparedChatIndex(service.projectDiscuss, fixture.noteIds, poll);
  await sidebarDisclosure(
    page,
    poll,
    screenshot,
    recent.filter(({ input, kind }) => input && kind !== 'project' && kind !== 'boss')
  );
  await browserLinkActions(page);
  await sidebarChat(page, 'The Boss').click();
  await page.locator('#boss-status').getByText('Sleeping', { exact: true }).waitFor();
  assert.match(await page.locator('#connection-status').textContent(), /Watching for changes/);
  assert.equal(await page.locator('#boss-messages textarea').count(), 0);
  assert.equal(await sidebarChat(page, 'Note: Boss browser note.').count(), 0);
  await page.goto('/?projectTab=discuss&conversation=' + fixture.note);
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
  await page.locator('#discuss-messages').getByRole('link', { name: 'The Boss', exact: true }).waitFor();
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
  await page.getByRole('button', { name: 'Scroll within Chats', exact: true }).click();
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
    issue: '/?' + new URLSearchParams({ issue: issue.issueNumber, chat: 'issue' }),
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
          id: entry.dataset.discussMessage,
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
    if (chat === 'boss') {
      const log = page.locator('#boss-messages');
      assert.equal(await log.getByRole('link', { name: 'Coordination outcome', exact: true }).count(), 0);
      const authors = log.locator('[data-chat-sender] strong');
      assert.ok(
        await authors.evaluateAll(
          (nodes) => nodes.length > 0 && nodes.every((node) => node.offsetWidth > 1 && node.offsetHeight > 1)
        )
      );
    }
    headerVisibility[chat] = await assertChatHeaderHidden(page);
    await screenshot('boss-conversation-' + chat);
  }
  return { transcripts, headerVisibility };
}

async function followCoordinationOutcome(page, poll, routes, exchange) {
  const { chat, request, summary } = exchange;
  await page.goto(routes[chat]);
  const [, mirroredReply] = await displayedExchange(page, poll, chat, exchange);
  const reply = page.locator(transcriptSelector(chat)).locator(`[data-discuss-message="${mirroredReply.id}"]`);
  assert.equal(await reply.getByRole('link', { name: /Coordination (outcome|results)/ }).count(), 0);
  const link = reply.getByRole('link', { name: 'The Boss', exact: true });
  await link.click();
  await page.waitForURL((url) => url.searchParams.get('projectTab') === 'boss');
  const url = new URL(page.url());
  assert.equal(url.hash, '#' + mirroredReply.id);
  assert.equal(url.searchParams.get('operation'), mirroredReply.id);
  const target = page.locator('#boss-messages').locator(`[id="${mirroredReply.id}"]`);
  await target.waitFor();
  await target.locator('[data-chat-body]').getByText(summary, { exact: true }).waitFor();
  assert.equal(await target.locator('..').getByText(request, { exact: true }).count(), 1);
  assert.equal(await target.getByRole('link', { name: 'Coordination outcome', exact: true }).count(), 0);
  const visible = await poll(
    () =>
      target.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const pane = document.querySelector('#project-boss').getBoundingClientRect();
        return bounds.top >= pane.top && bounds.bottom <= pane.bottom;
      }),
    Boolean,
    'The linked Boss reply was not in the viewport.'
  );
  const title = page.getByRole('heading', { name: 'The Boss', exact: true });
  assert.equal(await title.count(), 1);
  assert.ok((await title.boundingBox()).y < (await page.locator('#project-boss').boundingBox()).y);
  const timestamp = await target.locator('time').boundingBox();
  const body = await target.locator('[data-chat-body]').boundingBox();
  const author = await target.locator('[data-chat-sender] strong').boundingBox();
  assert.equal(timestamp.y, author.y);
  assert.equal(timestamp.height, 20);
  assert.ok(timestamp.x >= author.x + author.width);
  assert.ok(timestamp.y + timestamp.height <= body.y);
  return { chat, url: url.pathname + url.search + url.hash, text: await target.innerText(), visible };
}

async function bossScrollPosition(page, poll, store, screenshot) {
  const panel = page.locator('#project-boss');
  const position = () => panel.evaluate((node) => node.scrollTop);
  const positions = [];
  const wheel = async (direction, delta, expected) => {
    const before = await position();
    await panel.hover();
    await page.mouse.wheel(0, delta);
    const stopped = await poll(
      position,
      (top) => Math.abs(top - (before + delta)) <= 2,
      'Boss chat did not scroll ' + direction
    );
    await recordAutoRestartAnnouncement(store, 'boss-browser-scroll', direction, expected);
    await panel.getByText(expected, { exact: true }).waitFor({ state: 'attached' });
    assert.ok(Math.abs((await position()) - stopped) <= 2, 'Boss chat moved after the transcript refreshed.');
    positions.push({ direction, before, stopped, afterRefresh: await position() });
    await screenshot('boss-scroll-' + direction);
  };
  await wheel('older', -300, 'Boss scroll update while reading older messages.');
  await wheel('newer', 150, 'Boss scroll update while reading newer messages.');
  return positions;
}

async function batchMergeMessages(page, service, screenshot) {
  const repository = 'fixture/boss-chat-batch';
  const boss = new BossDelivery(service.projectStores.coordination, repository, bossBatchTarget);
  const issueIds = ['boss-browser-first-issue', 'boss-browser-second-issue'];
  const pr = 271;
  const href = `https://github.com/${repository}/pull/${pr}`;
  const prContent = `Disposable fixture pull request #${pr}`;
  const context = page.context();
  const servePR = (route) => route.fulfill({ contentType: 'text/plain', body: prContent });
  await context.route(href, servePR);
  await boss.enable({ batching: true });
  try {
    assert.equal(await boss.admission(issueIds[0], issueIds[0]), true);
    assert.equal(await boss.admission(issueIds[1], issueIds[1]), false);
    for (const [index, id] of issueIds.entries()) {
      assert.equal(await boss.admission(id, id), true);
      await boss.finish(id, { result: { pr: index + 1, revision: 'integrated-' + id } });
    }
    const {
      value: {
        batches: [batch],
      },
    } = await boss.store.get(boss.key);
    assert.equal(batch.sealedAt, undefined);
    const title = 'Boss batch · ' + batch.id.slice(0, 8);
    await importBrowserIssue(
      service.root,
      batch.issue,
      `---\nid: ${batch.issue}\ntitle: ${title}\nstate: backlog\n---\n\nDisposable batch issue.\n`
    );
    const { number } = await service.projectStores.readIssue(batch.issue);
    assert.ok(Number.isSafeInteger(number));
    const batchName = title + ' Issue #' + number;
    const attempt = 'boss-browser-batch-final';
    assert.equal(await boss.admission(batch.issue, attempt, undefined, batch.id), true);
    assert.ok((await boss.batch(batch.issue)).sealedAt);
    await recordBatchMergeStart(boss, batch, pr);
    await page.goto('/?projectTab=boss');
    const messages = page.locator('#boss-messages article.assistant');
    const notice = (phase) => messages.filter({ hasText: `${batchName} merge ${phase}.` });
    const read = (phase) =>
      checkBatchMergeNotice({
        page,
        notice: notice(phase),
        phase,
        issueIds,
        batchName,
        batchNumber: number,
        pr,
        href,
        prContent,
        screenshot,
      });
    const start = await read('started');
    assert.equal(await notice('finished').count(), 0);
    await deliverBatch(boss, batch.issue, { pr, revision: 'fixture-merge-revision', mergedAt: boss.store.now() });
    await boss.finish(attempt);
    return [start, await read('finished')];
  } finally {
    await boss.update((target) => (target.managed = false));
    await context.unroute(href, servePR);
  }
}

async function checkBatchMergeNotice({
  page,
  notice,
  phase,
  issueIds,
  batchName,
  batchNumber,
  pr,
  href,
  prContent,
  screenshot,
}) {
  await notice.waitFor();
  const batchLink = notice.getByRole('link', { name: batchName, exact: true });
  assert.equal(await batchLink.getAttribute('href'), '/?issue=' + batchNumber);
  const issues = await notice
    .locator('a[href*="?issue="]')
    .evaluateAll((links) => links.map((link) => new URL(link.href).searchParams.get('issue')));
  assert.deepEqual(issues, [String(batchNumber), ...issueIds]);
  const link = notice.getByRole('link', { name: `PR #${pr}`, exact: true });
  assert.equal(await link.getAttribute('href'), href);
  await notice.scrollIntoViewIfNeeded();
  await screenshot('boss-batch-merge-' + phase);
  const text = await notice.innerText();
  const opensNewTab = (await link.getAttribute('target')) === '_blank';
  const destination = opensNewTab ? page.waitForEvent('popup') : Promise.resolve(page);
  await link.click();
  const opened = await destination;
  await opened.waitForURL(href);
  await opened.getByText(prContent, { exact: true }).waitFor();
  const prUrl = opened.url();
  if (opensNewTab) await opened.close();
  else await page.goBack();
  return { phase, text, issues, prUrl, prPageText: prContent };
}

async function assertLockedIssueHistory({ page, service, fixture, route, exchange, poll, screenshot }) {
  const { id: issueId, issueNumber, title: issueTitle } = fixture.issue;
  const assignment = { id: 'browser-lock', issueId, issueNumber, issueTitle };
  const fixerMessage = 'Fixer retained the failed Work attempt.';
  recordFixerMessage(service.projectDiscuss, assignment, { id: 'fixer-browser-note', text: fixerMessage });
  service.flows.flowBuilds.set(issueId, Date.now());
  try {
    await page.goto(route);
    await displayedExchange(page, poll, 'issue', exchange);
    await page.locator('#issue-chat-lock').waitFor();
    const send = page.locator('#issue-discuss-send');
    assert.equal(await send.isDisabled(), true);
    const origin = new URL(page.url()).origin;
    const rejected = await page.request.post(origin + '/api/issue-discuss-action', {
      headers: { origin, 'x-factory-action': 'manual' },
      data: { issueId, action: 'send', text: 'Do not start a turn while Flow owns the issue.' },
    });
    assert.equal(rejected.ok(), false);
    assert.match((await rejected.json()).error, /A flow block owns this issue/);
    await screenshot('locked-issue-boss-history');
    await page.getByRole('navigation', { name: 'Issue conversations' }).getByRole('link', { name: /Fixer/ }).click();
    await page.locator('#issue-discuss-messages').getByText(fixerMessage).waitFor();
    assert.equal(await page.locator('#issue-discuss-form').isVisible(), false);
    await screenshot('locked-issue-fixer-history');
    await page.getByRole('link', { name: 'Issue chat', exact: true }).click();
    await page.locator('#issue-chat-lock').waitFor();
  } finally {
    service.flows.flowBuilds.delete(issueId);
  }
  await page.locator('#issue-chat-lock').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#issue-discuss-send').isEnabled(), true);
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
  await assertLockedIssueHistory({
    page,
    service,
    fixture,
    route: routes.issue,
    exchange: exchanges[0],
    poll,
    screenshot,
  });
  for (let index = 0; index < 24; index++) {
    await recordAutoRestartAnnouncement(
      boss.store,
      'boss-browser-history-' + index,
      'finished',
      'Later Boss message ' + index
    );
  }
  const coordinationOutcomes = [];
  for (const chat of ['project', 'night', 'issue']) {
    const exchange = exchanges.findLast((entry) => entry.chat === chat);
    coordinationOutcomes.push(await followCoordinationOutcome(page, poll, routes, exchange));
  }
  await screenshot('boss-coordination-outcome');
  await page.goto(routes.boss);
  await page.locator('#boss-messages').getByText('Later Boss message 23', { exact: true }).waitFor();
  const scroll = await bossScrollPosition(page, poll, boss.store, screenshot);
  const mergeNotices = await batchMergeMessages(page, service, screenshot);
  writeFileSync(
    join(output, 'boss-conversation-proof.json'),
    JSON.stringify(
      {
        sourceCommit,
        ...retained,
        coordinationOutcome: coordinationOutcomes.at(-1),
        coordinationOutcomes,
        scroll,
        mergeNotices,
      },
      null,
      2
    ) + '\n'
  );
}
