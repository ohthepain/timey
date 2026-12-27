import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { assertChatMessageActions, installBroFixture, messageMenu } from './flow-browser-chat-message-actions.mjs';

export async function aiTextBrowserChecks({ page, service, project, poll, screenshot }) {
  await page.goto('about:blank');
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  const source = 'The synchronization subsystem reconciles concurrent modifications.';
  const simplified = 'The app combines changes made at the same time.';
  const nextSource = 'The persistence layer serializes modifications.';
  const nextSimplified = 'The app saves changes in order.';
  const prompt = 'Explain synchronization';
  const laterReply = 'The cache keeps a copy of recent records.';
  const rewrites = installBroFixture(
    service,
    project,
    new Map([
      [source, simplified],
      [nextSource, nextSimplified],
    ])
  );
  const settings = {
    defaults: { model: 'fixture', effort: 'low' },
    models: [{ id: 'fixture', name: 'Fixture' }],
    efforts: ['low'],
  };
  service.projectDiscussOptions = {
    modelSettings: () => settings,
    skills: async () => [],
    createProvider: () => ({
      async turn(session, message) {
        return { text: message.text === prompt ? source : laterReply };
      },
      close() {},
    }),
  };
  await page.addInitScript(() => {
    window.SpeechRecognition = class {
      start() {
        window.aiSpeech = this;
      }
      stop() {
        this.onend?.();
      }
    };
  });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.locator('#project-tab-discuss').click();
  await page.locator('#discuss-new').click();
  const log = page.locator('#discuss-messages');
  await sendDiscussPrompt(page, prompt);
  await log.getByText(source, { exact: true }).waitFor();
  await sendDiscussPrompt(page, 'How does the cache work?');
  const proof = await assertChatMessageActions({
    page,
    log,
    prompt,
    source,
    rewritten: simplified,
    laterReply,
    poll,
    screenshot,
    name: 'project-discuss',
  });
  assert.deepEqual(
    rewrites.map(({ text }) => text),
    [source]
  );
  proof.bro = rewrites[0];
  proof.refresh = await discussMessageRefresh({
    page,
    service,
    poll,
    source,
    nextSource,
    nextSimplified,
  });
  proof.provider = 'Injected deterministic provider; no live model or microphone used.';
  const automate = service.projectHome.automateMe;
  const homeSession = {
    id: 'ai-text-home',
    version: 1,
    status: 'completed',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    durationValue: 4,
    durationUnit: 'weeks',
    destination: 'project',
    messages: [{ role: 'assistant', text: source }],
    draft: {
      name: 'ai-text-mode',
      content: source,
      currentContent: '',
      destination: 'project',
      path: join(project, 'user/skills/ai-text-mode/SKILL.md'),
      basis: 'fixture',
    },
  };
  automate.sessions.set(homeSession.id, homeSession);
  automate.save(homeSession);
  await page.locator('#project-tab-home').click();
  await page.getByRole('link', { name: 'Open Automate me', exact: true }).click();
  await page.locator('[data-session-id="ai-text-home"]').click();
  const homeMessage = page.locator('#home-automate-messages [data-ai-text]');
  await hoverWithoutDictate(homeMessage.locator('[data-ai-content]:visible'));
  const homeControls = await homeMessage.evaluate((node) => {
    const block = node.getBoundingClientRect();
    const toolbar = node.querySelector('[data-ai-controls]').getBoundingClientRect();
    return { block: block.toJSON(), toolbar: toolbar.toJSON() };
  });
  assert.ok(
    homeControls.toolbar.bottom <= homeControls.block.bottom,
    'Automate me message must contain its toolbar so scrolling cannot hide the hovered controls: ' +
      JSON.stringify(homeControls)
  );
  proof.homeControls = homeControls;
  await homeMessage.locator('[data-ai-action="copy"]').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
  const draftField = page.locator('#home-automate-content');
  const draftControls = page.locator('[data-ai-text]').filter({ has: draftField });
  await page.locator('#home-automate-name').hover();
  const draftCollapsed = await textControlLayout(draftControls, '#home-automate-content');
  assertCollapsed(draftCollapsed);
  await hoverWithoutDictate(draftField);
  const draftHovered = await textControlLayout(draftControls, '#home-automate-content');
  assertExpanded(draftHovered, draftCollapsed);
  proof.draftLayout = { collapsed: draftCollapsed, hovered: draftHovered };
  await draftControls.locator('[data-ai-action="bro"]').click();
  await poll(
    () => draftField.inputValue(),
    (value) => value === simplified,
    'Bro did not simplify the AI-generated editable draft.'
  );
  await draftControls.locator('[data-ai-action="bro"]').click();
  assert.equal(await draftField.inputValue(), source);
  proof.homeMessageClipboard = await page.evaluate(() => navigator.clipboard.readText());
  proof.homeDraftRestored = await draftField.inputValue();
  const reply = page.locator('#home-automate-message');
  await reply.fill('Other field');
  await reply.evaluate((node) => {
    node.setSelectionRange(0, 0);
  });
  await hoverWithoutDictate(reply);
  await page.keyboard.down('Alt');
  await page.keyboard.down('d');
  await finishDictation(page, 'Hovered ');
  assert.equal(await reply.inputValue(), 'Hovered Other field');
  assert.equal(await draftField.inputValue(), source);
  proof.homeHoveredField = await reply.inputValue();
  await screenshot('ai-text-home');
  writeFileSync(join(dirname(project), 'ai-text-controls.json'), JSON.stringify(proof, null, 2) + '\n');
}

async function hoverWithoutDictate(field) {
  await field.hover();
  const controls = field.page().locator('[data-ai-controls]');
  assert.equal(await controls.getByRole('button', { name: 'Dictate', exact: true }).count(), 0);
}

async function sendDiscussPrompt(page, prompt) {
  await page.locator('#discuss-draft:not(:disabled)').fill(prompt);
  await page.locator('#discuss-send[data-discuss-action="send"]').click();
}

async function discussMessageRefresh({ page, service, poll, source, nextSource, nextSimplified }) {
  const active = service.projectDiscuss.read(new URL(page.url()).searchParams.get('conversation'));
  const message = active.messages.find((entry) => entry.text === source);
  const body = page.locator('#discuss-messages [data-discuss-message="' + message.id + '"] [data-chat-body]');
  message.text = nextSource;
  service.projectDiscuss.save(active);
  await poll(
    () => body.innerText(),
    (text) => text.includes(nextSimplified),
    'New Discuss source was not simplified while Bro stayed enabled.'
  );
  await body.click();
  await messageMenu(page).getByRole('button', { name: 'Show original', exact: true }).click();
  assert.ok((await body.innerText()).includes(nextSource));
  const dictation = await dictateDuringRefresh(page, service, body, active.id, message.id, nextSource);
  return {
    sourceUpdate: { source: nextSource, simplified: nextSimplified },
    dictation,
  };
}

async function dictateDuringRefresh(page, service, body, conversation, messageId, source) {
  const draft = page.locator('#discuss-draft');
  await draft.fill('Project draft stays here');
  await hoverWithoutDictate(body);
  await page.keyboard.down('Alt');
  await page.keyboard.down('d');
  const editor = body.locator('[data-ai-editor]');
  await editor.waitFor();
  const refreshed = service.projectDiscuss.read(conversation);
  refreshed.messages.find(({ id }) => id === messageId).status = 'refreshed';
  service.projectDiscuss.save(refreshed);
  await page.locator('.discuss-message.assistant .discuss-message-heading').getByText('refreshed').waitFor();
  await finishDictation(page, ' appended');
  assert.equal(await editor.inputValue(), source + ' appended');
  assert.equal(await draft.inputValue(), 'Project draft stays here');
  return { value: await editor.inputValue(), draft: await draft.inputValue() };
}

async function finishDictation(page, transcript) {
  await page.evaluate((text) => {
    window.aiSpeech.onresult({ results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    window.aiSpeech.onend?.();
  }, transcript);
  await page.keyboard.up('d');
  await page.keyboard.up('Alt');
}

function textControlLayout(block, content = '[data-ai-original]') {
  return block.evaluate((node, contentSelector) => {
    const textBox = node.querySelector(contentSelector);
    const text = textBox.getBoundingClientRect();
    const content = textBox.closest('[data-ai-original]')?.getBoundingClientRect() ?? text;
    const buttons = [...node.querySelectorAll('[data-ai-action="copy"], [data-ai-action="bro"]')];
    return {
      contentHeight: content.height,
      blockHeight: node.getBoundingClientRect().height,
      buttons: buttons.map((button) => {
        const bounds = button.getBoundingClientRect();
        return {
          action: button.dataset.aiAction,
          visible: button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          hovered: button.matches(':hover'),
          gap: bounds.top - text.bottom,
          height: bounds.height,
        };
      }),
    };
  }, content);
}

function assertCollapsed(layout) {
  assert.equal(layout.buttons.length, 2);
  assert.ok(
    layout.buttons.every((button) => !button.visible),
    JSON.stringify(layout)
  );
  assert.equal(layout.blockHeight, layout.contentHeight, 'Hidden buttons must occupy no layout space.');
}

function assertExpanded(layout, collapsed) {
  for (const button of layout.buttons) {
    assert.ok(button.visible, `${button.action} must be visible.`);
    assert.equal(button.gap, 0, `${button.action} must touch the bottom of its text box.`);
    assert.ok(
      layout.blockHeight - collapsed.blockHeight >= button.height,
      `${button.action} must fit in the added space.`
    );
  }
}
