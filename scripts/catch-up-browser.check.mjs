import { inboxScreenshot } from './inbox-screenshot.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { flowChromeFixture, issuePage, savedIssue } from './flow-chrome-fixture.mjs';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';
import { LocalNotes } from './factory-ui/local-notes.mjs';

const skill = readFileSync(new URL('../factory/system/skills/catch-up/SKILL.md', import.meta.url), 'utf8');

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
      const suggestion = { label: 'Inspect status', prompt: 'Inspect the current status.' };
      return (
        'Recorded turn ' +
        turns.length +
        '\n\n```timey-recommendations\n' +
        JSON.stringify({ needsInput: true, recommendations: [suggestion] }) +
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

async function exercise(page, discuss, id, turns) {
  const start = turns.length;
  await page.getByRole('button', { name: 'Catch up', exact: true }).waitFor();
  await inboxScreenshot(page, 'recent-' + start);
  const shortcut = page.getByRole('button', { name: 'Catch up', exact: true });
  await shortcut.click();
  await page.getByText('Recorded turn ' + (start + 1), { exact: true }).waitFor();
  assert.equal(turns.length, start + 1);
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
  await shortcut.click();
  await page.getByText('Recorded turn ' + (start + 2), { exact: true }).waitFor();
  assert.equal(turns.length, start + 2);
  for (const turn of turns.slice(start)) {
    assert.equal(turn.id, thread);
    assert.match(turn.prompt, /Current request:\n\$catch-up\n/);
    assert.deepEqual(turn.settings.skills, ['catch-up']);
    assert.equal(turn.inputs.length, 1);
    assert.ok(turn.inputs[0].text.endsWith(skill));
  }
  await other.click();
  await page.getByText('Recorded turn ' + (start + 3), { exact: true }).waitFor();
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
  await exercise(page, discuss, chat.id, turns);
  await page.goto(new URL('/?projectTab=discuss&conversation=' + note.id, page.url()).href);
  await exercise(page, discuss, note.id, turns);
  assert.deepEqual(errors, []);
});
