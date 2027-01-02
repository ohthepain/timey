import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digest } from './factory-ui/common.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { failedTestReplays, pushTestReplays } from './factory-ui/flow-failed-test-replay.mjs';
import { replayFocusedCommands } from './factory-ui/flow-focused-evidence.mjs';
import { gitFixture } from './git-fixture.mjs';

const file = 'scripts/example.check.mjs';

function replayFixture(t) {
  const { root, git } = gitFixture(t, 'nested-replay-');
  const folder = join(root, '.issues');
  mkdirSync(folder);
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, '.gitignore'), '.issues/\n');

  function fixture(children) {
    writeFileSync(
      join(root, file),
      `import test from 'node:test';
        test('parent (one)', async t => { ${children} });
        test('unrelated', () => {});
      `
    );
    git('add', '.');
    git('commit', '-qm', 'fixture');
  }

  let offset = 0;
  async function replay(record) {
    const candidate = { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
    const ctx = { signal: t.signal, onProgress() {} };
    const timing = { measure: (_phase, _identity, run) => run() };
    const results = replayFocusedCommands(
      ctx,
      { checkout: root },
      folder,
      candidate,
      [[record].flat()],
      executeCommand,
      {
        timing,
        offset: offset++,
      }
    );
    return (await results.next()).value;
  }

  return { root, fixture, replay };
}

function equalDurations(failure) {
  const { path } = failure.log;
  const output = readFileSync(path, 'utf8').replace(/\([\d.]+ms\)/g, '(1ms)');
  writeFileSync(path, output);
  return { ...failure, log: { path, sha256: digest(output) } };
}

for (const select of [failedTestReplays, pushTestReplays]) {
  test(`${select.name} runs the parent and requires a passing child`, async (t) => {
    const { root, fixture: write, replay } = replayFixture(t);
    const fixture = (body) => write(`await t.test('retry', t => { ${body} });`);
    fixture("throw Error('failure')");
    const failure = await replay({ command: ['node', '--test', file] });
    assert.equal(failure.commandExit, 1);
    const [selected] = select(root, [failure], {}, root);
    const name = 'node-path:["parent (one)","retry"]';
    assert.deepEqual(selected.expectedCases, [name]);

    fixture('');
    const fixed = await replay(selected);
    assert.equal(fixed.exit, 0, readFileSync(fixed.log.path, 'utf8'));
    assert.deepEqual(fixed.caseResults, [{ name, passed: true }]);
    const output = readFileSync(fixed.log.path, 'utf8');
    assert.doesNotMatch(output, /unrelated/);
    t.diagnostic(JSON.stringify([selected.command, fixed.caseResults, output.split('ℹ')[0]]));

    const fileOnly = await replay({ ...selected, command: ['node', '--test', '--test-name-pattern=^retry$', file] });
    fixture('t.skip()');
    const skipped = await replay(selected);
    for (const result of [fileOnly, skipped]) {
      t.diagnostic(
        JSON.stringify([readFileSync(result.log.path, 'utf8').split('ℹ')[0], result.caseResults, result.exit])
      );
      assert.equal(result.commandExit, 0);
      assert.equal(result.exit, 1);
      assert.deepEqual(result.caseResults, [{ name, passed: false }]);
    }
  });
  test(`${select.name} distinguishes retry under two branches with identical failure durations`, async (t) => {
    const { root, fixture, replay } = replayFixture(t);
    const branch = (name, body) => `await t.test('${name}', async t => { ${body} });`;
    const retry = "await t.test('retry', () => {});";
    const fail = "await t.test('retry', () => { throw Error('failure') });";
    fixture(branch('left', fail) + branch('right', fail));
    const failure = equalDurations(await replay({ command: ['node', '--test', file] }));
    assert.equal(failure.commandExit, 1);
    const selected = select(root, [failure], {}, root).filter((row) => row.expectedCase);
    assert.equal(selected.length, 2);
    assert.deepEqual(selected[0].command, selected[1].command);
    const job = { name: 'github-job', log: failure.log };
    const inferred = select(root, [selected[0], job], {}, root);
    assert.deepEqual(
      inferred.map((row) => row.expectedCases),
      selected.map((row) => row.expectedCases)
    );
    for (const [mode, body, expected] of [
      ['skipped', "await t.test('retry', t => t.skip());", false],
      ['missing', '', false],
      ['ambiguous', retry + retry, false],
      ['passed', retry, true],
    ]) {
      fixture(branch('left', retry) + branch('right', body));
      const result = await replay(selected);
      t.diagnostic(JSON.stringify({ mode, cases: result.caseResults, exit: result.exit }));
      assert.equal(result.commandExit, 0);
      assert.equal(result.exit, expected ? 0 : 1, mode);
      assert.deepEqual(
        result.caseResults.map((row) => row.passed),
        [true, expected]
      );
      assert.equal((await replay(selected[1])).exit, result.exit);
    }

    fixture(branch('right', retry + fail));
    const duplicate = await replay({ command: ['node', '--test', file] });
    assert.equal(duplicate.commandExit, 1);
    const [ambiguous] = select(root, [duplicate], {}, root);
    fixture(branch('right', retry));
    const unresolved = await replay(ambiguous);
    assert.equal(unresolved.commandExit, 0);
    assert.equal(unresolved.exit, 1);
  });
}

test('GitHub job selection retains both failed children sharing a parent command', (t) => {
  const { root, git } = gitFixture(t, 'nested-job-');
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, file), '');
  git('add', file);
  mkdirSync(join(root, '.issues'));
  const path = join(root, '.issues', 'job.log');
  const output = `▶ parent
  ✖ retry (1ms)
  ✖ resume (2ms)
✖ parent (4ms)
test at ${file}:2:1
✖ retry (1ms)
test at ${file}:3:1
✖ resume (2ms)
`;
  writeFileSync(path, output);
  const job = { name: 'github-job', log: { path, sha256: digest(output) } };
  const rows = pushTestReplays(root, [job, job], {}, root);
  assert.deepEqual(
    rows.flatMap((row) => row.expectedCases),
    ['node-path:["parent","retry"]', 'node-path:["parent","resume"]']
  );
  assert.deepEqual(rows[0].command, rows[1].command);
});

test('repeated GitHub summaries allow the passing top-level Node replay', async (t) => {
  const { root, fixture, replay } = replayFixture(t);
  fixture('');
  const name = 'parent (one)';
  const path = join(root, '.issues', 'github.log');
  const stamp = '2027-01-02T13:22:50.7586115Z ';
  const summary = `${stamp}test at ${file}:2:9\n${stamp}✖ ${name} (1ms)\n`;
  const row = `${stamp}✖ ${name} (1ms)\n`;
  function select(output) {
    writeFileSync(path, output);
    const job = { name: 'github-job', log: { path, sha256: digest(output) } };
    return pushTestReplays(root, [job], {}, root);
  }
  const [selected] = select(row + summary.repeat(3));
  const result = await replay(selected);
  const { commandExit, exit, caseResults } = result;
  t.diagnostic(JSON.stringify({ commandExit, exit, caseResults }));
  assert.equal(commandExit, 0);
  assert.equal(exit, 0);
  assert.deepEqual(caseResults, [{ name, passed: true }]);

  for (const output of [summary.repeat(3), row + summary + summary.replace(':2:9', ':3:9')]) {
    const [ambiguous] = select(output);
    const blocked = await replay(ambiguous);
    assert.equal(blocked.commandExit, 0);
    assert.equal(blocked.exit, 1);
  }
});
