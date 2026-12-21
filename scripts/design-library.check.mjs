import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';
import { integrationBundle } from './design-integration.mjs';

const button = (app, name) => app.getByRole('button', { name, exact: true });
async function send(app, text) {
  await app.getByLabel('Project Chat message').fill(text);
  await button(app, 'Send').click();
}
async function connect(f, environment) {
  const origin = 'https://' + environment + '.example.test';
  const script = await integrationBundle(f.url, origin, environment, 'revision-' + environment);
  await f.context.route(origin + '/**', (route) =>
    route.fulfill(
      route.request().url().endsWith('.js')
        ? { contentType: 'application/javascript', body: script }
        : { contentType: 'text/html', body: '<main>Book catalogue</main><script src="/operator.js"></script>' }
    )
  );
  writeFileSync(join(f.project, '.issues/factory-ui/project-app.json'), JSON.stringify({ url: origin }));
  const factory = await f.context.newPage();
  await factory.goto(f.url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  const app = await openFromFactory(factory);
  await app.getByLabel('Mode', { exact: true }).selectOption('Design');
  await button(app, 'Expand').click();
  return app;
}
test('second app connects from staging and production with isolated previews and project settings', async (t) => {
  const submitted = [];
  const f = await connectedChatFixture(t, (message) => {
    submitted.push(message);
    return {
      text: 'Try the catalogue',
      design: { heading: 'Sample catalogue', actions: [{ kind: 'write', label: 'Add book', target: 'Example' }] },
    };
  });
  f.reply.resolve();
  for (const environment of ['staging', 'production']) {
    const app = await connect(f, environment);
    await send(app, 'Add an example book');
    await app.getByLabel('Design version', { exact: true }).selectOption({ index: 1 });
    assert.equal(submitted.at(-1).source.environment, environment);
    assert.equal(submitted.at(-1).source.revision, 'revision-' + environment);
    await button(app, 'Open comparison').click();
    const preview = app.getByLabel('Prototype comparison');
    const frame = preview.frameLocator('iframe');
    await frame.getByRole('button', { name: 'Add book' }).click();
    await frame
      .locator('#records')
      .getByText(/Example/)
      .waitFor();
    assert.equal(await app.locator('main').first().textContent(), 'Book catalogue');
    assert.equal(await preview.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    await preview.screenshot({ path: join(f.project, environment + '.png') });
    await app.close();
  }
  await assert.rejects(integrationBundle(f.url, 'https://untrusted.test/path', 'production', 'a'), /exact HTTP/);
  console.log('Integration evidence', f.project);
});

test('gallery restores archived decisions and only applies agreed defaults', async (t) => {
  const f = await connectedChatFixture(t, (message) =>
    message.text === 'First alternatives'
      ? {
          text: 'Two choices',
          designs: ['First', 'Second'].map((heading) => ({ heading, accent: '#457899', layout: 'row' })),
        }
      : { text: 'Next choice', design: { heading: 'Next' } }
  );
  f.reply.resolve();
  const app = await connect(f, 'staging');
  await send(app, 'First alternatives');
  const versions = app.getByLabel('Design version', { exact: true });
  await versions.selectOption({ index: 1 });
  await app.getByText('Designs', { exact: true }).click();
  await app.getByText('2 alternatives · 2 versions · 0 issues').waitFor();
  const discuss = f.service.projectDiscuss;
  const session = discuss.records().find((s) => s.design?.versions.length);
  const read = () => discuss.read(session.id).design;
  await app.getByText('Project guidelines', { exact: true }).click();
  await button(app, 'Decline accent').click();
  assert.deepEqual(discuss.library.read().defaults, {});
  await send(app, 'Before consent');
  await versions.selectOption({ index: 3 });
  assert.equal(read().versions.at(-1).design.accent, undefined);
  await button(app, 'Reconsider accent').click();
  await button(app, 'Approve accent #457899').click();
  await app.getByText('Project guidelines', { exact: true }).click();
  await app.getByText(/Remove accent/).waitFor();
  await app.getByLabel('Typography', { exact: true }).fill('Use system fonts');
  await button(app, 'Save project guidelines').click();
  await app.getByLabel('Typography', { exact: true }).waitFor({ state: 'hidden' });
  await send(app, 'After consent');
  await versions.selectOption({ index: 4 });
  assert.equal(read().versions.at(-1).design.accent, '#457899');
  assert.equal(read().versions.at(-1).design.layout, undefined);
  assert.equal(discuss.library.read().notes.typography, 'Use system fonts');
  assert.match(read().versions.at(-1).html, /#457899/);
  const filter = app.getByLabel('Design status');
  const latest = read().versions.at(-1);
  discuss.designs.change(session.id, (history) => {
    history.approvals = [
      {
        id: 'decision',
        versionId: latest.id,
        version: latest,
        rationale: 'Keep the catalogue',
        scopeDescription: 'Books',
        unaffected: 'Orders',
      },
    ];
  });
  await filter.selectOption('Approved');
  await app.getByRole('img', { name: 'Prototype thumbnail' }).waitFor();
  discuss.designs.change(session.id, (history) => {
    history.previousProposals = [
      {
        id: 'handoff',
        status: 'completed',
        approvalId: 'decision',
        items: [{ selected: true, id: 'item', title: 'Books', issueId: 'catalogue-issue' }],
      },
    ];
  });
  await filter.selectOption('Issues created');
  await app.getByText(/4 versions · 1 issue/).waitFor();
  await button(app, 'Archive design').click();
  await filter.selectOption('Archived');
  await app.getByRole('img', { name: 'Prototype thumbnail' }).waitFor();
  await app.screenshot({ path: join(f.project, 'gallery.png') });
  await button(app, 'New chat').click();
  await app.getByRole('button', { name: /Open prototype from First alternatives/ }).waitFor();
  await app.getByLabel('Mode', { exact: true }).selectOption('Design');
  await app.getByText('Designs', { exact: true }).click();
  await filter.selectOption('Archived');
  await app.getByRole('img', { name: 'Prototype thumbnail' }).click();
  await app.getByLabel('Design version', { exact: true }).waitFor();
  assert.equal(await versions.inputValue(), latest.id);
  await app.getByText('Designs', { exact: true }).click();
  await app.getByText('Keep the catalogue · Books · Unaffected Orders', { exact: true }).waitFor();
  await app.getByText('Linked issue catalogue-issue').waitFor();
  await app.getByText('Two choices', { exact: false }).first().waitFor();
  await button(app, 'Restore design').click();
  await button(app, 'Archive design').waitFor();
  console.log('Gallery evidence', f.project);
});
