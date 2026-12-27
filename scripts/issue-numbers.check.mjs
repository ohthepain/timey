import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { ensureIssueNumbers, issueNumberLabel } from './factory-ui/issue-numbers.mjs';

test('issue numbers remain stable, increase monotonically, and are never reused', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'timey-issue-numbers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.issues'));

  assert.deepEqual(ensureIssueNumbers(root, ['legacy-a', 'legacy-b']), { 'legacy-a': 1, 'legacy-b': 2 });
  assert.deepEqual(ensureIssueNumbers(root, ['legacy-b']), { 'legacy-b': 2 });
  assert.deepEqual(ensureIssueNumbers(root, ['legacy-b', 'new-issue']), { 'legacy-b': 2, 'new-issue': 3 });
  assert.deepEqual(ensureIssueNumbers(root, ['new-issue', 'another-issue']), { 'new-issue': 3, 'another-issue': 4 });
  assert.equal(issueNumberLabel({ issueNumber: 4, id: 'internal-id' }), '#4');

  const registry = JSON.parse(readFileSync(join(root, '.issues/issue-numbers.json'), 'utf8'));
  assert.equal(registry.next, 5);
  assert.deepEqual(registry.issues, { 'legacy-a': 1, 'legacy-b': 2, 'new-issue': 3, 'another-issue': 4 });
});

test('a rebuilt local registry reserves numbers through the latest surviving issue branch', (t) => {
  const { root, git } = gitFixture(t, 'timey-issue-numbers-reset-');
  git('commit', '--allow-empty', '-qm', 'Fixture');
  git('update-ref', 'refs/remotes/origin/codex/issue-267-follow-up-12345678', 'HEAD');
  git('branch', 'codex/issue-20261203T143325924-da9d95247246f4d1');

  assert.deepEqual(ensureIssueNumbers(root, ['new-issue']), { 'new-issue': 268 });
  git('update-ref', '-d', 'refs/remotes/origin/codex/issue-267-follow-up-12345678');
  git('branch', 'codex/483-configurable-merge-slots');
  assert.deepEqual(ensureIssueNumbers(root, ['another-issue']), { 'another-issue': 484 });
});
