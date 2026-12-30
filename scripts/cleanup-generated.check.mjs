import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inspectCheckout, removeCheckout, inspectRefs, deleteLocalRef } from './factory-ui/cleanup-safety.mjs';
import { recordOutputs } from './factory-ui/cleanup-output.mjs';
import { retainProofAttachments } from './factory-ui/close-delivery-record.mjs';
import { git, digest } from './factory-ui/common.mjs';
import { ensureWorkDependencies } from './factory-ui/flow-verification.mjs';

function fixture(t) {
  const base = join(process.cwd(), '.issues/evidence');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'generated-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-qb', 'dev');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n.issues/\n.pnpm-store/\n');
  mkdirSync(join(root, 'dep'));
  writeFileSync(join(root, 'dep/package.json'), '{"name":"dep","version":"1.0.0"}');
  writeFileSync(join(root, 'package.json'), '{"name":"example","dependencies":{"dep":"file:./dep"}}');
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
  execFileSync('pnpm', ['install', '--offline', '--lockfile-only'], { cwd: root, stdio: 'pipe' });
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'base');
  const path = join(root, 'checkout');
  git(root, 'worktree', 'add', '-qb', 'topic', path);
  const inspect = () => inspectCheckout(root, path, 'topic');
  const folder = join(root, '.issues/archive');
  mkdirSync(folder, { recursive: true });
  const install = () =>
    ensureWorkDependencies(
      { signal: new AbortController().signal, onProgress() {} },
      path,
      folder,
      ({ command, args, cwd }) => execFileSync(command, [...args, '--offline'], { cwd, stdio: 'pipe' })
    );
  return { root, path, folder, inspect, install };
}

test('Factory frozen pnpm install and generated reports permit removal, late edits and links block it', async (t) => {
  const { root, path, inspect, install } = fixture(t);
  await install();
  const link = join(path, 'node_modules/dep');
  const target = readlinkSync(link);
  const report = join(path, '.issues/evidence/check.log');
  writeFileSync(report, 'report');
  recordOutputs(path, [{ path: report, sha256: digest('report') }]);
  const before = inspect();
  assert.equal(before.reason, null);
  t.diagnostic('Factory install and report: protected files = ' + before.protectedFileCount);
  for (const file of [report, join(path, 'node_modules/.pnpm/lock.yaml')]) {
    const bytes = readFileSync(file);
    writeFileSync(file, 'local edit');
    assert.throws(() => removeCheckout(root, path, before), /Protected files/);
    assert.equal(readFileSync(file, 'utf8'), 'local edit');
    writeFileSync(file, bytes);
  }
  unlinkSync(link);
  symlinkSync(root, link);
  assert.throws(() => removeCheckout(root, path, before), /node_modules\/dep/);
  assert.equal(readlinkSync(link), root);
  unlinkSync(link);
  symlinkSync(target, link);
  removeCheckout(root, path, before);
  assert.equal(existsSync(path), false);
});

test('Existing ignored files are never adopted and large mixed inventories preserve exact totals and bounded samples', async (t) => {
  const { root, path, inspect, install } = fixture(t);
  await install();
  const deps = join(path, 'node_modules/.pnpm');
  mkdirSync(deps, { recursive: true });
  const draft = join(deps, 'draft');
  writeFileSync(draft, 'private');
  await install();
  const baseline = inspect();
  assert.deepEqual(baseline.protectedFiles, ['node_modules/.pnpm/draft']);
  const evidence = join(path, '.issues/evidence');
  const outputs = Array.from({ length: 1000 }, (_, i) => ({
    path: join(evidence, 'run-' + i),
    sha256: digest('output'),
  }));
  for (const file of outputs) writeFileSync(file.path, 'output');
  recordOutputs(path, outputs);
  for (let i = 0; i < 2000; i++) writeFileSync(join(evidence, 'draft-' + i), 'private');
  const snapshot = inspect();
  assert.equal(snapshot.protectedFileCount, 2001);
  assert.equal(snapshot.protectedFiles.length, 5);
  assert.match(snapshot.reason, /\.issues\/evidence\/draft-0/);
  assert.ok(JSON.stringify(snapshot).length < 1500);
  t.diagnostic(JSON.stringify(snapshot));
  assert.throws(() => removeCheckout(root, path, snapshot), /Protected files/);
  assert.equal(readFileSync(draft, 'utf8'), 'private');
});

test('Required proof survives removal and missing, changed or symlinked retained copies block it', (t) => {
  const { root, path, inspect, folder } = fixture(t);
  const dir = join(path, '.issues/evidence');
  mkdirSync(dir, { recursive: true });
  const source = join(dir, 'proof.png');
  writeFileSync(source, 'proof');
  const sha256 = digest('proof');
  const index = retainProofAttachments(root, path, folder, 'index.json', { screenshot: { path: source, sha256 } });
  const [saved] = JSON.parse(readFileSync(index.path)).attachments;
  const copy = join(folder, saved.path);
  const before = inspect();
  assert.equal(before.reason, null);
  writeFileSync(copy, 'other');
  assert.throws(() => removeCheckout(root, path, before), /proof.png/);
  unlinkSync(copy);
  assert.throws(() => removeCheckout(root, path, before), /proof.png/);
  symlinkSync(source, copy);
  assert.throws(() => removeCheckout(root, path, before), /proof.png/);
  assert.equal(readFileSync(source, 'utf8'), 'proof');
  unlinkSync(copy);
  git(path, 'add', '-f', '.issues/evidence/proof.png');
  git(path, 'commit', '-qm', 'Track proof');
  assert.match(inspect().reason, /proof.png/);
  writeFileSync(copy, 'proof');
  removeCheckout(root, path, inspect());
  assert.equal(readFileSync(copy, 'utf8'), 'proof');
});

test('Generated output does not authorize losing unpublished history', async (t) => {
  const { root, path, inspect, install } = fixture(t);
  await install();
  for (let i = 0; i < 9; i++) git(path, 'commit', '--allow-empty', '-qm', 'local ' + i);
  const snapshot = inspect();
  const review = inspectRefs(root, [{ branch: 'topic', revision: snapshot.head }]);
  assert.equal(review.unpublishedCount, 9);
  assert.equal(review.unpublished.length, 5);
  assert.match(review.reason, /9 .*first 5/);
  removeCheckout(root, path, snapshot);
  assert.throws(() => deleteLocalRef(root, 'topic', snapshot.head), /Unpublished/);
  assert.equal(git(root, 'rev-parse', 'topic'), snapshot.head);
});

test('A matching manual installation has no Factory receipt', async (t) => {
  const { path, install, inspect } = fixture(t);
  execFileSync('pnpm', ['install', '--offline', '--frozen-lockfile'], { cwd: path, stdio: 'pipe' });
  await install();
  assert.match(inspect().reason, /node_modules/);
});
