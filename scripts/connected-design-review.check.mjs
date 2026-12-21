import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';

function designReply(message) {
  if (message.text === 'What do you think?') return { text: 'The transport heading could be clearer.' };
  if (message.text === 'Any ideas?')
    return { text: 'Try larger buttons or a shorter heading. Shall I prototype these?' };
  const design = {
    mode: 'functional',
    heading: 'Practice room',
    actions: [{ label: 'Next page', kind: 'navigate', target: 'Second page' }],
  };
  if (message.text.includes('quick mockup'))
    return {
      text: 'Quick version',
      design: { ...design, mode: 'mockup', heading: 'Blue controls', accent: '#0055aa' },
    };
  if (message.text.startsWith('Combine')) {
    assert.deepEqual(
      message.designContext.map((v) => v.id),
      message.ids
    );
    assert.equal(message.ids.length, 2);
    return {
      text: 'Combined version',
      design: { ...message.designContext[0].design, accent: message.designContext[1].design.accent },
    };
  }
  if (message.text.startsWith('Refine'))
    return { text: 'Refined version', design: { ...message.designContext[0].design, heading: 'Practice studio' } };
  if (message.text.startsWith('Discard')) return { text: 'Discarded version', discard: true };
  return { text: 'Building version', design };
}
test('compare sequential prototypes from connected Design chat', async (t) => {
  const { project, reply, url, context } = await connectedChatFixture(t, designReply);
  reply.resolve();
  const factory = await context.newPage();
  await factory.goto(url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  const app = await openFromFactory(factory);
  const mode = app.getByLabel('Mode', { exact: true });
  await mode.selectOption('Design');
  const versions = app.getByLabel('Design version', { exact: true });
  const message = app.getByLabel('Project Chat message');
  async function submit(text) {
    await message.fill(text);
    await app.getByRole('button', { name: 'Send', exact: true }).click();
  }
  await app.getByRole('button', { name: 'Expand', exact: true }).click();
  await submit('What do you think?');
  await app.getByText(/The transport heading could be clearer/).waitFor();
  await submit('Any ideas?');
  await app.getByText(/Shall I prototype these/).waitFor();
  assert.equal(await versions.count(), 0);
  await submit('Change the transport heading to Practice room');
  await versions.locator('option').nth(1).waitFor({ state: 'attached' });
  await submit('Make a quick mockup with blue buttons');
  await versions.locator('option').nth(2).waitFor({ state: 'attached' });
  await versions.selectOption({ index: 1 });
  await app.getByLabel('Compare with').selectOption({ index: 1 });
  await app.getByRole('button', { name: 'Open comparison' }).click();
  const comparison = app.getByLabel('Prototype comparison');
  await comparison.locator('iframe').nth(1).waitFor();
  assert.equal(await comparison.locator('iframe').count(), 2);
  assert.deepEqual(
    await comparison.locator('iframe').evaluateAll((frames) => frames.map((frame) => frame.sandbox.value)),
    ['allow-scripts', 'allow-scripts']
  );
  const live = comparison.frameLocator('iframe').first();
  await live.getByRole('button', { name: 'Next page' }).click();
  await live.getByRole('heading', { name: 'Second page' }).waitFor();
  assert.equal(await comparison.frameLocator('iframe').nth(1).getByRole('button').isDisabled(), true);
  await app.screenshot({ path: join(project, 'prototype-comparison.png') });
  await comparison.getByRole('button', { name: 'Return to app' }).click();
  const sent = [];
  await factory.route('**/api/project-discuss-action', async (route) => {
    const data = route.request().postDataJSON();
    if (data.action !== 'send') return route.continue();
    sent.push(data.clientId);
    assert.equal((await route.fetch()).status(), 200);
    await route.abort('failed');
  });
  await submit('Combine the heading from the first with the buttons from the second');
  await versions.locator('option').nth(3).waitFor({ state: 'attached' });
  await factory.unroute('**/api/project-discuss-action');
  await app.reload();
  await versions.locator('option').nth(3).waitFor({ state: 'attached' });
  assert.equal(await versions.locator('option').count(), 4);
  assert.equal(sent.length, 1);
  await versions.selectOption({ index: 3 });
  await app.getByRole('button', { name: 'Open comparison' }).click();
  await live.getByRole('heading', { name: 'Practice room' }).waitFor();
  assert.equal(
    await live.getByRole('button', { name: 'Next page' }).evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(0, 85, 170)'
  );
  await comparison.getByRole('button', { name: 'Return to app' }).click();
  await submit('Refine the heading to Practice studio');
  await versions.locator('option').nth(4).waitFor({ state: 'attached' });
  await versions.selectOption({ index: 4 });
  await submit('Discard this alternative');
  await versions
    .locator('option')
    .filter({ hasText: /discarded/ })
    .waitFor({ state: 'attached' });
  await versions.selectOption({ index: 1 });
  await app.getByRole('button', { name: 'Update to latest app' }).click();
  await versions.locator('option').nth(5).waitFor({ state: 'attached' });
  await app.getByRole('button', { name: 'Stop all prototypes' }).click();
  await versions
    .locator('option')
    .filter({ hasText: /suspended/ })
    .first()
    .waitFor({ state: 'attached' });
  console.log('Sanitized local comparison screenshot', join(project, 'prototype-comparison.png'));
});
