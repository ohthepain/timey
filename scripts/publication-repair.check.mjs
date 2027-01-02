import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeFixture } from './flow-executor.check.mjs';
import { destination, runner } from './delivery-fixture.mjs';
import { publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { withDeliverySlot } from './factory-ui/flow-delivery-slot.mjs';

test('Merge polls a timed out write through delayed confirmation without dispatching twice', async (t) => {
  const waits = [];
  let writes = 0;
  const f = mergeFixture(t, {
    onMerge() {
      writes++;
      throw Object.assign(Error('GitHub did not respond.'), { name: 'TimeoutError' });
    },
    onWait(_advance, interval, complete) {
      if (writes) {
        waits.push(interval);
        if (waits.length === 2) complete();
      }
    },
  });
  await f.run('understand');
  const result = await f.run('merge');
  assert.equal(result.result.revision, 'actual-merge');
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(writes, 1);
});

test('Automatic Publish repairs the failed browser replay and rechecks the changed commit before a single PR', async (t) => {
  const shared = destination(t);
  const actor = await runner(t, shared, 673);
  const { root, git, service, ctx, workspace, options } = actor;
  await actor.boss.setMaxIssuesPerPr(1);
  const folder = join(shared.root, '.issues', 'publish');
  for (const dir of ['scripts', 'node_modules/.pnpm', '.issues']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, '.git/info/exclude'), '/node_modules/\n/.issues/\n');
  writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), 'lock\n');
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lock\n');
  writeFileSync(join(root, 'scripts/flow-browser-queue-header.mjs'), 'page.setViewportSize({});\n');
  writeFileSync(
    join(root, 'scripts/browser-scenario-policy.mjs'),
    "const flowBrowserScenarioNames = { '--queue-header': 'Queue header', '--animation-frames': 'Animation frames' };"
  );
  git('add', 'scripts', 'pnpm-lock.yaml');
  git('commit', '-m', 'Add browser fixture');
  const original = git('rev-parse', 'HEAD');
  ctx.flow.blocks[0].attempts[0].result.head = original;
  const execute = options.execute;
  const checked = [];
  options.execute = async (input) => {
    if (input.command === 'git') return execute(input);
    assert.ok(input.args.includes('--queue-header'));
    assert.deepEqual(actor.events, []);
    const revision = git('rev-parse', 'HEAD');
    checked.push(revision);
    const passed = revision !== original;
    const output = input.environment.TIMEY_FLOW_BROWSER_OUTPUT;
    mkdirSync(output, { recursive: true });
    writeFileSync(
      join(output, 'results.json'),
      JSON.stringify({
        candidate: { revision, tree: git('rev-parse', 'HEAD^{tree}'), clean: true },
        results: [
          { name: 'Queue header', passed, error: passed ? undefined : 'Theme picker timed out' },
          { name: 'Animation frames', passed: true },
        ],
      })
    );
    writeFileSync(input.log, passed ? 'Passed' : 'Theme picker timed out');
    if (!passed) throw Object.assign(Error('Theme picker timed out'), { exitCode: 124 });
  };
  options.repair = async (error, round, record) => {
    assert.equal(round, 1);
    assert.equal(error.failedRevision, original);
    assert.ok(record.failedChecks[0].command.includes('--queue-header'));
    writeFileSync(join(root, actor.branch), 'Repaired');
    git('commit', '-am', 'Repair the fixture');
    return { status: 'completed' };
  };
  const outcome = await withDeliverySlot(service, ctx, workspace, options, (admitted) =>
    publishFlowPR(service, ctx, workspace, folder, admitted)
  );
  assert.deepEqual(checked, [original, outcome.result.head]);
  assert.notEqual(original, outcome.result.head);
  assert.deepEqual(
    actor.events.map(([name]) => name),
    ['push', 'publish']
  );
  const reports = outcome.evidence.filter((e) => e.label === 'Pre-publish browser replay');
  assert.deepEqual(
    reports.map((e) => JSON.parse(readFileSync(e.path)).passed),
    [false, true]
  );
});
