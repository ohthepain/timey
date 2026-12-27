import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { updateIssueBranch } from './factory-ui/flow-update-branch.mjs';

const css = 'project-home.css';
const installed = 'node_modules/.pnpm/lock.yaml';

function conflict(t) {
  mkdirSync('.issues/evidence', { recursive: true });
  const checkout = mkdtempSync(join(process.cwd(), '.issues/evidence/update-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const path = (file) => join(checkout, file);
  const write = (file, data) => writeFileSync(path(file), data);
  const run = (command, ...args) =>
    execFileSync(command, args, { cwd: checkout, encoding: 'utf8', stdio: 'pipe' }).trim();
  const git = (...args) => run('git', ...args);
  git('init', '-b', 'dev');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', '.');
  write('.gitignore', 'node_modules/\n.issues/\n.pnpm-store/\n');
  mkdirSync(path('dep'));
  write('dep/package.json', '{"name":"dep","version":"1.0.0"}');
  write('package.json', '{"name":"fixture","dependencies":{"dep":"file:./dep"}}');
  write('pnpm-workspace.yaml', 'packages: []\n');
  run('pnpm', 'install', '--offline');
  write(css, 'body { color: black; }');
  git('add', '.');
  git('commit', '-m', 'Base');
  git('branch', 'issue');
  write(css, 'body { color: red; }');
  git('commit', '-am', 'Destination');
  const target = git('rev-parse', 'HEAD');
  git('checkout', 'issue');
  write(css, 'body { color: blue; }');
  git('add', '.');
  git('commit', '-m', 'Issue');
  write('draft.txt', 'Independent issue edit');
  mkdirSync(path('.issues'));
  git('config', 'core.hooksPath', '.git/hooks');
  writeFileSync(
    path('.git/hooks/pre-commit'),
    `#!/bin/sh
set -eu
test -f .git/MERGE_HEAD || exit 0
echo hook >> .issues/events
git show :pnpm-lock.yaml > .issues/pnpm-lock.yaml
node --input-type=module <<'JS'
import { dependencyPreflight } from '${new URL('./verify-preflight.mjs', import.meta.url).href}';
try { dependencyPreflight('.', '.issues', []); }
catch (error) { console.error(error.code); console.error(error.message); process.exit(1); }
JS
git diff --cached --check
echo verified >> .issues/events
`,
    { mode: 0o755 }
  );
  return { checkout, path, git, write, target };
}

for (const mode of ['stale', 'matching', 'unresolved', 'install failure', 'persistent', 'unrelated']) {
  test('Update Branch project-home.css conflict, ' + mode, async (t) => {
    const { checkout, path, git, write, target } = conflict(t);
    const lock = readFileSync(path('pnpm-lock.yaml'), 'utf8');
    const signal = new AbortController().signal;
    const log = path('.issues/command.log');
    let installs = 0;
    let repairs = 0;
    const invoke = async (command, args) => {
      if (command === 'pnpm') {
        assert.deepEqual(args, ['install', '--frozen-lockfile']);
        assert.equal(++installs, 1);
        assert.match(
          readFileSync(log, 'utf8'),
          /PREFLIGHT_DEPENDENCIES\nExecution preflight: installed dependencies do not match/
        );
        assert.equal(git('show', ':' + css), 'body { color: purple; }');
        if (mode === 'install failure') throw Error('Registry unavailable');
        if (mode === 'persistent') return;
      }
      return executeCommand({ command, args, cwd: checkout, log, signal, onProgress() {} });
    };
    let head;
    const repair = (files) => {
      head ??= git('rev-parse', 'HEAD');
      repairs++;
      if (repairs === 1 && mode !== 'matching') appendFileSync(path(installed), '# stale\n');
      if (mode === 'unrelated') write('.git/hooks/pre-commit', '#!/bin/sh\necho unrelated >&2\nexit 1\n');

      assert.deepEqual(files, [css]);
      if (mode === 'unresolved') return { summary: 'Still conflicted' };
      write(css, 'body { color: purple; }');
      git('add', css);
      return { summary: 'Resolved' };
    };
    const result = updateIssueBranch(
      { checkout, branch: 'issue' },
      { remote: 'origin', branch: 'dev' },
      invoke,
      repair,
      signal
    );
    const failures = {
      unresolved: /Still conflicted/,
      'install failure': /Registry unavailable/,
      persistent: /installed dependencies do not match/,
      unrelated: /Automatic conflict resolution stopped/,
    };
    if (failures[mode]) {
      await assert.rejects(result, failures[mode]);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.equal(git('rev-parse', 'MERGE_HEAD'), target);
    } else {
      const updated = await result;
      assert.equal(updated.target, target);
      assert.equal(updated.head, git('rev-parse', 'HEAD'));
      assert.equal(git('show', '-s', '--format=%P'), head + ' ' + target);
      assert.equal(git('rev-list', '--count', '--merges', 'HEAD'), '1');
      assert.equal(git('status', '--porcelain'), '');
    }
    assert.equal(repairs, ['unresolved', 'unrelated'].includes(mode) ? 3 : 1);
    assert.equal(installs, ['stale', 'install failure', 'persistent'].includes(mode) ? 1 : 0);
    const events = {
      matching: 'hook\nverified\n',
      stale: 'hook\nhook\nverified\n',
      persistent: 'hook\nhook\n',
      'install failure': 'hook\n',
    };
    if (events[mode]) assert.equal(readFileSync(path('.issues/events'), 'utf8'), events[mode]);
    if (mode !== 'unresolved') assert.equal(git('show', ':' + css), 'body { color: purple; }');
    assert.equal(git('show', 'HEAD:draft.txt'), 'Independent issue edit');
    assert.equal(readFileSync(path('pnpm-lock.yaml'), 'utf8'), lock);
    assert.equal(git('show', ':pnpm-lock.yaml'), lock.trim());
  });
}
