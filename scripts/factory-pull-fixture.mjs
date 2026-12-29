import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { preparePull } from './factory-ui/factory-pull.mjs';

export function commit(cwd, path, text) {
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

export function fixture(t) {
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
