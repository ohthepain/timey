import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { connectedChatFixture } from './connected-chat-browser-fixture.mjs';
import { captureTutorial } from './capture-tutorial.mjs';

const command = ['node', '--test', 'scripts/floating-reference.check.mjs'];
const route = '**/api/project-discuss-action';
const stale = 'Error: This inline suggestion is no longer available. Check the latest reply.';

function provider(turns) {
  return ({ text, attachments, id }) => {
    const data = attachments.find((file) => file.mime === 'application/json');
    const capture = data && JSON.parse(readFileSync(data.path, 'utf8'));
    const image = attachments.find((file) => file.mime === 'image/png');
    if (image) assert.equal(readFileSync(image.path).toString('ascii', 1, 4), 'PNG');
    const row = capture?.elements.find((el) => capture.members.includes(el.id));
    const context = row?.label ?? (capture ? 'Current page' : 'No screen');
    turns.push({
      id,
      text,
      context,
      component: row?.component,
      actions: row?.actions,
      capturedAt: capture?.capturedAt,
      files: attachments.map((file) => file.name),
    });
    const explanation = row?.actions.map((action) => 'Use Play to ' + action.toLowerCase() + '.').join(' ') ?? '';
    return {
      text: 'Reply ' + turns.length + ' · ' + context + ' ' + explanation,
      suggestion: 'Explain action ' + turns.length,
    };
  };
}

function fixtureRow() {
  const div = document.createElement('div');
  div.setAttribute('data-sidebar-issue-shortcuts', '');
  div.style.cssText =
    'position:fixed;left:40px;top:210px;width:320px;height:70px;background:white;color:black;padding:10px;z-index:100';
  div.innerHTML =
    '<a class="issue-row" href="#">#85 Fix export</a><button data-sidebar-issue-play aria-label="Play">▶</button>';
  document.body.append(div);
}

function controls(page) {
  const screen = page.getByLabel('Factory Project Chat', { exact: true });
  const button = (name) => screen.getByRole('button', { name, exact: true });
  return {
    page,
    screen,
    button,
    field: screen.getByLabel('Project Chat message'),
    send: button('Send'),
    hint: screen.locator('.chat-draft span'),
    log: screen.getByRole('log'),
    chip: button('Remove reference 1'),
  };
}

async function selectRow({ page, button, chip }) {
  await page.evaluate(fixtureRow);
  const screen = page.locator('html');
  const select = button('Select components');
  const add = page.getByRole('button', { name: 'Add reference' });
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: select,
      instruction: 'Click Select to choose a component.',
      expected: 'The selection opens over the page.',
      act: async () => {
        await select.click();
        await page.getByRole('dialog', { name: 'Screen selection' }).waitFor();
        await page.locator('.factory-screen-dialog > svg').click({ position: { x: 45, y: 215 } });
        await page.getByText('1 selected', { exact: true }).waitFor();
      },
    },
    {
      screen,
      control: add,
      instruction: 'Click Add reference to keep the selected issue row.',
      expected: 'A numbered reference appears in the chat.',
      act: async () => {
        await add.click();
        await chip.waitFor();
      },
    },
  ]);
  await page
    .locator('[data-sidebar-issue-shortcuts]')
    .last()
    .evaluate((el) => el.remove());
  return { ...tutorial, command };
}

async function exchange(ui, turns, value, expected) {
  const index = turns.length;
  if (value) await ui.field.fill(value);
  else await ui.hint.filter({ hasText: 'Explain action ' + index }).waitFor();
  await ui.send.click();
  await ui.log.getByText('Reply ' + (index + 1) + ' ·', { exact: false }).waitFor();
  assert.equal(turns.length, index + 1);
  const turn = turns[index];
  assert.equal(turn.text, value || 'Explain action ' + index);
  assert.match(turn.context, expected);
  assert.equal(turn.files.length, turn.capturedAt ? 2 : 0);
}

async function awarenessMatrix(ui, turns) {
  const aware = ui.screen.getByLabel('Screen awareness');
  await ui.button('Expand').waitFor();
  await aware.uncheck();
  await exchange(ui, turns, 'Text only', /^No screen$/);
  await ui.button('Compact').waitFor();
  const box = await ui.screen.boundingBox();
  const input = await ui.screen.locator('.chat-input').boundingBox();
  assert.ok(Math.abs(box.y + box.height - input.y - input.height) < 16);
  await exchange(ui, turns, null, /^No screen$/);
  await aware.check();
  await ui.button('Preview screen').waitFor();
  await exchange(ui, turns, 'What is open?', /^Current page$/);
  await exchange(ui, turns, null, /^Current page$/);
}

async function referenceTutorial(ui, turns) {
  const selection = await selectRow(ui);
  const { screen, field, send, log, hint } = ui;
  const index = turns.length;
  await field.fill('Identify row');
  const tutorial = await captureTutorial('Factory', [
    {
      screen,
      control: send,
      instruction: 'Click Send with the numbered issue row attached.',
      expected: 'Factory identifies the issue and its Play action.',
      act: async () => {
        await send.click();
        await log.getByText('Reply ' + (index + 1) + ' · #85 Fix export').waitFor();
        await log.getByText(/Use Play to start or resume issue/).waitFor();
        assert.match(turns[index].context, /Play/);
        assert.equal(turns[index].component, 'SidebarIssueRow');
        await hint.waitFor();
      },
    },
    {
      screen,
      control: send,
      instruction: 'Click Send to ask the suggested follow-up.',
      expected: 'The next reply uses the same reference.',
      act: async () => {
        await exchange(ui, turns, null, /#85 Fix export.*Play/);
        assert.equal(turns.at(-1).capturedAt, turns[index].capturedAt);
      },
    },
  ]);
  return [selection, { ...tutorial, command }];
}

async function rejectStale(ui, turns) {
  const { page, send, hint, field, screen, chip } = ui;
  await hint.waitFor();
  const text = await hint.innerText();
  let rejected;
  await page.route(route, async (r) => {
    const input = r.request().postDataJSON();
    if (input.action !== 'send') return r.continue();
    assert.ok(input.suggestionId);
    rejected = { ...input, suggestionId: 'superseded' };
    await r.continue({ postData: JSON.stringify(rejected) });
  });
  await send.click();
  await screen.getByText(stale, { exact: true }).waitFor();
  await page.unroute(route);
  assert.equal(await field.inputValue(), text);
  assert.ok(await chip.isVisible());
  assert.ok(await ui.button('Retry').isHidden());
  assert.equal(
    await page.evaluate(
      (id) => localStorage.getItem('timey.projectChat.draft.' + id + '.submission'),
      rejected.conversationId
    ),
    null
  );
  await exchange(ui, turns, 'Fresh typed message', /#85 Fix export/);
  await exchange(ui, turns, null, /#85 Fix export/);
  return rejected;
}

async function recover(ui, turns, payload) {
  const { page, field, chip } = ui;
  const key = 'timey.projectChat.draft.' + payload.conversationId + '.submission';
  await page.evaluate(([key, payload]) => localStorage.setItem(key, JSON.stringify(payload)), [key, payload]);
  const sends = [];
  page.on('request', (request) => {
    if (!request.url().endsWith('/api/project-discuss-action')) return;
    const body = request.postDataJSON();
    if (body.action === 'send') sends.push(body.text);
  });
  await page.reload();
  await chip.waitFor();
  await page.waitForFunction((text) => document.querySelector('.chat-draft textarea')?.value === text, payload.text);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), key), null);
  await exchange(ui, turns, 'After reload', /#85 Fix export/);
  assert.deepEqual(sends, ['After reload']);
  assert.equal(await field.inputValue(), '');
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), key), null);
}

async function lostAcknowledgement(ui, turns) {
  const { page, send, button, field, log } = ui;
  const count = turns.length;
  const requests = [];
  await page.route(route, async (r) => {
    const input = r.request().postDataJSON();
    if (input.action !== 'send') return r.continue();
    requests.push(input.clientId);
    const result = await r.fetch();
    assert.equal(result.status(), 200);
    await r.abort('failed');
  });
  await field.fill('Lost acknowledgement');
  await send.click();
  await button('Retry').click();
  await log.getByText('Reply ' + (count + 1) + ' · #85 Fix export').waitFor();
  await page.unroute(route);
  assert.deepEqual(requests, [turns[count].id]);
  assert.equal(turns.length, count + 1);
  assert.equal(await log.getByText('Lost acknowledgement', { exact: false }).count(), 1);
}

test('Floating Factory delivers current prompts and recovers in the same conversation', async (t) => {
  const turns = [];
  const { context, url, reply } = await connectedChatFixture(t, provider(turns));
  reply.resolve();
  const page = await context.newPage();
  await page.goto(url + '/?projectTab=discuss');
  await page.locator('#discuss-new').click();
  await page.getByLabel('Floating Factory chat', { exact: true }).click();
  const ui = controls(page);
  await awarenessMatrix(ui, turns);
  const walkthroughs = await referenceTutorial(ui, turns);
  await exchange(ui, turns, 'What does it do?', /#85 Fix export.*Play/);
  assert.deepEqual(turns.at(-1).actions, ['Start or resume issue']);
  const rejected = await rejectStale(ui, turns);
  await recover(ui, turns, rejected);
  await lostAcknowledgement(ui, turns);
  assert.equal(turns.at(-1).capturedAt, turns[4].capturedAt);
  await ui.chip.click();
  await exchange(ui, turns, 'After removal', /^Current page$/);
  writeFileSync('.issues/floating-proof.json', JSON.stringify({ turns, stale, walkthroughs }));
});
