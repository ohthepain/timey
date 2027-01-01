import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runMergeCompatibility } from './factory-ui/flow-compatibility.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { replayFocusedCommands } from './factory-ui/flow-focused-evidence.mjs';
import reporter from './factory-ui/focused-node-reporter.mjs';
import { gitFixture } from './git-fixture.mjs';

const first = 'scripts/a-recovery.check.mjs';
const second = 'scripts/b-recovery.check.mjs';
const other = 'scripts/extra.check.mjs';
const independent = 'scripts/c-recovery.check.mjs';

function fixture(t, fail, manifest) {
  const { root, git } = gitFixture(t, 'merge-focused-');
  mkdirSync(join(root, 'scripts'));
  const folder = join(root, '.proof');
  mkdirSync(folder);
  writeFileSync(join(root, '.gitignore'), '.proof/\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const target = git('rev-parse', 'HEAD');
  for (const path of [first, second, other, independent]) {
    writeFileSync(
      join(root, path),
      `import test from 'node:test';
      import {appendFileSync} from 'node:fs';
      test('common',()=>appendFileSync('.proof/count','${path}\\n'));
      test('second case',()=>{ ${fail && path === second ? "throw Error('recovery assertion')" : ''} });
    `
    );
  }
  if (manifest) {
    const directory = join(root, '.github/pr-repair-tests');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'independent.json'), JSON.stringify(manifest));
  }
  git('add', '.');
  git('commit', '-qm', 'candidate');
  const head = git('rev-parse', 'HEAD');
  const candidate = { head, tree: git('rev-parse', 'HEAD^{tree}') };
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  const workspace = { checkout: root };
  const timing = { measure: (_phase, _identity, run) => run() };
  return {
    ctx,
    folder,
    target,
    count: () => readFileSync(join(folder, 'count'), 'utf8').trim().split('\n').sort(),
    async replay(command = ['node', '--test', other, second, first]) {
      const replay = replayFocusedCommands(ctx, workspace, folder, candidate, [[{ command }]], executeCommand, {
        target,
        timing,
      });
      return (await replay.next()).value;
    },
    async compatibility(focused) {
      await runMergeCompatibility(ctx, workspace, folder, head, { head, target, focused }, executeCommand);
      return JSON.parse(readFileSync(join(folder, 'preflight.json'), 'utf8')).checks;
    },
  };
}

test('overlapping files run once and the remaining compatibility file runs independently', async (t) => {
  const f = fixture(t, false);
  const replay = await f.replay();
  assert.equal(replay.exit, 0);
  const checks = await f.compatibility([replay]);
  assert.deepEqual(f.count(), [first, second, independent, other]);
  assert.deepEqual(
    checks.map((check) => check.reused?.sha256),
    [replay.record.sha256, replay.record.sha256, undefined]
  );
});

test('a partial failure retains the grouped assertion and blocks only at the failing file', async (t) => {
  const f = fixture(t, true);
  const replay = await f.replay();
  await assert.rejects(f.compatibility([replay]), /Failed compatibility check scripts\/b-recovery.*[\s\S]*second case/);
  const { checks } = JSON.parse(readFileSync(join(f.folder, 'preflight.json'), 'utf8'));
  assert.deepEqual(
    checks.map((check) => check.exit),
    [0, 1]
  );
  assert.equal(checks[1].sha256, replay.log.sha256);
  assert.match(readFileSync(checks[1].log, 'utf8'), /recovery assertion/);
  assert.deepEqual(f.count(), [first, second, other]);
});

for (const [name, change] of Object.entries({
  command: (r) => r.command.splice(2, 0, '--test-name-pattern=changed'),
  candidate: (r) => (r.candidate = { ...r.candidate, head: 'stale' }),
  target: (r) => (r.comparisonTarget = 'stale'),
  tree: (r) => (r.candidate = { ...r.candidate, tree: 'stale' }),
  'file contents': (r) => appendFileSync(join(r.runner.cwd, first), '\n'),
  environment: (_r, t) => {
    const key = 'TIMEY_TEST_REPLAY_' + process.pid;
    t.after(() => delete process.env[key]);
    process.env[key] = 'changed';
  },
  log: (r) => appendFileSync(r.log.path, 'changed'),
  record: (r) => writeFileSync(r.record.path, '{}'),
  'file results': (r) => delete r.nodeResults,
})) {
  test('reruns with stale or missing ' + name, async (t) => {
    const f = fixture(t, false);
    const replay = await f.replay(['node', '--test', first]);
    assert.ok(replay.nodeResults);
    change(replay, t);
    await f.compatibility([replay]);
    assert.deepEqual(f.count(), [first, first, second, independent]);
  });
}

test('a filtered focused run cannot replace a whole file', async (t) => {
  const f = fixture(t, false);
  const replay = await f.replay(['node', '--test', '--test-name-pattern=common', first]);
  await f.compatibility([replay]);
  assert.deepEqual(f.count(), [first, first, second, independent]);
});

test('a missing file summary cannot establish a whole run', async () => {
  const counts = { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  assert.deepEqual(await Array.fromAsync(reporter([{ type: 'test:summary', data: { counts, success: true } }])), []);
});

test('a retained repair plan runs even when its command matches the focused file', async (t) => {
  const command = ['node', '--test', first];
  const f = fixture(t, false, { version: 2, name: first, command });
  const replay = await f.replay(command);
  assert.ok(replay.nodeResults);
  const checks = await f.compatibility([replay]);
  assert.ok(checks[0].repairPlan);
  assert.deepEqual(f.count(), [first, first, second, independent]);
});

test('shared verification uses matching repair and Work results and keeps member proof mandatory', async (t) => {
  const { verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const { replayBossContributions } = await import('./factory-ui/boss-batch-proof.mjs');
  const { repairIdentity } = await import('./verify-test-results.mjs');
  const f = fixture(t, false);
  const command = ['node', '--test', first];
  const local = await f.replay(command);
  const candidate = { ...local.candidate, target: f.target };
  const plan = verificationPlan(candidate);
  const workspace = { checkout: local.runner.cwd, verificationPlan: plan };
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  const timing = { measure: (_phase, _identity, execute) => execute() };
  const githubCoverage = {
    source: { ...candidate, run: 11 },
    passes: new Map([[repairIdentity({ command }), { id: 12, name: 'Factory tests' }]]),
  };
  const repair = { repairAttemptId: 'repair-1', replayedBeforePush: true };
  const run = async (options) => {
    const rows = await replayBossContributions(
      ctx,
      workspace,
      f.folder,
      candidate,
      [{ requirements: [{ command }] }],
      executeCommand,
      timing,
      { target: f.target, ...options }
    );
    assert.equal(rows.length, 1);
    return rows[0].check;
  };
  assert.equal((await run({ repair, githubCoverage })).github.job.id, 12);
  assert.equal((await run({ repair: { ...repair, replayedBeforePush: false }, githubCoverage })).github, undefined);
  githubCoverage.source.verified = true;
  assert.equal((await run({ repair: { ...repair, replayedBeforePush: false }, githubCoverage })).github.job.id, 12);
  plan.remember([local]);
  assert.equal((await run({})).log.sha256, local.log.sha256);
  assert.equal(f.count().length, 2);
  appendFileSync(local.log.path, 'changed');
  await run({});
  assert.equal(f.count().length, 3);
});

test('shared verification rechecks the same tree after ownership or environment changes', async (t) => {
  const { verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const { replayBossContributions } = await import('./factory-ui/boss-batch-proof.mjs');
  const f = fixture(t, false);
  const command = ['node', '--test', first];
  const ctx = Object.assign(f.ctx, { issue: { id: 'listly' }, attempt: { id: 'original' }, deliveryClaim: 'first' });
  const local = await f.replay(command);
  const candidate = { ...local.candidate, target: f.target };
  const plan = verificationPlan(candidate);
  plan.remember([local]);
  const workspace = { checkout: local.runner.cwd, verificationPlan: plan };
  const run = async (overrides = {}) => {
    await replayBossContributions(
      { ...ctx, ...overrides },
      workspace,
      f.folder,
      candidate,
      [{ requirements: [{ command }] }],
      executeCommand,
      { measure: (_phase, _identity, execute) => execute() },
      { target: f.target }
    );
    return f.count().length;
  };
  assert.equal(await run(), 1);
  assert.equal(await run({ deliveryClaim: 'replacement' }), 2);
  assert.equal(await run({ issue: { id: 'timey' } }), 3);
  assert.equal(await run({ attempt: { id: 'replacement' } }), 4);
  const key = 'TIMEY_TEST_REPLAY_' + process.pid;
  t.after(() => delete process.env[key]);
  process.env[key] = 'changed';
  assert.equal(await run(), 5);
});
