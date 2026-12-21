import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';

const decision = 'Use a separate practice list';
const draft = 'Compare the practice list with the original';
const respond = () => ({
  text: 'Keeping the list separate.',
  design: {
    heading: 'Practice list',
    mode: 'functional',
    actions: [{ kind: 'write', label: 'Add practice', target: 'Private practice' }],
  },
});
async function connect(context, url, create) {
  const factory = await context.newPage();
  await factory.goto(url + '/?projectTab=discuss');
  if (create) await factory.locator('#discuss-new').click();
  return openFromFactory(factory);
}
async function openList(app) {
  await app.getByRole('button', { name: 'Open comparison' }).click();
  return app.frameLocator('iframe[title="' + decision + '"]');
}
async function leave(app) {
  await app.getByRole('button', { name: 'Return to app' }).click();
}
test('a new Chrome process resumes the design and forks an isolated copy', async (t) => {
  const fixture = await connectedChatFixture(t, respond, true);
  fixture.reply.resolve();
  const first = await connect(fixture.context, fixture.url, true);
  await first.getByLabel('Mode', { exact: true }).selectOption('Design');
  await first.getByRole('button', { name: 'Expand', exact: true }).click();
  await first.getByLabel('Project Chat message').fill(decision);
  await first.getByRole('button', { name: 'Send', exact: true }).click();
  const versions = first.getByLabel('Design version', { exact: true });
  await versions.selectOption({ index: 1 });
  const originId = await versions.inputValue();
  const origin = await openList(first);
  await origin.getByRole('button', { name: 'Add practice' }).click();
  await origin.getByRole('listitem').filter({ hasText: 'Private practice' }).waitFor();
  await leave(first);
  await first.getByRole('button', { name: 'Preview screen' }).click();
  await first.getByRole('button', { name: 'Add reference' }).click();
  await first.getByRole('button', { name: 'Remove reference 1', exact: true }).waitFor();
  await first.getByLabel('Project Chat message').fill(draft);
  const context = await fixture.restartBrowser();
  assert.ok(first.isClosed());
  const resumed = await connect(context, fixture.url, false);
  await resumed.getByLabel('Conversation history').locator('p').filter({ hasText: decision }).waitFor();
  await resumed.getByRole('button', { name: 'Remove reference 1', exact: true }).waitFor();
  assert.equal(await resumed.getByLabel('Project Chat message').inputValue(), draft);
  assert.equal(await resumed.getByLabel('Design version', { exact: true }).inputValue(), originId);
  const list = await openList(resumed);
  await list.getByText('Private practice', { exact: true }).waitFor();
  await leave(resumed);
  await resumed.getByRole('button', { name: 'Duplicate design' }).click();
  const originLink = resumed.getByRole('button', { name: 'Open original conversation' });
  await originLink.waitFor();
  await resumed.getByLabel('Conversation history').locator('p').filter({ hasText: decision }).waitFor();
  await resumed.getByLabel('Design version', { exact: true }).selectOption(originId);
  const fork = await openList(resumed);
  await fork.getByText('Private practice', { exact: true }).waitFor();
  await fork.getByRole('button', { name: 'Add practice' }).click();
  await fork.getByText('Private practice', { exact: true }).nth(1).waitFor();
  await resumed.screenshot({ path: join(fixture.project, 'resumed-fork.png') });
  await leave(resumed);
  await originLink.click();
  await originLink.waitFor({ state: 'detached' });
  await resumed.getByLabel('Conversation history').locator('p').filter({ hasText: decision }).waitFor();
  const original = await openList(resumed);
  await original.getByText('Private practice', { exact: true }).waitFor();
  assert.equal(await original.getByText('Private practice', { exact: true }).count(), 1);
  console.log('Sanitized restart and fork evidence', join(fixture.project, 'resumed-fork.png'));
});
