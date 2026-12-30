import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { initializeProviderConfig, providerConfigPath } from './factory-ui/provider-config.mjs';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import {
  createIssueFolderSettings,
  createFolderSettingsSnapshot,
  resolveFolderSettings,
  readFolderSettings,
  updateFolderSettings,
} from './factory-ui/issue-folder-settings.mjs';

function fixture(t) {
  const { root, git } = gitFixture(t, 'folder-view-snapshot-');
  fs.mkdirSync(join(root, '.issues'));
  git('commit', '--allow-empty', '-qm', 'fixture');
  git('branch', 'dev');
  git('branch', 'release');
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const flows = createIssueFlows(service, { observer: { observe: async () => ({}) } });
  t.after(() => flows.close());
  const folders = ['Alpha', 'Beta', 'Gamma'];
  for (const name of folders) createIssueFolderSettings(root, name);
  const issues = folders.map((folder, index) => {
    const issue = { id: '20261123-folder-' + index, title: 'Feature', content: '' };
    fs.writeFileSync(
      join(root, '.issues', issue.id + '.md'),
      `---\nid: ${issue.id}\ntitle: Feature\nstate: backlog\n---\n`
    );
    const flow = newFlow(issue, { remote: 'origin', branch: 'dev', base: null });
    flow.folder = folder;
    flows.store.save(flow, flow.revision);
    return issue;
  });
  return { root, flows, issues };
}

test('one Flow view discovers the folder tree once for issue settings and folder forms', async (t) => {
  const { root, flows, issues } = fixture(t);
  const original = fs.readdirSync;
  let scans = 0;
  const user = fs.realpathSync(join(root, 'user'));
  fs.readdirSync = (path, ...args) => {
    if (String(path) === user) scans++;
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  });
  const view = await flows.view(issues[0].id);
  assert.equal(view.folderSettings.length, 4);
  assert.equal(view.issues.length, 3);
  assert.equal(scans, 1, 'Folder discovery must be shared across one rendered view.');
});

test('a new Flow view sees external folder edits while mutation reads stay fresh', async (t) => {
  const { root, flows, issues } = fixture(t);
  configureFixtureBranch(root);
  const first = await flows.view(issues[0].id);
  assert.equal(first.flow.resolvedBranch, 'dev');
  const directory = join(root, 'user/Alpha');
  const settings = readFolderSettings(root, directory);
  updateFolderSettings(root, { directory, revision: settings.revision, changes: { branch: 'release' } });
  const next = await flows.view(issues[0].id);
  assert.equal(next.flow.resolvedBranch, 'release');
  assert.equal(next.folderSettings.find(({ name }) => name === 'Alpha').values.branch, 'release');
  await assert.rejects(
    async () => updateFolderSettings(root, { directory, revision: settings.revision, changes: { branch: 'dev' } }),
    /changed/
  );
});

test('folder snapshots retain duplicate diagnostics and isolate returned values and projects', (t) => {
  const { root } = fixture(t);
  const directory = join(root, 'user/Alpha');
  fs.cpSync(directory, join(root, 'user/Copy'), { recursive: true });
  const snapshot = createFolderSettingsSnapshot(root);
  assert.throws(() => snapshot.resolve(root, 'Alpha'), /existing issue folder/);
  assert.throws(() => resolveFolderSettings(root, 'Alpha'), /existing issue folder/);
  const direct = readFolderSettings(root, directory, { branchChoices: false });
  const saved = snapshot.read(directory);
  assert.deepEqual(saved.errors, direct.errors);
  assert.ok(saved.errors.some(({ message }) => message.includes('shares its ID')));
  saved.settings.branch.value = 'Poisoned';
  assert.notEqual(snapshot.read(directory).settings.branch.value, 'Poisoned');
  const other = gitFixture(t, 'folder-snapshot-other-');
  assert.throws(() => snapshot.resolve(other.root, null), /another project/);
});

test('one view reuses observed choices when validating explicit issue overrides', async (t) => {
  const { root, flows, issues } = fixture(t);
  const skills = join(root, 'user/skills');
  fs.mkdirSync(join(skills, 'first'), { recursive: true });
  fs.writeFileSync(join(skills, 'first/SKILL.md'), '# First\n');
  for (const issue of issues) {
    const flow = flows.store.read(issue);
    flow.settings = { branch: 'release', skill: 'first', effort: 'high' };
    flows.store.save(flow, flow.revision);
  }
  const original = fs.readdirSync;
  let scans = 0;
  fs.readdirSync = (path, ...args) => {
    if (fs.realpathSync(path) === fs.realpathSync(skills)) scans++;
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  });
  const first = await flows.view(issues[0].id);
  assert.ok(scans <= 2, 'Folder discovery and field choices cover all issue overrides.');
  assert.equal(first.issueSettings.values.skill, 'first');
  fs.mkdirSync(join(skills, 'second'));
  fs.writeFileSync(join(skills, 'second/SKILL.md'), '# Second\n');
  const flow = flows.store.read(issues[0]);
  flow.settings.skill = 'second';
  flows.store.save(flow, flow.revision);
  const next = await flows.view(issues[0].id);
  assert.equal(next.issueSettings.values.skill, 'second');
  assert.equal(
    next.issueSettings.errors.some(({ key }) => key === 'skill'),
    false
  );
  assert.ok(
    readFolderSettings(root, join(root, 'user/Alpha'))
      .fields.find(({ key }) => key === 'skill')
      .choices.some(({ value }) => value === 'second')
  );
});

test('folder restoration ignores unregistered archives while the store snapshot loads', (t) => {
  const { root } = gitFixture(t, 'folder-archive-');
  const archive = join(root, '.issues', 'archive');
  fs.mkdirSync(archive, { recursive: true });
  const id = '20261022T163741000-bba3';
  const path = join(archive, id + '.md');
  const report = `---\nid: ${id}\ntitle: Old report\nstate: closed\nfolder: Archived folder\n---\n`;
  fs.writeFileSync(path, report);
  const service = { root, projectStores: {} };
  const flows = createIssueFlows(service);
  t.after(() => flows.close());
  assert.throws(() => flows.selected(id), /no longer exists/);
  assert.ok(!flows.folders().includes('Archived folder'));
  const runtime = join(root, '.issues', 'store-runtime');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(join(runtime, 'snapshot.json'), JSON.stringify({ version: 1, issues: [{ id, catalog: {} }] }));
  flows.issueViewContext();
  assert.deepEqual(flows.folderMigrationErrors, []);
  assert.ok(flows.folders().includes('Archived folder'));
  assert.equal(flows.selected(id).location, 'archive');
  assert.equal(fs.readFileSync(path, 'utf8'), report);
});

test('selected Flow reads one provider policy and one copy of each inherited settings document', async (t) => {
  const { root, flows, issues } = fixture(t);
  initializeProviderConfig(root);
  const paths = [providerConfigPath(root), join(root, 'user/Alpha/folder.md'), join(root, 'folder.md')];
  const reads = new Map(paths.map((path) => [fs.realpathSync(path), 0]));
  const original = fs.readFileSync;
  fs.readFileSync = (path, ...args) => {
    if (typeof path === 'string' && /(?:ai-providers.json|folder.md)$/.test(path) && fs.existsSync(path)) {
      const key = fs.realpathSync(path);
      if (reads.has(key)) reads.set(key, reads.get(key) + 1);
    }
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  });
  const view = await flows.view(issues[0].id, { selectedOnly: true });
  assert.equal(view.issue.id, issues[0].id);
  assert.ok(
    view.issueSettings.fields
      .find((field) => field.key === 'branch')
      .choices.some((choice) => choice.value === 'release')
  );
  assert.ok(Object.keys(view.blockModels).length);
  for (const [path, count] of reads) assert.equal(count, 1, path);
});

test('cached skill directories still expose new nested issue folders and external settings changes', (t) => {
  const { root } = fixture(t);
  const parent = join(root, 'user/skills/custom');
  fs.mkdirSync(parent, { recursive: true });
  const names = () => createFolderSettingsSnapshot(root).folders.map((folder) => folder.name);
  const name = 'skills/custom/Children';
  assert.ok(!names().includes(name));
  const original = fs.readdirSync;
  let repeated = 0;
  fs.readdirSync = (path, ...args) => {
    if (fs.realpathSync(path) === fs.realpathSync(parent)) repeated++;
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.ok(!names().includes(name));
    assert.equal(repeated, 0);
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
  createIssueFolderSettings(root, name);
  assert.ok(names().includes(name));
  const path = join(parent, 'Children/folder.md');
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^branch: .*$/m, 'branch: release'));
  assert.equal(createFolderSettingsSnapshot(root).resolve(root, name).values.branch, 'release');
  fs.renameSync(join(parent, 'Children'), join(parent, 'Moved'));
  assert.ok(names().includes('skills/custom/Moved'));
  assert.ok(!names().includes(name));
});

test('skill directory membership is reused until a skill or settings file appears or disappears', (t) => {
  const { root } = fixture(t);
  const directory = join(root, 'user/skills/test-lookup');
  fs.mkdirSync(directory, { recursive: true });
  const skill = join(directory, 'SKILL.md');
  const settings = join(directory, 'folder.md');
  const inspect = () => {
    const snapshot = createFolderSettingsSnapshot(root);
    const choices = snapshot.resolve(root, null).fields.find((field) => field.key === 'skill').choices;
    return [
      choices.some((choice) => choice.value === 'test-lookup'),
      snapshot.folders.some((folder) => folder.name === 'skills/test-lookup'),
    ];
  };
  assert.deepEqual(inspect(), [false, false]);
  fs.writeFileSync(skill, '# Test');
  assert.deepEqual(inspect(), [true, false]);
  const original = fs.lstatSync;
  const probes = [];
  fs.lstatSync = (path, ...args) => {
    if (path === skill || path === settings) probes.push(path);
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.deepEqual(inspect(), [true, false]);
    assert.deepEqual(probes, []);
  } finally {
    fs.lstatSync = original;
    syncBuiltinESMExports();
  }
  fs.unlinkSync(skill);
  fs.copyFileSync(join(root, 'user/Alpha/folder.md'), settings);
  assert.deepEqual(inspect(), [false, true]);
  fs.unlinkSync(settings);
  assert.deepEqual(inspect(), [false, false]);
});

test('hosted selections share the index inputs until the display snapshot changes', async (t) => {
  const { flows, issues } = fixture(t);
  const catalog = t.mock.method(flows.catalog, 'read');
  const branches = t.mock.method(flows, 'codeBranches');
  const inputs = {};
  const index = flows.prepareView(null, false, inputs);
  const settings = await flows.workspaceSettings(index.folderSnapshot, false, false, inputs);
  for (const issue of issues) {
    const selection = flows.prepareView(issue, false, inputs);
    assert.equal(selection.observedFlow.issueId, issue.id);
    assert.deepEqual(await flows.workspaceSettings(selection.folderSnapshot, false, false, inputs), settings);
  }
  assert.equal(catalog.mock.callCount(), 1);
  assert.equal(branches.mock.callCount(), 1);
  const next = {};
  const fresh = flows.prepareView(issues[0], false, next);
  await flows.workspaceSettings(fresh.folderSnapshot, false, false, next);
  assert.equal(catalog.mock.callCount(), 2);
  assert.equal(branches.mock.callCount(), 2);
});

test('Flow sidebar reuses unchanged histories and picks up a replaced file without losing detail', async (t) => {
  const {
    flows,
    issues: [issue],
  } = fixture(t);
  const path = flows.store.path(issue.id);
  const saved = JSON.parse(fs.readFileSync(path));
  const preview = 'x'.repeat(1024 * 1024);
  saved.blocks[0].attempts.push({
    id: 'request',
    status: 'completed',
    startedAt: '2026-11-23T12:00:00Z',
    result: { preview },
  });
  fs.writeFileSync(path, JSON.stringify(saved));
  const sidebar = async () => (await flows.view(null, { sidebarOnly: true })).issues.find((row) => row.id === issue.id);
  const first = await sidebar();
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (file, ...args) => {
    if (file === path) reads++;
    return original(file, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  });
  assert.deepEqual(await sidebar(), first);
  assert.equal(reads, 0);
  saved.revision++;
  fs.writeFileSync(path + '.new', JSON.stringify(saved));
  fs.renameSync(path + '.new', path);
  assert.equal((await sidebar()).flowRevision, saved.revision);
  assert.equal(reads, 1);
  assert.equal(flows.store.readExisting(issue).blocks[0].attempts[0].result.preview, preview);
});
