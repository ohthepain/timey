import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProjectDiscuss } from './factory-ui/project-discuss.mjs';

test('prototype history survives repair, suspension, restart and an independent branch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = { root, ownServer() {} };
  const attempts = [];
  const options = {
    modelSettings: () => ({ defaults: { model: 'a', effort: 'high' }, models: [{ id: 'a' }], efforts: ['high'] }),
    async buildDesignPreview({ revision, design, onProgress }) {
      attempts.push(revision);
      onProgress('Building');
      if (design.broken) throw Error('Build failed at the fixture component');
      return {
        html: '<main>Ready</main>',
        fidelity: 'Interactive approximation',
        missing: [],
        simulated: [],
        diagnostics: [],
      };
    },
  };
  const app = new ProjectDiscuss(service, options);
  const id = app.create({ requestId: 'conversation' }, {}).selected.id;
  const source = { page: '/beats', revision: 'abc1234' };
  const command = (fields) => app.action({ action: 'design', conversationId: id, ...fields });
  const first = {
    clientId: 'one',
    command: 'create',
    instructions: 'Change the layout',
    source,
    capture: { url: 'https://local.test/beats', revision: source.revision, elements: [{ label: 'Before' }] },
    design: {},
  };
  await command(first);
  await command(first);
  await app.designs.queue;
  const read = () => app.view(id).selected.design.versions;
  const [working] = read();
  assert.equal(working.status, 'running');
  assert.equal(read().length, 1);
  await command({ ...first, clientId: 'two', design: { broken: true } });
  await app.designs.queue;
  assert.deepEqual(attempts, [source.revision, source.revision, source.revision]);
  assert.equal(read()[1].status, 'failed');
  assert.match(read()[1].diagnostics.join(' '), /Build failed/);
  assert.equal(read()[0].html, working.html);
  await command({ command: 'stop-all' });
  assert.equal(read()[0].status, 'suspended');
  await command({ command: 'review', ids: [working.id] });
  assert.equal(read()[0].status, 'running');
  await command({
    command: 'update',
    ids: [working.id],
    source: { ...source, revision: 'def5678' },
    capture: { url: 'https://local.test/beats', revision: 'def5678', elements: [{ label: 'After' }] },
    clientId: 'three',
  });
  await app.designs.queue;
  assert.equal(read()[2].source.revision, 'def5678');
  assert.equal(read()[0].source.revision, source.revision);
  assert.deepEqual(read()[2].differences, ['Removed: Before', 'Added: After']);
  assert.match(read()[2].conflict, /abc1234 to def5678/);
  const fork = await command({ command: 'branch', ids: [working.id], clientId: 'four' });
  assert.equal(fork.selected.design.origin.conversationId, id);
  await app.action({ action: 'design', command: 'discard', conversationId: fork.selected.id, ids: [working.id] });
  assert.ok(!read()[0].discarded);
  const problem = {
    command: 'runtime-error',
    ids: [read()[2].id],
    diagnostic: 'Render failed at https://example.test/?secret=test',
  };
  await command(problem);
  await command(problem);
  await app.designs.queue;
  assert.equal(read()[2].status, 'failed');
  assert.deepEqual(read()[2].diagnostics, ['Render failed at [location]']);
  assert.equal(read()[3].status, 'running');
  assert.equal(read().length, 4);
  await command({
    command: 'update',
    ids: [working.id],
    source: { page: '/elsewhere', revision: 'efab123' },
    capture: first.capture,
    clientId: 'stale',
  });
  await app.designs.queue;
  const stale = app.read(id).design.versions.at(-1);
  assert.equal(stale.capture, null);
  assert.equal(stale.source.page, source.page);
  assert.match(stale.differences.join(' '), /fallback/);
  assert.deepEqual(app.read(id).design.versions[0].capture, first.capture);
  const restarted = new ProjectDiscuss(service, options);
  assert.deepEqual(restarted.view(id).selected.design.versions, read());
});

test('queued prototypes keep their submitted screen across navigation and cancellation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  const permit = Promise.withResolvers();
  const builds = [];
  const app = new ProjectDiscuss(
    { root, ownServer() {} },
    {
      modelSettings: () => ({ defaults: { model: 'a', effort: 'high' }, models: [{ id: 'a' }], efforts: ['high'] }),
      async buildDesignPreview({ design, revision }) {
        builds.push({ design, revision });
        started.resolve();
        await permit.promise;
        return { html: '<article>Fixture</article>', diagnostics: [] };
      },
    }
  );
  const original = app.create({ requestId: 'original' }, {}).selected.id;
  const other = app.create({ requestId: 'elsewhere' }, {}).selected.id;
  const action = (conversationId, fields) => app.action({ action: 'design', conversationId, ...fields });
  const create = {
    command: 'create',
    source: { page: '/first', revision: 'first' },
    clientId: 'first',
    design: { title: 'first' },
  };
  await action(original, create);
  await started.promise;
  assert.equal(app.view(original).selected.design.versions[0].status, 'generating');
  const queued = await action(other, { ...create, clientId: 'second', source: { page: '/next', revision: 'second' } });
  assert.equal(queued.selected.design.versions[0].status, 'queued');
  await action(other, { command: 'cancel', ids: [queued.selected.design.versions[0].id] });
  await action(other, {
    ...create,
    clientId: 'revision',
    source: { page: '/next', revision: 'revised' },
    design: { title: 'Revised' },
  });
  permit.resolve();
  await app.designs.queue;
  assert.deepEqual(
    builds.map(({ revision }) => revision),
    ['first', 'revised']
  );
  assert.equal(app.view(original).selected.design.versions[0].source.page, '/first');
  assert.equal(app.view(other).selected.design.versions[0].status, 'suspended');
});
