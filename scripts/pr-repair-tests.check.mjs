import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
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

void test('a shared Flow runner edit only replays the browser records changed by the PR', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-browser-');
  const directory = '.github/pr-repair-tests';
  const master = directory + '/boss-batch-43ced4a7-sequential-master.json';
  const notes = directory + '/inbox-polish-browser-console.json';
  const browser = 'scripts/flow-browser.mjs';
  mkdirSync(join(root, 'scripts'));
  plan(root, [{ name: 'Legacy notes', command: ['node', browser, '--local-notes'] }]);
  mkdirSync(join(root, directory));
  for (const path of [master, notes]) {
    writeFileSync(join(root, path), readFileSync(new URL('../' + path, import.meta.url)));
  }
  writeFileSync(join(root, browser), '');
  git('add', '.');
  git('commit', '-qm', 'Save historical browser repairs');
  const base = git('rev-parse', 'HEAD');
  const replay = () => {
    git('add', '.');
    git('commit', '-qm', 'Update browser fixture');
    const result = spawnSync(process.execPath, [runner, '--base', base], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n').filter((line) => line.startsWith('PASS PR repair:'));
  };

  writeFileSync(join(root, browser), 'console.log(process.argv.slice(2));\n');
  assert.deepEqual(replay(), []);
  const repair = JSON.parse(readFileSync(join(root, master), 'utf8'));
  repair.name = 'GitHub issue folders review linked selections before the sequential master checks its child order';
  writeFileSync(join(root, master), JSON.stringify(repair));
  assert.deepEqual(replay(), ['PASS PR repair: ' + repair.name]);
});

void test('early CI replays unchanged repair records when a committed test title changes', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-early-');
  const records = '.github/pr-repair-tests';
  const testFile = 'startup.check.mjs';
  const titles = { original: 'startup is ready', renamed: 'startup reports readiness' };
  const writeCase = (title) =>
    writeFileSync(join(root, testFile), `import { test } from 'node:test';\ntest('${title}', () => {});\n`);
  const writeRecord = (name, file, title) => {
    const args = ['node', '--test', '--test-name-pattern=^' + title + '$', file];
    writeFileSync(
      join(root, records, name + '.json'),
      JSON.stringify({
        version: 2,
        name,
        command: args,
        expectedTests: [title],
        source: { runId: '1', jobId: '2', checkout: 'a'.repeat(40), tree: 'b'.repeat(40) },
      })
    );
    return args;
  };
  const commit = (message) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const replay = (base) => {
    const result = spawnSync(process.execPath, [runner, '--base', base], { cwd: root, encoding: 'utf8' });
    t.diagnostic(
      `node scripts/pr-repair-tests.mjs --base ${base} at ${git('rev-parse', 'HEAD')}: exit ${result.status}\n${result.stdout}${result.stderr}`
    );
    return result;
  };

  mkdirSync(join(root, records), { recursive: true });
  writeCase(titles.original);
  writeFileSync(join(root, 'unrelated.check.mjs'), "throw Error('Unrelated repair ran');\n");
  const [, ...staleArgs] = writeRecord('startup', './' + testFile, titles.original);
  writeRecord('unrelated', 'unrelated.check.mjs', 'unrelated');
  const base = commit('Save the destination repair records');

  writeCase(titles.renamed);
  commit('Rename only the startup test title');
  assert.equal(git('diff', '--name-only', base, 'HEAD'), testFile);
  const node = spawnSync(process.execPath, staleArgs, { cwd: root, encoding: 'utf8' });
  assert.equal(node.status, 0, node.stderr);
  t.diagnostic(`node ${staleArgs.join(' ')}: exit ${node.status}`);
  const stale = replay(base);
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stdout, /RUN PR repair: startup/);
  assert.match(stale.stderr, /Expected Node cases did not pass: startup is ready/);

  writeRecord('startup', './' + testFile, titles.renamed);
  const repaired = commit('Update the repair record to name the renamed case');
  const passed = replay(base);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stderr, /✔ startup reports readiness/);
  assert.deepEqual(passed.stdout.match(/^RUN PR repair: .+$/gm), ['RUN PR repair: startup']);
  assert.match(passed.stdout, /PASS PR repair: startup/);

  writeFileSync(join(root, 'README.md'), 'Unrelated PR change\n');
  commit('Commit an unrelated change');
  const unrelated = replay(repaired);
  assert.equal(unrelated.status, 0, unrelated.stdout + unrelated.stderr);
  assert.doesNotMatch(unrelated.stdout, /RUN PR repair:/);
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
  const named = (name) => ({
    ...command(name),
    expectedTests: [name],
  });
  plan(root, [named('staged'), named('unrelated')]);
  writeFileSync(join(root, 'unrelated.check.mjs'), "throw Error('An inherited replay ran outside its scope.');\n");
  const passing = (name) => `import { test } from 'node:test';\ntest('${name}', () => {});\n`;
  for (const name of ['staged', 'recorded', 'changed-plan']) {
    writeFileSync(join(root, name + '.check.mjs'), passing(name));
  }
  const record = (name, title = name) =>
    writeFileSync(
      join(directory, name + '.json'),
      JSON.stringify({
        ...named(name),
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
    writeFileSync(join(root, name + '.check.mjs'), passing(name) + '// Candidate update\n');
  record('changed-plan', 'Updated repair plan');
  git('add', 'staged.check.mjs', 'recorded.check.mjs', '.github/pr-repair-tests/changed-plan.json');

  const result = spawnSync(process.execPath, [runner, '--affected', '--base', base], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const selected = ['staged', 'Updated repair plan', 'recorded'];
  assert.deepEqual(
    result.stdout.match(/^RUN PR repair: .+$/gm),
    selected.map((name) => 'RUN PR repair: ' + name)
  );
  assert.deepEqual(
    result.stdout.match(/^PASS PR repair: .+$/gm)?.sort(),
    selected.map((name) => 'PASS PR repair: ' + name).sort()
  );
});

void test('affected PR repair replay runs named cases from the staged snapshot', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-affected-');
  const named = (name) => ({
    name,
    command: ['node', '--test', '--test-name-pattern=^' + name + '$', name + '.check.mjs'],
    expectedTests: [name],
  });
  const record = (name, test) =>
    writeFileSync(
      join(root, '.github/pr-repair-tests', name + '.json'),
      JSON.stringify({
        version: 2,
        source: { runId: '1', jobId: '2', checkout: 'a'.repeat(40), tree: 'b'.repeat(40) },
        ...test,
      })
    );
  const passing = (name) => `import { test } from 'node:test';\ntest('${name}', () => {});\n`;
  mkdirSync(join(root, '.github/pr-repair-tests'), { recursive: true });
  mkdirSync(join(root, 'scripts'));
  plan(root, [named('changed'), named('unrelated')]);
  writeFileSync(join(root, 'changed.check.mjs'), passing('changed'));
  writeFileSync(join(root, 'recorded.check.mjs'), passing('recorded'));
  writeFileSync(join(root, 'unrelated.check.mjs'), "throw Error('Unrelated case ran');\n");
  writeFileSync(join(root, 'scripts/flow-browser.mjs'), "throw Error('Hosted browser replay ran');\n");
  git('add', '.');
  git('commit', '-qm', 'Before exporting Work snapshot');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'changed.check.mjs'), passing('changed') + '// Candidate update\n');
  record('browser', { name: 'browser', command: ['node', 'scripts/flow-browser.mjs', '--project-issues'] });
  record('recorded', named('recorded'));
  git('add', '.');

  const run = () =>
    spawnSync(process.execPath, [runner, '--affected', '--base', base], { cwd: root, encoding: 'utf8' });
  const passed = run();
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /PASS PR repair: changed/);
  assert.match(passed.stdout, /PASS PR repair: recorded/);
  assert.doesNotMatch(passed.stdout, /RUN PR repair: (unrelated|browser)/);

  writeFileSync(join(root, 'changed.check.mjs'), "throw Error('Affected case failed');\n");
  git('add', 'changed.check.mjs');
  const failed = run();
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /Affected case failed/);
});

void test('a grouped repair occupying both CPU slots finishes before the next repair starts', (t) => {
  const { root, git } = gitFixture(t, 'pr-repair-files-');
  git('commit', '--allow-empty', '-qm', 'Base');
  const grouped = command('alpha');
  grouped.command.push('beta.check.mjs');
  plan(root, [
    { ...grouped, expectedTests: ['alpha', 'beta'] },
    { ...command('gamma'), expectedTests: ['gamma'] },
  ]);
  for (const name of ['alpha', 'beta', 'gamma']) {
    writeFileSync(join(root, name + '.check.mjs'), `import {test} from 'node:test';test('${name}',()=>{});`);
  }
  writeFileSync(
    join(root, 'capacity.mjs'),
    `import os from 'node:os';
    import { syncBuiltinESMExports } from 'node:module';
    os.availableParallelism = () => 2;
    syncBuiltinESMExports();`
  );
  git('add', '.');
  const result = spawnSync(process.execPath, ['--import', './capacity.mjs', runner, '--affected', '--base', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS PR repair: alpha\nRUN PR repair: gamma\n/);
});

void test('affected repairs overlap and keep passing evidence separate from failed and missing cases', (t) => {
  if (availableParallelism() < 2) return t.skip('Only one available CPU.');
  const { root, git } = gitFixture(t, 'pr-repair-overlap-');
  git('commit', '--allow-empty', '-qm', 'Base');
  const names = ['alpha', 'beta', 'missing'];
  plan(
    root,
    names.map((name) => ({ ...command(name), expectedTests: name === 'missing' ? ['missing', 'beta'] : [name] }))
  );
  for (const name of names) {
    writeFileSync(
      join(root, name + '.check.mjs'),
      `
      import {test} from 'node:test';
      import {writeFileSync,existsSync} from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      test('${name}', {timeout: 5000}, async () => {
        writeFileSync('${name}.started','');
        for (let i = 0; !existsSync('missing.started') || !existsSync('alpha.started'); i++) {
          if (i === 150) throw Error('Repairs did not overlap');
          await delay(20);
        }
        if ('${name}' === 'alpha') throw Error('alpha assertion');
      });
    `
    );
  }
  git('add', '.');
  const result = spawnSync(process.execPath, [runner, '--affected', '--base', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^RUN PR repair: missing\n/);
  assert.match(result.stderr, /alpha assertion/);
  assert.match(result.stderr, /FAIL PR repair: alpha/);
  assert.match(result.stdout, /PASS PR repair: beta/);
  assert.match(result.stderr, /FAIL PR repair: missing/);
  assert.match(result.stderr, /Expected Node cases did not pass: beta/);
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

test('CI partitions selected repair commands once and propagates a late failure', (t) => {
  const { root, git } = gitFixture(t, 'repair-partition-');
  git('commit', '--allow-empty', '-qm', 'base');
  const commands = Array.from({ length: 11 }, (_, index) => command('case-' + index));
  plan(root, commands);
  for (const {
    command: [, , file],
  } of commands)
    writeFileSync(
      join(root, file),
      "import {appendFileSync} from 'node:fs'; appendFileSync('ran', '" + file + "\\n');"
    );
  git('add', '.');
  git('commit', '-qm', 'repair plan');
  const run = (...args) =>
    spawnSync(process.execPath, [runner, '--base', 'HEAD^', ...args], { cwd: root, encoding: 'utf8' });
  const shards = JSON.parse(run('--ci-plan').stdout);
  assert.equal(shards.length, 9);
  assert.ok(shards.every((shard) => shard.browser));
  for (const { index } of shards) {
    const result = run('--ci-shard', String(index));
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(
    readFileSync(join(root, 'ran'), 'utf8').trim().split('\n').sort(),
    commands.map((item) => item.command[2]).sort()
  );
  writeFileSync(join(root, 'case-9.check.mjs'), "throw Error('regression');");
  assert.equal(run('--ci-shard', '0').status, 1);
  assert.equal(run('--ci-shard', '999').status, 1);
});

test('CI applies the saved filter and requires cases from every stacked entry file', (t) => {
  const { root } = gitFixture(t, 'repair-stacked-');
  mkdirSync(join(root, 'scripts'));
  const expectedTests = ['delivery 1', 'delivery 2', 'delivery 3'];
  plan(root, [
    {
      name: 'stacked',
      command: ['node', '--test', '--test-name-pattern=^delivery', 'scripts/flow-stacked-master.check.mjs'],
      expectedTests,
    },
  ]);
  const file = (part) => join(root, 'scripts/flow-replay-stacked-' + part + '.check.mjs');
  for (const part of [1, 2, 3]) {
    writeFileSync(
      file(part),
      `import { test } from 'node:test';
      test('delivery ${part}', () => {});
      test('unselected', () => { throw Error('filter lost'); });`
    );
  }
  const matrix = spawnSync(process.execPath, [runner, '--ci-plan'], { cwd: root, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(matrix.stdout), [{ index: 0, count: 1, browser: false }]);
  const run = () => spawnSync(process.execPath, [runner, '--ci-shard', '0'], { cwd: root, encoding: 'utf8' });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(file(2), '');
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Expected Node cases did not pass: delivery 2/);
});

function githubFixture(t, prepare) {
  const { root, git } = gitFixture(t, 'github-coverage-');
  for (const path of [
    '.github/workflows/test.yml',
    '.github/actions/verify-suite/action.yml',
    'scripts/verify.mjs',
    'scripts/verify-ci-suites.mjs',
    'scripts/ci-test-result-reporter.mjs',
    'scripts/verify-merge-checks.mjs',
    'scripts/node-test-reporter-options.mjs',
    'scripts/browser-scenario-policy.mjs',
    'scripts/pr-repair-case-reporter.mjs',
    'scripts/retro-replay.mjs',
    'scripts/flow-integration-tests.json',
    'scripts/verify-test-results.mjs',
    'scripts/pr-repair-tests.mjs',
    'package.json',
  ]) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), readFileSync(new URL('../' + path, import.meta.url)));
  }
  git('add', '.');
  git('commit', '-qm', 'Base');
  const target = git('rev-parse', 'HEAD');
  const tests = ['covered', 'remaining'].map((name) => {
    writeFileSync(join(root, name + '.check.mjs'), "import {test} from 'node:test';test('" + name + "',()=>{});");
    return {
      name,
      command: ['node', '--test', '--test-name-pattern=^' + name + '$', name + '.check.mjs'],
      expectedTests: [name],
    };
  });
  prepare?.(root, tests);
  plan(root, tests);
  git('add', '.');
  git('commit', '-qm', 'Tests');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const config = { repository: 'org/timey', target: 'number_2' };
  const run = {
    event: 'pull_request',
    path: '.github/workflows/test.yml',
    head_sha: head,
    repository: { full_name: config.repository },
    id: 13,
    run_attempt: 2,
    pull_requests: [{ number: 651, head: { sha: head }, base: { sha: target, ref: config.target } }],
  };
  const job = {
    name: 'PR repairs 0',
    id: 41,
    head_sha: head,
    run_id: 13,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'success',
    steps: [{ name: 'Previously failing PR tests first', conclusion: 'success' }],
  };
  const jobs = [job, { ...job, id: 42, name: 'PR repairs 1', conclusion: 'failure' }];
  const provider = {
    config,
    gh: async ([, path]) =>
      JSON.stringify(path.includes('/attempts/') ? { jobs, total_count: jobs.length } : { workflow_runs: [run] }),
  };
  const candidate = { head, tree, target };
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  return { candidate, tests, root, run, job, jobs, provider, ctx };
}

async function githubProof({ candidate, root, provider, ctx }, prepared) {
  const { githubTestCoverage } = await import('./factory-ui/github-test-coverage.mjs');
  return githubTestCoverage(ctx, provider, 651, root, root, candidate, 0, prepared);
}

function affectedOutput({ root, candidate: { head, tree, target } }, file) {
  const result = spawnSync(
    process.execPath,
    [runner, '--affected', '--base', target, '--github-coverage', JSON.stringify(file)],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, TIMEY_RETRO_CANDIDATE: JSON.stringify({ phase: 'merge', commit: head, tree }) },
    }
  );
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
}

function stackedFixture(t, change) {
  return githubFixture(t, (root, tests) => {
    const master = 'scripts/flow-stacked-master.check.mjs';
    const parts = [1, 2, 3].map((part) => 'scripts/flow-replay-stacked-' + part + '.check.mjs');
    for (const path of [master, ...parts]) {
      if (path !== change) writeFileSync(join(root, path), readFileSync(new URL('../' + path, import.meta.url)));
    }
    const stacked = JSON.parse(
      readFileSync(new URL('../.github/pr-repair-tests/stacked-night-run-detachment.json', import.meta.url))
    );
    if (change === 'master') writeFileSync(join(root, master), 'changed');
    if (change === 'reporter') stacked.command.splice(2, 0, '--test-reporter=tap');
    if (change === 'unnamed') {
      delete stacked.expectedTests;
      stacked.command = ['node', '--test', master];
    }
    tests[0] = stacked;
  });
}

void test('Merge reuses named stacked cases from a matching passing repair shard', async (t) => {
  const fixture = stackedFixture(t);
  const proof = await githubProof(fixture);
  const output = affectedOutput(fixture, proof.file);
  assert.ok(output.includes('REUSE GitHub job 41: ' + fixture.tests[0].name));
  assert.match(output, /PASS PR repair: remaining/);
});

for (const change of ['master', 'scripts/flow-replay-stacked-2.check.mjs', 'reporter', 'unnamed']) {
  void test('Merge keeps stacked repairs local for ' + change, async (t) => {
    const fixture = stackedFixture(t, change);
    fixture.jobs[1].conclusion = 'success';
    const proof = await githubProof(fixture);
    const { githubPass } = await import('./factory-ui/github-test-coverage.mjs');
    assert.equal(githubPass(proof, fixture.candidate, fixture.tests[0]), undefined);
    assert.ok(githubPass(proof, fixture.candidate, fixture.tests[1]));
  });
}

void test('Merge runs only the repairs outside passing GitHub shards and falls back on damaged evidence', async (t) => {
  const fixture = githubFixture(t);
  const { githubPass } = await import('./factory-ui/github-test-coverage.mjs');
  const proof = await githubProof(fixture);
  const { candidate, tests } = fixture;
  assert.equal(githubPass(proof, candidate, tests[0]).job.id, 41);
  for (const change of [
    { expectedTests: ['another'] },
    { environment: { CI: 'true' } },
    { timeoutMs: 240000 },
    { command: ['node', '--test', 'other.mjs'] },
  ]) {
    assert.equal(githubPass(proof, candidate, { ...tests[0], ...change }), undefined);
  }
  for (const key of ['tree', 'head', 'target'])
    assert.equal(githubPass(proof, { ...candidate, [key]: 'changed' }, tests[0]), undefined);
  const output = affectedOutput(fixture, proof.file);
  assert.match(output, /REUSE GitHub job 41: covered/);
  assert.doesNotMatch(output, /RUN PR repair: covered/);
  assert.match(output, /PASS PR repair: remaining/);
  writeFileSync(proof.file.path, '{}');
  assert.match(affectedOutput(fixture, proof.file), /PASS PR repair: covered/);
});

void test('Merge rechecks the GitHub attempt and digest before reusing prepared evidence', async (t) => {
  const fixture = githubFixture(t);
  const proof = await githubProof(fixture);
  assert.equal(proof.source.readyForPreflight, false);
  assert.equal(await githubProof(fixture, proof), proof);
  writeFileSync(proof.file.path, 'changed');
  assert.notEqual(await githubProof(fixture, proof), proof);
  fixture.run.run_attempt++;
  assert.equal(await githubProof(fixture, proof), undefined);
});

void test('Merge rejects unrelated runs, stale attempts, skipped steps and unavailable GitHub results', async (t) => {
  const fixture = githubFixture(t);
  for (const change of [{ event: 'push' }, { head_sha: 'old' }, { pull_requests: [] }, { path: 'other.yml' }]) {
    const run = { ...fixture.run };
    Object.assign(fixture.run, change);
    assert.equal(await githubProof(fixture), undefined);
    Object.assign(fixture.run, run);
  }
  for (const change of [
    { run_attempt: 1 },
    { head_sha: 'old' },
    { run_id: 15 },
    { conclusion: 'skipped' },
    { steps: [] },
  ]) {
    const job = { ...fixture.job };
    Object.assign(fixture.job, change);
    assert.equal(await githubProof(fixture), undefined);
    Object.assign(fixture.job, job);
  }
  fixture.provider.gh = async () => {
    throw Error('offline');
  };
  assert.equal(await githubProof(fixture), undefined);
});

void test('Merge requires all Factory shards but can reuse a separately passing app suite', async (t) => {
  const fixture = githubFixture(t);
  const { ciSuites, factorySuiteIds } = await import('./verify-ci-suites.mjs');
  for (const id of [...factorySuiteIds, 'non-browser-app', 'early']) {
    fixture.jobs.push({
      ...fixture.job,
      id: fixture.jobs.length + 50,
      name: ciSuites[id].name,
      steps: [{ name: 'Run ./.github/actions/verify-suite', conclusion: 'success' }],
    });
  }
  const suites = async () => JSON.parse(readFileSync((await githubProof(fixture)).file.path)).suites;
  assert.equal((await suites()).factory.shards.length, factorySuiteIds.length);
  fixture.jobs[1].conclusion = 'success';
  assert.equal((await githubProof(fixture)).source.readyForPreflight, true);
  fixture.jobs[2].conclusion = 'cancelled';
  const partial = await suites();
  assert.equal(partial.factory, undefined);
  assert.equal(partial.tests.name, ciSuites['non-browser-app'].name);
  assert.equal(partial.typecheck.name, ciSuites.early.name);
});

void test('Merge credits only individually reported Factory cases from the matching attempt', async (t) => {
  const fixture = githubFixture(t);
  const { ciSuites, factorySuiteIds } = await import('./verify-ci-suites.mjs');
  const { githubPass } = await import('./factory-ui/github-test-coverage.mjs');
  for (const id of factorySuiteIds)
    fixture.jobs.push({
      ...fixture.job,
      id: fixture.jobs.length + 50,
      name: ciSuites[id].name,
      steps: [{ name: 'Run ./.github/actions/verify-suite', conclusion: 'success' }],
    });
  const original = fixture.provider.gh;
  const suite = 'scripts/factory-restart.check.mjs';
  const tests = ['one', 'two', 'duplicate', 'duplicate', 'failed'].map((name, i) => ({
    id: suite + ':' + (i + 1) + ':1:' + name,
    suite,
    name,
    status: name === 'failed' ? 'failed' : 'passed',
  }));
  fixture.provider.gh = async (args) => {
    if (args[0] !== 'run') return original(args);
    const root = args.at(-1);
    for (const [i, id] of factorySuiteIds.entries()) {
      const dir = join(root, 'factory-test-results-' + id + '-' + id + '-attempt-2');
      mkdirSync(dir);
      writeFileSync(
        join(dir, 'factory-test-results.json'),
        JSON.stringify({ version: 1, configuration: ciSuites[id].name, tests: i === 0 ? tests : [] })
      );
    }
  };
  const proof = await githubProof(fixture);
  const command = ['node', '--test', '--test-name-pattern=^(?:one|two)$', suite];
  const check = (changes = {}) =>
    githubPass(proof, fixture.candidate, { command, expectedCases: ['one', 'two'], ...changes });
  assert.equal(check()?.cases.length, 2);
  for (const name of ['missing', 'duplicate', 'failed'])
    assert.equal(check({ expectedCases: ['one', name] }), undefined);
  assert.equal(check({ environment: { NODE_OPTIONS: '--no-warnings' } }), undefined);
  assert.equal(check({ timeoutMs: 90000 }), undefined);
  assert.equal(
    githubPass(proof, { ...fixture.candidate, target: 'moved' }, { command, expectedCases: ['one'] }),
    undefined
  );
  fixture.provider.gh = original;
  assert.equal((await githubProof(fixture)).cases.length, 0);
});

test('pending GitHub verification reserves repair shards and Factory files while local browser work proceeds', async (t) => {
  const { localCheckSelector } = await import('./factory-ui/github-test-coverage.mjs');
  const { root, candidate, tests } = githubFixture(t);
  const local = localCheckSelector(root, candidate.target);
  assert.deepEqual(tests.filter(local), []);
  const factory = 'scripts/factory-refresh.check.mjs';
  assert.equal(local({ command: ['node', '--test', factory] }), false);
  assert.equal(local({ command: ['node', '--test', '--test-name-pattern=^example$', factory] }), false);
  assert.equal(local({ command: ['node', '--test', factory, 'scripts/flow-browser-attribution.check.mjs'] }), true);
  assert.equal(local({ command: ['node', 'scripts/flow-browser.mjs', '--sidebar-markdown'] }), true);
  assert.equal(local({ command: ['node', 'scripts/verify.mjs', '--ci-suite', 'early'] }), false);
});

test('a changed stacked runner runs locally during CI and the affected audit validates its exact receipt', async (t) => {
  const { localCheckSelector } = await import('./factory-ui/github-test-coverage.mjs');
  const { runMergeCompatibility } = await import('./factory-ui/flow-compatibility.mjs');
  const { digest } = await import('./factory-ui/common.mjs');
  const { root, candidate, ctx } = stackedFixture(t, 'master');
  const { head, tree, target } = candidate;
  const localOnly = localCheckSelector(root, target);
  assert.equal(localOnly.affected.length, 1);
  const [test] = localOnly.affected;
  assert.ok(test.estimatedSeconds >= test.expectedCases.length * 20);
  const dir = join(root, '.issues', 'prepared');
  const preparedChecks = new Map();
  const evidence = await runMergeCompatibility(
    ctx,
    { checkout: root, localOnly, preparedChecks },
    dir,
    head,
    { head, target },
    async ({ log }) => {
      writeFileSync(log, test.expectedCases.map((name, i) => 'ok ' + (i + 1) + ' - ' + name).join('\n') + '\n');
      return 0;
    }
  );
  const file = evidence.find((item) => item.key === 'compatibility');
  const verify = (ref) =>
    spawnSync(process.execPath, [runner, '--affected', '--base', target, '--local-coverage', JSON.stringify(ref)], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, TIMEY_RETRO_CANDIDATE: JSON.stringify({ phase: 'merge', commit: head, tree }) },
    });
  const passed = verify(file);
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  assert.ok(passed.stdout.includes('REUSE local Merge check: ' + test.name));
  assert.match(passed.stdout, /PASS PR repair: remaining/);
  const report = JSON.parse(readFileSync(file.path));
  for (const patch of [
    { target: head },
    { candidate: { head: target, tree } },
    { candidate: { head, tree: head } },
    ...[
      { exit: 1 },
      { environment: { CI: 'false' } },
      { environment: test.environment?.CI === 'true' ? {} : { CI: 'true' } },
      { expectedCases: ['other'] },
      { timeoutMs: 123456 },
    ].map((change) => ({ checks: [{ ...report.checks[0], ...change }] })),
  ]) {
    const bytes = JSON.stringify({ ...report, ...patch });
    writeFileSync(file.path, bytes);
    assert.notEqual(verify({ path: file.path, sha256: digest(bytes) }).status, 0, JSON.stringify(patch));
  }
  writeFileSync(file.path, JSON.stringify(report));
  writeFileSync(report.checks[0].log, 'damaged');
  assert.notEqual(verify({ path: file.path, sha256: digest(readFileSync(file.path)) }).status, 0);
});

function sharedRun(t, number) {
  const fixture = githubFixture(t, (root) => writeFileSync(join(root, '.gitignore'), '.issues/\n'));
  fixture.run.pull_requests[0].number = number;
  fixture.jobs[1].conclusion = 'success';
  return fixture;
}

async function successfulSharedCoverage(fixture, number) {
  const { ciSuites, factorySuiteIds } = await import('./verify-ci-suites.mjs');
  const { githubTestCoverage } = await import('./factory-ui/github-test-coverage.mjs');
  const { ctx, provider, root, candidate, jobs, job } = fixture;
  for (const id of [...factorySuiteIds, 'non-browser-app', 'early', 'flow-browser-smoke']) {
    jobs.push({
      ...job,
      id: jobs.length + 50,
      name: ciSuites[id].name,
      steps: [{ name: 'Run ./.github/actions/verify-suite', conclusion: 'success' }],
    });
  }
  return githubTestCoverage(ctx, provider, number, root, root, candidate, 0);
}

async function prepareSharedRun(fixture) {
  const { localCheckSelector } = await import('./factory-ui/github-test-coverage.mjs');
  const { runMergeCompatibility } = await import('./factory-ui/flow-compatibility.mjs');
  const { prepareSharedChecks } = await import('./factory-ui/shared-verification.mjs');
  const { flowBrowserScenarioNames } = await import('./browser-scenario-policy.mjs');
  const { root, ctx, candidate } = fixture;
  const localOnly = localCheckSelector(root, candidate.target);
  const preparation = {
    checks: new Map(),
    ...prepareSharedChecks(fileURLToPath(new URL('../', import.meta.url)), candidate, localOnly),
  };
  const observed = [];
  const execute = async ({ args, log, environment }) => {
    const output = environment.TIMEY_FLOW_BROWSER_OUTPUT;
    if (!output) {
      writeFileSync(log, 'ok 1 - ' + preparation.shared[0].name + '\n');
      return;
    }
    const names = args.map((arg) => flowBrowserScenarioNames[arg]).filter(Boolean);
    observed.push(...names);
    writeFileSync(log, names.join('\n'));
    mkdirSync(output, { recursive: true });
    writeFileSync(
      join(output, 'results.json'),
      JSON.stringify({
        candidate: { revision: candidate.head, tree: candidate.tree, clean: true },
        results: names.map((name) => ({ name, passed: true })),
        files: [],
      })
    );
  };
  await runMergeCompatibility(
    ctx,
    { checkout: root, localOnly, preparedChecks: preparation.checks },
    join(root, '.issues', 'prepared'),
    candidate.head,
    { ...candidate, shared: true },
    execute
  );
  assert.equal(observed.length, 10);
  assert.equal(new Set(observed).size, observed.length);
  return preparation;
}

async function replayMemberWindow(fixture, incident) {
  const { replayBossContributions } = await import('./factory-ui/boss-batch-proof.mjs');
  const { verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const { localCheckSelector } = await import('./factory-ui/github-test-coverage.mjs');
  const { ctx, root, candidate } = fixture;
  const command = ['node', '--test', 'scripts/' + incident.member + '.check.mjs'];
  const hosted = ['node', '--test', 'scripts/factory-refresh.check.mjs'];
  const contributions = [{ requirements: [{ command: hosted }, { command }] }];
  const workspace = { checkout: root, verificationPlan: verificationPlan(candidate) };
  const pending = { ...workspace, localOnly: localCheckSelector(root, candidate.target) };
  let calls = 0;
  const execute = async ({ log }) => {
    calls++;
    writeFileSync(log, 'ok 1 - member test passed\n');
    return 'ok 1 - member test passed\n';
  };
  const run = (ws) =>
    replayBossContributions(ctx, ws, join(root, '.issues', 'members'), candidate, contributions, execute, undefined, {
      target: candidate.target,
    });
  const [{ check }] = await run(pending);
  assert.equal(calls, 1);
  assert.deepEqual(check.command, command);
  const preparedMembers = new Map([[JSON.stringify(command), { check, target: candidate.target }]]);
  const [first, second] = await run({ ...workspace, preparedMembers });
  assert.notEqual(first.check.log.path, second.check.log.path);
  assert.equal(calls, 2);
  writeFileSync(check.log.path, 'stale');
  await run({ ...workspace, preparedMembers });
  assert.equal(calls, 4);
}

// Recorded seconds from local preparation to green, then readiness and final GitHub gates.
// Budget even a serial local schedule, including the post-repair focused commands.
for (const incident of [
  {
    number: 669,
    repaired: true,
    member: 'rebuilt-playback',
    ci: 238,
    compatibility: 112,
    startup: 15,
    browser: 65,
    members: 34,
    ready: 14,
    gate: 10,
  },
  {
    number: 671,
    repaired: false,
    member: 'delivery-progress',
    ci: 222,
    compatibility: 4,
    startup: 19,
    browser: 74,
    members: 13,
    ready: 11,
    gate: 10,
  },
]) {
  test(
    'shared PR #' +
      incident.number +
      ' reuses the full plan within 30s of green' +
      (incident.repaired ? ' after repair' : ''),
    async (t) => {
      const { sharedProof } = await import('./factory-ui/shared-verification.mjs');
      const { githubPass } = await import('./factory-ui/github-test-coverage.mjs');
      const { flowBrowserSmokeArgs } = await import('./browser-scenario-policy.mjs');
      const fixture = sharedRun(t, incident.number);
      const { candidate } = fixture;
      const preparation = await prepareSharedRun(fixture);
      await replayMemberWindow(fixture, incident);
      const coverage = await successfulSharedCoverage(fixture, incident.number);
      const proof = sharedProof(candidate, preparation, coverage);
      assert.ok(proof);
      const early = incident.compatibility + incident.startup + incident.browser + incident.members;
      const lag = Math.max(0, early - incident.ci) + incident.ready + incident.gate;
      t.diagnostic('Recorded critical path with early checks overlaps CI, modeled green-to-merge ' + lag + 's');
      assert.ok(lag <= 30);
      assert.equal(proof.checks.filter((check) => check.job).length, 2);
      for (const flag of flowBrowserSmokeArgs.slice(1)) {
        const command = ['node', flowBrowserSmokeArgs[0], flag];
        assert.ok(githubPass(coverage, candidate, { command }));
        assert.equal(
          githubPass(coverage, candidate, { command, environment: { TIMEY_FLOW_BROWSER_CLASSIC_SCROLLBAR: '1' } }),
          undefined
        );
      }
      for (const key of ['head', 'tree', 'target'])
        assert.equal(sharedProof({ ...candidate, [key]: 'changed' }, preparation, coverage), undefined);
      if (incident.repaired) {
        const previous = { ...candidate, head: 'previous' };
        assert.equal(sharedProof(candidate, { ...preparation, candidate: previous }, coverage), undefined);
        assert.equal(sharedProof(candidate, preparation, { ...coverage, source: previous }), undefined);
      }
      fixture.jobs.at(-1).conclusion = 'cancelled';
      const { githubTestCoverage } = await import('./factory-ui/github-test-coverage.mjs');
      const partial = await githubTestCoverage(
        fixture.ctx,
        fixture.provider,
        incident.number,
        fixture.root,
        fixture.root,
        candidate,
        0
      );
      assert.equal(sharedProof(candidate, preparation, partial), undefined);
      const browser = [...preparation.checks.values()].find((check) => check.results);
      const saved = browser.scenarios.pop();
      assert.equal(sharedProof(candidate, preparation, coverage), undefined);
      browser.scenarios.push(saved);
      writeFileSync(browser.log, 'changed');
      assert.equal(sharedProof(candidate, preparation, coverage), undefined);
    }
  );
}
