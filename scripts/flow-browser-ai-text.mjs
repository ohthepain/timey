import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

export async function aiTextBrowserChecks({ page, service, project, poll, screenshot }) {
  await page.goto('about:blank');
  service.projectDiscuss?.close();
  service.projectDiscuss = null;
  const source = 'The synchronization subsystem reconciles concurrent modifications.';
  const simplified = 'The app combines changes made at the same time.';
  const nextSource = 'The persistence layer serializes modifications.';
  const nextSimplified = 'The app saves changes in order.';
  const calls = [];
  const skills = join(project, 'user/skills/bro');
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(skills, 'SKILL.md'), readFileSync(new URL('../.agents/skills/bro/SKILL.md', import.meta.url)));
  const settings = {
    defaults: { model: 'fixture', effort: 'low' },
    models: [{ id: 'fixture', name: 'Fixture' }],
    efforts: ['low'],
  };
  service.projectDiscussOptions = {
    modelSettings: () => settings,
    skills: async () => [],
    createProvider: () => ({
      async turn() {
        return { text: source };
      },
      close() {},
    }),
  };
  service.aiTextOptions = {
    modelSettings: () => settings.defaults,
    createConnection: () => ({
      async ready() {},
      async call(method, params) {
        calls.push({ method, params });
        return method === 'skills/list' ? { data: [] } : { thread: { id: 'bro-fixture' } };
      },
      async turn(thread, cwd, prompt, schema, inputs) {
        const text = JSON.parse(prompt).text;
        assert.equal(typeof text, 'string');
        assert.match(inputs[0].text, /Selected project skill: bro/);
        calls.push({ method: 'rewrite', inputs });
        return text === nextSource ? nextSimplified : simplified;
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
  await page.locator('#discuss-draft:not(:disabled)').waitFor();
  await page.locator('#discuss-draft').fill('Explain synchronization');
  await page.locator('#discuss-send').click();
  const proof = await discussMessageActions({
    page,
    service,
    poll,
    screenshot,
    source,
    simplified,
    nextSource,
    nextSimplified,
  });
  proof.skillInputs = calls.find(({ method }) => method === 'rewrite').inputs;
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
  await page.locator('#project-tab-automate').click();
  await page.locator('[data-session-id="ai-text-home"]').click();
  const homeMessage = page.locator('#home-automate-messages [data-ai-text]');
  await homeMessage.hover();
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
  await draftField.hover();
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
  await reply.hover();
  await page.keyboard.down('Alt');
  await page.keyboard.down('d');
  await finishDictation(page, 'Hovered ');
  assert.equal(await reply.inputValue(), 'Hovered Other field');
  assert.equal(await draftField.inputValue(), source);
  proof.homeHoveredField = await reply.inputValue();
  await screenshot('ai-text-home');
  writeFileSync(join(dirname(project), 'ai-text-controls.json'), JSON.stringify(proof, null, 2) + '\n');
}

async function discussMessageActions({
  page,
  service,
  poll,
  screenshot,
  source,
  simplified,
  nextSource,
  nextSimplified,
}) {
  const message = page.locator('#discuss-messages article.assistant');
  const body = message.locator('[data-ai-text]');
  const row = message.locator('.discuss-message-actions');
  const bro = row.getByRole('button', { name: 'Bro', exact: true });
  const copy = row.getByRole('button', { name: 'Copy message', exact: true });
  await body.waitFor();
  await message.locator('[data-ai-original]').hover();
  const actions = await row.getByRole('button').evaluateAll((buttons) =>
    buttons.map((button) => {
      const { x, y } = button.getBoundingClientRect();
      return { label: button.getAttribute('aria-label') || button.textContent, x, y };
    })
  );
  assert.deepEqual(
    actions.map(({ label }) => label),
    ['Copy message', 'Bro', 'Retry']
  );
  assert.ok(actions[1].x < actions[2].x && actions[1].y === actions[2].y);
  assert.equal(await message.getByRole('button', { name: 'Dictate', exact: true }).count(), 0);
  assert.equal(await message.getByRole('button', { name: /^(Copy|Copy message)$/ }).count(), 1);
  await screenshot('discuss-message-actions');
  await copy.click();
  const clipboard = await poll(
    () => page.evaluate(() => navigator.clipboard.readText()),
    (text) => text === source,
    'Copy message did not copy the Discuss reply.'
  );
  await bro.click();
  await poll(
    () => body.innerText(),
    (text) => text.includes(simplified),
    'Bro did not simplify the Discuss reply.'
  );
  assert.equal(await bro.getAttribute('aria-pressed'), 'true');
  await screenshot('discuss-message-bro');
  const active = service.projectDiscuss.read(new URL(page.url()).searchParams.get('conversation'));
  active.messages.at(-1).text = nextSource;
  service.projectDiscuss.save(active);
  await poll(
    () => body.innerText(),
    (text) => text.includes(nextSimplified),
    'New Discuss source was not simplified while Bro stayed enabled.'
  );
  await body.hover();
  await bro.click();
  assert.ok((await body.innerText()).includes(nextSource));
  const dictation = await dictateDuringRefresh(page, service, body, active.id, nextSource);
  return {
    actions,
    clipboard,
    source,
    simplified,
    sourceUpdate: { source: nextSource, simplified: nextSimplified },
    dictation,
  };
}

async function dictateDuringRefresh(page, service, body, conversation, source) {
  const draft = page.locator('#discuss-draft');
  await draft.fill('Project draft stays here');
  await body.hover();
  await page.keyboard.down('Alt');
  await page.keyboard.down('d');
  const editor = body.locator('[data-ai-editor]');
  await editor.waitFor();
  const refreshed = service.projectDiscuss.read(conversation);
  refreshed.messages.at(-1).status = 'refreshed';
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
