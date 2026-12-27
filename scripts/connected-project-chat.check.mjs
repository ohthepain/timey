import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';

async function valueIs(locator, value) {
  await locator.page().bringToFront();
  const handle = await locator.elementHandle();
  await locator.page().waitForFunction(([input, text]) => input.value === text, [handle, value]);
}

async function dragBy(page, box, dx, dy) {
  const x = box.x + 10;
  const y = box.y + 10;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
}

async function verifyWindow(page) {
  const viewport = await page.evaluate(() => [innerWidth, innerHeight]);
  const panel = page.getByLabel('Factory Project Chat');
  const title = await panel.locator('.chat-brand').boundingBox();
  const initial = await panel.boundingBox();
  await dragBy(page, title, -initial.x, -initial.y);
  const snapped = await panel.boundingBox();
  assert.deepEqual([snapped.x, snapped.y], [0, 0]);
  const resize = panel.getByLabel('Resize window');
  const start = await resize.boundingBox();
  assert.ok(start.x < 4 && start.y < 4);
  await dragBy(page, start, 42, 30);
  assert.deepEqual(await panel.boundingBox(), { x: 42, y: 30, width: snapped.width - 42, height: snapped.height - 30 });
  await dragBy(page, await resize.boundingBox(), -22, -15);
  const position = await panel.boundingBox();
  assert.deepEqual(position, { x: 20, y: 15, width: snapped.width - 20, height: snapped.height - 15 });
  await panel.getByRole('button', { name: 'Collapse' }).click();
  await panel.getByRole('button', { name: 'Factory Chat' }).click();
  await page.keyboard.press('Alt+Shift+KeyF');
  await panel.waitFor({ state: 'hidden' });
  await page.keyboard.press('Alt+Shift+KeyF');
  await panel.waitFor();
  await page.reload();
  await panel.waitFor();
  assert.deepEqual(await panel.boundingBox(), position);
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), viewport);
}

function fakeSpeech() {
  window.SpeechRecognition = class {
    start() {
      window.fixtureListening = true;
    }
    abort() {
      window.fixtureListening = false;
    }
    stop() {
      this.onresult?.({ results: [[{ transcript: window.fixtureWords }]] });
      this.onend?.();
      window.fixtureListening = false;
    }
  };
}

async function dictate(page, words) {
  await page.evaluate((value) => {
    window.fixtureWords = value;
  }, words);
  await page.keyboard.down('Alt');
  await page.keyboard.down('KeyD');
  assert.equal(await page.evaluate(() => window.fixtureListening), true);
  await page.keyboard.up('KeyD');
  await page.keyboard.up('Alt');
}

async function verifyComposer(page, factory) {
  assert.equal(await page.getByRole('combobox', { name: 'Mode', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: /Reference page|Observe screen/ }).count(), 0);
  await page.getByRole('button', { name: 'Connection details' }).click();
  await page.getByText(/local development/).waitFor();
  await page.getByRole('button', { name: 'Connection details' }).click();
  await page
    .getByLabel('Attach file')
    .setInputFiles({ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('Example') });
  await factory.locator('#discuss-draft-attachments').getByText('fixture.txt', { exact: true }).waitFor();
}

async function verifySpeech(page, draft, factory) {
  const message = page.getByLabel('Project Chat message');
  await message.fill('');
  await valueIs(draft, '');
  const requests = [];
  factory.on('request', (request) => {
    if (request.url().endsWith('/api/project-discuss-action') && request.postDataJSON()?.action === 'send')
      requests.push(request.postDataJSON().text);
  });
  await dictate(page, 'go');
  await dictate(page, 'spoken draft');
  await valueIs(draft, 'spoken draft');
  await message.fill('Edited spoken draft');
  await dictate(page, 'ready go');
  await factory.getByText('Edited spoken draft ready', { exact: true }).first().waitFor();
  assert.deepEqual(requests, ['Edited spoken draft ready']);
}

async function verifySources(factory, first) {
  const second = await openFromFactory(factory);
  const secondPanel = second.getByLabel('Factory Project Chat');
  await secondPanel.waitFor();
  await second.getByRole('link', { name: 'Sign in', exact: true }).click();
  await secondPanel.getByText('Login', { exact: true }).waitFor();
  const firstPanel = first.getByLabel('Factory Project Chat');
  await firstPanel.getByText('Home', { exact: true }).waitFor();
  const draft = first.getByLabel('Project Chat message');
  await draft.fill('Compare pages');
  await valueIs(second.getByLabel('Project Chat message'), 'Compare pages');
  await second.getByLabel('Project Chat message').fill('Compare pages and sign in');
  await valueIs(draft, 'Compare pages and sign in');
  await first.bringToFront();
  const opened = first.waitForEvent('popup');
  await firstPanel.getByRole('button', { name: 'Pop out' }).click();
  const detached = await opened;
  const source = detached.locator('header');
  await source.waitFor();
  console.log('Detached source on open:', await source.textContent());
  await source.filter({ hasText: /^\/ ·/ }).waitFor();
  await second.bringToFront();
  await second.getByLabel('Project Chat message').click();
  await source.filter({ hasText: '/auth/login' }).waitFor();
  await detached.getByRole('button', { name: 'Pin tab' }).click();
  await first.bringToFront();
  await source.filter({ hasText: '/auth/login' }).waitFor();
  await second.reload();
  await secondPanel.waitFor();
  await source.filter({ hasText: '/auth/login' }).waitFor();
  const message = detached.getByLabel('Project Chat message');
  await message.fill('Keep this draft');
  await valueIs(factory.locator('#discuss-draft'), 'Keep this draft');
  await second.goto('about:blank');
  await source.filter({ hasText: 'Source unavailable' }).waitFor();
  await first.bringToFront();
  await first.keyboard.press('Shift');
  const pinHome = detached.getByRole('button', { name: 'Pin /', exact: true });
  await pinHome.waitFor();
  assert.equal(await message.count(), 0);
  await detached.getByRole('button', { name: 'Unpin tab' }).click();
  await source.filter({ hasText: /^\/ ·/ }).waitFor();
  await valueIs(message, 'Keep this draft');
  await second.goBack();
  await secondPanel.waitFor();
  await second.getByLabel('Project Chat message').click();
  await source.filter({ hasText: '/auth/login' }).waitFor();
  await detached.getByRole('button', { name: 'Pin tab' }).click();
  await second.goto('about:blank');
  await source.filter({ hasText: 'Source unavailable' }).waitFor();
  assert.equal(await message.count(), 0);
  await pinHome.click();
  await source.filter({ hasText: /^\/ ·/ }).waitFor();
  await valueIs(message, 'Keep this draft');
  await detached.close();
  await firstPanel.waitFor();
}

async function verifyInterruptedDelivery(page, factory) {
  const message = page.getByLabel('Project Chat message');
  const route = '**/api/project-discuss-action';
  const seen = [];
  await factory.route(route, async (request) => {
    const payload = request.request().postDataJSON();
    if (payload.action !== 'send') return request.continue();
    seen.push(payload.clientId);
    const committed = await request.fetch();
    assert.equal(committed.status(), 200);
    await request.abort('failed');
  });
  try {
    await message.fill('Uncertain submission');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page
      .getByRole('alert')
      .filter({ hasText: /error|failed|fetch/i })
      .first()
      .waitFor();
    await page.reload();
    await page.getByLabel('Conversation history').getByText('Uncertain submission', { exact: false }).waitFor();
    await valueIs(message, '');
    assert.equal(seen.length, 1);
  } finally {
    await factory.unroute(route);
  }
}

async function reconnect(page) {
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Connect Project Chat' }).click();
  const factory = await opened;
  await factory.getByRole('button', { name: 'Connect existing Timey tab' }).click();
  await valueIs(page.getByLabel('Project Chat message'), 'Continue typing');
}

test('Timey and Factory share an authorized Project Chat across reload and disconnect', async (t) => {
  const { project, reply, url, appUrl, context } = await connectedChatFixture(t, () => ({
    text: 'Fixture response' + '\nAdditional detail'.repeat(32),
  }));
  await context.addInitScript(fakeSpeech);
  const plain = await context.newPage();
  await plain.goto(appUrl);
  await plain.getByRole('button', { name: 'Connect Project Chat' }).waitFor();
  assert.equal(await plain.getByLabel('Project Chat message').count(), 0);
  const factory = await context.newPage();
  await factory.goto(url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  const draft = factory.locator('#discuss-draft');
  await draft.fill('From Factory');
  const connected = await openFromFactory(factory);
  const message = connected.getByLabel('Project Chat message');
  await valueIs(message, 'From Factory');
  await message.fill('Edited in Timey');
  await valueIs(draft, 'Edited in Timey');
  await verifyComposer(connected, factory);
  await verifyWindow(connected);
  await valueIs(message, 'Edited in Timey');
  await connected.getByRole('button', { name: 'Expand', exact: true }).click();
  await connected.getByRole('button', { name: 'Send', exact: true }).click();
  await message.fill('Continue typing');
  reply.resolve();
  await connected.getByText('Fixture response', { exact: false }).waitFor();
  assert.equal(await message.evaluate((input) => input === document.activeElement), true);
  await valueIs(draft, 'Continue typing');
  const log = connected.getByLabel('Conversation history');
  await connected.getByRole('button', { name: 'Compact', exact: true }).click();
  await connected.getByRole('button', { name: 'Expand', exact: true }).click();
  const atEnd = (el) => el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  await connected.waitForFunction(atEnd, await log.elementHandle());
  await log.evaluate((el) => {
    el.scrollTop = 0;
  });
  await verifySpeech(connected, draft, factory);
  const latest = connected.getByRole('button', { name: '↓ Latest' });
  await latest.waitFor();
  assert.equal(await log.evaluate((el) => el.scrollTop), 0);
  await latest.click();
  await connected.waitForFunction(atEnd, await log.elementHandle());
  await verifyInterruptedDelivery(connected, factory);
  await verifySources(factory, connected);
  await message.fill('Continue typing');
  await valueIs(draft, 'Continue typing');
  await connected.screenshot({ path: join(project, 'connected-chat.png') });
  await connected.getByRole('button', { name: 'Disconnect' }).click();
  await connected.getByRole('button', { name: 'Connect Project Chat' }).waitFor();
  assert.equal(await message.count(), 0);
  await reconnect(connected);
  console.log('Sanitized local browser evidence', join(project, 'connected-chat.png'));
});

test('connected prompt suggestions send the requested review, audience and design reference', async (t) => {
  const invoked = [];
  const { context, reply, url } = await connectedChatFixture(t, (message) => {
    invoked.push(message.settings.skills);
    return { text: 'Skill received' };
  });
  reply.resolve();
  const factory = await context.newPage();
  await factory.goto(url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  const app = await openFromFactory(factory);
  const button = (name) => app.getByRole('button', { name, exact: true });
  const sent = [];
  factory.on('request', (req) => {
    if (!req.url().endsWith('/api/project-discuss-action')) return;
    const payload = req.postDataJSON();
    if (payload.action === 'send') sent.push(payload);
  });
  async function send(name) {
    const result = factory.waitForResponse(
      (r) => r.url().endsWith('/api/project-discuss-action') && r.request().postDataJSON().action === 'send'
    );
    await button(name).click();
    assert.equal((await result).status(), 200);
    return sent.at(-1);
  }
  await button('Preview screen').waitFor();
  const audit = await send('Audit');
  assert.match(audit.text, /senior UX designer and CRO specialist.*top 5.*prioritized redesign plan/);
  assert.ok(audit.attachments.some((file) => file.mime === 'image/png'));
  const draft = app.getByLabel('Project Chat message');
  await draft.fill('unsent');
  assert.equal(await button('Audit').count(), 0);
  await draft.fill('');
  await button('Clarity Pass').click();
  await app.getByLabel('Target audience').fill('New drummers');
  const clarity = await send('Send request');
  assert.match(clarity.text, /New drummers.*5 seconds.*provided product facts/);
  await button('Ref Rebuild').click();
  const reference = app.getByLabel('Reference URL');
  await reference.fill('javascript:alert(1)');
  await button('Send request').click();
  assert.equal(await reference.evaluate((input) => input.checkValidity()), false);
  await reference.fill('https://example.org/layout');
  await app.getByLabel('Brand', { exact: true }).fill('Timey');
  await app.getByLabel('Primary CTA').fill('Start practising');
  const rebuild = await send('Send request');
  assert.match(
    rebuild.text,
    /example.org\/layout.*Timey.*Start practising.*design tokens.*analytics events.*form endpoints/
  );
  await app.getByLabel('Screen awareness').uncheck();
  await app.getByLabel('Attach file').setInputFiles({
    name: 'example.png',
    mimeType: 'image/png',
    buffer: Buffer.from(audit.attachments[0].data, 'base64'),
  });
  await app.getByText('example.png', { exact: true }).waitFor();
  await button('Ref Rebuild').click();
  const screenshot = await send('Send request');
  assert.match(screenshot.text, /attached reference screenshot/);
  assert.deepEqual(
    screenshot.attachments.map((a) => a.name),
    ['example.png']
  );
  const access = await send('Accessibility');
  assert.match(access.text, /mobile and desktop.*keyboard.*validation.*placeholder/);
  assert.equal(access.attachments.length, 0);
  assert.equal(sent.length, 5);
  await app.getByLabel('Conversation history').waitFor();
  await app
    .getByLabel('Conversation history')
    .getByText(/Skill received/)
    .nth(4)
    .waitFor();
  assert.deepEqual(invoked, [['audit'], ['clarity-pass'], ['ref-rebuild'], ['ref-rebuild'], ['accessibility']]);
  await exerciseSettings(context, url, app, factory);
});

async function exerciseSettings(context, url, app, factory) {
  const settings = await context.newPage();
  await settings.goto(url + '/?settings=skills');
  const panel = settings.locator('#project-settings-content');
  const editor = panel.locator('[data-design-editor="audit"]');
  async function save() {
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await panel.getByText('Saved', { exact: true }).waitFor();
  }
  await editor.locator('summary').click();
  await editor.getByLabel('Enabled').uncheck();
  await save();
  await app.getByRole('button', { name: 'Audit', exact: true }).waitFor({ state: 'hidden' });
  await editor.locator('summary').click();
  await editor.getByRole('button', { name: 'Restore default' }).click();
  await save();
  await app.getByRole('button', { name: 'Audit', exact: true }).waitFor();
  await panel.getByText('Add design skill', { exact: true }).click();
  const form = panel.locator('[data-new-design]');
  await form.getByLabel('Command').fill('musician-review');
  await form.getByLabel('Button label').fill('Musician review');
  await form.getByLabel('Request template').fill('Review {target} for musicians');
  await form.getByLabel('Skill instructions').fill('Check hands-free navigation.');
  await form.getByRole('button', { name: 'Create design skill' }).click();
  await panel.locator('[data-design-editor="musician-review"]').waitFor();
  await app.getByText('More skills', { exact: true }).click();
  await app.getByRole('button', { name: 'Musician review' }).click();
  await factory
    .locator('#discuss-messages')
    .getByText(/Review this project using the available repository context for musicians/)
    .first()
    .waitFor();
  await factory.locator('#discuss-new').click();
  const suggestions = factory.locator('#discuss-recommendations');
  await suggestions.getByRole('button', { name: 'Clarity Pass' }).click();
  await valueIs(factory.locator('#discuss-draft'), '/clarity-pass ');
  await factory.locator('#discuss-draft').fill('');
  await suggestions.getByRole('button', { name: 'Audit', exact: true }).click();
  await factory
    .locator('#discuss-messages')
    .getByText(/Audit this project as a senior UX designer/)
    .first()
    .waitFor();
}

test('Factory header opens persistent floating chat with screen selection and both skill prefixes', async (t) => {
  const received = [];
  const { context, reply, url } = await connectedChatFixture(t, (message) => {
    received.push(message.settings.skills);
    return { text: 'Checked the page ' + received.length };
  });

  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(error.message));
  page.setDefaultTimeout(12000);
  await page.goto(url);
  const toggle = page.getByRole('button', { name: 'Floating Factory chat' });
  await toggle.click();
  const panel = page.getByLabel('Factory Project Chat');
  await panel.getByRole('button', { name: 'Audit', exact: true }).waitFor();
  const thumbnail = panel.getByRole('img', { name: 'Current screen' });
  await thumbnail.evaluate((image) => image.decode());
  await panel.getByRole('button', { name: 'Preview screen' }).click();
  await page.getByRole('dialog', { name: 'Screen selection' }).getByRole('button', { name: 'Back to page' }).waitFor();
  await page.keyboard.press('Escape');
  await panel.getByLabel('Select components').click();
  await page.getByRole('dialog', { name: 'Screen selection' }).waitFor();
  await page.keyboard.press('Escape');
  await page.reload();
  await panel.getByRole('button', { name: 'Audit', exact: true }).waitFor();
  await panel.getByLabel('Select components').click();
  const selection = page.locator('.factory-screen-dialog > svg');
  await selection.waitFor();
  const box = await selection.boundingBox();
  await page.mouse.move(box.x + 2, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.mouse.up();
  await page.getByRole('button', { name: 'Add reference' }).click();
  await panel
    .getByLabel('Remove reference 1')
    .filter({ hasText: /components/ })
    .waitFor();
  await panel.getByLabel('Project Chat message').fill('Describe this group');
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  const history = panel.getByLabel('Conversation history');
  await history.getByText(/Describe this group/).waitFor();
  const waiting = panel.locator('.chat-response');
  await waiting.filter({ hasText: 'Thinking' }).waitFor();
  const dots = waiting.locator('.chat-dots i');
  assert.equal(await dots.count(), 3);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.ok(await dots.evaluateAll((nodes) => nodes.every((node) => node.getAnimations().length > 0)));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.ok(await dots.evaluateAll((nodes) => nodes.every((node) => getComputedStyle(node).animationName === 'none')));
  const prompts = await panel.getByLabel('Suggested prompts').boundingBox();
  const input = await panel.locator('.chat-input').boundingBox();
  assert.ok(Math.abs(input.y - prompts.y - prompts.height) <= 1);
  reply.resolve();
  await history.getByText(/Checked the page 1/).waitFor();
  await waiting.filter({ hasText: 'Thinking' }).waitFor({ state: 'hidden' });
  await panel.getByRole('button', { name: 'Compact', exact: true }).click();
  for (const prefix of ['/', '$']) {
    await panel.getByLabel('Project Chat message').fill(prefix + 'audit');
    await panel.getByRole('button', { name: 'Audit', exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await panel.getByText('Checked the page ' + (prefix === '/' ? 2 : 3), { exact: false }).waitFor();
  }
  assert.deepEqual(received.slice(1), [['audit'], ['audit']]);
  await toggle.click();
  await panel.waitFor({ state: 'detached' });
});
