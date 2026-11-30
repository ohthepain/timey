import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

async function send(page, prefix, text) {
  await page.locator('#' + prefix + 'discuss-draft').fill(text);
  await page.locator('#' + prefix + 'discuss-send').click();
}

function sidebarChat(page, title) {
  return page.locator('#sidebar-chat-list').getByRole('link', { name: title, exact: true });
}

async function prepareChats(service) {
  await service.flows.action({ action: 'create-folder', name: 'Boss fixture' });
  const { issue } = await service.flows.action({
    action: 'capture',
    requestId: randomUUID(),
    description: 'Boss coordination browser fixture',
    folder: 'Boss fixture',
    storageProfile: 'default',
  });
  const runId = 'boss-browser-night';
  const overnight = service.flows.overnight;
  overnight.save({
    id: runId,
    project: true,
    strategy: 'same-blast-radius',
    status: 'completed',
    issues: [{ id: issue.id, title: issue.title, status: 'completed' }],
  });
  const night = await service.projectDiscuss.action(
    { action: 'create', requestId: 'boss-browser-night' },
    { ownership: { kind: 'night', runId }, title: 'Boss browser Night Run' }
  );
  const note = await service.projectDiscuss.prepareNote({ id: 'boss-browser-note', text: 'Boss browser note.' });
  return { issue, night: night.selected.id, note: note.selected.id };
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
  await sidebarChat(page, 'Boss browser Night Run').click();
  const night = page.locator('#night-discuss-messages');
  await night.getByRole('link', { name: 'Coordination outcome' }).waitFor();
  assert.equal(await night.getByRole('link', { name: 'Coordination outcome' }).getAttribute('href'), issueOutcome);
  await page.reload();
  await night.getByText('@boss status from the issue', { exact: true }).waitFor();
  return { issueOutcome, awake };
}

export async function bossChatBrowserChecks({ page, service, poll, output, screenshot, calls }) {
  const fixture = await prepareChats(service);
  const before = calls.length;
  const chats = page.locator('#sidebar-chats summary');
  await chats.click();
  assert.equal(await sidebarChat(page, 'Project Discussion').isVisible(), false);
  await chats.click();
  await sidebarChat(page, 'The Boss').click();
  await page.locator('#boss-status').getByText('Sleeping', { exact: true }).waitFor();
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
