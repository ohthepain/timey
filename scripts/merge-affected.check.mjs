import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { affectedProof } from './factory-ui/boss-local-suite.mjs';
import { gitFixture } from './git-fixture.mjs';

function fixture(t) {
  const { root, git } = gitFixture(t, 'affected-merge-');
  git('commit', '--allow-empty', '-qm', 'target');
  const target = git('rev-parse', 'HEAD');
  const directory = join(root, '.github/pr-repair-tests');
  mkdirSync(directory, { recursive: true });
  const template = JSON.parse(readFileSync('.github/pr-repair-tests/retro-merge-retry.json'));
  for (const id of ['a', 'b', 'retro-merge-retry']) {
    const command = ['node', '--test', id + '.check.mjs'];
    if (id === 'b') command.splice(2, 0, '--test-reporter=tap');
    const record = { ...template, name: 'same display', expectedTests: [id], command };
    writeFileSync(join(directory, id + '.json'), JSON.stringify(record));
    writeFileSync(join(root, id + '.check.mjs'), `import {test} from 'node:test';test('${id}',()=>{});`);
  }
  git('add', '.');
  git('commit', '-qm', 'candidate');
  const candidate = { phase: 'merge', commit: git('rev-parse', 'HEAD'), tree: git('write-tree') };
  const run = (env = {}, base = target) => {
    const result = spawnSync(process.execPath, [resolve('scripts/pr-repair-tests.mjs'), '--affected', '--base', base], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    const output = result.stdout + result.stderr;
    const marker = result.stdout.split('\n').find((line) => line.startsWith('AFFECTED_PASS '));
    return {
      output,
      status: result.status,
      proof: marker && JSON.parse(marker.slice('AFFECTED_PASS '.length)),
      count: output.match(/^RUN PR repair:/gm)?.length ?? 0,
    };
  };
  const first = run({ TIMEY_RETRO_CANDIDATE: JSON.stringify(candidate) });
  assert.equal(first.status, 0, first.output);
  assert.equal(first.count, 3);
  const saved = { TIMEY_MERGE_AFFECTED_FINGERPRINT: first.proof?.fingerprint };
  return { run, root, git, saved, first };
}

test('shared Merge executes equivalent records once and retains distinct Retro and reporter obligations', (t) => {
  const { run, saved, first } = fixture(t);
  const full = run(saved);
  assert.equal(full.status, 0, full.output);
  assert.equal(full.count, 1, 'full suite should execute only the distinct Retro record');
  assert.match(first.output, /^RETRO /m);
  assert.doesNotMatch(full.output, /^RETRO /m);
  assert.deepEqual(
    first.proof.entries.map((item) => item.expectedTests),
    [['a'], ['b'], ['retro-merge-retry']]
  );
  assert.match(full.output, /REUSE PR repair: same display .*a.json/);
  assert.match(full.output, /REUSE PR repair: same display .*b.json/);
});

test('missing or changed Merge evidence reruns records and a required failure blocks the suite', (t) => {
  const { run, git, root, saved } = fixture(t);
  assert.equal(run().count, 3);
  assert.equal(run({ TIMEY_MERGE_AFFECTED_FINGERPRINT: 'partial' }).count, 3);
  assert.equal(run({ ...saved, NODE_OPTIONS: '--no-warnings' }).count, 3);
  git('commit', '--allow-empty', '-qm', 'different candidate');
  assert.equal(run(saved).count, 3);
  git('checkout', '-q', 'HEAD~1');
  const original = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'HEAD~1');
  git('commit', '--allow-empty', '-qm', 'alternate target');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-q', original);
  assert.equal(run(saved, base).count, 3);
  writeFileSync(join(root, 'a.check.mjs'), "throw Error('required failure');");
  git('add', '.');
  const failed = run(saved);
  assert.equal(failed.status, 1);
  assert.equal(failed.count, 3);
  assert.match(failed.output, /required failure/);
  assert.equal(failed.proof, undefined);
});

test('shared Merge rejects incomplete preflight reports and detects changed logs', (t) => {
  const { root: checkout, git } = gitFixture(t, 'affected-proof-');
  git('commit', '--allow-empty', '-qm', 'target');
  const target = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'candidate');
  const head = git('rev-parse', 'HEAD'),
    tree = git('write-tree');
  const folder = join(checkout, '.issues/evidence');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'summary.json'),
    log = join(folder, 'affected.log');
  const stamp = new Date().toISOString();
  const phase = { name: 'affected-compatibility', startedAt: stamp, finishedAt: stamp, passed: true };
  const check = {
    ...phase,
    exit: 0,
    command: ['node', 'scripts/pr-repair-tests.mjs', '--affected', '--base', target],
    log,
  };
  const report = {
    ...phase,
    revision: head,
    snapshot_tree: tree,
    base: target,
    checkpoint: 'work',
    checks: [check],
    phases: [phase],
  };
  const read = (change = {}) => {
    writeFileSync(path, JSON.stringify({ ...report, ...change }));
    return affectedProof({ checkout }, { head, tree, target }, [{ key: 'report', path }]);
  };
  assert.equal(read(), undefined);
  writeFileSync(log, 'original');
  const saved = read();
  assert.ok(saved);
  assert.equal(read({ base: head }), undefined);
  assert.equal(read({ passed: false }), undefined);
  assert.equal(read({ checks: [{ ...check, exit: 1 }] }), undefined);
  assert.equal(read({ phases: [] }), undefined);
  assert.equal(read({ checks: [] }), undefined);
  assert.equal(read({ finishedAt: null }), undefined);
  writeFileSync(log, 'truncated');
  assert.notDeepEqual(read(), saved);
});
