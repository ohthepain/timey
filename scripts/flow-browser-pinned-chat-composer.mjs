import { captureTutorial } from './capture-tutorial.mjs';
import { openRetroDraft } from './flow-browser-review-retros-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertChatHeaderHidden } from './flow-browser-chat-style.mjs';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

const issueId = '20261129-pinned-composer-issue';
const issueTitle = 'Pinned composer issue';
const folderName = 'Pinned composer folder';
const firstTitle = 'First project conversation';
const secondTitle = 'Second project conversation';
const firstDraft = 'Send this from the other project transcript';
const retainedDraft = 'Keep this unsent draft in the first chat';
const secondDraft = 'This draft belongs to the second chat';
const firstModel = 'composer-fixture';
const secondModel = 'composer-fixture-alt';

function controls(page) {
  const dock = page.locator('#chat-composer-dock');
  return {
    dock,
    back: page.locator('#chat-composer-back'),
    pin: page.locator('#chat-composer-pin'),
    target: page.locator('#chat-composer-target'),
    pinThisChat: page.locator('#chat-composer-switch'),
    draft: dock.locator('.discuss-composer textarea:visible'),
    send: dock.getByRole('button', { name: 'Send message', exact: true }),
    file: dock.locator('.discuss-composer:not([hidden]) input[type="file"]'),
    model: dock.getByRole('combobox', { name: 'Discuss model' }),
  };
}

function installProvider(service, turns) {
  const previous = service.projectDiscussOptions;
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  service.projectDiscussOptions = {
    skills: async () => [],
    modelSettings: () => ({
      defaults: { model: firstModel, effort: 'high' },
      models: [{ id: firstModel }, { id: secondModel }],
      efforts: ['high', 'low'],
    }),
    createProvider: () => ({
      async stop() {},
      async turn(session, message, { signal }) {
        if (message.text === 'Wait for stop')
          await new Promise((resolve, reject) =>
            signal.addEventListener('abort', () => reject(Error('Stopped')), { once: true })
          );
        turns.push({
          conversationId: session.id,
          owner: session.ownership,
          text: message.text,
          model: message.settings.model,
          attachments: message.attachments.map(({ name }) => name),
        });
        return {
          text: 'Fixture reply to ' + message.text,
          suggestion: 'Prediction for ' + session.title,
          recommendations: [
            {
              id: 'context-0',
              label: 'Follow up on ' + session.title,
              prompt: 'Please follow up on ' + session.title,
            },
          ],
        };
      },
      close() {},
    }),
  };
  return () => {
    service.projectDiscuss?.close();
    service.projectDiscuss = null;
    service.projectDiscussOptions = previous;
  };
}

async function projectAction(page, data) {
  const response = await page.request.post('/api/project-discuss-action', {
    data,
    headers: { Origin: new URL(page.url()).origin, 'X-Factory-Action': 'manual' },
  });
  const result = await response.json();
  assert.ok(response.ok(), JSON.stringify(result));
  return result;
}

async function seedProjectChat(page, title, poll, service) {
  const { selected } = await projectAction(page, { action: 'create', requestId: randomUUID() });
  await projectAction(page, { action: 'send', conversationId: selected.id, clientId: randomUUID(), text: title });
  await poll(
    () => service.projectDiscuss.read(selected.id).messages.at(-1)?.status,
    (status) => status === 'completed',
    'Seed message did not complete in ' + title
  );
  return selected.id;
}

function projectTranscript(page) {
  return page.locator('#project-discuss [role="log"]');
}

function projectTab(page, id) {
  return page.locator('#discuss-conversation-tabs [data-discuss-conversation="' + id + '"]');
}

async function activateProjectTab(page, id) {
  const tabs = page.locator('#discuss-conversation-tabs [data-discuss-conversation]');
  const order = await tabs.evaluateAll((entries) => entries.map((tab) => tab.dataset.discussConversation));
  const current = page.locator('#discuss-conversation-tabs [aria-selected="true"]');
  const currentId = await current.getAttribute('data-discuss-conversation');
  const steps = (order.indexOf(id) - order.indexOf(currentId) + order.length) % order.length;
  await current.focus();
  for (let step = 0; step < steps; step++) await page.keyboard.press('ArrowRight');
  assert.ok(await projectTab(page, id).evaluate((node) => document.activeElement === node));
  await page.keyboard.press('Enter');
}

async function openProjectChat(page, id, title) {
  await page.locator('#project-tab-discuss').press('Enter');
  const tab = projectTab(page, id);
  await tab.waitFor();
  if ((await tab.getAttribute('aria-selected')) !== 'true') await activateProjectTab(page, id);
  await projectTranscript(page)
    .getByText('Fixture reply to ' + title, { exact: true })
    .waitFor();
}

async function expectDraft({ draft }, poll, text) {
  await draft.waitFor();
  return poll(
    () => draft.inputValue(),
    (value) => value === text,
    'Wrong conversation draft.'
  );
}

async function pinComposer(page, ui) {
  await ui.pin.press('Space');
  await page.locator('#chat-composer-pin[aria-pressed="true"]').waitFor();
}

async function observeDockLayout(page, dock) {
  await dock.waitFor();
  const edges = await page.evaluate(() => {
    const bounds = (selector) => {
      const { left, right, top, bottom } = document.querySelector(selector).getBoundingClientRect();
      return { left, right, top, bottom };
    };
    return {
      dock: bounds('#chat-composer-dock'),
      sidebar: bounds('.sidebar'),
      middle: bounds('.flow-main'),
      inspector: bounds('.inspector'),
      workspace: bounds('#app'),
    };
  });
  assert.ok(Math.abs(edges.dock.left - edges.middle.left) <= 1);
  assert.ok(Math.abs(edges.dock.right - edges.workspace.right) <= 1);
  assert.ok(Math.abs(edges.dock.bottom - edges.workspace.bottom) <= 1);
  return edges;
}

async function assertBackThenPin(page, { back, pin }) {
  const backBox = await back.boundingBox();
  const pinBox = await pin.boundingBox();
  assert.ok(backBox && pinBox);
  assert.ok(backBox.x + backBox.width <= pinBox.x);
  assert.ok(Math.abs(backBox.y - pinBox.y) <= 1);
  await back.focus();
  await page.keyboard.press('Tab');
  assert.ok(await pin.evaluate((node) => document.activeElement === node));
  return { back: backBox, pin: pinBox };
}

async function checkSettingsNavigation(page, ui, conversationId) {
  const settings = page.getByRole('region', { name: 'Factory settings', exact: true });
  await page.locator('#project-settings').press('Enter');
  await settings.waitFor();
  await projectTranscript(page).waitFor({ state: 'hidden' });
  await ui.target.filter({ hasText: firstTitle }).waitFor();
  const pinnedTarget = await ui.target.innerText();
  await ui.back.press('Enter');
  await settings.waitFor({ state: 'hidden' });
  await projectTranscript(page).getByText(firstDraft, { exact: true }).waitFor();
  assert.equal(await projectTab(page, conversationId).getAttribute('aria-selected'), 'true');
  return { pinnedTarget, backDisplayedOriginalTranscript: true };
}

async function rowBounds(ui, pinned) {
  const row = ui.dock.locator('.discuss-composer-actions:visible');
  assert.equal(await ui.target.isVisible(), pinned);
  const bounds = await row.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const items = [...node.querySelectorAll('button,select,.discuss-icon-control')]
      .map((item) => item.getBoundingClientRect())
      .filter((rect) => rect.width);
    return {
      width: node.clientWidth,
      content: node.scrollWidth,
      count: items.length,
      fits: items.every(
        (rect) =>
          rect.left >= box.left - 1 &&
          rect.right <= Math.min(innerWidth, box.right + 1) &&
          rect.bottom <= innerHeight &&
          Math.abs(rect.top + rect.height / 2 - box.top - box.height / 2) <= 1
      ),
    };
  });
  assert.ok(bounds.fits && bounds.count >= 5 && bounds.content <= bounds.width, JSON.stringify(bounds));
  return bounds;
}

async function checkSpeech(ui) {
  const original = await ui.draft.inputValue();
  await ui.draft.fill('');
  await ui.dock.getByRole('button', { name: 'Start dictation' }).click();
  await ui.dock.getByRole('button', { name: 'Stop dictation' }).click();
  assert.equal(await ui.draft.inputValue(), 'Fixture speech');
  await ui.draft.fill(original);
}

async function checkOptions(page, ui) {
  const menu = ui.dock.locator('#chat-composer-options');
  const refresh = menu.getByRole('button', { name: 'Refresh skills' });
  await refresh.click();
  await ui.dock
    .locator('[id$="discuss-status"]')
    .filter({ hasText: 'Skill discovery will refresh' })
    .waitFor({ state: 'attached' });
  for (const [name, value] of [
    ['Discuss model', secondModel],
    ['Discuss effort', 'low'],
    ['Clarification skill', 'grill-with-docs'],
  ]) {
    const select = menu.getByRole('combobox', { name });
    const initial = await select.inputValue();
    await select.selectOption(value);
    assert.equal(await select.inputValue(), value);
    await select.selectOption(initial);
  }
  await menu.getByRole('button', { name: 'Context usage' }).click();
  await menu.getByRole('region', { name: 'Context breakdown' }).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
}

async function checkQueueOptions(page, ui) {
  const menu = ui.dock.locator('#chat-composer-options');
  const more = ui.dock.locator('#chat-composer-more');
  await more.click();
  const mode = menu.getByRole('combobox', { name: 'Conversation mode' });
  for (const value of ['Review', 'Chat']) {
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/project-discuss-action') && response.request().postDataJSON()?.action === 'mode'
    );
    await mode.selectOption(value);
    assert.equal((await (await saved).json()).selected.mode, value);
  }
  await page.keyboard.press('Escape');
  await ui.draft.fill('Wait for stop');
  await ui.send.click();
  const stop = ui.dock.getByRole('button', { name: 'Stop response' });
  await stop.waitFor();
  await ui.draft.fill('Queued prompt');
  await ui.draft.press('Enter');
  await page.locator('#discuss-queue [data-discuss-queue-edit]').click();
  await more.click();
  await menu.getByRole('button', { name: 'Cancel edit' }).click();
  assert.equal(await ui.draft.inputValue(), '');
  await stop.click();
  await more.click();
  await menu.getByRole('button', { name: 'Resume' }).click();
  await projectTranscript(page).getByText('Fixture reply to Queued prompt', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
}

async function narrowNavigation(page, ui, button) {
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 600 });
  await ui.dock.locator('#chat-composer-more').click();
  await button.click();
  await page.setViewportSize(viewport);
  await ui.model.waitFor();
}

async function openOptions(page, ui, more, name, pinned) {
  if (name === 'project' && !pinned) {
    await captureTutorial('Factory', [
      {
        screen: page.locator('#app'),
        control: more,
        instruction: 'Open More chat controls in a narrow chat.',
        expected: 'Model, effort and skill controls appear together.',
        async act() {
          await more.click();
          await ui.model.waitFor();
        },
      },
    ]);
  } else await more.click();
}

async function checkComposer(page, ui, evidence, name, pinned) {
  await ui.draft.waitFor();
  const viewport = page.viewportSize();
  const more = ui.dock.locator('#chat-composer-more');
  await more.waitFor({ state: 'hidden' });
  const wide = await rowBounds(ui, pinned);
  await page.setViewportSize({ ...viewport, width: 600 });
  await more.waitFor();
  const narrow = await rowBounds(ui, pinned);
  await page.setViewportSize({ ...viewport, width: 390 });
  const phone = await rowBounds(ui, pinned);
  await page.setViewportSize({ ...viewport, width: 600 });
  if (!pinned) await checkSpeech(ui);
  await openOptions(page, ui, more, name, pinned);
  await checkOptions(page, ui);
  await page.setViewportSize(viewport);
  await ui.model.waitFor();
  evidence[name + 'Controls' + (pinned ? 'Pinned' : 'Unpinned')] = { wide, narrow, phone };
}

async function projectChecks({ page, poll, turns, service, evidence, screenshot }) {
  const ui = controls(page);
  const issue = page.locator('#open-issues [data-issue="' + issueId + '"]');
  const first = await seedProjectChat(page, firstTitle, poll, service);
  const second = await seedProjectChat(page, secondTitle, poll, service);
  await projectAction(page, { action: 'draft', conversationId: second, draft: { text: secondDraft } });
  await page.goto('/?projectTab=discuss&conversation=' + first);
  await openProjectChat(page, first, firstTitle);
  await checkComposer(page, ui, evidence, 'project', false);
  evidence.project = {
    headerVisibility: await assertChatHeaderHidden(page),
    unpinnedBounds: await observeDockLayout(page, ui.dock),
  };
  await ui.draft.fill('First line\nSecond line\nThird line\nFourth line\nFifth line\nSixth line');
  await ui.draft.evaluate((draft) => (draft.style.height = '180px'));
  evidence.project.expandedBounds = await observeDockLayout(page, ui.dock);
  assert.ok(evidence.project.expandedBounds.dock.top < evidence.project.unpinnedBounds.dock.top);
  await screenshot('project-discuss-expanded-composer');
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 800, height: viewport.height });
  evidence.project.narrowExpandedBounds = await observeDockLayout(page, ui.dock);
  await page.setViewportSize(viewport);
  for (const { sidebar, dock } of [
    evidence.project.unpinnedBounds,
    evidence.project.expandedBounds,
    evidence.project.narrowExpandedBounds,
  ]) {
    assert.ok(
      Math.abs(sidebar.bottom - dock.bottom) <= 1,
      'Project Discuss sidebar ends ' + (dock.bottom - sidebar.bottom) + 'px above the composer bottom.'
    );
  }
  await ui.draft.fill('');
  await ui.draft.evaluate((draft) => draft.style.removeProperty('height'));
  await issue.press('Enter');
  await page.getByRole('heading', { name: issueTitle, exact: true }).waitFor();
  await ui.dock.waitFor({ state: 'hidden' });
  evidence.project.collapsedOnIssue = true;

  await openProjectChat(page, first, firstTitle);
  await ui.draft.press('Tab');
  assert.equal(await ui.draft.inputValue(), 'Prediction for ' + firstTitle);
  await ui.draft.fill(firstDraft);
  await ui.model.selectOption(secondModel);
  await ui.file.setInputFiles({
    name: 'composer-fixture.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Fixture attachment'),
  });
  await ui.dock.getByText('composer-fixture.txt', { exact: false }).waitFor();
  await pinComposer(page, ui);
  await ui.target.filter({ hasText: firstTitle }).waitFor();
  await checkComposer(page, ui, evidence, 'project', true);

  await issue.press('Enter');
  await page.getByRole('heading', { name: issueTitle, exact: true }).waitFor();
  await projectTranscript(page).waitFor({ state: 'hidden' });
  evidence.project.pinnedIssueBounds = await observeDockLayout(page, ui.dock);
  const { sidebar, dock, middle, inspector, workspace } = evidence.project.pinnedIssueBounds;
  assert.ok(Math.abs(sidebar.bottom - workspace.bottom) <= 1);
  assert.ok(inspector.top < inspector.bottom && middle.top < middle.bottom);
  assert.ok(Math.abs(middle.bottom - dock.top) <= 1 && Math.abs(inspector.bottom - dock.top) <= 1);
  assert.ok(Math.abs(inspector.right - dock.right) <= 1);
  await screenshot('pinned-project-chat-on-issue');
  await openProjectChat(page, second, secondTitle);
  evidence.project.backThenPin = await assertBackThenPin(page, ui);
  evidence.project.draftWhileOnSecond = await expectDraft(ui, poll, firstDraft);
  const recommendation = ui.dock.getByRole('button', { name: 'Follow up on ' + firstTitle });
  await recommendation.waitFor();
  evidence.project.recommendationWhileOnSecond = await recommendation.innerText();
  await ui.target.filter({ hasText: firstTitle }).waitFor();
  evidence.project.targetWhileOnSecond = await ui.target.innerText();
  assert.equal(await ui.model.inputValue(), secondModel);
  await ui.dock.getByText('composer-fixture.txt', { exact: false }).waitFor();

  await ui.send.press('Enter');
  const routed = await poll(
    () => turns.find(({ text }) => text === firstDraft),
    Boolean,
    'The pinned send did not reach the discussion provider.'
  );
  assert.equal(routed.conversationId, first);
  assert.equal(routed.model, secondModel);
  assert.deepEqual(routed.attachments, ['composer-fixture.txt']);
  evidence.project.routed = routed;
  assert.equal(await projectTranscript(page).getByText(firstDraft, { exact: true }).count(), 0);
  await expectDraft(ui, poll, '');
  const prediction = ui.dock
    .locator('[id$="discuss-suggestion"]:visible')
    .filter({ hasText: 'Prediction for ' + firstTitle });
  await prediction.waitFor();
  evidence.project.predictionWhileOnSecond = await prediction.innerText();
  await narrowNavigation(page, ui, ui.back);
  await projectTranscript(page).getByText(firstDraft, { exact: true }).waitFor();
  assert.equal(await projectTab(page, first).getAttribute('aria-selected'), 'true');
  evidence.project.settings = await checkSettingsNavigation(page, ui, first);

  await ui.draft.fill(retainedDraft);
  await openProjectChat(page, second, secondTitle);
  await narrowNavigation(page, ui, ui.pinThisChat);
  await ui.target.filter({ hasText: secondTitle }).waitFor();
  await ui.dock.getByRole('button', { name: 'Follow up on ' + secondTitle }).waitFor();
  evidence.project.draftAfterPinSwitch = await expectDraft(ui, poll, secondDraft);
  assert.equal(await ui.model.inputValue(), firstModel);

  await page.locator('#project-tab-home').press('Enter');
  await page.reload();
  await page.locator('#project-home-content').waitFor();
  await ui.target.filter({ hasText: secondTitle }).waitFor();
  evidence.project.reloadDraft = await expectDraft(ui, poll, secondDraft);
  await ui.back.press('Enter');
  await projectTranscript(page)
    .getByText('Fixture reply to ' + secondTitle, { exact: true })
    .waitFor();
  assert.equal(await projectTab(page, second).getAttribute('aria-selected'), 'true');
  await page.locator('#project-tab-home').press('Enter');
  await ui.pin.press('Space');
  await ui.dock.waitFor({ state: 'hidden' });

  await openProjectChat(page, first, firstTitle);
  evidence.project.firstDraftAfterPinSwitch = await expectDraft(ui, poll, retainedDraft);
  return { first, second };
}

function issueSurface(page) {
  const openIssue = () => page.locator('#open-issues [data-issue="' + issueId + '"]').press('Enter');
  return {
    name: 'issue',
    async open() {
      await openIssue();
      await page.getByRole('heading', { name: issueTitle, exact: true }).waitFor();
      const toggle = page.locator('#issue-tab-chat');
      if ((await toggle.getAttribute('aria-selected')) !== 'true') await toggle.press('Enter');
    },
    leave: () => page.locator('#open-issues a[data-folder="' + folderName + '"]').press('Enter'),
    destination: page.locator('#folder-workspace-title'),
    transcript: page.locator('#issue-discuss [role="log"]'),
    owner: (entry) => entry.issueId === issueId,
  };
}

function folderSurface(page, folderId) {
  return {
    name: 'folder',
    async open() {
      await page.locator('#open-issues a[data-folder="' + folderName + '"]').press('Enter');
      await page.locator('#folder-discuss-toggle').press('Enter');
    },
    leave: () => page.locator('#project-tab-home').press('Enter'),
    destination: page.locator('#project-home-content'),
    transcript: page.locator('#folder-discuss [role="log"]'),
    owner: (entry) => entry.folderId === folderId,
  };
}

function nightSurface(page, run, otherRun) {
  const enabledTab = (id) => page.locator('[data-night-tab="' + id + '"]:enabled');
  return {
    name: 'night',
    async open() {
      await page.locator('#project-tab-night').press('Enter');
      await enabledTab(run.id).press('Enter');
      await page.locator('#night-planner-toggle').press('Enter');
    },
    leave: () => enabledTab(otherRun.id).press('Enter'),
    destination: page.locator('[data-night-tab="' + otherRun.id + '"][aria-selected="true"]'),
    transcript: page.locator('#night-discuss [role="log"]'),
    owner: (entry) => entry.runId === run.id,
  };
}

async function scopedChatChecks({ page, poll, turns, evidence }, surface) {
  const ui = controls(page);
  await surface.open();
  await surface.transcript.waitFor();
  const headerVisibility = await assertChatHeaderHidden(page);
  await ui.dock.waitFor();
  await surface.leave();
  await surface.destination.waitFor();
  await ui.dock.waitFor({ state: 'hidden' });
  await surface.open();
  await surface.transcript.waitFor();
  const opener = 'Open the ' + surface.name + ' conversation';
  await ui.draft.fill(opener);
  await ui.send.press('Enter');
  await surface.transcript.getByText('Fixture reply to ' + opener, { exact: true }).waitFor();
  const original = turns.find(({ text }) => text === opener);
  assert.equal(original.owner.kind, surface.name);
  assert.ok(surface.owner(original.owner));

  if (surface.name === 'issue') await checkComposer(page, ui, evidence, 'issue', false);
  const text = 'Send from outside ' + surface.name + ' chat';
  await ui.draft.fill(text);
  await pinComposer(page, ui);
  if (surface.name === 'issue') await checkComposer(page, ui, evidence, 'issue', true);
  await surface.leave();
  await surface.destination.waitFor();
  await surface.transcript.waitFor({ state: 'hidden' });
  await expectDraft(ui, poll, text);
  const target = await ui.target.innerText();
  assert.ok(target.trim());
  await page.reload();
  await surface.destination.waitFor();
  await surface.transcript.waitFor({ state: 'hidden' });
  await ui.target.filter({ hasText: target }).waitFor();
  const reloadDraft = await expectDraft(ui, poll, text);
  await ui.send.press('Enter');
  const routed = await poll(
    () => turns.find((entry) => entry.text === text),
    Boolean,
    'The pinned send did not reach the ' + surface.name + ' conversation.'
  );
  assert.equal(routed.conversationId, original.conversationId);
  assert.deepEqual(routed.owner, original.owner);
  await ui.back.press('Enter');
  await surface.transcript.getByText(opener, { exact: true }).waitFor();
  await surface.transcript.getByText(text, { exact: true }).waitFor();
  await surface.leave();
  await surface.destination.waitFor();
  await ui.pin.press('Space');
  await ui.dock.waitFor({ state: 'hidden' });
  evidence[surface.name] = {
    headerVisibility,
    target,
    routed,
    reloadDraft,
    collapsedOnUnpinnedNavigation: true,
    backDisplayedOriginalTranscript: true,
    collapsedAfterUnpinning: true,
  };
}

async function unavailableChecks({ page, evidence, service, turns }, { first, second }) {
  const ui = controls(page);
  await openProjectChat(page, second, secondTitle);
  await pinComposer(page, ui);
  await page.locator('#project-tab-home').press('Enter');
  await projectAction(page, { action: 'close', conversationId: second, returnTo: first });
  const received = turns.length;
  const outgoing = [];
  const observe = (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('-discuss-action'))
      outgoing.push(request.postDataJSON());
  };
  page.on('request', observe);
  try {
    await page.reload();
    const error = ui.dock.getByText(/conversation.*unavailable|unavailable.*conversation/i).first();
    await error.waitFor();
    if (await ui.send.count()) {
      assert.ok(await ui.send.isDisabled());
      await ui.send.press('Enter');
    }
    if (await ui.draft.count()) assert.ok(await ui.draft.isDisabled());
    assert.ok(await ui.back.isDisabled());
    await ui.pin.press('Space');
    await ui.dock.waitFor({ state: 'hidden' });
    const outgoingSends = outgoing.filter((input) => input?.action === 'send');
    assert.deepEqual(outgoingSends, []);
    assert.equal(turns.length, received);
    assert.equal(service.projectDiscuss.read(first).closedAt, undefined);
    evidence.unavailable = { conversationId: second, alternateConversationId: first, outgoingSends };
  } finally {
    page.off('request', observe);
  }
}

export async function pinnedChatComposerBrowserChecks({ page, project, service, poll, screenshot, output, candidate }) {
  const evidence = { sourceCommit: candidate.revision, sourceTree: candidate.tree, sourceClean: candidate.clean };
  const turns = [];
  await writeBrowserIssue(project, { id: issueId, title: issueTitle, body: 'Pinned composer navigation fixture.' });
  const { folderSettings } = await service.flows.action({ action: 'create-folder', name: folderName });
  const folder = folderSettings.find(({ name }) => name === folderName);
  const createNight = () =>
    service.flows.action({ action: 'project-night-save', issueIds: [], strategy: 'same-blast-radius' });
  const run = await createNight();
  const otherRun = await createNight();
  const restoreProvider = installProvider(service, turns);
  const speech = await page.addInitScript(() => {
    window.SpeechRecognition = class {
      start() {
        this.onresult({ results: [Object.assign([{ transcript: 'Fixture speech' }], { isFinal: true })] });
      }
      stop() {
        this.onend();
      }
    };
  });
  const context = { page, service, poll, turns, evidence, screenshot };
  try {
    await page.goto('/');
    await page.locator('#project-home-content').waitFor();
    const projectChats = await projectChecks(context);
    for (const surface of [issueSurface(page), folderSurface(page, folder.id), nightSurface(page, run, otherRun)])
      await scopedChatChecks(context, surface);
    await page.locator('#open-issues a[data-folder="' + folderName + '"]').press('Enter');
    await page.locator('#folder-chat-toggle').click();
    await page.locator('#folder-chat [role="log"]').waitFor();
    evidence.embeddedFolderChat = await assertChatHeaderHidden(page);
    await unavailableChecks(context, projectChats);
    await openProjectChat(page, projectChats.first, firstTitle);
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, width: 600 });
    await checkQueueOptions(page, controls(page));
    await page.setViewportSize(viewport);
    await projectAction(page, { action: 'close', conversationId: projectChats.first });
    const retro = await openRetroDraft(page);
    evidence.unsentReviewDraft = retro.id;
    await projectAction(page, { action: 'close', conversationId: retro.id });
  } finally {
    writeFileSync(join(output, 'pinned-chat-composer.json'), JSON.stringify(evidence, null, 2) + '\n');
    await speech.dispose();
    restoreProvider();
    for (const draft of [run, otherRun])
      await service.flows.action({ action: 'project-night-close', runId: draft.id, revision: draft.revision });
    await removeBrowserIssue(project, issueId);
    rmSync(folder.directory, { recursive: true, force: true });
  }
}
