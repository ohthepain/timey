import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { captureTutorial } from './capture-tutorial.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';
import { createProjectDiscussProvider } from './factory-ui/project-discuss-provider.mjs';

const question = 'What was the earlier code word?';
const instruction = 'Record one sample.';
const failure = 'Sample recorded. The provider failed before replying.';

function disposableCodex(failSample = true) {
  const thread = { id: 'original', status: { type: 'idle' }, turns: [] };
  const prompts = [];
  const effects = [];
  const tools = {
    definitions: [{ name: 'record_sample' }],
    async invoke(name) {
      effects.push(name);
      return { saved: true };
    },
  };
  const connection = {
    requests: new Map(),
    turns: new Map(),
    ready: async () => {},
    close() {},
    async call(method, params) {
      if (method === 'skills/list') return { data: [{ skills: [] }] };
      if (method === 'thread/start') assert.equal(thread.turns.length, 0);
      else assert.equal(params.threadId, thread.id);
      return { thread: { ...thread, turns: params.includeTurns ? thread.turns : [] } };
    },
    async turn(threadId, cwd, prompt, schema, inputs, settings, receipt) {
      assert.equal(threadId, thread.id);
      const request = prompt.split('Current request:\n').at(-1).split('\n')[0];
      prompts.push(request);
      const turn = { id: 'turn-' + prompts.length, status: 'completed', inputs };
      thread.turns.push(turn);
      receipt.accepted({ turnId: turn.id });
      if (request === instruction) return recordSample(this, thread, turn, failSample);
      thread.status.type = 'idle';
      if (request === question) return 'The code word was ' + thread.turns[0].inputs[0].text.split('\n').at(-1) + '.';
      return 'Saved the code word.';
    },
  };
  return { connection, thread, prompts, effects, tools };
}

async function recordSample(connection, thread, turn, failSample) {
  const threadId = thread.id;
  connection.turns.set(threadId, { started: Promise.resolve({ turn }) });
  await connection.toolHandler({ threadId, turnId: turn.id, callId: 'one', tool: 'record_sample', arguments: {} });
  connection.turns.delete(threadId);
  if (!failSample) return 'Sample recorded.';
  thread.status.type = 'systemError';
  turn.status = 'failed';
  turn.error = { message: failure };
  connection.onEvent({
    method: 'item/autoApprovalReview/completed',
    params: { threadId, reviewId: 'review', review: { status: 'denied', rationale: 'Extra action declined' } },
  });
  connection.onEvent({ method: 'turn/completed', params: { threadId, turn } });
  throw Object.assign(Error(failure), { terminalStatus: 'failed' });
}

async function settled(chat, id, count) {
  for (let i = 0; i < 250; i++) {
    const s = chat.read(id);
    if (!chat.active.has(id) && s.messages.length === count) return s;
    await delay(20);
  }
  assert.fail(chat.read(id).messages.at(-1)?.error || 'Chat did not settle');
}

async function startChat(service, codex) {
  const chat = (service.projectDiscuss = new ProjectDiscuss(service, {
    createProvider: () => createProjectDiscussProvider(service, codex),
  }));
  const id = (await chat.action({ action: 'create' })).selected.id;
  const send = (input) => chat.action({ conversationId: id, action: 'send', ...input });
  await send({
    text: 'Remember the attached code word.',
    attachments: [{ name: 'word.txt', mime: 'text/plain', data: Buffer.from('Saffron').toString('base64') }],
  });
  const initial = await settled(chat, id, 2);
  assert.equal(initial.messages.at(-1).status, 'completed', initial.messages.at(-1).error);
  return { chat, id, send };
}

async function setup(service, codex) {
  const { chat, id, send } = await startChat(service, codex);
  await send({ text: instruction });
  const saved = await settled(chat, id, 4);
  const reply = saved.messages.at(-1);
  assert.equal(reply.error, failure);
  assert.match(JSON.stringify(reply.chatActivity), /Extra action declined/);
  assert.equal(saved.toolReceipts['turn-2:one'].status, 'completed');
  assert.equal(codex.thread.status.type, 'systemError');
  return { chat, id, saved, send };
}

test('Project chat recalls an attachment after a terminal Codex failure without replaying work', async (t) => {
  const { service, browser, server } = await flowChromeFixture(t);
  const codex = disposableCodex();
  const { chat, id, saved, send } = await setup(service, codex);
  const retry = { action: 'retry', messageId: saved.messages.at(-1).id };
  for (let i = 0; i < 2; i++) await assert.rejects(send(retry), /send a new message/);
  chat.close();
  const reopened = (service.projectDiscuss = new ProjectDiscuss(service, {
    createProvider: () => createProjectDiscussProvider(service, codex),
  }));
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=discuss&conversation=' + id);
  await page.locator('#discuss-draft').fill(question);
  const control = page.locator('#discuss-send');
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Send a new question after the provider failure.',
      expected: 'The chat recalls Saffron and keeps the failed reply in history.',
      async act() {
        await control.click();
        await page.locator('#discuss-messages').getByText('The code word was Saffron.', { exact: true }).waitFor();
        const after = await settled(reopened, id, 6);
        assert.equal(after.threadId, saved.threadId);
        assert.deepEqual(after.messages.slice(0, 4), saved.messages);
        assert.deepEqual(after.toolReceipts, saved.toolReceipts);
        assert.deepEqual(after.settings, saved.settings);
        assert.equal(readFileSync(after.messages[0].attachments[0].path, 'utf8'), 'Saffron');
        assert.equal(codex.thread.status.type, 'idle');
        await reopened.action({ action: 'send', conversationId: id, clientId: after.messages[4].id, text: question });
        assert.equal(reopened.read(id).messages.length, 6);
      },
    },
  ]);
  assert.deepEqual(codex.prompts, ['Remember the attached code word.', instruction, question]);
  assert.deepEqual(codex.effects, ['record_sample']);
});

test('Retry deduplicates a rejected follow-up after active work ends', async (t) => {
  const { service } = await flowChromeFixture(t);
  const codex = disposableCodex();
  const { id, chat, send } = await setup(service, codex);
  codex.thread.status.type = 'active';
  await send({ text: question });
  const blocked = await settled(chat, id, 6);
  assert.match(blocked.messages.at(-1).error, /wait for any work/);
  assert.equal(blocked.turnId, 'turn-2');
  const original = { action: 'retry', messageId: blocked.messages.at(-1).id };
  await send({ ...original, clientId: 'still-blocked' });
  const rejected = await settled(chat, id, 8);
  assert.match(rejected.messages.at(-1).error, /wait for any work/);
  codex.thread.status.type = 'systemError';
  const retry = { action: 'retry', messageId: rejected.messages.at(-1).id, clientId: 'question-retry' };
  await send(retry);
  const result = await settled(chat, id, 10);
  assert.equal(result.messages.at(-1).text, 'The code word was Saffron.');
  await send(retry);
  await assert.rejects(send({ ...original, clientId: 'late-retry' }), /send a new message/);
  assert.equal(chat.read(id).messages.length, 10);
  assert.deepEqual(codex.prompts.slice(1), [instruction, question]);
  assert.deepEqual(codex.effects, ['record_sample']);
});

for (const outcome of ['completed', 'failed']) {
  test(`Retry rejects a fresh client ID after a ${outcome} retry records a sample`, async (t) => {
    const { service, browser, server } = await flowChromeFixture(t);
    const codex = disposableCodex(outcome === 'failed');
    const { chat, id, send } = await startChat(service, codex);
    codex.thread.status.type = 'active';
    await send({ text: instruction });
    const blocked = await settled(chat, id, 4);
    assert.match(blocked.messages.at(-1).error, /wait for any work/);
    codex.thread.status.type = 'idle';
    const retry = { action: 'retry', messageId: blocked.messages.at(-1).id };
    await send({ ...retry, clientId: 'first-retry' });
    const result = await settled(chat, id, 6);
    const reply = result.messages.at(-1);
    assert.equal(reply.status, outcome);
    if (outcome === 'failed') assert.equal(reply.error, failure);
    else assert.equal(reply.text, 'Sample recorded.');
    await assert.rejects(send({ ...retry, clientId: 'second-retry' }), /send a new message/);
    if (outcome === 'completed') await checkHistoricalRetry(browser, server, id, blocked.messages[2].id);
    assert.equal(chat.read(id).messages.length, 6);
    assert.deepEqual(codex.prompts.slice(1), [instruction]);
    assert.deepEqual(codex.effects, ['record_sample']);
    await send({ text: question });
    const continued = await settled(chat, id, 8);
    assert.equal(continued.messages.at(-1).text, 'The code word was Saffron.');
  });
}

async function checkHistoricalRetry(browser, server, id, messageId) {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?projectTab=discuss&conversation=' + id);
  const control = page.locator(`[data-discuss-retry="${messageId}"]`);
  await page.locator('.discuss-message').filter({ has: control }).hover();
  await captureTutorial('Factory', [
    {
      screen: page.locator('body'),
      control,
      instruction: 'Click Retry on the original rejection after the sample was recorded.',
      expected: 'Factory explains that Codex already ran the request and asks for a new message.',
      async act() {
        await control.click();
        await page.locator('#discuss-error').filter({ hasText: 'send a new message' }).waitFor();
      },
    },
  ]);
}

test('Retry of a historical terminal failure remains available to other providers', async (t) => {
  const { service } = await flowChromeFixture(t);
  const sent = [];
  const chat = (service.projectDiscuss = new ProjectDiscuss(service, {
    createProvider: () => ({
      async turn(session, message) {
        sent.push(message.text);
        return { text: 'Done' };
      },
      close() {},
    }),
  }));
  const id = (await chat.action({ action: 'create' })).selected.id;
  const settings = { ...chat.read(id).settings, model: 'anthropic:sonnet' };
  chat.change(id, (s) =>
    s.messages.push(
      { role: 'user', id: 'first', text: question, settings, attachments: [] },
      {
        role: 'assistant',
        id: 'failed',
        replyTo: 'first',
        settings,
        status: 'failed',
        text: '',
        attachments: [],
        chatActivity: [{ kind: 'blocked', text: 'Codex turn failed.' }],
      }
    )
  );
  await chat.action({ action: 'retry', conversationId: id, messageId: 'failed' });
  await settled(chat, id, 4);
  assert.deepEqual(sent, [question]);
});
