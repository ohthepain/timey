import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';

async function valueIs(locator, value) {
  await locator.page().bringToFront();
  const handle = await locator.elementHandle();
  await locator.page().waitForFunction(([input, text]) => input.value === text, [handle, value]);
}

async function verifyWindow(page) {
  const viewport = await page.evaluate(() => [innerWidth, innerHeight]);
  const panel = page.getByLabel('Factory Project Chat');
  const move = await panel.getByTitle('Move window').boundingBox();
  await page.mouse.move(move.x + 2, move.y + 2);
  await page.mouse.down();
  await page.mouse.move(8, 6);
  await page.mouse.up();
  const snapped = await panel.boundingBox();
  assert.deepEqual([snapped.x, snapped.y], [0, 0]);
  const resize = panel.getByLabel('Resize window');
  const start = await resize.boundingBox();
  await page.mouse.move(start.x + 2, start.y + 2);
  await page.mouse.down();
  await page.mouse.move(start.x - 30, start.y - 20);
  await page.mouse.up();
  const position = await panel.boundingBox();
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
  const mode = page.getByRole('combobox', { name: 'Mode', exact: true });
  for (const value of ['Design', 'Review', 'Chat']) {
    await mode.selectOption(value);
    await valueIs(factory.locator('#discuss-mode'), value);
  }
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
  await secondPanel.getByText(/login.*local development/).waitFor();
  const firstPanel = first.getByLabel('Factory Project Chat');
  await firstPanel.getByText(/^\/ · local development/).waitFor();
  const draft = first.getByLabel('Project Chat message');
  await draft.fill('');
  await firstPanel.getByRole('button', { name: 'Reference page' }).click();
  const reference = await draft.inputValue();
  assert.match(reference, /unknown component/);
  await valueIs(second.getByLabel('Project Chat message'), reference);
  await secondPanel.getByRole('button', { name: 'Reference page' }).click();
  const both = await second.getByLabel('Project Chat message').inputValue();
  assert.match(both, /login/);
  assert.ok(both.includes(reference));
  await valueIs(draft, both);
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
      .getByRole('status')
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
  const { project, reply, url, appUrl, context } = await connectedChatFixture(t);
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
  await verifySpeech(connected, draft, factory);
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
