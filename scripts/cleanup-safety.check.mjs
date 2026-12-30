import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  renameSync,
  unlinkSync,
  symlinkSync,
  mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git } from './factory-ui/common.mjs';
import {
  inspectCheckout,
  inspectRefs,
  removeCheckout,
  withCleanupLock,
  deleteLocalRef,
} from './factory-ui/cleanup-safety.mjs';

function fixture() {
  const base = join(process.cwd(), '.issues/evidence');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'safety-'));
  git(root, 'init', '-qb', 'dev');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.env\n*.db\n');
  writeFileSync(join(root, 'source'), 'original');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  const path = join(root, 'checkout');
  git(root, 'worktree', 'add', '-qb', 'topic', path);
  const inspect = () => inspectCheckout(root, path, 'topic');
  const before = inspect();
  assert.equal(before.reason, null);
  return { root, path, inspect, before };
}

for (const name of ['draft', '.env', 'local.db', 'source', 'staged'])
  test('Preserve late edits to ' + name, () => {
    const { root, path, inspect, before } = fixture();
    const file = join(path, name);
    writeFileSync(file, 'first');
    if (name === 'staged') git(path, 'add', name);
    const status = () => git(path, 'status', '--porcelain');
    const original = status();
    if (['.env', 'local.db'].includes(name)) assert.equal(original, '');
    const edited = inspect();
    assert.ok(edited.protectedFiles.includes(name));
    writeFileSync(file, 'other');
    if (name === 'staged') git(path, 'add', name);
    assert.equal(status(), original);
    assert.notEqual(inspect().digest, edited.digest);
    assert.throws(() => removeCheckout(root, path, before), /Protected files/);
    assert.equal(readFileSync(file, 'utf8'), 'other');
    assert.equal(readFileSync(join(root, 'source'), 'utf8'), 'original');
  });

test('Locks, concurrent cleanup, moved and substituted directories preserve the original checkout', async () => {
  const { root, path, before } = fixture();
  await withCleanupLock(root, async () =>
    assert.throws(() => withCleanupLock(root, () => removeCheckout(root, path, before)), /in progress/)
  );
  git(root, 'worktree', 'lock', path);
  assert.throws(() => removeCheckout(root, path, before), /locked/);
  git(root, 'worktree', 'unlock', path);
  const moved = join(root, 'moved');
  renameSync(path, moved);
  symlinkSync(moved, path);
  assert.throws(() => removeCheckout(root, path, before), /symbolic/);
  unlinkSync(path);
  renameSync(moved, path);
  git(root, 'worktree', 'move', path, moved);
  assert.throws(() => removeCheckout(root, path, before));
  git(root, 'worktree', 'add', '-q', '--detach', path);
  assert.throws(() => removeCheckout(root, path, before));
  assert.ok(existsSync(join(moved, 'source')));
  assert.ok(existsSync(join(path, 'source')));
});

test('Whole-plan reachability rejects shared last refs, squash, rebase, later commits and same-tree amend', () => {
  const { root, path, inspect } = fixture();
  writeFileSync(join(path, 'source'), 'updated');
  git(path, 'commit', '-qam', 'unpublished');
  const review = inspect();
  const tip = review.head;
  git(root, 'branch', 'copy', tip);
  const refs = ['copy', 'topic'].map((branch) => ({ branch, revision: tip }));
  assert.equal(inspectRefs(root, refs.slice(1)).reason, null);
  assert.deepEqual(inspectRefs(root, refs).unpublished, [tip]);
  git(root, 'merge', '--squash', 'topic');
  git(root, 'commit', '-qm', 'squashed');
  assert.deepEqual(inspectRefs(root, refs).unpublished, [tip]);
  git(path, 'commit', '--amend', '-qm', 'same tree');
  assert.throws(() => removeCheckout(root, path, review), /changed/);
  assert.throws(() => deleteLocalRef(root, 'copy', tip), /Unpublished/);
  git(path, 'commit', '--allow-empty', '-qm', 'later');
  git(path, 'rebase', 'dev');
  const latest = inspect();
  assert.ok(inspectRefs(root, [{ branch: 'topic', revision: latest.head }]).unpublished.includes(latest.head));
  removeCheckout(root, path, latest);
  assert.equal(existsSync(path), false);
  assert.equal(git(root, 'rev-parse', 'topic'), latest.head);
  assert.equal(git(root, 'rev-parse', 'copy'), tip);
});
