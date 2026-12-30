import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { lifecycle } from './factory-ui/import-history.mjs';
import { git } from './factory-ui/common.mjs';

function example(t) {
  mkdirSync(join(process.cwd(), '.issues/evidence'), { recursive: true });
  const temp = mkdtempSync(join(process.cwd(), '.issues/evidence/import-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  const home = join(temp, 'installation');
  mkdirSync(root);
  git(root, 'init', '-q');
  writeFileSync(join(root, 'application'), 'delivered');
  git(root, 'add', 'application');
  git(
    root,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'Deliver application'
  );
  const settings = { issuesFolder: '.issues', build: 'make' };
  const run = async (action, confirmation) => {
    const ctx = { root, home, settings };
    const review = action === 'remove' ? await lifecycle({ ...ctx, action: 'preview' }) : null;
    return lifecycle({ ...ctx, action, confirmation, removalBasis: confirmation ?? review?.removalBasis });
  };
  return { root, home, run, settings, issues: join(root, '.issues'), config: join(root, 'factory.operations.json') };
}

test('preview, repeated setup, archive, fresh start and verified restoration preserve delivery', async (t) => {
  const { root, home, issues, run, config } = example(t);
  const revision = git(root, 'rev-parse', 'HEAD');
  assert.equal((await run('preview')).initialized, false);
  assert.equal(existsSync(home), false);
  assert.equal(existsSync(issues), false);
  await run('initialize');
  const records = ['issue.md', 'discussions', 'investigations', 'runs', 'evidence'];
  for (const name of records) writeFileSync(join(issues, name), name);
  await run('initialize');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.ok(!existsSync(config));
  const { archive } = await run('remove');
  assert.ok(archive.startsWith(home));
  assert.equal(existsSync(issues), false);
  assert.equal(git(root, 'status', '--porcelain'), '');
  for (const name of records) assert.equal(readFileSync(join(archive, name), 'utf8'), name);
  await run('initialize');
  assert.deepEqual(readdirSync(issues), ['.gitignore']);
  await run('remove');
  await run('restore');
  await run('restore');
  assert.deepEqual(readdirSync(issues).sort(), ['.gitignore', ...records].sort());
  assert.equal(git(root, 'rev-parse', 'HEAD'), revision);
  assert.equal(readFileSync(join(root, 'application'), 'utf8'), 'delivered');
});

test('partial initialization and removal keep existing history, settings and edits', async (t) => {
  const { issues, config, run } = example(t);
  mkdirSync(issues);
  const ignore = join(issues, '.gitignore');
  writeFileSync(ignore, 'private\n');
  writeFileSync(config, '{}');
  const original = join(issues, 'old.md');
  writeFileSync(original, 'previous');
  await assert.rejects(run('initialize'), /Protect local history/);
  writeFileSync(ignore, 'private\n*\n');
  await run('initialize');
  writeFileSync(original, 'edited');
  writeFileSync(join(issues, 'new.md'), 'new');
  const { archive } = await run('remove');
  assert.equal(readFileSync(original, 'utf8'), 'edited');
  assert.equal(readFileSync(join(archive, 'new.md'), 'utf8'), 'new');
  assert.equal(readFileSync(config, 'utf8'), '{}');
  assert.equal(readFileSync(ignore, 'utf8'), 'private\n*\n');
});

test('incomplete archive blocks restore and permanent deletion requires explicit confirmation', async (t) => {
  const { config, issues, run } = example(t);
  await run('initialize');
  writeFileSync(config, 'edited');
  await run('initialize');
  assert.equal(readFileSync(config, 'utf8'), 'edited');
  writeFileSync(join(issues, 'run'), 'log');
  const { archive } = await run('remove');
  assert.equal(readFileSync(config, 'utf8'), 'edited');
  writeFileSync(join(archive, 'run'), 'corrupt');
  await assert.rejects(run('restore'), /incomplete/);
  assert.equal(existsSync(issues), false);
  await assert.rejects(run('deleteHistory', 'yes'), /DELETE FACTORY HISTORY/);
  assert.ok(existsSync(archive));
  await assert.rejects(run('deleteHistory', 'DELETE FACTORY HISTORY'), /incomplete/);
  writeFileSync(join(archive, 'run'), 'log');
  await run('deleteHistory', 'DELETE FACTORY HISTORY');
  assert.equal(existsSync(archive), false);
});

test('refuse directory traversal and linked files before destructive cleanup', async (t) => {
  const { root, issues, settings, run } = example(t);
  settings.issuesFolder = '../';
  await assert.rejects(run('initialize'), /directory name/);
  settings.issuesFolder = '.issues';
  await run('initialize');
  const link = join(issues, 'link');
  symlinkSync(join(root, 'application'), link);
  assert.match((await run('preview')).removal.join(' '), /symlinks/);
  await assert.rejects(run('remove'), /Removal plan changed/);
  assert.equal(readFileSync(link, 'utf8'), 'delivered');
  unlinkSync(link);
  await run('remove');
});

test('custom Issues directory has a private local link and does not replace existing content', async (t) => {
  const { root, issues, settings, run } = example(t);
  const custom = join(root, 'local-tickets');
  settings.issuesFolder = 'local-tickets';
  mkdirSync(custom);
  writeFileSync(join(custom, 'app'), 'mine');
  await assert.rejects(run('initialize'), /empty folder/);
  unlinkSync(join(custom, 'app'));
  mkdirSync(issues);
  await assert.rejects(run('initialize'), /Preserve existing/);
  rmSync(issues, { recursive: true });
  await run('initialize');
  await run('initialize');
  writeFileSync(join(issues, 'issue.md'), 'private');
  assert.equal(readFileSync(join(custom, 'issue.md'), 'utf8'), 'private');
  assert.equal(git(root, 'status', '--porcelain'), '');
  await run('remove');
  assert.deepEqual(readdirSync(custom), []);
  assert.equal(readdirSync(root).includes('.issues'), false);
  await run('restore');
  assert.equal(readFileSync(join(issues, 'issue.md'), 'utf8'), 'private');
});

test('tracked content and untracked pre-existing records survive removal', async (t) => {
  const { root, issues, run } = example(t);
  mkdirSync(issues);
  writeFileSync(join(issues, 'note'), 'private');
  const status = git(root, 'status', '--porcelain', '--untracked-files=all');
  await run('initialize');
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), status);
  writeFileSync(join(issues, 'tracked'), 'existing');
  git(root, 'add', '--force', '.issues/tracked');
  await run('remove');
  assert.equal(readFileSync(join(issues, 'note'), 'utf8'), 'private');
  assert.equal(git(root, 'status', '--porcelain'), 'A  .issues/tracked\n?? .issues/note');
});

test('Remove Factory refuses late changes and preserves nested worktrees', async (t) => {
  const { run, issues, root } = example(t);
  const { removalBasis } = await run('initialize');
  writeFileSync(join(issues, '.env'), 'local');
  await assert.rejects(run('remove', removalBasis), /plan changed/);
  const checkout = join(issues, 'checkout');
  git(root, 'worktree', 'add', '-qb', 'retained', checkout);
  assert.equal((await run('preview')).removalBasis, undefined);
  await assert.rejects(run('remove'), /plan changed/);
  assert.equal(readFileSync(join(issues, '.env'), 'utf8'), 'local');
  assert.equal(git(checkout, 'branch', '--show-current'), 'retained');
});
