import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { failedTestReplays, pushTestReplays } from './factory-ui/flow-failed-test-replay.mjs';
import { replayFocusedCommands } from './factory-ui/flow-focused-evidence.mjs';
import { gitFixture } from './git-fixture.mjs';

const file = 'scripts/example.check.mjs';

for (const select of [failedTestReplays, pushTestReplays]) {
  test(`${select.name} runs the parent and requires a passing child`, async (t) => {
    const { root, git } = gitFixture(t, 'nested-replay-');
    const folder = join(root, '.issues');
    mkdirSync(folder);
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, '.gitignore'), '.issues/\n');

    function fixture(body) {
      writeFileSync(
        join(root, file),
        `import test from 'node:test';
        test('parent (one)', async t => { await t.test('retry', t => { ${body} }); });
        test('unrelated', () => { throw Error('outside selection'); });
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
      const results = replayFocusedCommands(ctx, { checkout: root }, folder, candidate, [[record]], executeCommand, {
        timing,
        offset: offset++,
      });
      return (await results.next()).value;
    }

    fixture("throw Error('failure')");
    const failure = await replay({ command: ['node', '--test', '--test-name-pattern=^parent', file] });
    assert.equal(failure.commandExit, 1);
    const [selected] = select(root, [failure], {}, root);
    assert.deepEqual(selected.expectedCases, ['retry']);

    fixture('');
    const fixed = await replay(selected);
    assert.equal(fixed.exit, 0, readFileSync(fixed.log.path, 'utf8'));
    assert.deepEqual(fixed.caseResults, [{ name: 'retry', passed: true }]);
    t.diagnostic(JSON.stringify([selected.command, fixed.caseResults]));

    const fileOnly = await replay({ ...selected, command: ['node', '--test', '--test-name-pattern=^retry$', file] });
    fixture('t.skip()');
    const skipped = await replay(selected);
    for (const result of [fileOnly, skipped]) {
      t.diagnostic(readFileSync(result.log.path, 'utf8').trim());
      assert.equal(result.commandExit, 0);
      assert.equal(result.exit, 1);
      assert.deepEqual(result.caseResults, [{ name: 'retry', passed: false }]);
    }
  });
}
