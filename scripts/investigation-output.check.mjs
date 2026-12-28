import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readRepairCheck } from './factory-ui/flow-compatibility.mjs';
import { runInvestigationTest } from './factory-ui/investigation-tests.mjs';

const plan = readRepairCheck(process.cwd(), 'HEAD', '.github/pr-repair-tests/retro-merge-retry.json');
for (const outcome of ['passing', 'missing', 'failing']) {
  test(
    'Merge investigation after 2 MiB with final case ' + outcome,
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const root = mkdtempSync(join(process.cwd(), 'node_modules/investigation-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      mkdirSync(join(root, 'scripts'));
      writeFileSync(
        join(root, plan.command.at(-1)),
        `
      import test from 'node:test';
      const names = ${JSON.stringify(plan.expectedCases)};
      const last = names.pop();
      for (const name of names) test(name, () => {});
      test('Update Branch verbose fixture', () => {
        console.log('token=fixture-secret');
        console.log('diagnostic line '.repeat(140000));
      });
      if ('${outcome}' !== 'missing') test(last, () => {
        if ('${outcome}' === 'failing') throw Error('expected failure');
      });
    `
      );
      const run = {};
      const ctx = { signal: new AbortController().signal };
      await runInvestigationTest({ root, ctx, template: root, single: true, plan, runner: 'merge' }, run);
      t.diagnostic(
        JSON.stringify({
          status: run.status,
          exit: run.exit,
          truncated: run.truncated,
          length: run.output.length,
          redacted: run.output.includes('[redacted]'),
        })
      );
      assert.ok(run.output.includes('[redacted]'), run.output.slice(0, 200));
      assert.ok(!run.output.includes('fixture-secret'));
      assert.ok(run.output.length <= 48 * 1024);
      assert.equal(run.truncated, true);
      assert.equal(run.exit, outcome === 'failing' ? 1 : undefined);
      assert.equal(run.status, outcome === 'passing' ? 'passed' : 'failed');
    }
  );
}
