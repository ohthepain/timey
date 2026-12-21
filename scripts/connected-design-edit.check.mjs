import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { join } from 'node:path';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';
import { DesignSessions } from './design-session.mjs';

test('review the first alternative within quota and cancel siblings independently', async (t) => {
  await mkdir('.issues/evidence', { recursive: true });
  const project = await mkdtemp('.issues/evidence/alternatives-');
  t.after(() => rm(project, { recursive: true, force: true }));
  const session = { id: 'test' };
  const discuss = {
    directory: project,
    service: { root: project },
    read: () => session,
    change: (_, fn) => fn(session),
  };
  const gates = Array.from({ length: 3 }, () => ({ start: Promise.withResolvers(), end: Promise.withResolvers() }));
  const jobs = new DesignSessions(
    discuss,
    () => [session],
    async ({ design, onProgress, signal }) => {
      const gate = gates[design.index];
      onProgress('Building ' + design.index);
      gate.signal = signal;
      gate.start.resolve();
      await gate.end.promise;
      return { html: '<main>' + design.index + '</main>', diagnostics: [] };
    },
    2
  );
  for (const index of [0, 1, 2])
    jobs.create(session.id, {
      submissionId: 'group',
      clientId: String(index),
      design: { index },
      source: { page: '/test', revision: 'fixture' },
    });
  await Promise.all([gates[0].start.promise, gates[1].start.promise]);
  const [first, second, third] = session.design.versions;
  assert.deepEqual([first.progress, second.progress, third.progress], ['Building 0', 'Building 1', 'Queued']);
  gates[0].end.resolve();
  await gates[2].start.promise;
  jobs.review(session.id, [first.id]);
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'generating');
  jobs.action(session.id, { command: 'cancel', ids: [third.id] });
  assert.equal(second.status, 'generating');
  jobs.action(session.id, { command: 'cancel', ids: [second.id] });
  assert.deepEqual(
    gates.map((g) => g.signal.aborted),
    [false, true, true]
  );
  for (const gate of gates) gate.end.resolve();
  await jobs.queue;
  assert.equal(first.html, '<main>0</main>');
  assert.equal(first.status, 'running');
  assert.ok(!second.html && !third.html);
});

function speechFixture() {
  window.SpeechRecognition = class {
    start() {
      window.words = (text) => this.onresult({ results: [[{ transcript: text }]] });
    }
    stop() {
      this.onend();
    }
    abort() {}
  };
  Object.defineProperty(window, 'speechSynthesis', {
    value: {
      speak(reply) {
        window.playing = reply.text;
      },
      cancel() {
        window.playing = null;
      },
    },
  });
}

async function checkDictation(app, frame, button) {
  await button('Speak latest reply').click();
  assert.equal(await app.evaluate(() => window.playing), 'Try this version');
  await button('Interrupt reply').click();
  await app.waitForFunction(() => window.playing === null);
  await button('Open comparison').click();
  await frame.locator('h1').waitFor();
  await button('Dictate and point').click();
  await app.evaluate(() => window.words('Move this'));
  await app.getByText('Move this', { exact: true }).waitFor();
  await frame.locator('h1').click();
  await app.getByText(/Move this \[1\]/).waitFor();
  await app.evaluate(() => window.words('Move this below that'));
  await app.locator('pre').filter({ hasText: 'below that' }).waitFor();
  await frame.locator('button').click();
  await app.locator('pre').filter({ hasText: '[2]' }).waitFor({ timeout: 5000 });
  assert.match(await app.locator('pre').filter({ hasText: 'below that' }).innerText(), /that \[2\]/);
  await app.getByLabel('Prototype comparison').screenshot({ path: '.issues/evidence/pointing.png' });
  await button('Finish dictation').click();
  await button('Add references to draft').click();
  const draft = await app.getByLabel('Project Chat message').inputValue();
  assert.match(draft, /Move this \[1\] below that \[2\]\n\[1\] Practice.*\n\[2\] Continue/);
}

async function checkRecording(app, frame, button, factory) {
  await button('Open comparison').click();
  await frame.locator('button').click();
  await frame.getByRole('heading', { name: 'Receipt' }).waitFor();
  assert.equal(await app.getByLabel('Replay step').count(), 0);
  await button('Record interaction').click();
  await frame.locator('button').click();
  await app.getByText(/Stop recording \([3-9]/).click();
  await app.getByLabel('First step').fill('2');
  await app.getByLabel('Mask text').fill('Receipt');
  await button('Replay').click();
  await app.getByText('Screen changed', { exact: true }).waitFor();
  await app.getByLabel('Prototype comparison').screenshot({ path: '.issues/evidence/recording.png' });
  const attached = factory.waitForRequest(
    (req) =>
      req.url().includes('/api/project-discuss-action') &&
      req.postDataJSON()?.draft?.attachments?.some((file) => file.name === 'interaction.json')
  );
  await button('Attach edited recording').click();
  const data = (await attached).postDataJSON().draft.attachments.at(-1).data;
  const json = Buffer.from(data, 'base64').toString();
  assert.doesNotMatch(json, /Receipt|Start/);
  assert.match(json, /████/);
  assert.equal(JSON.parse(json)[0].action, 'Click Continue');
  await app.getByText('interaction.json', { exact: true }).first().waitFor();
}

test('edit, point and record in a connected prototype', async (t) => {
  const { project, reply, url, context } = await connectedChatFixture(t, () => ({
    text: 'Try this version',
    design: { heading: 'Practice', actions: [{ kind: 'navigate', label: 'Continue', target: 'Receipt' }] },
  }));
  reply.resolve();
  await context.addInitScript(speechFixture);
  const factory = await context.newPage();
  await factory.goto(url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  const app = await openFromFactory(factory);
  const button = (name) => app.getByRole('button', { name, exact: true });
  await app.getByLabel('Mode', { exact: true }).selectOption('Design');
  await button('Expand').click();
  await app.getByLabel('Project Chat message').fill('Create a prototype');
  await button('Send').click();
  const versions = app.getByLabel('Design version', { exact: true });
  await versions.selectOption({ index: 1 });
  const frame = app.getByLabel('Prototype comparison').frameLocator('iframe');
  await checkDictation(app, frame, button);
  await button('Open comparison').click();
  await frame.locator('h1').waitFor();
  await button('Edit elements').click();
  await frame.locator('h1').click();
  for (const [key, value] of Object.entries({
    x: '23',
    y: '15',
    height: '50',
    width: '190',
    padding: '12',
    margin: '9',
    text: 'Studio',
  })) {
    await app.getByLabel(key, { exact: true }).fill(value);
  }
  await frame.getByRole('heading', { name: 'Studio' }).waitFor();
  await button('Save new version').click();
  await versions.selectOption({ index: 2 });
  await button('Open comparison').click();
  await frame.getByRole('heading', { name: 'Studio' }).waitFor();
  assert.deepEqual(
    await frame
      .locator('h1')
      .evaluate((el) => ['translate', 'width', 'height', 'padding', 'margin'].map((key) => el.style[key])),
    ['23px 15px', '190px', '50px', '12px', '9px']
  );
  const path = join(project, 'direct-edit.png');
  await app.getByLabel('Prototype comparison').screenshot({ path });
  console.log('Sanitized direct edit screenshot', path);
  await button('Return to app').click();
  await versions.selectOption({ index: 1 });
  await button('Open comparison').click();
  await frame.getByRole('heading', { name: 'Practice' }).waitFor();
  await button('Return to app').click();
  await checkRecording(app, frame, button, factory);
});
