import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const script = fileURLToPath(new URL('./factory-source-bundle.sh', import.meta.url));

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
    .toString()
    .trim();
}

function history(t) {
  const root = mkdtempSync(join(tmpdir(), 'factory-source-bundle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin');
  execFileSync('git', ['init', '-q', '-b', 'dev', origin], { stdio: 'pipe' });
  git(origin, 'config', 'user.email', 'fixture@example.invalid');
  git(origin, 'config', 'user.name', 'Fixture');
  git(origin, 'config', 'core.hooksPath', '/dev/null');
  writeFileSync(join(origin, 'file'), 'one\n');
  git(origin, 'add', 'file');
  git(origin, 'commit', '-qm', 'first');
  git(origin, 'tag', 'v1.0.0');
  const base = git(origin, 'rev-parse', 'HEAD');
  writeFileSync(join(origin, 'file'), 'two\n');
  git(origin, 'commit', '-qam', 'second');
  return { root, origin, base, head: git(origin, 'rev-parse', 'HEAD') };
}

function assertCloneable(checkout, bundle, { head, base }) {
  const cloned = join(checkout, '..', 'cloned');
  execFileSync('git', ['clone', '--quiet', bundle, cloned], { stdio: 'pipe' });
  assert.equal(git(cloned, 'rev-parse', 'HEAD'), head);
  assert.equal(git(cloned, 'rev-parse', 'refs/tags/v1.0.0^{commit}'), base);
  git(cloned, 'merge-base', '--is-ancestor', base, 'HEAD');
}

test('a shallow deploy checkout bundles history the image can clone, including tags and ancestors', (t) => {
  const { root, origin, base, head } = history(t);
  const shallow = join(root, 'shallow');
  const bundle = join(root, 'source.bundle');
  execFileSync('git', ['clone', '--depth', '1', '--quiet', `file://${origin}`, shallow], { stdio: 'pipe' });
  assert.equal(git(shallow, 'rev-parse', '--is-shallow-repository'), 'true');
  execFileSync('bash', [script, shallow, bundle], { stdio: 'pipe' });
  assertCloneable(shallow, bundle, { head, base });
});

test('a complete checkout is bundled without a remote', (t) => {
  const { root, origin, base, head } = history(t);
  const bundle = join(root, 'source.bundle');
  assert.equal(git(origin, 'rev-parse', '--is-shallow-repository'), 'false');
  assert.equal(git(origin, 'remote').trim(), '');
  execFileSync('bash', [script, origin, bundle], { stdio: 'pipe' });
  assertCloneable(origin, bundle, { head, base });
});
