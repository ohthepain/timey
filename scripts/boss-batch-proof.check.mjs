import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { flowBrowserScenarioNames } from './browser-scenario-policy.mjs';
import { bossClosureProof } from './factory-ui/boss-batch-proof.mjs';
import { digest } from './factory-ui/common.mjs';

const bossCommands = [
  ['node', 'scripts/flow-browser.mjs', '--project-discuss'],
  ['node', '--test', 'scripts/boss-delivery.check.mjs'],
  [
    'node',
    '--test',
    '--test-name-pattern=(Merge (pushes each new candidate|gates the candidate push|retries an uncertain successful merge)|Boss Merge reconciles an older uncertain write)',
    'scripts/flow-executor.check.mjs',
  ],
  [
    'node',
    '--test',
    '--test-name-pattern=Work All Night integrates parallel child Work serially',
    'scripts/flow-stacked-master.check.mjs',
  ],
  [
    'node',
    '--test',
    '--test-name-pattern=Boss cleanup skips a scheduled disposable S3 asset',
    'scripts/store-deletion.check.mjs',
  ],
  ['node', '--test', 'scripts/project-discuss.check.mjs'],
];

const candidate = { commit: 'final-commit', tree: 'final-tree' };
const browser = (...flags) => ['node', 'scripts/flow-browser.mjs', ...flags];
const observedCandidate = ({ commit, tree }) => ({ revision: commit, tree, clean: true });

function proofFixture(t, id, title, commands) {
  const root = mkdtempSync(join(tmpdir(), 'boss-proof-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, '.issues'));
  let index = 0;
  function retain(content, label) {
    const path = join(root, '.issues', String(index++));
    writeFileSync(path, content);
    return { path, sha256: digest(content), label };
  }
  const bossContributions = [
    { id, title, requirements: commands.map((command) => ({ check: command.join(' '), command })) },
  ];
  function close(fields) {
    const receipt = retain(JSON.stringify({ candidate, bossContributions, ...fields }));
    return bossClosureProof(root, receipt, { head: candidate.commit, tree: candidate.tree }, bossContributions);
  }
  return { close, retain };
}

function browserReplay(retain, command, identity = candidate) {
  const scenarios = command.slice(2).map((flag) => ({ name: flowBrowserScenarioNames[flag], passed: true }));
  return {
    command,
    scenarios,
    exit: 0,
    candidate: { head: identity.commit, tree: identity.tree },
    log: retain('Browser passed', 'Focused browser command output'),
    results: retain(
      JSON.stringify({
        candidate: observedCandidate(identity),
        command,
        passed: true,
        results: scenarios,
      }),
      'Focused browser results'
    ),
  };
}

function coverage(children) {
  return children[0].requirements.map(({ status }) => status);
}

test('Boss Close covers the six #108 receipt commands only with matching retained results', (t) => {
  const { close, retain } = proofFixture(
    t,
    '20261130T142420101-27c38e7dabcffb44',
    'Implement Boss Chat and project-wide coordination',
    bossCommands
  );
  const browserReplays = [browserReplay(retain, bossCommands[0])];
  const browserOnly = close({ browserReplays, checks: [{ conclusion: 'SUCCESS' }] });
  assert.deepEqual(coverage(browserOnly.children), ['satisfied', ...Array(5).fill('unresolved')]);
  const bossChecks = bossCommands.slice(1).map((command) => ({ command, candidate, exit: 0, log: retain('Passed') }));
  assert.deepEqual(coverage(close({ browserReplays, bossChecks }).children), Array(6).fill('satisfied'));
  bossChecks[0] = { ...bossChecks[0], exit: 1 };
  bossChecks[1] = { ...bossChecks[1], candidate: { ...candidate, commit: 'earlier-commit' } };
  const failed = close({ browserReplays, bossChecks });
  assert.deepEqual(coverage(failed.children), ['satisfied', 'unresolved', 'unresolved', ...Array(3).fill('satisfied')]);
  assert.match(failed.children[0].requirements[1].reason, /failed/);
  assert.match(failed.children[0].requirements[2].reason, /different candidate/);
  assert.equal(close({ bossContributions: [], browserReplays }).children.length, 1);
  t.diagnostic(
    JSON.stringify({ browserOnly: coverage(browserOnly.children), combined: Array(6).fill('satisfied'), failed })
  );
});

test('Boss Close links #127 Float note browser evidence to its sealed contribution', (t) => {
  const command = browser('--float-note');
  const inline = browser('--local-notes');
  const { close, retain } = proofFixture(t, '20261130T175124948-09d4559c98d56226', 'Float note', [command, inline]);
  const replay = browserReplay(retain, browser('--float-note', '--local-notes'));
  replay.files = [retain('Float note observations', 'float-note-proof.json')];
  const matching = close({ browserReplays: [replay] });
  assert.deepEqual(coverage(matching.children), ['satisfied', 'satisfied']);
  const byPath = (a, b) => a.path.localeCompare(b.path);
  assert.deepEqual(
    matching.children[0].requirements[0].evidence.toSorted(byPath),
    [replay.log, replay.results, ...replay.files].toSorted(byPath)
  );
  writeFileSync(replay.files[0].path, 'Altered observations');
  const altered = close({ browserReplays: [replay] }).children[0].requirements[0];
  assert.equal(altered.status, 'unresolved');
  assert.match(altered.reason, /hash does not match/);
  rmSync(replay.files[0].path);
  const missing = close({ browserReplays: [replay] }).children[0].requirements[0];
  assert.equal(missing.status, 'unresolved');
  assert.match(missing.reason, /file is missing/);
  const wrongTree = close({ browserReplays: [browserReplay(retain, command, { ...candidate, tree: 'earlier-tree' })] });
  assert.match(wrongTree.children[0].requirements[0].reason, /different candidate commit or tree/);
  const noScenarios = browserReplay(retain, command);
  noScenarios.results = retain(
    JSON.stringify({
      candidate: observedCandidate(candidate),
      command,
      passed: true,
      results: [],
    })
  );
  const empty = close({ browserReplays: [noScenarios] }).children[0].requirements[0];
  assert.equal(empty.status, 'unresolved');
  assert.match(empty.reason, /retained evidence file is unavailable/);
  const inlineOnly = close({ browserReplays: [browserReplay(retain, inline)] });
  assert.deepEqual(coverage(inlineOnly.children), ['unresolved', 'satisfied']);
  assert.match(inlineOnly.children[0].requirements[0].reason, /did not cover/);
  t.diagnostic(JSON.stringify({ matching, wrongTree, inlineOnly }));
});
