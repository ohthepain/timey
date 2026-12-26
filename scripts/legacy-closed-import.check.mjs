import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { listIssueStorage, moveIssueStorage } from './factory-ui/issue-storage-actions.mjs';
import { storedIssuePath } from './factory-ui/issue-report-storage.mjs';
import { openGitRecords } from './factory-ui/stores/providers/git.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { registeredProjectStores } from './factory-ui/stores/report-access.mjs';

const legacy = '20261122-legacy';
const rows = [
  [legacy, 75, 'open', 'closed'],
  ['20261123-open', 23, 'open', 'open'],
  ['20261124-closed', 34, 'closed', 'closed'],
  ['20261125-archive', 46, 'archive', 'archive'],
];

function fixture(t, closed = 'finished', remote = true) {
  const { root, git } = gitFixture(t, 'closed-import-');
  const dir = join(root, '.issues');
  for (const folder of ['closed', 'archive', 'flows/' + legacy, 'evidence'])
    mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(
    join(dir, 'triage-labels.md'),
    '| ready-for-repro | backlog | ' + closed + ' |\n| closed | ' + closed + ' | — |\n'
  );
  for (const name of ['human-input.mjs', 'human-input-version.json']) {
    const path = '.agents/skills/issues/scripts/' + name;
    cpSync(path, join(root, path));
  }
  git('add', '.agents');
  git('commit', '-qm', 'Legacy queue');
  git('remote', 'add', 'origin', root);
  const config = readStoreConfig(root);
  delete config.revision;
  if (remote) {
    config.mode = 'remote';
    config.stores[0] = { ...config.stores[0], kind: 'git', branch: 'queue' };
  }
  writeFileSync(join(dir, 'stores.json'), JSON.stringify(config));
  const numbers = {};
  const reports = {};
  for (const [id, number, from, to] of rows) {
    numbers[id] = number;
    const state = to === 'open' ? 'backlog' : closed + '\nclosure: { reason: wont-do, details: Retired }';
    reports[id] = '---\nid: ' + id + '\ntitle: Legacy ' + id + '\nstate: ' + state + '\n---\n\nExact bytes.  \n';
    writeFileSync(storedIssuePath(root, id, from), reports[id]);
  }
  writeFileSync(join(dir, 'issue-numbers.json'), JSON.stringify({ version: 1, next: 76, issues: numbers }));
  const proof = join(dir, 'evidence/proof.txt');
  writeFileSync(proof, 'Retained proof');
  const flow = {
    version: 1,
    issueId: legacy,
    revision: 2,
    blocks: [{ kind: 'work', attempts: [{ status: 'completed', result: { verification: { proof } } }] }],
  };
  writeFileSync(join(dir, 'flows', legacy, 'flow.json'), JSON.stringify(flow));
  const service = {
    root,
    ownServer() {},
    flows: { active: new Map() },
    lifecycleTasks: new Map(),
    issueChats: { tasks: new Map() },
    issueCleanupTasks: new Map(),
    store: { runs: [] },
  };
  t.after(() => closeProjectStores(service));
  return { root, service, git, flow, reports };
}

async function verifyImport({ root, service, flow, reports }) {
  const stores = await ensureProjectStores(service, { fresh: true });
  const catalog = await stores.listCatalogIssues();
  assert.equal(catalog.length, rows.length);
  for (const [id, number, , location] of rows) {
    const issue = catalog.find((entry) => entry.id === id);
    assert.equal(issue.location, location, id);
    assert.equal(issue.number, number);
    assert.equal(issue.report, reports[id]);
    assert.equal(readFileSync(storedIssuePath(root, id, location), 'utf8'), reports[id]);
  }
  assert.deepEqual((await stores.readIssue(legacy)).flow, flow);
  const evidence = (await stores.records.get('evidence/' + legacy)).value;
  assert.equal(evidence.files.length, 1);
  assert.deepEqual(evidence.gaps, []);
  assert.equal((await stores.artifacts.get(evidence.files[0].ref)).toString(), 'Retained proof');
  assert.deepEqual(
    readQueue(root).issues.map((i) => i.id),
    ['20261123-open']
  );
  assert.deepEqual(
    listIssueStorage(service, 'closed').issues.map((i) => i.id),
    [legacy, '20261124-closed']
  );
  assert.deepEqual(
    listIssueStorage(service, 'archive').issues.map((i) => i.id),
    ['20261125-archive']
  );
  const { results } = await moveIssueStorage(service, { action: 'archive', issueNumbers: [75, 23] });
  assert.equal(results[0].status, 'archived', results[0].error);
  assert.equal(results[1].status, 'failed');
  assert.equal((await stores.readIssue(legacy)).location, 'archive');
}

test('first shared import honors the custom closed role and preserves the original queue', async (t) => {
  await verifyImport(fixture(t));
});

test('interrupted import retries the same closed reports without duplicates', async (t) => {
  const f = fixture(t, 'closed');
  Object.defineProperty(f.service, 'projectStores', {
    configurable: true,
    set(project) {
      Object.defineProperty(this, 'projectStores', { configurable: true, writable: true, value: project });
      const commit = project.records.commit.bind(project.records);
      project.records.commit = async (request) => {
        if (request.writes.some((w) => w.key === 'project/bootstrap' && w.value.status === 'confirmed'))
          throw Error('Interrupted import');
        return commit(request);
      };
    },
  });
  await assert.rejects(ensureProjectStores(f.service, { fresh: true }), /Interrupted import/);
  assert.equal(registeredProjectStores(f.root), null);
  assert.equal((await f.service.projectStores.records.get('project/bootstrap')).value.status, 'pending');
  assert.equal((await f.service.projectStores.listCatalogIssues()).length, rows.length);
  await closeProjectStores(f.service);
  await verifyImport(f);
});

for (const conflict of ['tracked', 'reviewed queue', 'duplicate', 'conflicting state']) {
  test('activation stops before changing legacy reports (' + conflict + ')', async (t) => {
    const { root, service, git, reports } = fixture(t, 'finished', conflict !== 'reviewed queue');
    const source = storedIssuePath(root, legacy);
    const destination = storedIssuePath(root, legacy, 'closed');
    if (conflict === 'tracked') git('add', '-f', source);
    if (conflict === 'reviewed queue') {
      writeProjectGitSettings(root, { provider: 'github', repository: 'fixture/queue' });
      writeFileSync(
        join(root, 'factory.config.json'),
        JSON.stringify({ sharedIssueQueue: true, sharedIssueQueueBranch: 'reviewed' })
      );
      service.sharedIssues = { async refreshInBackground() {}, view() {}, close() {} };
    }
    if (conflict === 'duplicate') writeFileSync(destination, reports[legacy]);
    if (conflict === 'conflicting state')
      writeFileSync(
        storedIssuePath(root, '20261124-closed', 'closed'),
        reports['20261124-closed'].replace('finished', 'backlog')
      );
    const index = git('write-tree');
    await assert.rejects(ensureProjectStores(service, { fresh: true }), { code: 'STORE_IMPORT_CONFLICT' });
    assert.equal(git('write-tree'), index);
    assert.equal(readFileSync(source, 'utf8'), reports[legacy]);
    assert.equal(existsSync(destination), conflict === 'duplicate');
    assert.equal(registeredProjectStores(root), null);
    let records = service.projectStores?.records;
    if (!records) {
      const config = readStoreConfig(root);
      records = await openGitRecords(config.stores[0], { root, projectId: config.projectId });
      t.after(() => records.close());
    }
    assert.equal(await records.get('project/bootstrap'), null);
    assert.deepEqual(await records.list('catalog/'), []);
  });
}

test('confirmed storage ignores later local closed reports during refresh', async (t) => {
  const { service, root, git } = fixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const tip = git('rev-parse', 'queue');
  const extra = storedIssuePath(root, '20261126-extra');
  const bytes = '---\nid: 20261126-extra\nstate: finished\n---\n';
  writeFileSync(extra, bytes);
  await ensureProjectStores(service, { fresh: true });
  assert.equal(git('rev-parse', 'queue'), tip);
  assert.equal(readFileSync(extra, 'utf8'), bytes);
  assert.equal(await stores.records.get('catalog/20261126-extra'), null);
});
