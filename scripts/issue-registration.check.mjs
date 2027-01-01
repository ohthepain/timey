import assert from 'node:assert/strict';
import {
  symlinkSync,
  chmodSync,
  renameSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { previewIssueCleanup, retryIssueCleanup, runFlowCleanup } from './factory-ui/issue-cleanup.mjs';
import { moveStoredIssue } from './factory-ui/issue-report-storage.mjs';
import { ProjectLocalBranchCleanup } from './factory-ui/project-local-branch-cleanup.mjs';
import { FactoryUI } from './factory-ui/service.mjs';

function fixture(t) {
  const {
    queue: { root, git },
  } = deliveryFixture(t);
  const id = '20261025-one';
  const report = join(root, '.issues', id + '.md');
  writeFileSync(report, readFileSync(report, 'utf8').replace('state: verify', 'state: closed'));
  moveStoredIssue(root, id, 'open', 'closed');
  const service = new FactoryUI(root);
  t.after(() => service.close());
  service.ownServer = () => {};
  service.codex.ready = async () => {};
  const branch = 'codex/issue-' + id;
  const checkout = join(realpathSync(root), '.issues/issue-work', id);
  git('worktree', 'add', '-qb', branch, checkout);
  service.lifecycleRuns[id] = { issueId: id, work: { branch, checkout } };
  return {
    service,
    id,
    root,
    git,
    branch,
    checkout,
    cleanup: (choices) => runFlowCleanup(service, id, 'obsolete', choices),
  };
}

async function verifyReferences({ service, git, branch }, registered) {
  const porcelain = git('worktree', 'list', '--porcelain').split('\n');
  const { entries } = await new ProjectLocalBranchCleanup(service).preview(git('symbolic-ref', 'HEAD'));
  for (const name of [branch, 'stale', 'other']) {
    const expected = name !== branch || registered;
    assert.equal(porcelain.includes('branch refs/heads/' + name), expected, name);
    const row = entries.find((entry) => entry.name === name);
    assert.equal(row.reason === 'Referenced by a Git worktree.', expected, JSON.stringify(row));
  }
}

for (const interrupted of [true, false]) {
  test(
    'Cleanup unregisters only its ' + (interrupted ? 'missing' : 'present') + ' checkout and stays complete',
    async (t) => {
      const f = fixture(t);
      const { root, checkout, git, service } = f;
      const stale = join(root, '.issues', 'stale');
      const other = join(root, '.issues', 'other');
      git('worktree', 'add', '-qb', 'stale', stale);
      git('worktree', 'add', '-qb', 'other', other);
      service.lifecycleRuns.other = { issueId: 'other', work: { branch: 'other', checkout: other } };
      rmSync(stale, { recursive: true });
      const file = join(other, 'personal');
      writeFileSync(file, 'keep');
      const branches = git('show-ref', '--heads');
      if (interrupted) rmSync(checkout, { recursive: true });
      await verifyReferences(f, true);
      for (let i = 0; i < 2; i++) {
        const result = await f.cleanup();
        assert.equal(result.status, 'complete', JSON.stringify(result.results));
        assert.equal(existsSync(checkout), false);
        await verifyReferences(f, false);
        assert.equal(git('show-ref', '--heads'), branches);
        assert.equal(readFileSync(file, 'utf8'), 'keep');
      }
    }
  );
}

async function preserved({ git, cleanup }, reason, choices) {
  const before = git('worktree', 'list', '--porcelain');
  const refs = git('show-ref', '--heads');
  const result = await cleanup(choices);
  assert.equal(result.status, 'incomplete', JSON.stringify(result.results));
  assert.match(result.results[0].reason, reason);
  assert.equal(git('worktree', 'list', '--porcelain'), before);
  assert.equal(git('show-ref', '--heads'), refs);
}

test('Cleanup keeps locked registrations even after directory loss', async (t) => {
  const f = fixture(t);
  f.git('worktree', 'lock', f.checkout);
  rmSync(f.checkout, { recursive: true });
  await preserved(f, /lock/i);
});

test('Cleanup reports the moved workspace and preserves its files', async (t) => {
  const f = fixture(t);
  const moved = join(f.root, '.issues', 'moved');
  f.git('worktree', 'move', f.checkout, moved);
  await preserved(f, /moved|another|elsewhere|path/i);
  assert.ok(existsSync(join(moved, 'code.js')));
});

test('Cleanup preserves ambiguous registrations on the same branch', async (t) => {
  const f = fixture(t);
  f.git('worktree', 'add', '--force', join(f.root, '.issues', 'duplicate'), f.branch);
  rmSync(f.checkout, { recursive: true });
  await preserved(f, /shared|ambiguous|another|multiple/i);
});

test('Cleanup preserves a missing workspace shared by another issue', async (t) => {
  const f = fixture(t);
  f.service.lifecycleRuns.other = { issueId: 'other', work: { checkout: f.checkout } };
  rmSync(f.checkout, { recursive: true });
  await preserved(f, /another issue|shared|used by/i);
});

test('Cleanup protects unsaved files in a live workspace', async (t) => {
  const f = fixture(t);
  const file = join(f.checkout, 'personal');
  writeFileSync(file, 'preserve');
  await preserved(f, /protected files/i);
  assert.equal(readFileSync(file, 'utf8'), 'preserve');
});

test('Cleanup cannot unregister the sole holder of a detached commit', async (t) => {
  const f = fixture(t);
  f.git('-C', f.checkout, 'switch', '--detach');
  f.git('-C', f.checkout, 'commit', '--allow-empty', '-m', 'Only in worktree');
  const revision = f.git('-C', f.checkout, 'rev-parse', 'HEAD');
  assert.equal(f.git('for-each-ref', '--contains', revision), '');
  rmSync(f.checkout, { recursive: true });
  await preserved(f, /branch|detached|commit|revision/i);
  assert.ok(f.git('worktree', 'list', '--porcelain').includes('HEAD ' + revision));
});

test('Cleanup treats an inaccessible checkout as protected', { skip: process.getuid?.() === 0 }, async (t) => {
  const f = fixture(t);
  const parent = dirname(f.checkout);
  chmodSync(parent, 0);
  try {
    await preserved(f, /permission|EACCES|inaccessible|cannot (?:verify|inspect|access)/i);
  } finally {
    chmodSync(parent, 0o755);
  }
  assert.ok(existsSync(join(f.checkout, 'code.js')));
});

for (const restore of [true, false]) {
  test(
    'Missing checkout review expires when ' + (restore ? 'the checkout returns' : 'the branch advances'),
    async (t) => {
      const f = fixture(t);
      const parked = join(f.root, '.issues', 'parked');
      renameSync(f.checkout, parked);
      const { resources } = await previewIssueCleanup(f.service, f.id, 'obsolete');
      const workspace = resources.find((item) => item.kind === 'workspace');
      assert.equal(workspace.eligible, true, workspace.reason);
      if (restore) renameSync(parked, f.checkout);
      else {
        const revision = f.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Concurrent change');
        f.git('update-ref', 'refs/heads/' + f.branch, revision);
      }
      await preserved(f, /changed|refresh|review/i, [workspace]);
      assert.ok(existsSync(join(restore ? f.checkout : parked, 'code.js')));
    }
  );
}

test('Retry finishes a saved workspace selection after its directory disappears', async (t) => {
  const f = fixture(t);
  const { resources } = await previewIssueCleanup(f.service, f.id, 'obsolete');
  const workspace = resources.find((item) => item.kind === 'workspace');
  f.git('worktree', 'lock', f.checkout);
  const saved = await f.cleanup([workspace]);
  assert.equal(saved.status, 'incomplete');
  f.git('worktree', 'unlock', f.checkout);
  rmSync(f.checkout, { recursive: true });
  const { cleanup } = await retryIssueCleanup(f.service, f.id, saved);
  assert.equal(cleanup.status, 'complete', JSON.stringify(cleanup.results));
  assert.ok(!f.git('worktree', 'list', '--porcelain').includes(f.checkout));
  assert.equal(f.git('rev-parse', f.branch), workspace.revision);
});
test('Retry after chat archival recovers only the original registration', async (t) => {
  const f = fixture(t);
  f.service.store.runs.push({ issueId: f.id, threadId: 'archived-during-cleanup', status: 'completed' });
  let archived = false;
  f.service.codex.call = async (method) => {
    if (method === 'thread/read') return { thread: { archived, status: { type: 'idle' } } };
    if (method === 'thread/archive') {
      assert.equal(archived, false);
      archived = true;
      rmSync(f.checkout, { recursive: true });
    }
    return {};
  };
  const saved = await f.cleanup();
  assert.equal(saved.status, 'incomplete');
  assert.equal(archived, true);
  assert.ok(f.git('worktree', 'list', '--porcelain').includes(f.checkout));
  const { cleanup } = await retryIssueCleanup(f.service, f.id, saved);
  assert.equal(cleanup.status, 'complete', JSON.stringify(cleanup.results));
  assert.ok(!f.git('worktree', 'list', '--porcelain').includes(f.checkout));
});

test('A linked parent cannot authorize an outside checkout', async (t) => {
  const f = fixture(t);
  const parent = dirname(f.checkout);
  const outside = join(f.root, '.issues', 'outside');
  renameSync(parent, outside);
  symlinkSync(outside, parent);
  await preserved(f, /symbolic link|path changed/i);
  assert.ok(existsSync(join(outside, f.id, 'code.js')));
});
test('Only a previously selected branch can accompany recovery of the same registration', async (t) => {
  const f = fixture(t);
  const { resources } = await previewIssueCleanup(f.service, f.id, 'obsolete');
  const branch = resources.find((item) => item.kind === 'local-branch');
  assert.ok(branch.eligible, branch.reason);
  f.git('worktree', 'lock', f.checkout);
  const saved = await f.cleanup(resources);
  assert.equal(saved.status, 'incomplete');
  f.git('worktree', 'unlock', f.checkout);
  rmSync(f.checkout, { recursive: true });
  const fresh = await previewIssueCleanup(f.service, f.id, 'obsolete');
  assert.equal(fresh.resources.find((item) => item.id === branch.id).eligible, false);
  const { cleanup } = await retryIssueCleanup(f.service, f.id, saved);
  assert.equal(cleanup.status, 'complete', JSON.stringify(cleanup.results));
  assert.ok(!f.git('worktree', 'list', '--porcelain').includes(f.checkout));
  assert.equal(f.git('branch', '--list', f.branch), '');
});
