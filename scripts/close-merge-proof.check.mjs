import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitFixture } from './git-fixture.mjs';
import { digest } from './factory-ui/common.mjs';
import { groupClosureProof } from './factory-ui/flow-group-closure.mjs';

const command = ['node', '--test', 'scripts/shared-publish-recovery.check.mjs'];

function retain(folder, name, label, bytes) {
  const path = join(folder, name);
  writeFileSync(path, bytes);
  return { path, label, sha256: digest(bytes) };
}

function delivery(t) {
  const { root, git } = gitFixture(t, 'close-merge-proof-');
  git('commit', '--allow-empty', '-qm', 'Work');
  const work = { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), focusedTests: [command] };
  writeFileSync(join(root, 'change'), 'updated');
  git('add', 'change');
  git('commit', '-qm', 'Updated candidate');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const revision = git('commit-tree', tree, '-p', work.head, '-p', head, '-m', 'Merge');
  const folder = join(root, '.issues/factory-ui/flow-evidence/merge-1/browser-' + head);
  mkdirSync(folder, { recursive: true });
  const log = retain(folder, 'focused-1.log', 'Focused Merge check output', '✔ recovery passed\n');
  const replay = { candidate: { head, tree }, command, exit: 0, commandExit: 0, log, selectedCases: [] };
  const merge = { id: 'merge-1', status: 'blocked' };
  const issue = { id: 'issue-690' };
  const flow = {
    issueId: issue.id,
    merged: { head, tree, revision, pr: 667 },
    blocks: [
      { kind: 'work', id: 'work', attempts: [{ id: 'work-1', status: 'completed', result: work }] },
      { kind: 'merge', id: 'merge', attempts: [merge] },
    ],
  };
  function close(alterRecord) {
    const record = retain(folder, 'focused-1.json', 'Focused Merge replay result', JSON.stringify(replay));
    alterRecord?.(record);
    merge.evidence = [log, record];
    return groupClosureProof(root, issue, flow, root).featureProof.current;
  }
  return { close, flow, merge, replay, work };
}

test('Close credits a blocked Merge replay on the delivered tree without a receipt', (t) => {
  const { close, replay, flow } = delivery(t);
  const current = close();
  assert.equal(current.status, 'passed');
  assert.equal(current.candidate.commit, flow.merged.revision);
  assert.deepEqual(current.checks[0].replay.log, replay.log);
});

test('Close rejects altered Merge result bytes', (t) => {
  const { close } = delivery(t);
  const current = close((record) => writeFileSync(record.path, ' ' + readFileSync(record.path)));
  assert.equal(current.status, 'outstanding');
});

const changes = {
  'unrelated PR': ({ merge }) => (merge.mergePullRequest = { number: 668 }),
  'invalidated Merge': ({ merge }) => (merge.invalidatedAt = '2027-01-01'),
  'partial replay': ({ replay }) => (replay.selectedCases = ['one case']),
  'failed command': ({ replay }) => (replay.commandExit = 1),
  'different delivered tree': ({ flow, work }) => (flow.merged.revision = work.head),
  'unrelated attempt': ({ merge }) => (merge.id = 'another'),
  'different issue': ({ flow }) => (flow.issueId = 'another'),
  'different head': ({ replay, work }) => (replay.candidate.head = work.head),
  'changed command': ({ replay }) => (replay.command = [...command, '--other']),
  'failed exit': ({ replay }) => (replay.exit = 1),
  'altered log': ({ replay }) => writeFileSync(replay.log.path, 'changed'),
};
for (const [name, change] of Object.entries(changes)) {
  test('Close leaves focused proof outstanding for ' + name, (t) => {
    const fixture = delivery(t);
    change(fixture);
    const current = fixture.close();
    assert.equal(current.status, 'outstanding');
    assert.ok(['missing', 'failed'].includes(current.checks[0].status));
  });
}
