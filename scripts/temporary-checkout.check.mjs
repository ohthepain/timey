import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git } from './factory-ui/common.mjs';
import { prepareQueuedMerge } from './factory-ui/flow-merge-preparation.mjs';
import { validateProject } from './factory-ui/import-operations.mjs';
import { temporaryCleanup } from './factory-ui/temporary-checkout.mjs';

function fixture(t) {
  const root = mkdtempSync(join(import.meta.dirname, '../node_modules/temporary-'));
  const original = process.env;
  process.env = { ...original, TMPDIR: root };
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  git(root, 'init', '-qb', 'main');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.env\nlocal.db\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'initial');
  return { root, head: git(root, 'rev-parse', 'HEAD') };
}

test('only the original clean temporary checkout can be removed', (t) => {
  const { root, head } = fixture(t);
  const path = join(root, 'scratch');
  const create = () => {
    git(root, 'worktree', 'add', '--detach', path, head);
    return temporaryCleanup(root, path, head);
  };
  const cleanup = create();
  assert.equal(cleanup(), true);
  assert.equal(existsSync(path), false);
  const replacement = create();
  assert.equal(cleanup(), false);
  git(path, 'commit', '--allow-empty', '-qm', 'unpublished');
  const unique = git(path, 'rev-parse', 'HEAD');
  assert.equal(replacement(), false);
  assert.equal(temporaryCleanup(root, path, unique)(), false);
  assert.equal(git(path, 'rev-parse', 'HEAD'), unique);
});

test('queued Boss verification retains ignored files and the parent directory', async (t) => {
  const { root, head } = fixture(t);
  let trial;
  const prepared = await prepareQueuedMerge({
    workspace: { checkout: root },
    basis: { candidateHead: head },
    fetchBranch: async () => head,
    progress() {},
    verify: async ({ checkout }) => {
      trial = checkout;
      writeFileSync(join(checkout, 'local.db'), 'unsaved');
      return 'verified';
    },
  });
  assert.equal(prepared.verification, 'verified');
  assert.equal(git(trial, 'rev-parse', 'HEAD'), prepared.head);
  assert.equal(readFileSync(join(trial, 'local.db'), 'utf8'), 'unsaved');
});

test('Setup keeps ignored local data and the successful approval', async (t) => {
  const { root } = fixture(t);
  const home = join(root, 'setup');
  Object.assign(process.env, { FACTORY_IMPORT_HOME: home, FACTORY_IMPORT_ROOT: root, FACTORY_IMPORT_TARGET: 'main' });
  const settings = { target: 'main', install: 'echo preserve > .env', test: 'test -f .env' };
  assert.equal((await validateProject({ root, home, settings })).status, 'passed');
  const paths = git(root, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((row) => row.startsWith('worktree '));
  assert.equal(paths.length, 2);
  assert.equal(readFileSync(join(paths[1].slice(9), '.env'), 'utf8'), 'preserve\n');
  assert.ok(existsSync(join(home, 'approved-operations.json')));
});
