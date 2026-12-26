import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { ensureProjectStores, closeProjectStores, ensureProjectCoordination } from './factory-ui/stores/runtime.mjs';
import { postgresFixture } from './factory-postgres-fixture.mjs';
import { createSharedIssueQueue } from './factory-ui/shared-issue-queue.mjs';

const id = '20261201T090000-abcd';
const report = `---\nid: ${id}\ntitle: History\nstate: backlog\n---\nOriginal report\n`;
const flow = {
  id,
  revision: 4,
  blocks: [{ id: 'work', attempts: [{ runnerId: 'previous', status: 'completed', output: 'history' }] }],
};
function fixture(t, name = 'files', kind = 'git') {
  const { root, git } = gitFixture(t, 'queue-upgrade-');
  const save = (path, value) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  save('folder.md', '---\nbranch: delivery\n---\n');
  git('add', 'folder.md');
  git('commit', '-qm', 'Source');
  if (kind === 'git') git('remote', 'add', 'origin', root);
  const config = {
    version: 1,
    projectId: 'fixture',
    issueDefault: name,
    coordination: name,
    artifacts: name,
    stores: [{ id: name, label: 'Team', kind, ...(kind === 'git' && { branch: 'queue' }) }],
  };
  save('.issues/stores.json', config);
  save('.issues/' + id + '.md', report);
  save('.issues/flows/' + id + '/flow.json', flow);
  save('.issues/issue-numbers.json', { version: 1, next: 28, issues: { [id]: 27 } });
  const service = { root, ownServer() {} };
  t.after(() => closeProjectStores(service));
  function snapshot() {
    const files = readdirSync(join(root, '.issues'), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name))
      .sort();
    return {
      files: files.map((p) => [p, readFileSync(p, 'utf8')]),
      refs: git('show-ref'),
      index: git('ls-files', '--stage'),
      folder: readFileSync(join(root, 'folder.md'), 'utf8'),
    };
  }
  return { root, git, save, config, service, snapshot };
}

const unsafe = [
  [
    'folder credential reference',
    (f) => {
      f.config.stores.push({
        id: 'missing',
        kind: 'postgres',
        label: 'Database',
        urlEnv: 'FACTORY_FOLDER_FIXTURE_URL',
      });
      f.save('user/Child/folder.md', '---\nissue_store: missing\n---\n');
    },
    /FACTORY_FOLDER_FIXTURE_URL/,
  ],
  [
    'retired folder destination',
    (f) => {
      f.config.stores.push({ id: 'local', kind: 'files', label: 'Local' });
      f.save('user/Child/folder.md', '---\nissue_store: local\n---\n');
    },
    /Child.*profile/,
  ],

  ['tracked reports', (f) => f.git('add', '-f', '.issues/' + id + '.md'), /detach-issue-reports/],
  [
    'delivery target',
    (f) => {
      f.config.stores[0].branch = 'delivery';
    },
    /dedicated.*delivery/i,
  ],
  ['source on queue branch', (f) => f.git('branch', 'queue'), /unrelated data/],
  ['legacy remote claim', (f) => f.git('branch', 'claims/old'), /claims\/old/],
  ['pending queue PR', (f) => f.git('branch', 'queue-updates/old'), /queue-updates\/old/],
  ['local claim', (f) => f.save('.issues/shared-issue-claims/' + id + '.json', {}), /claim.*20261201/i],
  ['publication', (f) => f.save('.issues/shared-publication/' + id + '.json', {}), /publication.*20261201/i],
  [
    'pending review',
    (f) => f.save('.issues/shared-queue/' + id + '.json', { status: 'review' }),
    /publication.*20261201/i,
  ],
  [
    'running attempt',
    (f) => f.save('.issues/flows/' + id + '/flow.json', { blocks: [{ attempts: [{ status: 'running' }] }] }),
    /active legacy attempts/i,
  ],
  [
    'missing child',
    (f) =>
      f.save(
        '.issues/' + id + '.md',
        report.replace('state:', 'issue_group:\n  children:\n    - id: 20261201-missing\nstate:')
      ),
    /missing sub-issue/i,
  ],
  [
    'missing folder default',
    (f) => f.save('user/Child/folder.md', '---\nissue_store: absent\n---\n'),
    /Child.*profile/i,
  ],
  [
    'missing destination',
    (f) => {
      f.config.issueDefault = 'missing';
    },
    /destination is missing/,
  ],
  [
    'mixed destinations',
    (f) => {
      f.config.stores.push({ id: 'local', label: 'Local', kind: 'files' });
      f.config.artifacts = 'local';
    },
    /mixes local and remote/,
  ],
  [
    'literal credential',
    (f) => {
      f.config.stores.push({ id: 'pg', label: 'Database', kind: 'postgres', urlEnv: 'postgres://invalid' });
    },
    /references/i,
  ],
  [
    'missing credential reference',
    (f) => {
      f.config.stores.push({ id: 'pg', label: 'Database', kind: 'postgres', urlEnv: 'FACTORY_MISSING_FIXTURE_URL' });
      f.config.artifacts = 'pg';
    },
    /FACTORY_MISSING_FIXTURE_URL/,
  ],
];
for (const [label, prepare, expected] of unsafe)
  test('refuse before writing: ' + label, async (t) => {
    const f = fixture(t);
    prepare(f);
    f.save('.issues/stores.json', f.config);
    const before = f.snapshot();
    await assert.rejects(ensureProjectStores(f.service, { fresh: true }), expected);
    assert.deepEqual(f.snapshot(), before);
    await assert.rejects(ensureProjectCoordination(f.service), expected);
    assert.deepEqual(f.snapshot(), before);
  });
async function repeat(f) {
  const project = await ensureProjectStores(f.service, { fresh: true });
  const original = await project.readIssue(id);
  assert.equal(original.report, report);
  assert.equal(original.number, 27);
  assert.equal(original.id, id);
  assert.equal(original.storeId, f.config.issueDefault);
  assert.deepEqual(original.flow, flow);
  const owner = { issueId: id, runnerId: 'peer', attemptId: 'attempt', token: 'owned' };
  const key = 'claims/' + id;
  await project.records.commit({
    operationId: 'retain-owner',
    expected: [{ key, revision: null }],
    writes: [{ key, value: owner }],
  });
  const before = f.git('show-ref');
  await closeProjectStores(f.service);
  const next = await ensureProjectStores(f.service, { fresh: true });
  assert.deepEqual(await next.readIssue(id), original);
  assert.deepEqual((await next.records.get(key)).value, owner);
  assert.equal(next.runnerId, project.runnerId);
  assert.equal(f.git('show-ref'), before);
}
test('reconcile pending publication then upgrade a named Git profile twice', async (t) => {
  const f = fixture(t, 'team');
  const path = '.issues/shared-publication/' + id + '.json';
  f.save(path, { issueId: id });
  await assert.rejects(ensureProjectStores(f.service), /publication/i);
  renameSync(join(f.root, path), join(f.root, 'reviewed.json'));
  f.save('folder.md', '---\nbranch: delivery\nissue_store: team\n---\n');
  await repeat(f);
  assert.equal(JSON.parse(readFileSync(join(f.root, '.issues/stores.json'))).version, 2);
});
test('Postgres-only registry works with stale shared flag and no Git remote', async (t) => {
  const cleanup = [];
  t.after(async () => {
    await closeProjectStores(f.service);
    for (const close of cleanup) await close();
  });
  const f = fixture(t, 'files', 'postgres');
  const url = await postgresFixture(cleanup, f.root);
  f.save('.env', 'FACTORY_STORAGE_POSTGRES_URL=' + url + '\n');
  f.save('factory.config.json', { sharedIssueQueue: true });
  assert.equal(createSharedIssueQueue(f.service), null);
  const { FactoryUI } = await import('./factory-ui/service.mjs');
  const service = new FactoryUI(f.root);
  try {
    assert.equal(service.sharedIssues, null);
    await repeat({ ...f, service });
  } finally {
    await closeProjectStores(service);
    await service.close();
  }
});

for (const [key, value, message] of [
  ['project/storage-profiles', { version: 3 }, /incompatible runners/],
  ['project/bootstrap', { version: 1, status: 'pending', runnerId: 'other' }, /original runner/],
  ['claims/' + id, { runnerId: 'other', token: 'old' }, /owning runner/],
  ['catalog/' + id, { state: 'active', id, storeId: 'missing' }, /configured issue store/],
]) {
  test('preserve incompatible runner state for ' + key, async (t) => {
    const f = fixture(t);
    const coordination = await ensureProjectCoordination(f.service);
    await coordination.records.commit({
      operationId: 'previous',
      expected: [{ key, revision: null }],
      writes: [{ key, value }],
    });
    await closeProjectStores(f.service);
    const before = f.snapshot();
    await assert.rejects(ensureProjectStores(f.service), message);
    assert.deepEqual(f.snapshot(), before);
  });
}
for (const cache of ['fresh', 'report only'])
  test('verify a prepared queue before cutover and preserve history with cache ' + cache, async (t) => {
    const f = fixture(t);
    const path = '.issues/' + id + '.md';
    const registry = '.issues/issue-numbers.json';
    f.git('add', '-f', path, registry);
    f.git('commit', '-qm', 'Tracked reports');
    const prepare = fileURLToPath(new URL('./prepare-issue-queue.mjs', import.meta.url));
    const { seed } = JSON.parse(execFileSync(process.execPath, [prepare, 'HEAD'], { cwd: f.root }));
    f.git('branch', 'queue', seed);
    f.git('rm', '--cached', path, registry);
    await assert.rejects(ensureProjectStores(f.service), /detach-issue-reports/);
    f.git('commit', '-qm', 'Verified cutover');
    f.save(path, report + 'local draft');
    const before = f.snapshot();
    await assert.rejects(ensureProjectStores(f.service), /Reconcile local report/);
    assert.deepEqual(f.snapshot(), before);
    renameSync(join(f.root, path), join(f.root, 'saved-draft.md'));
    if (cache === 'report only') f.save(path, report);
    renameSync(join(f.root, registry), join(f.root, 'saved-registry.json'));
    await repeat(f);
    assert.equal(f.git('show', 'queue:' + path), report.trim());
  });

test('refuse a legacy group with different artifact destinations before profile activation', async (t) => {
  const f = fixture(t);
  f.config.stores.push({ id: 'other', label: 'Other', kind: 'git', branch: 'queue', roles: ['artifact'] });
  f.save('.issues/stores.json', f.config);
  const project = await ensureProjectStores(f.service);
  const master = '20261202T090000-abcd';
  await project.importIssue({
    id: master,
    number: 28,
    report: `---\nid: ${master}\ntitle: Master\nstate: backlog\nissue_group:\n  children:\n    - id: ${id}\n---\n`,
    storeId: 'files',
    artifactStoreId: 'other',
    operationId: 'legacy-master',
  });
  const marker = await project.records.get('project/storage-profiles');
  await project.records.commit({
    operationId: 'previous-format',
    expected: [{ key: marker.key, revision: marker.revision }],
    writes: [{ key: marker.key, value: null }],
  });
  await closeProjectStores(f.service);
  f.save('.issues/stores.json', f.config);
  const before = f.snapshot();
  await assert.rejects(ensureProjectStores(f.service), /master and sub-issue storage differences/);
  assert.deepEqual(f.snapshot(), before);
});
test('a Git Coordination move checks delivery before recording an operation on the source', async (t) => {
  const f = fixture(t);
  f.config.stores.push({ id: 'next', label: 'Next', kind: 'git', roles: ['coordination'], branch: 'delivery' });
  f.save('.issues/stores.json', f.config);
  const project = await ensureProjectStores(f.service);
  const { handleStoreAction } = await import('./factory-ui/stores/routes.mjs');
  const operationId = 'return-to-git';
  const before = f.snapshot();
  await assert.rejects(
    handleStoreAction(f.service, { action: 'move-role', role: 'coordination', storeId: 'next', operationId }),
    /dedicated.*delivery/
  );
  assert.equal(await project.records.get('operations/' + operationId), null);
  assert.deepEqual(f.snapshot(), before);
});
