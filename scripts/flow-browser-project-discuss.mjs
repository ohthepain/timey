import { captureTutorial } from './capture-tutorial.mjs';
import { bossChatBrowserChecks } from './flow-browser-boss-chat.mjs';
import { fixtureRoute } from './flow-browser-routes.mjs';
import assert from 'node:assert/strict';
import { readRequiredSkillSets } from './factory-ui/required-skills.mjs';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertUserMessageBox } from './flow-browser-chat-style.mjs';
import { assertChatCalendar } from './flow-browser-chat-calendar.mjs';

export async function projectDiscussBrowserChecks({ page, service, project, poll, screenshot, output }) {
  const requiredSkillSets = readRequiredSkillSets(process.cwd());
  const skillsDirectory = join(project, 'user/skills');
  mkdirSync(skillsDirectory, { recursive: true });
  writeFileSync(join(skillsDirectory, 'requirements.json'), JSON.stringify(requiredSkillSets));
  const calls = [];
  const streamedTurn = Promise.withResolvers();
  let availableSkills = ['grilling', 'grill-with-docs', 'wayfinder'].map((name) => ({
    name,
    description: 'Ask questions',
    source: 'Project',
    icon: '✦',
  }));
  const choices = {
    defaults: { model: 'model-a', effort: 'high' },
    models: [
      { id: 'model-a', name: 'Model A' },
      { id: 'model-b', name: 'Model B' },
    ],
    efforts: ['high', 'low'],
  };
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  service.projectDiscussOptions = {
    modelSettings: () => choices,
    skills: async () => availableSkills,
    createProvider: () => ({
      async turn(session, message, { signal, event, retain }) {
        calls.push(message);
        if (message.text === 'Check streaming scroll') return prepareStream(streamedTurn, event);
        return reply(session, message, { signal, event, retain });
      },
      async stop() {},
      async steer() {},
      async answer() {},
      close() {},
    }),
  };
  async function reply(session, message, { signal, event, retain }) {
    const prompted = contextFixture(message.text);
    if (prompted) return prompted;
    if (message.text === 'Fail response') throw Error('Fixture provider failure');
    retain({ threadId: 'fixture-' + session.id, startup: { status: 'ready' } });
    event({ method: 'item/agentMessage/delta', params: { delta: 'Live partial response' } });
    event({
      method: 'item/completed',
      params: { item: { type: 'commandExecution', command: 'fixture inspect', status: 'completed' } },
    });
    if (message.text === 'Hold response')
      await new Promise((resolve, reject) =>
        signal.addEventListener('abort', () => reject(Error('Stopped by user')), { once: true })
      );
    return {
      text: '## Project answer\n\n**Retained** reply.\n\n```js\nconst saved = true;\n```',
      suggestion: 'Explain the project structure',
    };
  }
  await page.addInitScript(() => {
    window.discussSpeech = { starts: [], installs: [], languagePack: 'downloadable' };
    window.SpeechRecognition = class {
      quality = 'command';
      get processLocally() {
        return this.local ?? false;
      }
      set processLocally(value) {
        this.local = value;
      }
      static async available({ quality }) {
        if (quality === 'dictation' && window.discussSpeech.dictationPackUnavailable) return 'unavailable';
        return window.discussSpeech.languagePack;
      }
      static async install(options) {
        window.discussSpeech.installs.push(options);
        window.discussSpeech.languagePack = 'available';
        return true;
      }
      start() {
        window.discussSpeechRecognition = this;
        window.discussSpeech.starts.push(this.processLocally);
        if (this.processLocally) return;
        queueMicrotask(() => {
          this.onerror?.({ error: 'network' });
          this.onend?.();
        });
      }
      stop() {
        this.onend?.();
      }
    };
  });
  await page.goto('/');
  await page.locator('#project-home [data-project-home="investigate"]').waitFor();
  assert.equal(await page.locator('#project-tab-home').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#error-banner').isVisible(), false, 'Home must load without a selected issue.');
  assert.equal(await page.locator('#fix-branch').isVisible(), false, 'Branch repair needs a selected issue.');
  assert.equal(calls.length, 0);
  await page.locator('#project-tab-discuss').click();
  await page.locator('#discuss-new').waitFor();
  await page.locator('#discuss-new').click();
  await page.locator('#discuss-draft:not(:disabled)').waitFor();
  await page.locator('#discuss-draft').fill('First project question');
  await page.locator('#discuss-send').click();
  await page.locator('#discuss-messages h2').filter({ hasText: 'Project answer' }).waitFor();
  const messages = page.locator('#discuss-messages');
  const firstUserBox = await assertUserMessageBox(messages, 'First project question');
  const chatBackground = await page
    .locator('.project-discuss-main .discuss-chat')
    .evaluate((chat) => getComputedStyle(chat).backgroundColor);
  assert.equal(chatBackground, 'rgb(23, 23, 23)');
  const fault = process.env.TIMEY_FLOW_BROWSER_FIXTURE_FAULT;
  if (['discuss-response', 'notes-style', 'notes-console'].includes(fault))
    return finishAttributionFixture(page, fault);
  await screenshot('project-discuss-user-message');
  assert.equal(calls.length, 1);
  assert.equal(await page.locator('#discuss-messages [data-discuss-copy-code]').count(), 1);
  const first = service.projectDiscuss.view().selected;
  assert.equal(first.messages.length, 2);
  assert.equal(first.messages[0].settings.model, 'model-a');
  await page.locator('#discuss-draft').focus();
  await page.locator('#discuss-draft').press('Tab');
  assert.equal(await page.locator('#discuss-draft').inputValue(), 'Explain the project structure');
  assert.equal(calls.length, 1, 'Tab must not submit a suggestion');
  await page.locator('#discuss-draft').fill('Persisted unsent draft');
  await page.locator('#project-tab-home').click();
  await page.locator('#project-tab-discuss').click();
  assert.equal(await page.locator('#discuss-draft').inputValue(), 'Persisted unsent draft');
  await page.reload();
  await page.locator('#project-tab-discuss').click();
  await page.locator('#discuss-draft').waitFor();
  await poll(
    () => page.locator('#discuss-draft').inputValue(),
    (value) => value === 'Persisted unsent draft',
    'Draft was lost after reload.'
  );
  const dictationEvidence = {
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    recognizer: 'Injected browser speech recognition. No live microphone used.',
    observations: [],
  };
  const dictationProofPath = join(output, 'project-discuss-dictation.json');
  const saveDictationEvidence = () =>
    writeFileSync(dictationProofPath, JSON.stringify(dictationEvidence, null, 2) + '\n');
  dictationEvidence.otherPlatform = await checkOtherPlatformDictationHint(page);
  dictationEvidence.entryPoints = await checkDictationEntryPoints(page, screenshot);
  assert.equal(calls.length, 1, 'Dictation must not send');
  saveDictationEvidence();
  await page.locator('#discuss-draft').fill('/grilling');
  await page.locator('#discuss-form .skill-option').filter({ hasText: 'grilling' }).waitFor();
  await page.locator('#discuss-draft').press('Enter');
  assert.equal(calls.length, 1, 'Skill picker Enter must not send');
  assert.equal(await page.locator('#discuss-draft').inputValue(), '/grilling ');
  await page.locator('#discuss-draft').pressSequentially('/way');
  await page.locator('#discuss-form .skill-option').filter({ hasText: 'wayfinder' }).click();
  assert.equal(await page.locator('#discuss-draft').inputValue(), '/grilling /wayfinder ');
  assert.equal(calls.length, 1, 'Clicking a skill suggestion must not send');
  await page.locator('#discuss-draft').pressSequentially('With selected skills');
  await page.locator('#discuss-send').click();
  await poll(
    () => calls.length,
    (value) => value === 2,
    'Skill message did not dispatch.'
  );
  assert.equal(calls[1].text, '/grilling /wayfinder With selected skills');
  assert.deepEqual(calls[1].settings.skills, ['grilling', 'wayfinder']);
  await poll(
    () => service.projectDiscuss.read(first.id).status,
    (value) => value === 'idle',
    'Second response did not finish.'
  );
  await page.locator('#discuss-new').click();
  const attachedConversation = await poll(
    () => new URL(page.url()).searchParams.get('conversation'),
    (id) => id && id !== first.id,
    'New discussion must select its own conversation.'
  );
  const attachedSession = () => service.projectDiscuss.view(attachedConversation).selected;
  await page.locator('#discuss-model').selectOption('model-b');
  await page.locator('#discuss-effort').selectOption('low');
  await page.locator('#discuss-clarification').selectOption('grill-with-docs');
  const original = join(project, 'attachment.txt');
  writeFileSync(original, 'Retained attachment');
  await page.locator('#discuss-files').setInputFiles(original);
  await page.locator('#discuss-draft-attachments').getByText('attachment.txt', { exact: false }).waitFor();
  await page.locator('#discuss-draft').fill('Check attached file');
  await page.locator('#discuss-send').click();
  await poll(
    () => calls.length,
    (value) => value === 3,
    'Attachment message did not dispatch.'
  );
  writeFileSync(original, 'Changed original');
  assert.equal(readFileSync(calls[2].attachments[0].path, 'utf8'), 'Retained attachment');
  assert.equal(calls[2].settings.model, 'model-b');
  assert.equal(calls[2].settings.effort, 'low');
  assert.equal(calls[2].settings.clarificationSkill, 'grill-with-docs');
  const attachment = page.locator('#discuss-messages .discuss-attachment a');
  assert.equal(await attachment.textContent(), 'attachment.txt');
  const [download] = await Promise.all([page.waitForEvent('download'), attachment.click()]);
  assert.equal(download.suggestedFilename(), 'attachment.txt');
  assert.equal(readFileSync(await download.path(), 'utf8'), 'Retained attachment');
  await poll(
    () => attachedSession().status,
    (value) => value === 'idle',
    'Attached response did not finish.'
  );
  await page.locator('#discuss-draft').fill('Hold response');
  await page.locator('#discuss-send[data-discuss-action="send"]').click();
  const laterUserBox = await assertUserMessageBox(messages, 'Hold response');
  await page.locator('#discuss-messages').getByText('Live partial response', { exact: true }).waitFor();
  await page.locator('#discuss-messages > .activity-indicator').waitFor();
  assert.equal(await page.locator('#discuss-messages > .activity-indicator .SparkleText').count(), 1);
  await screenshot('chat-activity-streaming');
  await page.locator('#discuss-draft').fill('Queued question');
  await page.locator('#discuss-draft').press('Enter');
  await page.locator('#discuss-queue [data-discuss-queue-edit]').waitFor();
  await page.locator('#discuss-queue [data-discuss-queue-edit]').click();
  await page.locator('#discuss-draft').fill('Edited queued question');
  await page.locator('#discuss-draft').press('Enter');
  await poll(
    () => attachedSession().queue[0]?.text,
    (value) => value === 'Edited queued question',
    'Queued edit was not retained.'
  );
  await stopAndReopen(page, attachedSession, calls);
  await page.locator('#discuss-queue [data-discuss-queue-remove]').click();
  await poll(
    () => attachedSession().queue.length,
    (value) => value === 0,
    'Queued remove was not retained.'
  );
  const held = attachedSession().messages.find((m) => m.role === 'user' && m.text === 'Hold response');
  await page.mouse.move(0, 0);
  await messages.locator(`[data-discuss-message="${held.id}"]`).hover();
  await page.locator(`[data-discuss-edit="${held.id}"]`).click();
  assert.equal(await page.locator('#discuss-draft').inputValue(), 'Hold response');
  assert.equal(calls.length, 4);
  await continueStoppedChat(page, attachedSession, calls, poll);
  await page.locator('#discuss-draft').fill('Keep my draft during setup');
  assert.equal(await page.locator('#discuss-clarification option').last().textContent(), 'No Grilling');
  await page.locator('#discuss-clarification').selectOption('__setup_skills__');
  await poll(
    () => calls.length,
    (value) => value === 6,
    'Skill setup prompt did not dispatch.'
  );
  assert.equal(calls[5].settings.clarificationSkill, 'none');
  assert.deepEqual(calls[5].settings.skills, []);
  assert.match(calls[5].text, /Set up the missing supported skill collections/);
  assert.match(calls[5].text, /\(missing skills: grill-me\)/);
  assert.equal(await page.locator('#discuss-draft').inputValue(), 'Keep my draft during setup');
  availableSkills = requiredSkillSets.flatMap((set) => set.skills.map((name) => ({ name })));
  await page.locator('#discuss-refresh-skills').click();
  await poll(
    () => page.locator('#discuss-clarification option[value="__setup_skills__"]').count(),
    (count) => count === 0,
    'Setup option remained after all listed skills were installed.'
  );
  await page.locator('#discuss-clarification').selectOption('none');
  await screenshot('project-discuss');
  await page.emulateMedia({ colorScheme: 'light' });
  const lightPreference = await assertUserMessageBox(messages, 'Hold response', 'rgb(226, 239, 241)');
  await page.emulateMedia({ colorScheme: 'dark' });
  writeFileSync(
    join(output, 'project-discuss-user-boxes.json'),
    JSON.stringify({ chatBackground, firstUserBox, laterUserBox, lightPreference }, null, 2) + '\n'
  );
  await page.setViewportSize({ width: 640, height: 900 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    'Discuss overflows narrow viewport'
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator('#discuss-draft').fill('Fail response');
  await page.locator('#discuss-draft').press('Enter');
  await poll(
    () => attachedSession().status,
    (status) => status === 'paused',
    'Failed chat did not pause'
  );
  await page.locator('#discuss-messages > .activity-indicator').waitFor({ state: 'detached' });
  await page.locator('#discuss-send:not(:disabled)').waitFor();
  await page.locator('#discuss-draft').fill('Continue after failure');
  await page.locator('#discuss-draft').press('Enter');
  await poll(
    () => attachedSession().messages.at(-1)?.status,
    (status) => status === 'completed',
    'New message remained queued after failure'
  );
  assert.equal(calls.at(-1).text, 'Continue after failure');

  async function dictate(text, { interim = null, original = '', beforeEnd = null } = {}) {
    await page.locator('#discuss-draft').fill(original);
    const before = calls.length;
    await startSpeech(page, () => page.locator('#discuss-mic').click());
    if (interim !== null) {
      await speechResult(page, interim, false);
      assert.equal(calls.length, before, 'An interim spoken command must not send.');
      assert.equal(await page.locator('#discuss-draft').inputValue(), original + (original ? ' ' : '') + interim);
    }
    await speechResult(page, text);
    if (beforeEnd) await beforeEnd();
    await endSpeech(page);
    return before;
  }
  async function recordDictation(text, before) {
    const observation = {
      dictated: text,
      manualSend: false,
      submitted: calls.slice(before).map((message) => message.text),
      draft: await page.locator('#discuss-draft').inputValue(),
      status: await page.locator('#discuss-voice-status').textContent(),
    };
    dictationEvidence.observations.push(observation);
    saveDictationEvidence();
    return observation;
  }
  const spokenSendBefore = await dictate('Explain this code go', { interim: 'Explain this code go' });
  await poll(
    () => calls.length,
    (count) => count === spokenSendBefore + 1,
    'The final spoken go did not automatically submit.'
  );
  await poll(
    () => attachedSession().status,
    (status) => status === 'idle',
    'The spoken prompt did not finish.'
  );
  assert.deepEqual((await recordDictation('Explain this code go', spokenSendBefore)).submitted, ['Explain this code']);
  async function assertUnsent(text, expectedDraft = text) {
    const [saved, before] = await Promise.all([
      expectedDraft && waitForDraftSave(page, attachedConversation, expectedDraft),
      dictate(text),
    ]);
    if (saved) {
      assert.equal(saved.id, attachedConversation);
      assert.equal(saved.draft.text, expectedDraft);
    }
    await poll(
      () => attachedSession().draft.text,
      (draft) => draft === expectedDraft,
      'The unsent dictated draft was not saved.'
    );
    const observation = await recordDictation(text, before);
    assert.deepEqual(observation.submitted, [], 'Only a final command with a nonempty prompt may send.');
    assert.equal(observation.draft, expectedDraft);
    return before;
  }
  await assertUnsent('go', '');
  const phrase = 'Explain go in this code';
  const beforeReload = await assertUnsent(phrase);
  await page.reload();
  await page.locator(`[data-discuss-conversation="${attachedConversation}"][aria-selected="true"]`).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('conversation'), attachedConversation);
  assert.equal(await page.locator('#discuss-draft').inputValue(), phrase);
  assert.equal(attachedSession().draft.text, phrase);
  assert.equal(calls.length, beforeReload, 'Reload must leave the dictated draft unsent.');
  await assertUnsent('Explain this codego');
  const interimBefore = await dictate('Explain go in this code', { interim: 'Explain go' });
  await poll(
    () => attachedSession().draft.text,
    (draft) => draft === 'Explain go in this code',
    'The revised final transcript was not saved.'
  );
  assert.deepEqual((await recordDictation('Explain go in this code after interim go', interimBefore)).submitted, []);
  const existingDraftBefore = await dictate('GO.', { original: 'Explain the existing draft' });
  await poll(
    () => calls.length,
    (count) => count === existingDraftBefore + 1,
    'The spoken command did not submit the existing draft.'
  );
  await poll(
    () => attachedSession().status,
    (status) => status === 'idle',
    'The existing draft response did not finish.'
  );
  assert.deepEqual((await recordDictation('GO. after an existing draft', existingDraftBefore)).submitted, [
    'Explain the existing draft',
  ]);
  const whitespaceBefore = await dictate('go', { original: '   ' });
  await poll(
    () => attachedSession().draft.text,
    (draft) => draft === '',
    'The empty spoken command was not removed.'
  );
  assert.deepEqual((await recordDictation('go after whitespace', whitespaceBefore)).submitted, []);

  const editedBefore = await dictate('Explain this code go', {
    beforeEnd: async () => {
      await page.locator('#discuss-draft').fill('Edited prompt go');
      await speechResult(page, 'Late transcript go');
    },
  });
  await poll(
    () => attachedSession().draft.text,
    (draft) => draft === 'Edited prompt go',
    'A late speech result overwrote the edited draft.'
  );
  const editedObservation = await recordDictation('Final go followed by a manual draft edit', editedBefore);
  assert.deepEqual(editedObservation.submitted, [], 'Dictation must not submit a manually edited draft.');
  assert.equal(editedObservation.draft, 'Edited prompt go');
  const switchedBefore = await dictate('Explain this code go', {
    beforeEnd: async () => {
      await page.locator(`[data-discuss-conversation="${first.id}"]`).click();
      await poll(
        () => new URL(page.url()).searchParams.get('conversation'),
        (id) => id === first.id,
        'The conversation did not switch during dictation.'
      );
      await page.locator('#discuss-draft').fill('Other conversation go');
      await speechResult(page, 'Late transcript go');
    },
  });
  await poll(
    () => service.projectDiscuss.read(first.id).draft.text,
    (draft) => draft === 'Other conversation go',
    'A late speech result overwrote another conversation draft.'
  );
  const switchedObservation = await recordDictation('Final go followed by a conversation switch', switchedBefore);
  assert.deepEqual(switchedObservation.submitted, [], 'Dictation must not submit another conversation draft.');
  assert.equal(switchedObservation.draft, 'Other conversation go');
  await page.locator(`[data-discuss-conversation="${attachedConversation}"]`).click();
  await poll(
    () => new URL(page.url()).searchParams.get('conversation'),
    (id) => id === attachedConversation,
    'The dictation conversation did not reopen.'
  );

  const template = service.projectDiscuss.read(attachedConversation).messages.at(-1);
  const history = (await service.projectDiscuss.action({ action: 'create' })).selected;
  history.messages = Array.from({ length: 40 }, (_, index) => ({
    ...template,
    id: 'scroll-history-' + index,
    text: `History message ${index + 1}\n\n` + 'Retained project conversation.\n\n'.repeat(4),
    attachments: [],
    events: [],
  }));
  const historyImageUrl = new URL('/discuss-history.svg', page.url()).href;
  history.messages.at(-1).text += `\n\n![Delayed history diagram](${historyImageUrl})`;
  service.projectDiscuss.save(history);
  const scrollEvidence = { conversationId: history.id, observations: [] };
  const proofPath = join(dirname(project), 'project-discuss-scroll.json');
  const scrollMetrics = () =>
    page.locator('#discuss-messages').evaluate((log) => {
      const viewport = log.getBoundingClientRect();
      const latest = log.querySelector('.discuss-message:last-child')?.getBoundingClientRect();
      return {
        scrollTop: log.scrollTop,
        scrollHeight: log.scrollHeight,
        clientHeight: log.clientHeight,
        bottomDistance: log.scrollHeight - log.clientHeight - log.scrollTop,
        latestVisible: Boolean(latest && latest.bottom <= viewport.bottom + 1 && latest.bottom > viewport.top),
      };
    });
  async function recordScroll(stage) {
    const metrics = await scrollMetrics();
    scrollEvidence.observations.push({ stage, ...metrics });
    writeFileSync(proofPath, JSON.stringify(scrollEvidence, null, 2) + '\n');
    return metrics;
  }
  async function assertOpenedAtBottom(stage) {
    try {
      await poll(
        scrollMetrics,
        (metrics) => metrics.scrollHeight > metrics.clientHeight && metrics.bottomDistance < 2 && metrics.latestVisible,
        stage + ' did not show the latest message without scrolling.'
      );
    } finally {
      await recordScroll(stage);
    }
  }
  const initialHistory = Promise.withResolvers();
  let imageRequested = false;
  const imageLoaded = Promise.withResolvers();
  const removeImage = await fixtureRoute(page, historyImageUrl, async (route) => {
    imageRequested = true;
    await imageLoaded.promise;
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="1000"><rect width="600" height="1000" fill="#303232"/></svg>',
    });
  });
  const removeHistory = await fixtureRoute(page, /\/api\/project-discuss(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    await initialHistory.promise;
    await route.fulfill({ response });
  });
  await page.goto('/?projectTab=discuss&conversation=' + history.id);
  await page.locator('#discuss-messages').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#discuss-messages .discuss-message').count(), 0);
  initialHistory.resolve();
  await page.locator('[data-discuss-message="scroll-history-39"]').waitFor();
  await poll(() => imageRequested, Boolean, 'Delayed history image was not requested.');
  imageLoaded.resolve();
  await poll(
    () =>
      page
        .locator('#discuss-messages .discuss-message-body img')
        .evaluate((image) => image.complete && image.naturalHeight > 0),
    (loaded) => loaded,
    'Delayed history image did not finish rendering.'
  );
  await assertOpenedAtBottom('First opening after delayed history and image');
  await removeHistory();
  const following = service.projectDiscuss.read(history.id);
  following.messages.push({
    ...template,
    id: 'scroll-incoming',
    text: 'Incoming reply while following.',
    attachments: [],
    events: [],
  });
  service.projectDiscuss.save(following);
  await page.locator('[data-discuss-message="scroll-incoming"]').waitFor();
  await assertOpenedAtBottom('Incoming message while following');

  await page.locator('#discuss-messages').hover();
  await page.mouse.wheel(0, -1000);
  await poll(scrollMetrics, (metrics) => metrics.bottomDistance > 500, 'Could not scroll to older messages.');
  const olderPosition = await recordScroll('Reading older messages');
  const updated = service.projectDiscuss.read(history.id);
  updated.messages.at(-1).text += '\n\nRefreshed latest message';
  service.projectDiscuss.save(updated);
  await page.locator('#discuss-messages').getByText('Refreshed latest message', { exact: true }).waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const refreshedPosition = await recordScroll('Polling while reading older messages');
  assert.ok(Math.abs(refreshedPosition.scrollTop - olderPosition.scrollTop) < 2, 'Polling pulled the reader down.');
  assert.equal(refreshedPosition.latestVisible, false);
  await page.locator('#project-tab-home').click();
  await page.locator('#project-tab-discuss').click();
  await assertOpenedAtBottom('Returning to Discuss after reading older messages');
  await removeImage();
  const lateImage = Promise.withResolvers();
  const removeLateImage = await fixtureRoute(page, historyImageUrl, async (route) => {
    await lateImage.promise;
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="1000"/>',
    });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-discuss-message="scroll-history-39"]').waitFor();
  await poll(scrollMetrics, (metrics) => metrics.bottomDistance < 2, 'Reload did not open at the bottom.');
  await recordScroll('Reload opens at the bottom while an image is pending');
  await page.locator('#discuss-messages').hover();
  await page.mouse.wheel(0, -1000);
  await poll(scrollMetrics, (metrics) => metrics.bottomDistance > 500, 'Could not scroll during image loading.');
  lateImage.resolve();
  await poll(
    () =>
      page
        .locator('#discuss-messages .discuss-message-body img')
        .evaluate((image) => image.complete && image.naturalHeight > 0),
    Boolean,
    'Late image did not finish rendering.'
  );
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const afterLateImage = await recordScroll('Reading older messages after pending image loads');
  assert.equal(afterLateImage.latestVisible, false, 'Late image loading pulled the reader down.');
  assert.ok(afterLateImage.bottomDistance > 500);
  await screenshot('project-discuss-scroll');
  await removeLateImage();
  await checkStreamingScroll({ page, poll, output, streamedTurn });

  await conversationTabOverflowChecks({ page, service, project, screenshot, attachedConversation });
  await checkContextualPrompts({ page, project, screenshot });
  await assertChatCalendar({
    page,
    discuss: service.projectDiscuss,
    conversation: service.projectDiscuss.read(first.id),
    output,
  });
  await bossChatBrowserChecks({ page, service, poll, output, screenshot, calls });
}

async function finishAttributionFixture(page, fault) {
  if (fault !== 'discuss-response') return;
  const url = new URL('/api/project-discuss-action?fixture=attribution', page.url()).href;
  const removeFault = await fixtureRoute(page, url, (route) =>
    route.fulfill({ status: 400, json: { error: 'Injected Discuss response failure' } })
  );
  try {
    await page.evaluate(async (url) => (await fetch(url, { method: 'POST' })).text(), url);
  } finally {
    await removeFault();
  }
}

async function checkStreamingScroll({ page, poll, output, streamedTurn }) {
  const log = page.locator('#discuss-messages');
  const observations = [];
  const metrics = () =>
    log.evaluate((node) => ({
      top: node.scrollTop,
      bottom: node.scrollHeight - node.clientHeight - node.scrollTop,
      anchor: node.querySelector('[data-discuss-message="scroll-incoming"]').getBoundingClientRect().top,
    }));
  const record = async (stage) => {
    const sample = await metrics();
    observations.push({ stage, ...sample });
    writeFileSync(
      join(output, 'project-discuss-streaming-scroll.json'),
      JSON.stringify({ observations }, null, 2) + '\n'
    );
    return sample;
  };
  const wheel = (amount) => page.mouse.wheel(0, amount);
  const renderPoll = () =>
    page.waitForResponse((response) => /\/api\/project-discuss\?conversation=/.test(response.url()));
  const settle = () =>
    page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  await log.hover({ position: { x: 20, y: 40 } });
  await log.evaluate((node) => (node.scrollTop = node.scrollHeight));
  await settle();
  const idleBottom = await record('Idle at bottom');
  await wheel(-1);
  await settle();
  const idleUp = await record('Idle after one-pixel wheel up');
  await renderPoll();
  await settle();
  const idleRefresh = await record('Idle after polling');
  await wheel(1000);
  await poll(metrics, ({ bottom }) => bottom === 0, 'Could not return to the bottom.');

  await page.locator('#discuss-draft').fill('Check streaming scroll');
  await page.locator('#discuss-send').click();
  const turn = await streamedTurn.promise;
  let text = 'First streamed paragraph';
  async function append(delta, visibleText) {
    text += delta;
    turn.append(delta);
    await log.getByText(visibleText, { exact: true }).waitFor({ state: 'attached' });
    await settle();
  }
  turn.append(text);
  await log.getByText(text, { exact: true }).waitFor({ state: 'attached' });
  await append('\n\nSecond streamed paragraph', 'Second streamed paragraph');
  const streamBottom = await record('Following incremental reply');
  await log.hover({ position: { x: 20, y: 40 } });
  await wheel(-1);
  await settle();
  const streamUp = await record('Streaming after one-pixel wheel up');
  await append('\n\nThird streamed paragraph', 'Third streamed paragraph');
  const streamRefresh = await record('Streaming growth while reading');
  await wheel(1000);
  await poll(metrics, ({ bottom }) => bottom === 0, 'Could not resume following.');
  await append('\n\nFourth streamed paragraph', 'Fourth streamed paragraph');
  const streamResumed = await record('Streaming after wheel back to bottom');

  const imageUrl = new URL('/streaming-scroll.svg', page.url()).href;
  const image = Promise.withResolvers();
  const removeImage = await fixtureRoute(page, imageUrl, async (route) => {
    await image.promise;
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"/>',
    });
  });
  turn.complete(text + '\n\n![Late reply diagram](' + imageUrl + ')');
  const diagram = log.getByAltText('Late reply diagram');
  await diagram.waitFor({ state: 'attached' });
  await log.locator(':scope > .chat-live').waitFor({ state: 'detached' });
  await settle();
  const completed = await record('Completed reply while image is pending');
  image.resolve();
  await poll(
    () => diagram.evaluate((node) => node.complete && node.naturalHeight > 0),
    Boolean,
    'Completed reply image did not load.'
  );
  await settle();
  const loaded = await record('Completed reply after the image expands');
  await removeImage();

  await page.locator('#discuss-draft').fill('Check follow after completion');
  await page.locator('#discuss-send').click();
  await log.getByText('Project answer', { exact: true }).last().waitFor({ state: 'attached' });
  await log.locator(':scope > .chat-live').waitFor({ state: 'detached' });
  await settle();
  const subsequent = await record('Subsequent reply');

  assert.deepEqual(
    {
      idleWheelMovement: idleBottom.top - idleUp.top,
      idleRefreshMovement: idleRefresh.anchor - idleUp.anchor,
      streamingWheelMovement: streamBottom.top - streamUp.top,
      streamingGrowthMovement: streamRefresh.anchor - streamUp.anchor,
      distanceFromBottom: [streamBottom, streamResumed, completed, loaded, subsequent].map(({ bottom }) => bottom),
    },
    {
      idleWheelMovement: 1,
      idleRefreshMovement: 0,
      streamingWheelMovement: 1,
      streamingGrowthMovement: 0,
      distanceFromBottom: [0, 0, 0, 0, 0],
    }
  );
}

function prepareStream(started, event) {
  const completion = Promise.withResolvers();
  started.resolve({
    append: (delta) => event({ method: 'item/agentMessage/delta', params: { delta } }),
    complete: (text) => completion.resolve({ text }),
  });
  return completion.promise;
}

async function conversationTabOverflowChecks({ page, service, project, screenshot, attachedConversation }) {
  for (let index = 0; index < 12; index++) {
    const conversation = (await service.projectDiscuss.action({ action: 'create' })).selected;
    conversation.title = `Overflow conversation ${index + 1} with a long title`;
    service.projectDiscuss.save(conversation);
  }
  await page.goto('/?projectTab=discuss&conversation=' + attachedConversation);
  await page.locator('#discuss-conversation-tabs .discuss-conversation-tab').last().waitFor();
  const tabEvidence = { observations: [] };
  for (const width of [1440, 640]) {
    await page.setViewportSize({ width, height: 960 });
    const observation = await page.evaluate(() => {
      const discuss = document.querySelector('#project-discuss').getBoundingClientRect();
      const container = document.querySelector('#project-home').getBoundingClientRect();
      const strip = document.querySelector('#discuss-conversation-tabs');
      strip.scrollLeft = 0;
      const create = document.querySelector('#discuss-new');
      const active = strip.querySelector('[aria-selected="true"]');
      const chat = document.querySelector('#project-discuss .discuss-chat');
      const connected =
        active.getBoundingClientRect().bottom === chat.getBoundingClientRect().top &&
        getComputedStyle(active).backgroundColor === getComputedStyle(chat).backgroundColor;
      const tabs = [...strip.querySelectorAll('.discuss-conversation-tab')].map((tab) => {
        tab.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'instant' });
        const bounds = tab.getBoundingClientRect();
        const viewport = strip.getBoundingClientRect();
        return {
          title: tab.title,
          scrollLeft: strip.scrollLeft,
          visible: bounds.left >= viewport.left - 1 && bounds.right <= viewport.right + 1,
        };
      });
      return {
        connected,
        createOnLeft: create.getBoundingClientRect().right <= strip.getBoundingClientRect().left,
        viewportWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        containerLeft: container.left,
        containerRight: container.right,
        discussLeft: discuss.left,
        discussRight: discuss.right,
        tabViewportWidth: strip.clientWidth,
        tabScrollWidth: strip.scrollWidth,
        scrollbarWidth: getComputedStyle(strip).scrollbarWidth,
        scrollbarDisplay: getComputedStyle(strip, '::-webkit-scrollbar').display,
        tabs,
      };
    });
    tabEvidence.observations.push(observation);
    writeFileSync(join(dirname(project), 'project-discuss-tabs.json'), JSON.stringify(tabEvidence, null, 2) + '\n');
    assert.ok(observation.documentWidth <= width, 'Many conversation tabs overflow the page.');
    assert.ok(observation.createOnLeft, 'New chat stays to the left of the conversation tabs.');
    assert.ok(observation.connected, 'The selected tab touches and matches the chat panel.');
    assert.ok(
      observation.discussLeft >= observation.containerLeft && observation.discussRight <= observation.containerRight,
      'Many conversation tabs widen Discuss beyond its container.'
    );
    assert.ok(observation.tabScrollWidth > observation.tabViewportWidth, 'The conversation tabs must overflow.');
    assert.equal(observation.scrollbarWidth, 'none', 'The conversation tabs must hide their scrollbar.');
    assert.ok(
      observation.tabs.every((tab) => tab.visible),
      'Horizontal scrolling must reveal every conversation tab.'
    );
    assert.ok(observation.tabs.at(-1).scrollLeft > 0, 'Reaching the final tab must scroll horizontally.');
    await screenshot('project-discuss-tabs-' + width);
  }
  await page.setViewportSize({ width: 1440, height: 960 });
}

async function waitForDraftSave(page, conversationId, text) {
  const response = await page.waitForResponse(
    (response) => {
      if (!response.url().endsWith('/api/project-discuss-action')) return false;
      const input = response.request().postDataJSON();
      return input.action === 'draft' && input.conversationId === conversationId && input.draft.text === text;
    },
    { timeout: 30_000 }
  );
  assert.equal(response.ok(), true, 'Saving the dictated draft failed with HTTP ' + response.status());
  return (await response.json()).selected;
}

async function startSpeech(page, start) {
  const before = await page.evaluate(() => window.discussSpeech.starts.length);
  await start();
  await page.waitForFunction((count) => window.discussSpeech.starts.length === count + 1, before);
  await page.locator('#discuss-mic[aria-label="Stop dictation"]').waitFor();
}

function speechResult(page, transcript, isFinal = true) {
  return page.evaluate(
    ({ transcript, isFinal }) => {
      window.discussSpeechRecognition.onresult?.({ results: [Object.assign([{ transcript }], { isFinal })] });
    },
    { transcript, isFinal }
  );
}

async function endSpeech(page) {
  await page.evaluate(() => window.discussSpeechRecognition.onend?.());
  await page.locator('#discuss-mic[aria-label="Start dictation"]').waitFor();
}

async function saveDictationShortcuts(page, hotkeys) {
  const preferences = await page.request.get('/api/project-preferences');
  assert.equal(preferences.status(), 200);
  const { revision } = await preferences.json();
  const saved = await page.request.post('/api/project-preferences', {
    headers: { 'X-Factory-Action': 'manual', Origin: new URL(page.url()).origin },
    data: { revision, hotkeys },
  });
  assert.equal(saved.status(), 200, await saved.text());
  await page.evaluate(() => window.FactoryHotkeys.refresh());
}

async function dictationPlatform(page) {
  return page.evaluate(() => navigator.userAgentData?.platform || navigator.platform);
}

async function checkOtherPlatformDictationHint(page) {
  const mac = /^mac/i.test(await dictationPlatform(page));
  const platform = mac ? 'Win32' : 'MacIntel';
  const otherPage = await page.context().newPage();
  try {
    await otherPage.addInitScript((platform) => {
      Object.defineProperty(navigator, 'userAgentData', { value: undefined });
      Object.defineProperty(navigator, 'platform', { value: platform });
      window.SpeechRecognition = class {};
    }, platform);
    await otherPage.goto(page.url());
    await otherPage.locator('#discuss-model option').first().waitFor({ state: 'attached' });
    await otherPage.locator('#discuss-mic').hover();
    const tooltip = otherPage.getByRole('tooltip').filter({ hasText: mac ? 'Dictate (Alt+D)' : 'Dictate (Option+D)' });
    await tooltip.waitFor();
    return { simulatedPlatform: platform, hoverHint: await tooltip.textContent() };
  } finally {
    await otherPage.close();
  }
}

async function checkDictationEntryPoints(page, screenshot) {
  const preferences = await (await page.request.get('/api/project-preferences')).json();
  const { dictateHot, dictateCold } = preferences.hotkeys.values;
  const microphone = page.locator('#discuss-mic');
  const draft = page.locator('#discuss-draft');
  const tooltip = page.locator('#discuss-form').getByRole('tooltip');
  const idleMicrophone = page.locator('#discuss-mic[aria-label="Start dictation"]');
  const initialDraft = await draft.inputValue();
  const platform = await dictationPlatform(page);
  const mac = /^mac/i.test(platform);
  const holdShortcut = mac ? 'Option+D' : 'Alt+D';
  const expectedHoverHint = 'Dictate (' + holdShortcut + ')';

  await microphone.hover();
  await tooltip.filter({ hasText: expectedHoverHint }).waitFor();
  const hoverHint = await tooltip.textContent();
  assert.equal(hoverHint, expectedHoverHint);
  await screenshot('project-discuss-dictation-hover');
  await startSpeech(page, () => microphone.click());
  await speechResult(page, 'spoken by click');
  await endSpeech(page);
  const clickDraft = await draft.inputValue();
  assert.equal(clickDraft, initialDraft + ' spoken by click');

  await page.locator('#project-tab-discuss').hover();
  await microphone.focus();
  await page.keyboard.press('Shift+Tab');
  await tooltip.waitFor({ state: 'hidden' });
  await page.keyboard.press('Tab');
  assert.equal(await microphone.evaluate((node) => node === document.activeElement), true);
  await tooltip.waitFor();
  const focusHint = await tooltip.textContent();
  assert.equal(focusHint, hoverHint);
  await screenshot('project-discuss-dictation-focus');
  await page.keyboard.down('Alt');
  await startSpeech(page, () => page.keyboard.down('d'));
  await screenshot('project-discuss-dictation-listening');
  await speechResult(page, 'spoken by held shortcut');
  await page.keyboard.up('d');
  await page.keyboard.up('Alt');
  await idleMicrophone.waitFor();
  const holdDraft = await draft.inputValue();
  assert.equal(holdDraft, clickDraft + ' spoken by held shortcut');

  await saveDictationShortcuts(page, { dictateCold: 'Meta+Shift+K' });
  await microphone.hover();
  await tooltip.waitFor();
  const combinedHint = await tooltip.textContent();
  assert.equal(combinedHint, `Dictate (${holdShortcut} / Shift+${mac ? 'Command' : 'Meta'}+K)`);
  await draft.hover();
  await draft.focus();
  await startSpeech(page, () => page.keyboard.press('Meta+Shift+k'));
  await speechResult(page, 'spoken by toggle shortcut');
  await page.keyboard.press('Meta+Shift+k');
  await idleMicrophone.waitFor();
  const toggleDraft = await draft.inputValue();
  assert.equal(toggleDraft, holdDraft + ' spoken by toggle shortcut');

  const failedDictation = await checkFailedDictation(page, toggleDraft);
  const defaultPack = await checkDefaultDictationPack(page, toggleDraft);
  await saveDictationShortcuts(page, { dictateHot: '', dictateCold: '' });
  await microphone.hover();
  await tooltip.waitFor();
  const disabledHint = await tooltip.textContent();
  assert.equal(disabledHint, 'Dictate');
  await saveDictationShortcuts(page, { dictateHot, dictateCold });

  const { starts, installs } = await page.evaluate(() => window.discussSpeech);
  assert.deepEqual(starts, [true, true, true, true, true], 'Each entry point should use the on-device recognizer.');
  assert.deepEqual(installs, [
    { langs: ['en-US'], processLocally: true, quality: 'dictation' },
    { langs: ['en-US'], processLocally: true },
  ]);
  return {
    platform,
    hoverHint,
    focusHint,
    combinedHint,
    disabledHint,
    initialDraft,
    clickDraft,
    holdDraft,
    toggleDraft,
    failedDictation,
    defaultPack,
    onDeviceStarts: starts.length,
    installedLanguagePack: installs[0],
  };
}

async function checkDefaultDictationPack(page, originalDraft) {
  await page.evaluate(() => {
    window.discussSpeech.dictationPackUnavailable = true;
    window.discussSpeech.languagePack = 'downloadable';
  });
  await startSpeech(page, () => page.locator('#discuss-mic').click());
  const quality = await page.evaluate(() => window.discussSpeechRecognition.quality);
  assert.equal(quality, 'command');
  await speechResult(page, 'spoken with the default pack');
  await endSpeech(page);
  const draft = await page.locator('#discuss-draft').inputValue();
  assert.equal(draft, originalDraft + ' spoken with the default pack');
  return { quality, draft };
}

async function checkFailedDictation(page, originalDraft) {
  const draft = page.locator('#discuss-draft');
  await startSpeech(page, () => page.locator('#discuss-mic').click());
  await speechResult(page, 'interim words', false);
  const interimDraft = await draft.inputValue();
  assert.equal(interimDraft, originalDraft + ' interim words');
  await page.evaluate(() => window.discussSpeechRecognition.onerror?.({ error: 'network' }));
  await speechResult(page, 'late transcript go');
  await endSpeech(page);
  const status = await page.locator('#discuss-voice-status').textContent();
  assert.match(status, /Dictation failed: network/);
  const restoredDraft = await draft.inputValue();
  assert.equal(restoredDraft, originalDraft);
  return { originalDraft, interimDraft, restoredDraft, status };
}

function contextFixture(text) {
  const prompt = (label, text, index) => ({ id: 'context-' + index, label, prompt: text });
  const fixtures = new Map([
    [
      'Help debug the scroll reset.',
      {
        text: 'The reset and the streaming regression are distinct paths.',
        recommendations: [
          prompt('Trace the scroll reset', 'Trace what resets the scroll position.', 0),
          prompt('Define a streaming check', 'Define a regression check for streaming replies.', 1),
        ],
      },
    ],
    [
      'Trace what resets the scroll position.',
      {
        text: 'The reset is explained. Only the streaming check remains.',
        recommendations: [prompt('Define a streaming check', 'Define a regression check for streaming replies.', 0)],
      },
    ],
    [
      'Define a regression check for streaming replies.',
      {
        text: 'The streaming check is defined. The investigation is complete.',
        recommendations: [],
      },
    ],
  ]);
  return fixtures.get(text);
}

async function checkContextualPrompts({ page, project, screenshot }) {
  await page.locator('#discuss-new').click();
  const draft = page.locator('#discuss-draft');
  const buttons = page.locator('#discuss-recommendations').getByRole('button');
  await checkPendingPrompt(page, 'Help debug the scroll reset.', async () => {
    await draft.press('Enter');
    return page.locator('#discuss-send');
  });
  await buttons.filter({ hasText: 'Define a streaming check' }).waitFor();
  const multiple = await buttons.allTextContents();
  assert.deepEqual(multiple, ['Trace the scroll reset', 'Define a streaming check']);
  await screenshot('contextual-prompts-multiple');
  await checkPendingPrompt(page, 'Unsent follow-up draft', async () => {
    await buttons.filter({ hasText: 'Trace the scroll reset' }).click();
    return buttons.first();
  });
  await page.getByText('The reset is explained. Only the streaming check remains.', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), 'Unsent follow-up draft');
  const one = await buttons.allTextContents();
  assert.deepEqual(one, ['Define a streaming check']);
  await buttons.first().click();
  await page.getByText('The streaming check is defined. The investigation is complete.', { exact: true }).waitFor();
  await page.locator('#discuss-messages .activity-dots').waitFor({ state: 'hidden' });
  const finished = await buttons.allTextContents();
  assert.deepEqual(finished, []);
  const title = await page.title();
  assert.equal(title, 'project');
  writeFileSync(
    join(dirname(project), 'contextual-prompts.json'),
    JSON.stringify({ title, multiple, one, finished }, null, 2)
  );
}

async function checkPendingPrompt(page, text, send) {
  await page.evaluate((text) => {
    const fetch = window.fetch;
    const release = Promise.withResolvers();
    window.releaseDiscussDraft = () => {
      window.fetch = fetch;
      release.resolve();
      delete window.releaseDiscussDraft;
      delete window.discussDraftPending;
    };
    window.fetch = async (url, options) => {
      const request = fetch(url, options);
      if (url !== '/api/project-discuss-action') return request;
      const { action, draft } = JSON.parse(options.body);
      if (action !== 'draft' || draft.text !== text) return request;
      window.discussDraftPending = true;
      const response = await request;
      await release.promise;
      return response;
    };
  }, text);
  try {
    await page.locator('#discuss-draft').fill(text);
    await page.waitForFunction(() => window.discussDraftPending);
    const control = await send();
    const dots = page.locator('#discuss-messages .activity-dots');
    assert.ok(await dots.isVisible(), 'Discuss must show activity while its draft save is still pending.');
    assert.ok(await control.isDisabled(), 'The submission control must acknowledge the pending request.');
    assert.equal(
      await dots
        .locator('i')
        .first()
        .evaluate((dot) => getComputedStyle(dot).animationName),
      'activity-bounce'
    );
  } finally {
    await page.evaluate(() => window.releaseDiscussDraft());
  }
}

async function stopAndReopen(page, session, calls) {
  const control = page.locator('#discuss-send[data-discuss-action="stop"]');
  const partial = page.locator('#discuss-messages').getByText('Live partial response', { exact: true });
  async function checkPaused() {
    await page.locator('#discuss-resume').waitFor();
    await partial.waitFor();
    assert.equal(session().activeMessageId, null);
    assert.equal(session().messages.at(-1).status, 'stopped');
    assert.equal(session().queue[0].text, 'Edited queued question');
    assert.equal(calls.length, 4);
  }
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Click Stop while the reply is streaming.',
      expected: 'The partial reply stays visible and the queue pauses.',
      async act() {
        await control.click();
        await page.locator('#discuss-messages > .activity-indicator').waitFor({ state: 'detached' });
        await checkPaused();
      },
    },
  ]);
  await page.locator('#project-tab-home').click();
  await page.locator('#project-tab-discuss').click();
  await checkPaused();
  await page.reload();
  await checkPaused();
}

async function continueStoppedChat(page, session, calls, poll) {
  const control = page.locator('#discuss-send[data-discuss-action="send"]');
  const question = 'Describe the project folders';
  await page.locator('#discuss-model').selectOption('model-a');
  await page.locator('#discuss-effort').selectOption('high');
  await page.locator('#discuss-draft').fill(question);
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Send a different question with the new model and effort.',
      expected: 'The new reply completes once. The stopped reply stays in the chat.',
      async act() {
        await control.click();
        await poll(
          () => session().messages.at(-1)?.status,
          (status) => status === 'completed',
          'New message remained queued after Stop'
        );
        await page.locator('#discuss-messages h2').nth(1).waitFor();
        await page.locator('#discuss-messages').getByText('Live partial response', { exact: true }).waitFor();
        assert.deepEqual(
          calls.slice(3).map((m) => m.text),
          ['Hold response', question]
        );
        assert.equal(calls.at(-1).settings.model, 'model-a');
        assert.equal(calls.at(-1).settings.effort, 'high');
        assert.equal(session().messages.at(-3).status, 'stopped');
      },
    },
  ]);
}
