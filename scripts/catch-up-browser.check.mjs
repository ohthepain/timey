import { captureTutorial } from './capture-tutorial.mjs';
import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';

const skill = readFileSync(new URL('../factory/system/skills/catch-up/SKILL.md', import.meta.url), 'utf8');

const followUp = 'Start the follow-up bug';
const label = 'RECOMMENDATION_RENDERING_CONFIGURATION';

const reviewLabels = [
  'Inspect logs',
  'Compare the changes',
  'Review tests',
  'Explain the failure',
  'Summarize findings',
  'Check the fix',
];
function suggestedReplies(turn) {
  if (turn % 3 === 0) return reviewLabels.map((label) => ({ label, prompt: label + '.' }));
  const suggestion = { label: 'Inspect status', prompt: 'Inspect the current status.' };
  if (turn % 3 === 2) return [suggestion, { label: followUp, prompt: followUp }, { catchUp: true }];
  return [{ label, prompt: 'Show the configuration.' }, suggestion, { catchUp: true }];
}

function recordTurns(service, turns) {
  let thread = 0;
  const connection = {
    ready: async () => {},
    async call(method, params) {
      if (method === 'skills/list') return { data: [] };
      if (method === 'thread/start' || method === 'thread/resume') {
        assert.equal(params.sandbox, 'workspace-write');
        assert.equal(params.approvalPolicy, 'on-request');
        return { thread: { id: params.threadId ?? 'thread-' + ++thread } };
      }
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: 'idle' } } };
      return {};
    },
    async turn(id, cwd, prompt, schema, inputs, settings, receipt) {
      turns.push({ id, prompt, inputs, settings });
      receipt.accepted({ turnId: 'turn-' + turns.length });
      const needsInput = turns.filter((turn) => turn.id === id).length === 1;
      return (
        'Recorded turn ' +
        turns.length +
        (needsInput ? '\n\nWhat should I inspect?' : '') +
        '\n\n```timey-recommendations\n' +
        JSON.stringify({
          needsInput,
          recommendations: suggestedReplies(turns.length),
        }) +
        '\n```'
      );
    },
    close() {},
  };
  service.projectDiscuss = new ProjectDiscuss(service, {
    connection,
    flows: () => service.flows,
    modelSettings: () => ({
      defaults: { model: 'fixture', effort: 'high' },
      models: [{ id: 'fixture' }],
      efforts: ['high'],
    }),
  });
  return service.projectDiscuss;
}

async function buttonBoxes(prompts) {
  return prompts.evaluateAll((buttons) =>
    buttons.map((button) => {
      const { top, bottom, left, right } = button.getBoundingClientRect();
      return {
        top,
        bottom,
        left,
        right,
        overflow: button.scrollWidth > button.clientWidth || button.scrollHeight > button.clientHeight,
      };
    })
  );
}

async function checkFollowUp(form, chat, wrap) {
  const row = form.getByLabel('Recommended prompts');
  const buttons = row.getByRole('button');
  assert.deepEqual(await buttons.allTextContents(), ['Inspect status', followUp, 'Catch up']);
  const boxes = await buttonBoxes(buttons);
  const frame = await row.boundingBox();
  console.log(chat, {
    composer: await form.boundingBox(),
    frame,
    boxes,
    gap: await row.evaluate((node) => getComputedStyle(node).gap),
  });
  await inboxScreenshot(form.page(), chat + (wrap ? '-wrap' : '-pair'));
  const [first, follow, shortcut] = boxes;
  if (wrap) assert.ok(follow.bottom <= shortcut.top);
  else {
    assert.equal(follow.top, shortcut.top);
    assert.ok(follow.right <= shortcut.left);
  }
  assert.ok(first.bottom <= follow.top);
  for (const box of boxes) assert.ok(!box.overflow && box.left >= frame.x && box.right <= frame.x + frame.width);
}

async function checkLayout(form, chat, narrow) {
  const prompts = form.getByLabel('Recommended prompts').getByRole('button');
  assert.deepEqual(await prompts.allTextContents(), [label, 'Inspect status', 'Catch up']);
  const boxes = await buttonBoxes(prompts);
  const [config, status, shortcut] = boxes;
  const frame = await form.boundingBox();
  console.log(chat, narrow ? 'narrow' : 'wide', boxes);
  assert.equal(status.top, shortcut.top);
  assert.ok(status.right <= shortcut.left);
  if (narrow) assert.ok(config.bottom <= status.top);
  else {
    assert.equal(config.top, status.top);
    assert.ok(config.right <= status.left);
  }
  for (const box of boxes) {
    assert.ok(box.left >= frame.x && box.right <= frame.x + frame.width, 'Prompt extends outside composer');
    assert.equal(box.overflow, false);
  }
  for (const button of await prompts.all()) await button.click({ trial: true });
}

async function revisitQuestion(page, request) {
  await page.reload();
  const control = page.locator('#sidebar-chats').getByRole('button', { name: 'Needs input' });
  await control.waitFor();
  await captureTutorial(
    'Factory',
    [
      {
        screen: page.locator('body'),
        control,
        instruction: 'After Catch up, click Needs input in Chats.',
        expected: 'The chat focuses the question you still need to answer.',
        act: async () => {
          await control.click();
          const target = page.locator(`[data-discuss-message="${request.id}"]:focus`);
          await target.waitFor();
          assert.ok(await target.evaluate((node) => node === document.activeElement));
          assert.match(await target.innerText(), /What should I inspect/);
        },
      },
    ],
    '20261224T040409201-9168e07682296ed5'
  );
  return control;
}

async function exercise(page, discuss, id, turns, chat) {
  const start = turns.length;
  const form = page.locator('.discuss-composer:visible');
  const shortcut = form.getByRole('button', { name: 'Catch up', exact: true });
  assert.equal(await shortcut.count(), 0);
  discuss.change(id, (s) =>
    s.messages.push({
      id: 'earlier',
      role: 'assistant',
      status: 'completed',
      createdAt: new Date().toISOString(),
      text: 'Earlier discussion',
      recommendations: [{ id: 'context-catch-up', label: 'Catch up', prompt: '$catch-up' }],
    })
  );
  await page.reload();
  await shortcut.waitFor();
  assert.deepEqual(await form.getByLabel('Recommended prompts').getByRole('button').allTextContents(), ['Catch up']);
  await inboxScreenshot(page, 'recent-' + start);
  await captureTutorial(
    'Factory',
    [
      {
        screen: form,
        control: shortcut,
        instruction: 'Click Catch up in the ' + chat + ' chat.',
        expected: 'The chat sends one request and shows the reply’s suggestions alongside Catch up.',
        act: async () => {
          await shortcut.click();
          await page.getByText('Recorded turn ' + (start + 1), { exact: true }).waitFor();
          assert.equal(turns.length, start + 1);
          await checkLayout(form, chat, false);
        },
      },
    ],
    '20261224T040409201-9168e07682296ed5'
  );
  const session = discuss.read(id);
  assert.equal(session.messages.at(-1).needsInput, true);
  const thread = session.threadId;
  const old = '2020-01-01T00:00:00.000Z';
  for (const message of session.messages) message.createdAt = old;
  writeFileSync(discuss.file(id), JSON.stringify({ ...session, createdAt: old, updatedAt: old }));
  await page.reload();
  const other = page.getByRole('button', { name: 'Inspect status', exact: true });
  await other.waitFor();
  await inboxScreenshot(page, 'suggestions-' + start);
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 375 });
  await inboxScreenshot(form, 'narrow-' + chat);
  await checkLayout(form, chat, true);
  await page.setViewportSize({ ...viewport, width: 410 });
  await captureTutorial(
    'Factory',
    [
      {
        screen: form,
        control: shortcut,
        instruction: 'Click Catch up to get follow-up suggestions in this ' + chat + ' chat.',
        expected: 'Start the follow-up bug and Catch up share the next line below Inspect status.',
        act: async () => {
          await shortcut.click();
          await page.getByText('Recorded turn ' + (start + 2), { exact: true }).waitFor();
          assert.equal(turns.length, start + 2);
          await checkFollowUp(form, chat, false);
        },
      },
    ],
    '20261224T143748010-49d33bfb3454899b'
  );
  await page.setViewportSize({ ...viewport, width: 340 });
  await checkFollowUp(form, chat, true);
  await page.setViewportSize(viewport);
  assert.equal(turns.length, start + 2);
  for (const turn of turns.slice(start)) {
    assert.equal(turn.id, thread);
    assert.match(turn.prompt, /Current request:\n\$catch-up\n/);
    assert.deepEqual(turn.settings.skills, ['catch-up']);
    assert.equal(turn.inputs.length, 1);
    assert.ok(turn.inputs[0].text.endsWith(skill));
  }
  assert.equal(discuss.read(id).messages.at(-1).needsInput, false);
  const flag = await revisitQuestion(page, session.messages.at(-1));
  await other.click();
  await page.getByText('Recorded turn ' + (start + 3), { exact: true }).waitFor();
  assert.deepEqual(
    discuss
      .read(id)
      .messages.at(-1)
      .recommendations.map((option) => option.label),
    reviewLabels
  );
  const index = page.waitForResponse((response) => response.url().endsWith('/api/chat-index') && response.ok());
  await page.reload();
  const chats = await (await index).json();
  assert.ok(!chats.some((chat) => chat.id === id && chat.input));
  const buttons = form.getByLabel('Recommended prompts').getByRole('button');
  await buttons.last().waitFor();
  assert.deepEqual(await buttons.allTextContents(), reviewLabels);
  assert.equal(await flag.count(), 0);
  assert.equal(turns.at(-1).id, thread);
  assert.deepEqual(turns.at(-1).settings.skills, []);
  assert.deepEqual(
    discuss
      .read(id)
      .messages.filter((m) => m.role === 'user' && m.status !== 'context')
      .map((m) => m.text),
    ['$catch-up', '$catch-up', 'Inspect the current status.']
  );
}

test('note and issue shortcuts send the full Catch up skill once per click on new and older threads', async (t) => {
  const f = await flowChromeFixture(t);
  const issue = await savedIssue(f.service, 'catch-up');
  const turns = [];
  const discuss = recordTurns(f.service, turns);
  const notes = new LocalNotes(f.service.root);
  notes.action({ action: 'create', text: 'Check this note' });
  const note = (await discuss.prepareNote(notes.view().notes[0])).selected;
  const { page, errors } = await issuePage(f, issue);
  const response = page.waitForResponse(
    (r) => r.url().endsWith('/api/issue-discuss-action') && r.request().postDataJSON().action === 'create'
  );
  await page.locator('#issue-tab-chat').click();
  const chat = (await (await response).json()).selected;
  await exercise(page, discuss, chat.id, turns, 'issue');
  await page.goto(new URL('/?projectTab=discuss&conversation=' + note.id, page.url()).href);
  await exercise(page, discuss, note.id, turns, 'note');
  assert.deepEqual(errors, []);
});
