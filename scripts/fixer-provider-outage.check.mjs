import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureProject, startFactory, waitFor } from './fixer-fixture.mjs';

const issue = { id: '20261231-provider', title: 'Recover Work', number: 673 };

function outage() {
  return Object.assign(Error('Provider HTTP 503'), { terminalStatus: 'failed' });
}

test('Work retains provider backoff across restart and resumes one worker after each verified failure', async (t) => {
  const fixture = fixtureProject(t, [issue]);
  const calls = [];
  let now = Date.now();
  const open = () =>
    startFactory(
      fixture,
      async ({ block }) => {
        calls.push(block.kind);
        if (calls.length < 3) throw outage();
        return { summary: 'Verified' };
      },
      { fixer: { manual: true, now: () => now } }
    );
  const first = await open();
  const idle = (factory, count) =>
    waitFor(() => calls.length >= count && !factory.service.flows.active.has(issue.id), 'Work completion ' + count);
  await first.request('flow-action', { action: 'play', issueId: issue.id });
  await idle(first, 1);
  const [saved] = first.service.fixer.assignments();
  assert.equal(saved.blocker.retryAt, now + 15000);
  await first.close();
  const second = await open();
  const { fixer } = second.service;
  await fixer.tick();
  assert.deepEqual(calls, ['work']);
  now = saved.blocker.retryAt;
  await Promise.all([fixer.tick(), fixer.tick()]);
  await idle(second, 2);
  assert.equal(fixer.assignments()[0].blocker.retryAt, now + 30000);
  now += 30000;
  await fixer.tick();
  await idle(second, 3);
  await fixer.tick();
  const { flow } = await second.stores.readIssue(issue.id);
  const attempts = flow.blocks[1].attempts;
  t.diagnostic(JSON.stringify(attempts.map(({ id, status, summary }) => ({ id, status, summary }))));
  assert.deepEqual(
    attempts.map(({ status }) => status),
    ['blocked', 'blocked', 'completed']
  );
  assert.deepEqual(calls, ['work', 'work', 'work']);
});

test('Work preserves a genuine decision even when the provider reports an outage', async (t) => {
  const fixture = fixtureProject(t, [issue]);
  const factory = await startFactory(fixture, async () => {
    throw Object.assign(outage(), { humanInput: { message: 'Choose a target.' } });
  });
  await factory.request('flow-action', { action: 'play', issueId: issue.id });
  await waitFor(
    async () =>
      !factory.service.flows.active.has(issue.id) &&
      (await factory.stores.readIssue(issue.id)).flow.blocks[1].attempts.at(-1)?.status === 'blocked',
    'decision'
  );
  await factory.service.fixer.tick();
  assert.deepEqual(factory.service.fixer.assignments(), []);
  const { flow } = await factory.stores.readIssue(issue.id);
  assert.equal(flow.blocks[1].attempts[0].result.humanInput.message, 'Choose a target.');
});
