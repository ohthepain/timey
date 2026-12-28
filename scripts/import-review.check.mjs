import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { git, readJson } from './factory-ui/common.mjs';
import {
  prepareImportedWorkspace,
  validateProject,
  runImported,
  verifyOperationEvidence,
} from './factory-ui/import-operations.mjs';
import { investigationSnapshot, removeInvestigationSnapshot } from './factory-ui/investigation-snapshot.mjs';

async function example(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '../node_modules/review-'));
  const root = join(dir, 'repo'),
    home = join(dir, 'local');
  const env = process.env;
  process.env = { ...env, FACTORY_IMPORT_HOME: home, FACTORY_IMPORT_ROOT: root, FACTORY_IMPORT_TARGET: 'main' };
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(root, '.issues'), { recursive: true });
  git(root, 'init', '-qb', 'main');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.issues/\n.env\nmarker\n');
  writeFileSync(join(root, '.env'), 'APP_INPUT=private_fixture');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'start');
  const project = {
    root,
    home,
    settings: { environment: 'APP_INPUT', target: 'main', install: 'touch marker', test: 'test -f marker' },
  };
  const validation = await validateProject(project);
  assert.equal(validation.status, 'passed');
  assert.throws(() => verifyOperationEvidence(validation));
  const base = validation.revision;
  const workspace = (branch) => {
    const checkout = join(root, '.issues', branch);
    git(root, 'worktree', 'add', '-b', branch, checkout, base);
    return { base, branch, checkout };
  };
  return { root, home, project, workspace, base };
}
const target = { branch: 'main' };
test('Work recovers an interrupted supply and preserves partial edits, links and abandoned attempts', async (t) => {
  const { home, root, workspace, base } = await example(t);
  const first = workspace('one');
  const file = join(first.checkout, 'factory.operations.json');
  const review = readJson(join(home, 'approved-operations.json'));
  assert.equal(review.pending, true);
  assert.ok(!JSON.stringify(review).includes('private_fixture'));
  const retry = () => prepareImportedWorkspace(first, target);
  retry();
  unlinkSync(file);
  retry();
  assert.equal(readFileSync(file, 'utf8'), review.text);
  git(first.checkout, 'add', 'factory.operations.json');
  retry();
  git(first.checkout, 'restore', '--staged', 'factory.operations.json');
  writeFileSync(file, '{');
  assert.throws(retry, /Conflicting/);
  assert.equal(readFileSync(file, 'utf8'), '{');
  unlinkSync(file);
  symlinkSync(join(root, '.env'), file);
  assert.throws(retry);
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'APP_INPUT=private_fixture');
  const fresh = workspace('two');
  prepareImportedWorkspace(fresh, target);
  assert.equal(readFileSync(join(fresh.checkout, 'factory.operations.json'), 'utf8'), review.text);
  const snapshot = investigationSnapshot(root, base, home);
  try {
    prepareImportedWorkspace(snapshot, target);
    await runImported(snapshot.checkout, home, undefined, 'prepare');
    assert.ok(existsSync(join(snapshot.checkout, 'marker')));
  } finally {
    removeInvestigationSnapshot(snapshot);
  }
});
test('changed inputs, targets, repositories and unreviewed commands cannot create the marker', async (t) => {
  const { home, root, workspace, project } = await example(t);
  const work = workspace('candidate');
  const { checkout } = work;
  const marker = join(checkout, 'marker');
  assert.throws(() => prepareImportedWorkspace(work, { branch: 'other' }), /target/);
  assert.throws(() => prepareImportedWorkspace({ ...work, branch: 'other' }, target), /ownership/);
  prepareImportedWorkspace(work, target);
  const prepare = () => runImported(checkout, home, undefined, 'prepare');
  const file = join(checkout, 'factory.operations.json');
  const original = readFileSync(file, 'utf8');
  writeFileSync(join(root, '.env'), 'APP_INPUT=changed');
  await assert.rejects(prepare(), /inputs changed/);
  writeFileSync(join(root, '.env'), 'APP_INPUT=private_fixture');
  const other = join(home, 'different');
  git(root, 'clone', '--quiet', root, other);
  writeFileSync(join(other, 'factory.operations.json'), original);
  await assert.rejects(runImported(other, home, undefined, 'prepare'), /repository/);
  assert.ok(!existsSync(join(other, 'marker')));
  process.env.FACTORY_IMPORT_ROOT = other;
  await assert.rejects(prepare(), /Validate/);
  process.env.FACTORY_IMPORT_ROOT = root;
  project.settings.install = 'echo reviewed > marker';
  const changed = JSON.stringify({ ...JSON.parse(original), install: project.settings.install }, null, 2) + '\n';
  writeFileSync(file, changed);
  await assert.rejects(prepare(), /Validate/);
  assert.ok(!existsSync(marker));
  await validateProject(project);
  await prepare();
  assert.equal(readFileSync(marker, 'utf8'), 'reviewed\n');
});

test('a settings-only commit or a conflicting destination stops verification before installation', async (t) => {
  const { home, workspace, base, project } = await example(t);
  const work = workspace('first');
  const { checkout } = work;
  prepareImportedWorkspace(work, target);
  const file = join(checkout, 'factory.operations.json');
  const original = readFileSync(file);
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', 'settings only');
  const verify = (targetBase) => runImported(checkout, home, undefined, 'verify', targetBase);
  await assert.rejects(verify(base), /application change/);
  writeFileSync(file, '{"test":"false"}');
  git(checkout, 'commit', '-qam', 'other settings');
  const changed = git(checkout, 'rev-parse', 'HEAD');
  writeFileSync(file, original);
  writeFileSync(join(checkout, 'app'), 'example');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', 'change app');
  await assert.rejects(verify(changed), /Destination settings changed/);
  assert.ok(!existsSync(join(checkout, 'marker')));
  for (const install of ['cd "/Users/example/app"', 'API_KEY=example command', 'cd ~/project']) {
    await assert.rejects(validateProject({ ...project, settings: { install } }), /credentials and machine paths/);
  }
});
