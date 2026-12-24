import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { git } from './factory-ui/common.mjs';
import { preparePull, publishPull } from './factory-ui/factory-pull.mjs';

function commit(cwd, path, text) {
  writeFileSync(join(cwd, path), text);
  git(cwd, 'add', path);
  git(cwd, 'commit', '-m', 'Update ' + path);
  return git(cwd, 'rev-parse', 'HEAD');
}

function clone(root, remote, checkout) {
  git(root, 'clone', remote, checkout);
  git(checkout, 'config', 'user.name', 'Restart fixture');
  git(checkout, 'config', 'user.email', 'restart@example.invalid');
}

function fixture(t) {
  const evidence = resolve('.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const root = mkdtempSync(join(evidence, 'pull-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, 'app');
  const remote = join(root, 'origin.git');
  const other = join(root, 'other');
  git(root, 'init', '--bare', '-b', 'release', remote);
  clone(root, remote, checkout);
  mkdirSync(join(checkout, 'scripts'));
  commit(checkout, '.gitignore', '.issues/\n');
  commit(checkout, 'scripts/factory-ui.mjs', 'export default 0;\n');
  const revision = commit(checkout, 'notes', 'base\n');
  git(checkout, 'push', '-u', 'origin', 'HEAD:release');
  clone(root, remote, other);
  const stages = [];
  const pull = (requiredRevisions = []) =>
    preparePull({ checkout, revision }, { requiredRevisions }, (event) => stages.push(event));
  return { root, checkout, other, remote, pull, stages, revision };
}

function edit(checkout) {
  writeFileSync(join(checkout, 'notes'), 'index\n');
  git(checkout, 'add', 'notes');
  writeFileSync(join(checkout, 'notes'), 'local\n');
  writeFileSync(join(checkout, 'draft'), 'private\n');
  return () => {
    assert.equal(git(checkout, 'show', ':notes'), 'index');
    assert.equal(readFileSync(join(checkout, 'notes'), 'utf8'), 'local\n');
    assert.equal(readFileSync(join(checkout, 'draft'), 'utf8'), 'private\n');
    assert.equal(git(checkout, 'status', '--porcelain'), 'MM notes\n?? draft');
  };
}

test('pull preserves staged, unstaged and untracked edits across failure and success', async (t) => {
  const { checkout, other, pull, revision, stages } = fixture(t);
  const check = edit(checkout);
  const a = commit(other, 'a', 'one');
  const b = commit(other, 'b', 'two');
  await assert.rejects(pull([a, b]), /missing revision/);
  check();
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), revision);
  git(other, 'push');
  await assert.rejects(
    preparePull({ checkout, revision }, {}, ({ stash }) => {
      if (stash) throw Error('interrupted after stash');
    }),
    /interrupted after stash/
  );
  check();
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), revision);
  assert.deepEqual(await pull([a, b]), { revision: b });
  check();
  assert.ok(stages.some(({ stash }) => stash));
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), b);
  assert.equal(git(checkout, 'stash', 'list'), '');
});

test('conflicting restoration names a recoverable stash', async (t) => {
  const { checkout, other, pull, stages } = fixture(t);
  edit(checkout);
  commit(other, 'notes', 'upstream\n');
  git(other, 'push');
  await assert.rejects(pull(), /Restore conflict.*stash [a-f0-9]{40}/);
  const { stash } = stages.at(-1);
  assert.equal(git(checkout, 'show', stash + ':notes'), 'local');
  assert.equal(git(checkout, 'show', stash + '^2:notes'), 'index');
  assert.equal(git(checkout, 'show', stash + '^3:draft'), 'private');
});

function codexFixture(t, root) {
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  process.env.PATH = root + ':' + path;
  return (answer) => {
    const file = join(root, 'codex');
    writeFileSync(
      file,
      `#!/bin/sh
test "$3" = read-only || exit 1
echo '${JSON.stringify(answer).replaceAll('\\', '\\\\')}' > "$5"
`
    );
    chmodSync(file, 0o755);
  };
}

test('Codex conflict resolution validates before commit and protected push waits for approval', async (t) => {
  const { root, checkout, other, remote, pull, stages } = fixture(t);
  const codex = codexFixture(t, root);
  const path = 'scripts/factory-ui.mjs';
  const local = commit(checkout, path, 'export default 1;\n');
  const upstream = commit(other, path, 'export default 2;\n');
  git(other, 'push');
  const check = edit(checkout);
  codex({ question: 'Choose a version' });
  await assert.rejects(pull(), /Choose a version/);
  codex({ [path]: 'export default ;' });
  await assert.rejects(pull(), /SyntaxError/);
  check();
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), local);
  codex({ [path]: 'export default 3;' });
  const { push, revision } = await pull([upstream]);
  assert.ok(stages.some(({ stage }) => stage === 'resolving'));
  assert.deepEqual(push.commits, [local]);
  assert.equal(git(checkout, 'rev-parse', 'HEAD^1'), local);
  assert.equal(git(checkout, 'rev-parse', 'HEAD^2'), upstream);
  assert.equal(git(checkout, 'show', 'HEAD:' + path), 'export default 3;');
  await assert.rejects(publishPull(checkout, push), /Approve/);
  writeFileSync(join(checkout, 'later'), 'Keep this commit local');
  git(checkout, 'add', 'later');
  git(checkout, 'commit', '--only', '-m', 'Later work', '--', 'later');
  const later = git(checkout, 'rev-parse', 'HEAD');
  const retry = await preparePull({ checkout, revision: local }, { push }, () => {});
  assert.equal(retry.revision, later);
  assert.deepEqual(retry.push, push);
  push.approved = true;
  const hook = join(remote, 'hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho protected >&2\nexit 1\n', { mode: 0o755 });
  await assert.rejects(publishPull(checkout, push), /protected/);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), upstream);
  rmSync(hook);
  await publishPull(checkout, push);
  await publishPull(checkout, push);
  assert.equal(git(remote, 'rev-parse', 'HEAD'), revision);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), later);
  assert.equal(git(remote, 'show', 'HEAD:notes'), 'base');
  assert.equal(git(remote, 'ls-tree', 'HEAD', 'draft'), '');
  check();
});
