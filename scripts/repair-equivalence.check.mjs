import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkControls, checkSuites } from './factory-ui/repair-equivalence.mjs';
import { gitFixture } from './git-fixture.mjs';

test('Independent suite additions and non-CI replay changes preserve the repaired coverage', () => {
  const root = process.cwd();
  const suites = ['scripts/flow.check.mjs', 'scripts/flow-stacked-master.check.mjs'];
  for (const [from, to, added, replay] of [
    ['96a6effdd', '555d2d98c', true, false],
    ['555d2d98c', '7e6e0537d', false, true],
    ['96a6effdd', '104e0d4e2', true, true],
  ]) {
    assert.equal(checkControls(root, from, to), replay);
    assert.equal(checkSuites(root, from, to, suites), added);
  }
});

const suite = 'scripts/example.check.mjs';
const helper = 'scripts/assertions.mjs';
const verifier = 'scripts/verify.mjs';
const runner = 'scripts/verify-process.mjs';
const original = {
  [suite]: `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verify } from './assertions.mjs';
test('preserves the result', () => verify(42));`,
  [helper]: "import assert from 'node:assert/strict'; export function verify(result) { assert.equal(result, 42); }",
  [verifier]: 'if (ciSuite) await run("factory");',
  [runner]: 'resolve({ status });',
  'package.json': JSON.stringify({ scripts: { 'test:factory': 'node --test scripts/example.check.mjs' } }),
};

test('Fail closed on reduced coverage or failure propagation', (t) => {
  const { root, git } = gitFixture(t, 'coverage-');
  mkdirSync(join(root, 'scripts'));
  function tree(files) {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    git('add', '.');
    return git('write-tree');
  }
  const baseline = tree(original);
  const passing = () => execFileSync(process.execPath, ['--test', suite], { cwd: root, env: {}, encoding: 'utf8' });
  assert.match(passing(), /preserves the result/);
  for (const [path, source, reason] of [
    [suite, original[suite].replace('verify(42)', 'assert.ok(true)'), /coverage changed/],
    [suite, original[suite].replace('verify(42)', '{}'), /coverage changed/],
    [suite, original[suite].replace('test(', 'test.skip('), /coverage changed/],
    [suite, original[suite].split('\n').slice(0, 3).join('\n'), /coverage changed/],
    [suite, original[suite] + "\ntest.only('other', () => {});", /coverage changed/],
    [helper, 'export function verify() {}', /helper or fixture/],
    [verifier, original[verifier].replace('ciSuite', '!ciSuite'), /verification commands changed/],
    [runner, 'resolve({ status: 0 });', /verification commands changed/],
    [
      'package.json',
      original['package.json'].replace('--test ', '--test --test-name-pattern=other '),
      /verification commands changed/,
    ],
  ]) {
    const changed = tree({ ...original, [path]: source });
    if (source.includes('assert.ok(true)')) assert.match(passing(), /preserves the result/);
    assert.throws(() => {
      checkControls(root, baseline, changed);
      checkSuites(root, baseline, changed, [suite]);
    }, reason);
  }
});
