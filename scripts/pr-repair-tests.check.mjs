import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';

const runner = fileURLToPath(new URL('./pr-repair-tests.mjs', import.meta.url));
function plan(root, tests) {
  mkdirSync(join(root, '.github'), { recursive: true });
  writeFileSync(join(root, '.github/pr-repair-tests.json'), JSON.stringify({ version: 1, tests }));
}
const command = (name) => ({ name, command: ['node', '--test', name + '.check.mjs'] });

void test('PR repair checks name the failed case and stop before later tests', (t) => {
  const { root } = gitFixture(t, 'pr-repair-first-');
  writeFileSync(join(root, 'broken.check.mjs'), "throw Error('Exact broken assertion');\n");
  writeFileSync(
    join(root, 'later.check.mjs'),
    "import {writeFileSync} from 'node:fs'; writeFileSync('later-ran', 'yes');\n"
  );
  plan(root, [command('broken'), command('later')]);
  const result = spawnSync(process.execPath, [runner], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /FAIL PR repair: broken/);
  assert.equal(existsSync(join(root, 'later-ran')), false);
});

void test('PR repair plans apply throughout their PR and stop applying after joining its base', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-base-');
  writeFileSync(
    join(root, 'fixed.check.mjs'),
    "import {writeFileSync} from 'node:fs'; writeFileSync('fixed-ran', 'yes');\n"
  );
  plan(root, [command('fixed')]);
  git('add', '.');
  git('commit', '-qm', 'Original repair plan');
  const base = git('rev-parse', 'HEAD');
  let result = spawnSync(process.execPath, [runner, '--base', base], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(root, 'fixed-ran')), false);
  plan(root, [{ ...command('fixed'), name: 'Fixed regression' }]);
  git('add', '.github/pr-repair-tests.json');
  git('commit', '-qm', 'Repair plan for this PR');
  result = spawnSync(process.execPath, [runner, '--base', base], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS PR repair: Fixed regression/);
  assert.equal(existsSync(join(root, 'fixed-ran')), true);
});

void test('a PR repair plan cannot select an aggregate suite as a focused regression', (t) => {
  const { root } = gitFixture(t, 'pr-repair-focus-');
  plan(root, [{ name: 'Broad suite', command: ['pnpm', 'run', 'test:browser'] }]);
  const result = spawnSync(process.execPath, [runner], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Record focused test commands/);
});

void test('affected PR repair replays select staged command files and changed repair records', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-affected-');
  const directory = join(root, '.github/pr-repair-tests');
  mkdirSync(directory, { recursive: true });
  plan(root, [command('staged'), command('unrelated')]);
  writeFileSync(join(root, 'unrelated.check.mjs'), "throw Error('An inherited replay ran outside its scope.');\n");
  for (const name of ['staged', 'recorded', 'changed-plan']) writeFileSync(join(root, name + '.check.mjs'), '\n');
  const record = (name, title = name) =>
    writeFileSync(
      join(directory, name + '.json'),
      JSON.stringify({
        ...command(name),
        name: title,
        version: 2,
        source: { runId: '1', jobId: '2', checkout: 'a'.repeat(40), tree: 'b'.repeat(40) },
      })
    );
  record('recorded');
  record('changed-plan');
  git('add', '.');
  git('commit', '-qm', 'Save the destination repair plans');
  const base = git('rev-parse', 'HEAD');
  for (const name of ['staged', 'recorded', 'unrelated'])
    writeFileSync(join(root, name + '.check.mjs'), "console.log('changed');\n");
  record('changed-plan', 'Updated repair plan');
  git('add', 'staged.check.mjs', 'recorded.check.mjs', '.github/pr-repair-tests/changed-plan.json');

  const result = spawnSync(process.execPath, [runner, '--affected', '--base', base], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.match(/^PASS PR repair: .+$/gm), [
    'PASS PR repair: staged',
    'PASS PR repair: Updated repair plan',
    'PASS PR repair: recorded',
  ]);
});

void test('named PR repairs require every declared case to pass before marking the manifest passed', (t) => {
  const { root } = gitFixture(t, 'pr-repair-named-');
  writeFileSync(
    join(root, 'named.check.mjs'),
    `import { test } from 'node:test';
test('navigation', () => {});
test('startup', () => {});
test.skip('skipped', () => {});
test.todo('todo', () => {});
test('failing', () => { throw Error('Named assertion failed'); });
`
  );
  for (const [label, pattern, expectedTests, failure] of [
    ['single', '^navigation$', ['navigation']],
    ['grouped', '^(?:navigation|startup)$', ['navigation', 'startup']],
    ['unmatched', '^stale$', ['navigation'], /did not pass: navigation/],
    ['file wrapper', '^stale$', ['named.check.mjs'], /did not pass: named.check.mjs/],
    ['partial group', '^navigation$', ['navigation', 'startup'], /did not pass: startup/],
    ['skip', '^skipped$', ['skipped'], /did not pass: skipped/],
    ['todo', '^todo$', ['todo'], /did not pass: todo/],
    ['failure', '^failing$', ['failing'], /Named assertion failed/],
    ['missing declaration', '^navigation$', undefined, /must declare .*expectedTests/],
  ]) {
    plan(root, [
      {
        name: label,
        expectedTests,
        command: ['node', '--test', '--test-name-pattern', pattern, 'named.check.mjs'],
      },
    ]);
    const result = spawnSync(process.execPath, [runner], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    if (failure) assert.match(result.stderr, failure);
    assert.equal(result.stdout.includes('PASS PR repair: ' + label), !failure, result.stdout);
    t.diagnostic(`${label}: exit ${result.status}, pass marker ${!failure ? 'present' : 'absent'}`);
  }
});

void test('concurrent PR repair checks retain independent source snapshots and replay commands', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-concurrent-');
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'scripts/flow-browser.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture browser records replay arguments');
  const base = git('rev-parse', 'HEAD');
  const paths = ['activity-indicators', 'folder-workspace'].map((name) => '.github/pr-repair-tests/' + name + '.json');
  paths.forEach((path, index) => {
    git('switch', '-qc', 'repair-' + index, base);
    mkdirSync(join(root, '.github/pr-repair-tests'), { recursive: true });
    writeFileSync(join(root, path), readFileSync(new URL('../' + path, import.meta.url)));
    git('add', path);
    git('commit', '-qm', 'Record independent repair');
  });
  git('merge', '--no-edit', 'repair-0');
  const records = paths.map((path) => JSON.parse(git('show', 'HEAD:' + path)));
  assert.deepEqual(
    records.map(({ source: { runId, jobId } }) => [runId, jobId]),
    [
      ['45818424513', '139907129555'],
      ['45870933190', '140089737384'],
    ]
  );
  assert.ok(records[0].command.includes('--ai-text'));
  assert.ok(records[0].command.indexOf('--ai-text') < records[0].command.indexOf('--activity-indicators'));
  const result = spawnSync(process.execPath, [runner, '--base', base], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  for (const { name, command, source } of records) {
    assert.ok(result.stdout.includes('PASS PR repair: ' + name), result.stdout);
    assert.ok(result.stdout.includes(JSON.stringify(command.slice(2))), result.stdout);
    assert.ok(result.stdout.includes(`checkout ${source.checkout}, tree ${source.tree}`), result.stdout);
  }
  t.diagnostic(JSON.stringify(records));
});
