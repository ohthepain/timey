import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';
import { noteCapabilities } from './factory-ui/discuss-recommendations.mjs';

const request = 'create and start issue, delete note, next note';
const source = { id: randomUUID(), text: 'Keep the selected track on reload' };
const target = { id: randomUUID(), text: 'Remember the playback speed' };

async function send(page, text) {
  await page.locator('#discuss-draft').fill(text);
  await page.locator('#discuss-send').click();
}

function provider(service, observations, gate) {
  return {
    modelSettings: () => ({
      defaults: { model: 'test', effort: 'high' },
      models: [{ id: 'test', name: 'Test' }],
      efforts: ['high'],
    }),
    skills: async () => [],
    createProvider: () => ({
      async turn(session, message, context) {
        if (message.text === 'Use this wording.')
          return { text: 'Ready to create.', recommendations: [{ steps: ['create'] }] };
        if (message.text === 'Which note is selected?') {
          observations.selected = {
            id: session.id,
            note: session.noteContext,
            steps: noteCapabilities(service.root, session, []),
          };
          return { text: 'Selection checked.' };
        }
        gate?.entered.resolve();
        await gate?.release.promise;
        const tools = createProjectDiscussTools(service, context);
        try {
          await tools.invoke('issue_create', { description: source.text, requestId: randomUUID() });
        } finally {
          gate?.finished.resolve();
        }
        return { text: 'Saved.', recommendations: [{ steps: ['delete'] }] };
      },
      close() {},
    }),
  };
}

async function openDiscussion(t, gate) {
  const { service, browser, server } = await flowChromeFixture(t);
  const notes = new LocalNotes(service.root);
  for (const note of [target, source]) notes.action({ action: 'create', ...note });
  const observations = { starts: [] };
  service.projectDiscussOptions = provider(service, observations, gate);
  const action = service.flows.action.bind(service.flows);
  service.flows.action = (input, options) => {
    if (input.action === 'play') observations.starts.push(notes.get(source.id).issueId);
    return action(input, options);
  };
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(15000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page
    .locator('[data-note-id="' + source.id + '"]')
    .getByRole('button', { name: 'Discuss note' })
    .click();
  await page.waitForFunction(
    () => document.querySelector('#discuss-draft')?.value === 'Ask me questions before creating the issue.'
  );
  await send(page, 'Use this wording.');
  await page.getByText('Ready to create.', { exact: true }).waitFor();
  return { page, service, notes, observations };
}

async function checkDestination({ page, observations, notes, service }) {
  const messages = page.locator('#discuss-messages');
  try {
    await messages.getByText(target.text, { exact: true }).waitFor();
  } catch (error) {
    console.log(await messages.innerText());
    throw error;
  }
  await send(page, 'Which note is selected?');
  await messages.getByText('Selection checked.', { exact: true }).waitFor();
  const { id, note, steps } = observations.selected;
  assert.equal(new URL(page.url()).searchParams.get('conversation'), id);
  assert.equal(note.id, target.id);
  assert.equal(note.text, target.text);
  assert.deepEqual(steps, ['create', 'delete']);
  assert.deepEqual(
    notes.read().map((n) => n.id),
    [target.id]
  );
  const issues = service.flows.issues();
  assert.equal(issues.length, 1);
  assert.deepEqual(observations.starts, [issues[0].id]);
}

test('Typed Start links one issue and opens the next note for the following message', async (t) => {
  const fixture = await openDiscussion(t);
  const { page } = fixture;
  await page.locator('#discuss-draft').fill(request);
  const control = page.locator('#discuss-send');
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Send the agreed note conversion with Start, deletion and next note.',
      expected: 'The next note opens in its own discussion and receives your next message.',
      async act() {
        await control.click();
        await checkDestination(fixture);
      },
    },
  ]);
});

test('A typed request after Create issue uses the same issue', async (t) => {
  const fixture = await openDiscussion(t);
  const { page, notes } = fixture;
  const control = page.locator('#discuss-recommendations [data-prompt-id="create"]');
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Click Create issue to keep the note linked without starting it.',
      expected: 'The discussion shows the issue link and retains the note.',
      async act() {
        await control.click();
        await page.locator('#discuss-messages a[href*="issue="]').first().waitFor();
        await page.locator('#discuss-recommendations [data-prompt-id="delete"]').waitFor();
        assert.ok(notes.get(source.id).issueId);
        assert.deepEqual(fixture.observations.starts, []);
      },
    },
  ]);
  await send(page, request);
  await checkDestination(fixture);
});

test('Switching discussions while conversion runs prevents later redirection', { timeout: 60000 }, async (t) => {
  const gate = {
    entered: Promise.withResolvers(),
    release: Promise.withResolvers(),
    finished: Promise.withResolvers(),
  };
  const { page, notes } = await openDiscussion(t, gate);
  await send(page, request);
  await gate.entered.promise;
  const original = page.url();
  await page.locator('#discuss-new').click();
  await page.waitForURL((url) => url.href !== original);
  const switched = page.url();
  gate.release.resolve();
  await gate.finished.promise;
  await page.waitForResponse((response) => response.url().includes('/api/project-discuss?'));
  assert.equal(page.url(), switched);
  assert.deepEqual(
    notes.read().map((n) => n.id),
    [target.id]
  );
});

test('Rejected Start keeps the issue link and the remaining steps in the source discussion', async (t) => {
  const { page, service, notes } = await openDiscussion(t);
  const original = page.url();
  t.mock.method(service.flows, 'action', async () => {
    throw Error('Start was rejected.');
  });
  await send(page, request);
  const messages = page.locator('#discuss-messages');
  await messages
    .getByText(/Start was rejected/)
    .first()
    .waitFor();
  const { issueId } = notes.get(source.id);
  assert.ok(issueId);
  const link = messages.locator('a[href*="issue="]').first();
  await link.waitFor();
  const selected = service.flows.selected(issueId);
  assert.ok(
    [issueId, String(selected.issueNumber)].includes(
      new URL(await link.getAttribute('href'), page.url()).searchParams.get('issue')
    )
  );
  assert.match(await messages.innerText(), /remaining note steps/i);
  assert.equal(page.url(), original);
  assert.deepEqual(
    notes.read().map((note) => note.id),
    [source.id, target.id]
  );
});
