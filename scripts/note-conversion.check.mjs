import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { factoryGitFixture } from './git-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { createProjectDiscussTools } from './factory-ui/project-discuss-tools.mjs';

const command = 'Create issue, delete note, next note';
async function fixture(t, intercept) {
  const { root, git } = factoryGitFixture(t, 'conversion-');
  git('commit', '-qm', 'Fixture');
  git('branch', '-M', 'dev');
  const service = new FactoryUI(root);
  t.after(() => service.close());
  const flows = createIssueFlows(service);
  await ensureProjectStores(service);
  const notes = new LocalNotes(root);
  for (const text of ['Last', 'Next', 'Source']) notes.action({ action: 'create', text });
  const [source, target, last] = notes.read();
  const calls = [];
  const options = {
    modelSettings: () => ({
      defaults: { model: 'test', effort: 'high' },
      models: [{ id: 'test', name: 'Test' }],
      efforts: ['high'],
    }),
    createProvider: () => ({
      async turn(session, message, context) {
        calls.push(message.text);
        const input = {
          description: message.recommendation ? 'Agreed scope' : 'Independent request',
          requestId: randomUUID(),
        };
        if (intercept) await intercept({ notes, source, target, last, context, input, service });
        await createProjectDiscussTools(service, context).invoke('issue_create', input);
        return { text: 'Saved' };
      },
      close() {},
    }),
  };
  let chat = new ProjectDiscuss(service, options);
  t.after(() => chat.close());
  const {
    selected: { id },
  } = await chat.prepareNote(source);
  const read = () => chat.read(id);
  async function submit(fields) {
    await chat.action({ conversationId: id, ...fields });
    await chat.active.get(id)?.task;
    return read();
  }
  const send = (text = command, clientId = randomUUID()) => submit({ action: 'send', text, clientId });
  const retry = async () => {
    chat.close();
    chat = new ProjectDiscuss(service, options);
    return submit({ action: 'retry', messageId: read().messages.findLast((m) => m.role === 'user').id });
  };
  return { notes, source, target, last, flows, calls, send, retry, read, chat, submit };
}

test('Repeated typed commands link once, preserve unrelated creation and skip unrequested steps', async (t) => {
  const { send, notes, source, flows, calls } = await fixture(t);
  await send('Create a separate issue for the player');
  assert.equal(notes.get(source.id).issueId, undefined);
  const id = randomUUID();
  await send('create issue', id);
  const issueId = notes.get(source.id).issueId;
  assert.ok(issueId);
  await send('create issue', id);
  await send('create issue');
  assert.equal(notes.get(source.id).issueId, issueId);
  const result = await send();
  assert.ok(result.noteNavigation);
  assert.deepEqual(calls, ['Create a separate issue for the player', 'create issue']);
  assert.equal(flows.issues().length, 2);
  assert.equal(flows.read(flows.selected(issueId)).blocks.flatMap((b) => b.attempts).length, 0);
});

test('Creation receipt recovers a lost callback, even with a fresh message ID', async (t) => {
  const { send, notes, source, retry, flows, calls } = await fixture(t, async ({ service, context, input }) => {
    await createProjectDiscussTools(service, { prepareIssueCreation: context.prepareIssueCreation }).invoke(
      'issue_create',
      input
    );
    throw Error('Lost creation response');
  });
  const first = await send('create issue');
  assert.equal(first.paused, true);
  assert.equal(notes.get(source.id).issueId, undefined);
  assert.equal(flows.issues().length, 1);
  const recovered = await retry();
  assert.equal(recovered.status, 'idle');
  assert.equal(notes.get(source.id).issueId, flows.issues()[0].id);
  assert.equal(calls.length, 1);
});

test('An uncertain capture without a receipt stops before creating, deleting or navigating', async (t) => {
  const { send, notes, source, retry, flows } = await fixture(t, ({ context, input }) => {
    context.prepareIssueCreation(input);
    throw Error('Interrupted before capture');
  });
  await send();
  const result = await retry();
  assert.match(result.messages.at(-1).error, /receipt unavailable/);
  assert.deepEqual(notes.get(source.id), source);
  assert.equal(result.noteNavigation, undefined);
  assert.equal(flows.issues().length, 0);
});

for (const after of [false, true])
  test(
    'Retry after interruption ' + (after ? 'after' : 'before') + ' deletion performs only remaining steps',
    async (t) => {
      const { send, notes, source, target, retry, flows, calls } = await fixture(t);
      const original = LocalNotes.prototype.deleteDiscussed;
      const links = [];
      t.mock.method(LocalNotes.prototype, 'deleteDiscussed', function (...args) {
        links.push(this.get(source.id).issueId);
        if (links.length === 1 && !after) throw Error('Save failed');
        original.apply(this, args);
        if (links.length === 1) throw Error('Lost deletion response');
      });
      const failed = await send();
      assert.equal(failed.paused, true);
      assert.equal(failed.noteNavigation, undefined);
      const issueId = flows.issues()[0].id;
      assert.deepEqual(links, [issueId]);
      if (!after) assert.equal(notes.get(source.id).issueId, issueId);
      const result = await retry();
      assert.equal(result.status, 'idle');
      assert.ok(result.noteNavigation.id);
      assert.equal(notes.read()[0].id, target.id);
      assert.equal(links.length, after ? 1 : 2);
      assert.equal(calls.length, 1);
      assert.equal(flows.issues().length, 1);
    }
  );

for (const change of ['source', 'destination', 'missing', 'order', 'link'])
  test('Preserve notes on conflicting ' + change, async (t) => {
    const { send, notes, source, target } = await fixture(t, ({ context, input, notes, source, target, last }) => {
      const prepared = context.prepareIssueCreation(input);
      const basis = notes.view().basis;
      const actions = {
        source: () => notes.action({ action: 'edit', id: source.id, text: 'Edited', basis }),
        destination: () => notes.action({ action: 'edit', id: target.id, text: 'Edited', basis }),
        missing: () => notes.action({ action: 'delete', id: target.id, basis }),
        order: () => notes.action({ action: 'move', id: last.id, direction: 'up', basis }),
        link: () => notes.link(source.id, 'other', basis),
      };
      actions[change]();
      return context.issueCreated(prepared.requestId);
    });
    const result = await send();
    assert.equal(result.paused, true);
    assert.equal(result.noteNavigation, undefined);
    assert.equal(notes.get(source.id).text, change === 'source' ? 'Edited' : source.text);
    if (change === 'link') assert.equal(notes.get(source.id).issueId, 'other');
    if (change === 'destination') assert.equal(notes.get(target.id).text, 'Edited');
  });

test('An admitted Start survives deletion failure and a new discussion service without replaying play', async (t) => {
  const { send, retry, source, flows, notes, calls } = await fixture(t);
  const run = Promise.withResolvers();
  flows.clarify = () => run.promise;
  const play = t.mock.method(flows, 'action');
  const deletion = t.mock.method(LocalNotes.prototype, 'deleteDiscussed', () => {
    throw Error('Deletion failed');
  });
  const failed = await send('Create an issue from this note and start it, delete the note and open the next note.');
  const issueId = notes.get(source.id).issueId;
  try {
    assert.match(failed.messages.find((m) => m.status === 'failed').error, /Deletion failed/);
    assert.ok(failed.noteConversion.start.attemptId);
    deletion.mock.restore();
    const done = await retry();
    assert.equal(done.status, 'idle');
    assert.ok(done.noteNavigation.id);
    assert.equal(play.mock.callCount(), 1);
    assert.equal(calls.length, 1);
    assert.equal(flows.issues().length, 1);
  } finally {
    run.resolve({ artifacts: { values: { type: 'feature', goal: 'Test' } } });
    await flows.active.get(issueId)?.task;
  }
});

test('A missing source or destination cannot dispatch a conversion', async (t) => {
  const { send, notes, source, calls } = await fixture(t);
  await assert.rejects(send('create issue, previous note'), /no note/);
  notes.action({ action: 'delete', id: source.id, basis: notes.view().basis });
  await assert.rejects(send(), /no longer exists/);
  assert.deepEqual(calls, []);
});
