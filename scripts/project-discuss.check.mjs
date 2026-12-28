import { openAiAction, openAiOperator } from './factory-ui/openai-operator.mjs';
import { installCodexFixture } from './codex-schema-fixture.mjs';
import { writeFileSync } from 'node:fs';
import { localNotesBrowserChecks } from './flow-browser-local-notes.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectDiscuss, discussChatIndex, projectDiscussionSkills } from './factory-ui/project-discuss.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { listAvailableSkills } from './factory-ui/skills.mjs';

const choices = {
  defaults: { model: 'model-a', effort: 'high' },
  models: [
    { id: 'model-a', name: 'A' },
    { id: 'model-b', name: 'B' },
  ],
  efforts: ['high', 'low'],
};
async function until(read, predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Expected conversation state was not reached.');
}
function fixture(t, turn) {
  const root = mkdtempSync(join(tmpdir(), 'timey-project-discuss-'));
  const calls = [];
  let stopped = 0;
  const provider = {
    async turn(session, message, controls) {
      calls.push({ session, message, controls });
      return turn ? turn(session, message, controls, calls.length) : { text: 'Reply', suggestion: 'What next?' };
    },
    async stop() {
      stopped++;
    },
    async steer() {},
    async answer() {},
    async skills() {
      return [];
    },
    close() {},
  };
  const service = { root, ownServer() {}, serverControl: { allow() {} } };
  const options = { modelSettings: () => choices, createProvider: () => provider };
  const discuss = new ProjectDiscuss(service, options);
  t.after(() => {
    discuss.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, service, options, discuss, calls, provider, stopped: () => stopped };
}

test('inline suggestion sends only the exact latest idle prompt and deduplicates a retried send', async (t) => {
  const { discuss, calls } = fixture(t);
  const conversationId = (await discuss.action({ action: 'create' })).selected.id;
  const send = (input) => discuss.action({ action: 'send', conversationId, ...input });
  const idle = (count) =>
    until(
      () => discuss.read(conversationId),
      (s) => s.status === 'idle' && s.messages.length === count
    );
  await send({ clientId: 'start', text: 'Trace selection' });
  const session = await idle(2);
  const reply = session.messages.at(-1);
  const suggestion = { clientId: 'next', suggestionId: reply.id, text: reply.suggestion };
  await assert.rejects(send({ ...suggestion, text: 'Changed' }), /inline suggestion/);
  discuss.save({ ...session, approvals: [{ requestId: 'pending' }] });
  await assert.rejects(send(suggestion), /inline suggestion/);
  discuss.save({ ...session, queue: [{ id: 'queued' }] });
  await assert.rejects(send(suggestion), /inline suggestion/);
  discuss.save(session);
  await send(suggestion);
  await idle(4);
  await send(suggestion);
  await assert.rejects(send({ ...suggestion, clientId: 'old' }), /inline suggestion/);
  assert.deepEqual(
    calls.map(({ message }) => message.text),
    ['Trace selection', reply.suggestion]
  );
});

test('sidebar polling decodes only changed transcripts and reflects external changes', async (t) => {
  const { discuss, service, options } = fixture(t);
  const external = new ProjectDiscuss(service, options);
  const first = {
    id: 'a',
    title: 'First',
    createdAt: '2026-01-01',
    ownership: { kind: 'issue', issueId: 'one' },
    messages: [],
  };
  const second = {
    id: 'b',
    title: 'Second',
    createdAt: '2026-01-02',
    ownership: { kind: 'issue', issueId: 'two' },
    messages: [],
  };
  discuss.save(first);
  discuss.save(second);

  let transcriptDecodes = 0;
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (body, ...args) => {
    const value = parse(body, ...args);
    if (value?.ownership?.kind === 'issue') transcriptDecodes++;
    return value;
  });
  const indexes = await Promise.all([discussChatIndex(discuss), discussChatIndex(discuss)]);
  assert.deepEqual(indexes[0], indexes[1]);
  assert.equal(transcriptDecodes, 2);

  assert.deepEqual(await discussChatIndex(discuss), indexes[0]);
  assert.equal(transcriptDecodes, 2);

  external.save({ ...second, title: 'Changed elsewhere' });
  const updated = await discussChatIndex(discuss);
  assert.equal(updated.find(({ id }) => id === second.id).title, 'Changed elsewhere');
  assert.equal(transcriptDecodes, 3);

  external.save({ ...second, closedAt: '2026-01-03' });
  assert.deepEqual(
    (await discussChatIndex(discuss)).map(({ id }) => id),
    [first.id]
  );
  rmSync(external.file(first.id));
  assert.deepEqual(await discussChatIndex(discuss), []);
  assert.equal(transcriptDecodes, 4);
});

test('project conversations are idle on read, create is idempotent, and histories are independent', async (t) => {
  const f = fixture(t);
  assert.equal(f.discuss.view().selected, null);
  const first = (await f.discuss.action({ action: 'create', requestId: 'first' })).selected;
  assert.equal((await f.discuss.action({ action: 'create', requestId: 'first' })).selected.id, first.id);
  const second = (await f.discuss.action({ action: 'create', requestId: 'second' })).selected;
  assert.notEqual(first.id, second.id);
  await f.discuss.action({ action: 'draft', conversationId: first.id, draft: { text: 'Preserved draft' } });
  assert.equal(f.discuss.view(first.id).selected.draft.text, 'Preserved draft');
  assert.equal(f.discuss.view(second.id).selected.draft.text, '');
  const note = (await f.discuss.prepareNote({ id: 'keep', text: 'Keep this thought', issueId: 'linked-issue' }))
    .selected;
  const ownership = { kind: 'investigation', issueId: 'linked-issue' };
  const report = (await f.discuss.action({ action: 'create' }, { ownership })).selected;
  assert.deepEqual(new Set(f.discuss.view().conversations.map(({ id }) => id)), new Set([first.id, second.id]));
  assert.equal(f.discuss.view(note.id).selected.noteContext.id, 'keep');
  assert.equal(f.discuss.view(report.id, ownership).selected.id, report.id);
  assert.equal(f.calls.length, 0);
  await assert.rejects(
    () => f.discuss.action({ action: 'settings', conversationId: '../escape', settings: {} }),
    /valid project/
  );
});

test('draft autosave retains text and skills when the saved model is unavailable', async (t) => {
  const { discuss, options, calls } = fixture(t);
  const { selected: conversation } = await discuss.action({ action: 'create' });
  options.modelSettings = () => ({
    ...choices,
    defaults: { model: 'model-b', effort: 'high' },
    models: [choices.models[1]],
  });
  const save = (draft) => discuss.action({ action: 'draft', conversationId: conversation.id, draft });
  await save({ text: 'Keep my draft', skills: ['bro'] });
  assert.deepEqual(discuss.view(conversation.id).selected.settings.skills, ['bro']);
  await assert.rejects(() => save({ text: 'Reject this draft', skills: ['bro', 'bro'] }), /distinct skills/);
  const { selected } = discuss.view(conversation.id);
  assert.equal(selected.draft.text, 'Keep my draft');
  assert.deepEqual(selected.settings.skills, ['bro']);
  assert.equal(selected.settings.model, 'model-a');
  await assert.rejects(
    () => discuss.action({ action: 'send', conversationId: conversation.id, text: selected.draft.text }),
    /Choose an available model/
  );
  assert.equal(calls.length, 0);
});

test('closed conversation rejects a stale send even when another conversation is open', async (t) => {
  const { discuss, calls } = fixture(t);
  const { selected: pinned } = await discuss.action({ action: 'create' });
  const { selected: other } = await discuss.action({ action: 'create' });
  const closed = await discuss.action({ action: 'close', conversationId: pinned.id });
  assert.equal(closed.selected.id, other.id);
  await assert.rejects(
    () => discuss.action({ action: 'send', conversationId: pinned.id, text: 'Keep this in the pinned chat.' }),
    /conversation is closed/
  );
  assert.equal(discuss.view(other.id).selected.messages.length, 0);
  assert.equal(calls.length, 0);
});

void test('dnextnote is available only in live note discussions and deletes before opening the next note', async (t) => {
  const { root, discuss, calls, provider } = fixture(t);
  const connection = { ready: async () => {}, call: async () => ({ data: [] }) };
  provider.skills = (_model, scope) => listAvailableSkills(connection, root, scope);
  const notes = new LocalNotes(root);
  notes.action({ action: 'create', text: 'Following note' });
  notes.action({ action: 'create', text: 'Current note' });
  const [current, following] = notes.view().notes;
  const project = (await discuss.action({ action: 'create' })).selected;
  const note = (await discuss.prepareNote(current)).selected;
  const hasSkill = async (id) =>
    (await projectDiscussionSkills(discuss, undefined, id)).find(({ name }) => name === 'dnextnote');
  assert.equal(await hasSkill(project.id), undefined);
  assert.equal((await hasSkill(note.id)).allowImplicitInvocation, false);
  const send = (conversationId, clientId, text, settings) =>
    discuss.action({ action: 'send', conversationId, clientId, text, settings });
  await assert.rejects(() => send(project.id, 'outside', '/dnextnote'), /Open a current local note/);
  await send(note.id, 'advance', '/dnextnote');
  const view = await until(
    () => discuss.view(note.id).selected,
    ({ status }) => status === 'idle'
  );
  assert.deepEqual(
    notes.view().notes.map(({ id }) => id),
    [following.id]
  );
  assert.equal(view.noteNavigation.messageId, 'advance');
  const next = discuss.view(view.noteNavigation.id).selected;
  assert.equal(next.noteContext.id, following.id);
  assert.equal(await hasSkill(note.id), undefined);
  await assert.rejects(() => send(note.id, 'stale', '/dnextnote'), /Open a current local note/);
  assert.equal(await hasSkill(next.id), undefined);
  await assert.rejects(() => send(next.id, 'last', '', { skills: ['dnextnote'] }), /Open a current local note/);
  assert.deepEqual(notes.view().notes, [following]);
  assert.equal(calls.length, 0);
});

test('queued edits freeze settings, retain attachments, and dispatch one response at a time', async (t) => {
  const held = Promise.withResolvers();
  const f = fixture(t, async (_session, message, { event }, number) => {
    event({ method: 'item/agentMessage/delta', params: { delta: 'Live partial' } });
    if (number === 1) await held.promise;
    return { text: 'Reply to ' + message.text, suggestion: 'Next question' };
  });
  const id = (await f.discuss.action({ action: 'create' })).selected.id;
  const send = (clientId, text, extra = {}) =>
    f.discuss.action({ action: 'send', conversationId: id, clientId, text, ...extra });
  await send('first', 'First');
  await until(
    () => f.calls.length,
    (n) => n === 1
  );
  await send('second', 'Second', {
    attachments: [{ name: 'note.txt', mime: 'text/plain', data: Buffer.from('Original contents').toString('base64') }],
  });
  await send('second', 'Second');
  assert.equal(f.discuss.read(id).queue.length, 1);
  await f.discuss.action({ action: 'settings', conversationId: id, settings: { model: 'model-b', effort: 'low' } });
  assert.equal(f.discuss.read(id).queue[0].settings.model, 'model-a');
  await f.discuss.action({
    action: 'edit-queued',
    conversationId: id,
    messageId: 'second',
    text: 'Edited second',
    settings: { model: 'model-b', effort: 'low' },
  });
  const queued = f.discuss.read(id).queue[0];
  assert.equal(readFileSync(queued.attachments[0].path, 'utf8'), 'Original contents');
  assert.equal(f.discuss.view(id).selected.queue[0].attachments[0].path, undefined);
  assert.match(f.discuss.view(id).selected.messages.at(-1).text, /Live partial/);
  held.resolve();
  await until(
    () => f.discuss.read(id),
    (s) => s.messages.filter((m) => m.role === 'assistant' && m.status === 'completed').length === 2
  );
  assert.equal(f.calls[0].message.settings.model, 'model-a');
  assert.equal(f.calls[1].message.settings.model, 'model-b');
  assert.equal(f.calls[1].message.text, 'Edited second');
  assert.equal(f.discuss.read(id).queue.length, 0);
});

async function pendingChat(t) {
  const f = fixture(t, async (_session, _message, { event, signal }, number) => {
    event({ method: 'item/agentMessage/delta', params: { delta: 'Kept partial' } });
    if (number === 1)
      await new Promise((resolve, reject) =>
        signal.addEventListener('abort', () => reject(Error('Stopped')), { once: true })
      );
    return { text: 'Retried response', suggestion: '' };
  });
  const id = (await f.discuss.action({ action: 'create' })).selected.id;
  await f.discuss.action({ action: 'send', conversationId: id, clientId: 'original', text: 'Original request' });
  await until(
    () => f.calls.length,
    (n) => n === 1
  );
  await f.discuss.action({ action: 'send', conversationId: id, clientId: 'queued', text: 'Waiting' });
  return { f, id };
}

async function stopChat(f, id) {
  await f.discuss.action({ action: 'stop', conversationId: id });
  await until(
    () => f.discuss.read(id),
    (s) => s.status === 'paused' && !s.activeMessageId
  );
}

for (const action of ['send', 'resume']) {
  test(action + ' after Stop preserves both queued messages in order without replaying the stopped turn', async (t) => {
    const { f, id } = await pendingChat(t);
    await f.discuss.action({ action: 'send', conversationId: id, clientId: 'second', text: 'Also waiting' });
    await stopChat(f, id);
    const fresh = {
      action,
      conversationId: id,
      clientId: 'fresh',
      text: 'Different question',
      settings: { model: 'model-b' },
    };
    await f.discuss.action(fresh);
    if (action === 'send') await f.discuss.action(fresh);
    const saved = await until(
      () => f.discuss.read(id),
      (s) => s.status === 'idle' && !s.queue.length
    );
    const expected = action === 'send' ? ['original', 'fresh', 'queued', 'second'] : ['original', 'queued', 'second'];
    assert.deepEqual(
      f.calls.map(({ message }) => message.id),
      expected
    );
    assert.equal(f.calls[1].message.settings.model, action === 'send' ? 'model-b' : 'model-a');
    assert.equal(saved.messages[1].status, 'stopped');
    assert.equal(saved.messages[1].text, 'Kept partial');
    assert.equal(saved.messages.at(-1).status, 'completed');
  });
}

test('closing a running chat leaves subsequent sends paused until explicit recovery', async (t) => {
  const { f, id } = await pendingChat(t);
  f.discuss.close();
  await until(
    () => f.discuss.read(id),
    (s) => !s.activeMessageId
  );
  const reopened = new ProjectDiscuss(f.service, f.options);
  t.after(() => reopened.close());
  await reopened.action({ action: 'send', conversationId: id, clientId: 'fresh', text: 'Different question' });
  assert.equal(reopened.view(id).selected.paused, true);
  assert.deepEqual(
    reopened.read(id).queue.map((m) => m.id),
    ['queued', 'fresh']
  );
  assert.equal(f.calls.length, 1);
  await reopened.action({ action: 'resume', conversationId: id });
  await until(
    () => reopened.read(id),
    (s) => s.status === 'idle' && !s.queue.length
  );
  assert.deepEqual(
    f.calls.map(({ message }) => message.id),
    ['original', 'queued', 'fresh']
  );
});

test('Stop retains partial output and queue; Retry uses original settings and retains previous attempts', async (t) => {
  const { f, id } = await pendingChat(t);
  await stopChat(f, id);
  assert.equal(f.stopped(), 1);
  assert.equal(f.discuss.read(id).messages.at(-1).text, 'Kept partial');
  assert.equal(f.discuss.read(id).queue.length, 1);
  await f.discuss.action({ action: 'settings', conversationId: id, settings: { model: 'model-b' } });
  await f.discuss.action({ action: 'remove-queued', conversationId: id, messageId: 'queued' });
  await f.discuss.action({ action: 'retry', conversationId: id, messageId: 'original', clientId: 'retry' });
  await until(
    () => f.discuss.read(id),
    (s) => s.messages.at(-1).status === 'completed'
  );
  assert.equal(f.calls[1].message.settings.model, 'model-a');
  assert.equal(f.discuss.read(id).messages.filter((m) => m.role === 'assistant').length, 2);
});

test('reopening an interrupted saved conversation never silently dispatches another turn', async (t) => {
  const f = fixture(t);
  const id = (await f.discuss.action({ action: 'create' })).selected.id;
  f.discuss.change(id, (s) => {
    s.activeMessageId = 'unknown-turn';
    s.status = 'running';
  });
  const reopened = new ProjectDiscuss(f.service, f.options);
  t.after(() => reopened.close());
  await reopened.action({ action: 'send', conversationId: id, text: 'New question' });
  assert.equal(reopened.view(id).selected.status, 'interrupted');
  assert.equal(reopened.read(id).queue.length, 1);
  assert.equal(f.calls.length, 0);
  await assert.rejects(() => reopened.action({ action: 'resume', conversationId: id }), /Retry the interrupted/);
});

test('reading Discuss in a new or preview project creates no settings or conversation files', (t) => {
  const f = fixture(t);
  f.service.reviewMode = 'preview';
  const discuss = new ProjectDiscuss(f.service);
  t.after(() => discuss.close());
  assert.equal(discuss.view().selected, null);
  assert.deepEqual(readdirSync(f.root), []);
});

test('a new message after failure uses current settings before older queued messages', async (t) => {
  const f = fixture(t, async (_session, message) => {
    if (message.settings.clarificationSkill !== 'none') throw Error('Missing clarification skill');
    return { text: 'Recovered', suggestion: '' };
  });
  const id = (await f.discuss.action({ action: 'create' })).selected.id;
  await f.discuss.action({
    action: 'send',
    conversationId: id,
    clientId: 'failed',
    text: 'First',
    settings: { clarificationSkill: 'grilling' },
  });
  await until(
    () => f.discuss.read(id),
    (s) => s.status === 'paused' && !s.activeMessageId
  );
  f.discuss.change(id, (s) => s.queue.push({ ...s.messages[0], id: 'older', status: 'queued' }));
  assert.equal(f.discuss.view(id).selected.queue.length, 1);
  assert.equal(f.calls.length, 1, 'Reading a failed chat must not restart it');
  await f.discuss.action({
    action: 'send',
    conversationId: id,
    clientId: 'fresh',
    text: 'Continue without grilling',
    settings: { clarificationSkill: 'none' },
  });
  await until(
    () => f.calls.length,
    (n) => n >= 2
  );
  assert.equal(f.calls[1].message.id, 'fresh');
  await until(
    () => f.discuss.read(id),
    (s) => !s.activeMessageId
  );
  const saved = f.discuss.read(id);
  assert.equal(saved.messages.find((m) => m.replyTo === 'failed').status, 'failed');
  assert.equal(saved.messages.find((m) => m.replyTo === 'fresh').text, 'Recovered');
  assert.ok(saved.messages.some((m) => m.id === 'older') || saved.queue.some((m) => m.id === 'older'));
});

test('Add skill opens the chat Markdown extension without creating or starting a conversation', async (t) => {
  const f = fixture(t);
  const opened = [];
  f.options.openFile = async (path) => opened.push(path);
  const result = await f.discuss.action({ action: 'open-skill-extension' });
  assert.equal(result.selected, null);
  assert.deepEqual(opened, [join(f.root, 'user/chat/grilling.md')]);
  assert.match(readFileSync(opened[0], 'utf8'), /# Skill list/);
  assert.equal(f.calls.length, 0);
});

test('the Notes browser handoff saves an outgoing Discuss draft before replacing its model fixture', async (t) => {
  const f = fixture(t);
  const session = (await f.discuss.action({ action: 'create', settings: { model: 'model-b' } })).selected;
  f.service.projectDiscuss = f.discuss;
  f.service.projectDiscussOptions = f.options;
  const navigated = Error('Outgoing page navigation completed');
  const page = {
    locator() {
      return { isVisible: async () => false };
    },
    async goto() {
      const discuss = (f.service.projectDiscuss ||= new ProjectDiscuss(f.service, f.service.projectDiscussOptions));
      await discuss.action({
        action: 'draft',
        conversationId: session.id,
        draft: { text: 'Outgoing draft', skills: [] },
      });
      throw navigated;
    },
  };
  await assert.rejects(
    localNotesBrowserChecks({ page, project: f.root, service: f.service }),
    (error) => error === navigated
  );
  assert.equal(f.discuss.view(session.id).selected.draft.text, 'Outgoing draft');
});

test('a queued OpenAI discussion keeps its operator, machine and billing after a header switch', async (t) => {
  const first = Promise.withResolvers();
  const { root, service, discuss, calls } = fixture(t, async (_session, _message, _controls, count) => {
    if (count === 1) await first.promise;
    return { text: 'Delivered' };
  });
  t.after(() => first.resolve());
  installCodexFixture(t, root);
  writeFileSync(join(root, '.env'), 'FACTORY_OPENAI_API_KEY=fixture-remote');
  const device = {
    runnerId: 'desk',
    online: true,
    credentials: { chatgpt: { available: true, credentialRef: 'personal' } },
  };
  service.codexDevices = { local: () => device, byRunner: () => device };
  const alice = { operatorId: 'alice', browserId: 'desk-browser' };
  await openAiOperator.run(alice, async () => {
    const { selected } = await discuss.action({ action: 'create' });
    const send = (id) =>
      discuss.action({ action: 'send', conversationId: selected.id, clientId: id, text: 'Document the result' });
    await send('first-prompt');
    await until(
      () => calls.length,
      (v) => v === 1
    );
    await openAiAction(service, { machine: 'local', action: 'select' });
    await send('second-prompt');
    const before = discuss.read(selected.id);
    assert.equal(before.queue[0].executionConnection.machine, 'remote');
    await assert.rejects(
      openAiOperator.run({ ...alice, operatorId: 'bob' }, () => send('other-owner')),
      /Only the operator/
    );
    first.resolve();
    await until(
      () => calls.length,
      (v) => v === 2
    );
    assert.deepEqual(calls[0].message.executionConnection, calls[1].message.executionConnection);
    const next = await discuss.action({ action: 'create' });
    await discuss.action({
      action: 'send',
      conversationId: next.selected.id,
      clientId: 'local-prompt',
      text: 'Continue here',
    });
    await until(
      () => calls.length,
      (v) => v === 3
    );
    assert.equal(calls[2].message.executionConnection.machine, 'local');
    assert.equal(calls[2].message.executionConnection.method, 'chatgpt');
  });
});

async function suggestedNote(t, create) {
  const { root, discuss } = fixture(t, async (_session, message, controls) => {
    if (message.recommendation) return create(controls);
    return {
      text: 'Agreed',
      recommendations: [
        'create',
        'create-next',
        'create-delete-next',
        'create-delete',
        'delete-next',
        'delete-prev',
      ].map((key) => ({ steps: key.split('-') })),
    };
  });
  const notes = new LocalNotes(root);
  for (const text of ['Last', 'Middle', 'First']) notes.action({ action: 'create', text });
  const [first, middle, last] = notes.read();
  const open = async (source) => {
    const {
      selected: { id },
    } = await discuss.prepareNote(source);
    const view = () => discuss.view(id).selected;
    const send = (text, recommendationId) =>
      discuss.action({ action: 'send', conversationId: id, text, recommendationId });
    assert.ok(view().recommendations.every((option) => ['next', 'prev'].includes(option.id)));
    const idle = () => until(view, (s) => s.status === 'idle');
    await send('Scope agreed');
    const { recommendations } = await idle();
    const choose = (key) => {
      const option = recommendations.find((entry) => entry.id === key);
      assert.ok(option, key);
      return send(option.prompt, option.id);
    };
    return { view, choose, idle };
  };
  return { notes, discuss, first, middle, last, open };
}

for (const [action, retain, destination] of [
  ['create', true],
  ['create-next', true, 'Last'],
  ['create-delete-next', false, 'Last'],
  ['create-delete', false],
  ['dnextnote', false, 'Last'],
  ['delete-prev', false, 'First'],
]) {
  test('note sequence ' + action, async (t) => {
    const issues = [];
    const { notes, discuss, middle, last, open } = await suggestedNote(t, async (controls) => {
      const input = controls.prepareIssueCreation({ description: 'Agreed scope' });
      issues.push(input.requestId);
      await controls.issueCreated('created-issue');
      return { text: 'Created' };
    });
    const source = action === 'create-delete' ? last : middle;
    const { choose, idle } = await open(source);
    assert.deepEqual(issues, []);
    await choose(action);
    const selected = await idle();
    assert.deepEqual(issues, action.startsWith('create') ? [source.id] : []);
    assert.equal(
      notes.read().some((n) => n.id === source.id),
      retain
    );
    if (retain) assert.equal(notes.get(source.id).issueId, 'created-issue');
    assert.equal(
      selected.recommendations.some((option) => option.steps?.includes('create')),
      false
    );
    const target = selected.noteNavigation?.id;
    assert.equal(target && discuss.read(target).noteContext.text, destination);
    assert.equal(selected.noteContext.id, source.id);
  });
}

test('note sequence rejects stale navigation, deletion and creation after changes elsewhere', async (t) => {
  const { notes, middle, first, last, open } = await suggestedNote(t);
  const { choose, view } = await open(middle);
  notes.action({ action: 'move', id: first.id, targetId: middle.id, basis: notes.view().basis });
  for (const id of ['next', 'dnextnote', 'create-next'])
    await assert.rejects(() => choose(id), /recommendation changed/);
  assert.equal(view().recommendations.find((r) => r.id === 'next').targetId, first.id);
  notes.action({ action: 'move', id: first.id, targetId: middle.id, basis: notes.view().basis });
  notes.action({ action: 'move', id: last.id, targetId: middle.id, basis: notes.view().basis });
  assert.ok(!view().recommendations.some((r) => r.steps.includes('next')));
  notes.link(middle.id, 'external', notes.view().basis);
  await assert.rejects(() => choose('create'), /recommendation changed/);
  assert.equal(notes.get(middle.id).issueId, 'external');
  assert.equal(view().noteNavigation, undefined);
});

test('note sequence stops after Cancel on a required decision', async (t) => {
  const { notes, discuss, middle, open } = await suggestedNote(t, async (controls) => {
    const confirmed = await controls.confirmIssueDeletion({ title: 'Disposable proposal' });
    if (confirmed) await controls.issueCreated('unexpected');
    return { text: confirmed ? 'Created' : 'Cancelled' };
  });
  const { view, choose, idle } = await open(middle);
  await choose('create-delete-next');
  const pending = await until(view, (s) => s.approvals.length);
  await discuss.action({
    action: 'answer',
    conversationId: pending.id,
    requestId: pending.approvals[0].requestId,
    response: { decision: 'cancel' },
  });
  const result = await idle();
  assert.equal(result.messages.at(-1).text, 'Cancelled');
  assert.equal(result.noteNavigation, undefined);
  assert.deepEqual(notes.get(middle.id), middle);
});

test('note sequence keeps the created link but stops dependent steps on a mid-turn reorder', async (t) => {
  const { notes, middle, last, open } = await suggestedNote(t, async (controls) => {
    controls.prepareIssueCreation({});
    notes.action({ action: 'move', id: last.id, direction: 'up', basis: notes.view().basis });
    await controls.issueCreated('created');
    return { text: 'unexpected' };
  });
  const { view, choose } = await open(middle);
  await choose('create-delete-next');
  const result = await until(view, (s) => s.messages.some((m) => m.error?.includes('order changed')));
  assert.equal(result.noteNavigation, undefined);
  assert.equal(notes.get(middle.id).issueId, 'created');
});
