import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git } from './factory-ui/common.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';
import { investigationSnapshot } from './factory-ui/investigation-snapshot.mjs';
import { handleTurnTool } from './factory-ui/issue-chat-runtime.mjs';
import { observedFocusedPasses } from './factory-ui/flow-failed-test-replay.mjs';

const root = process.cwd();
const evidence = join(root, '.issues/evidence');
const tool = 'factory_test_runtime';
const project = { id: 'flow-save-git', runner: 'project' };
function state(cwd) {
  return [git(cwd, 'rev-parse', 'HEAD', 'HEAD^{tree}'), git(cwd, '--no-optional-locks', 'status', '--porcelain')];
}

function fixture(t) {
  const before = state(root);
  mkdirSync(evidence, { recursive: true });
  const dir = mkdtempSync(join(evidence, 'tests-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  const snapshot = investigationSnapshot(root, git(root, 'rev-parse', 'HEAD'), dir);
  const original = state(snapshot.checkout);
  const controller = new AbortController();
  const ctx = {
    issue: { id: 'investigation' },
    attempt: { id: 'investigating' },
    block: {},
    snapshot,
    signal: controller.signal,
  };
  const tools = investigationLocalEvidence({ root }, ctx);
  t.after(() => {
    if (previous) process.env.TMPDIR = previous;
    else delete process.env.TMPDIR;
    try {
      assert.deepEqual(state(root), before);
      assert.deepEqual(state(snapshot.checkout), original);
      assert.equal(existsSync(join(snapshot.checkout, 'node_modules')), false);
      assert.equal(readdirSync(dir).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { tools, ctx, invoke: (args) => tools.invoke(tool, args) };
}

test('Investigate rejects arbitrary execution and stops once before repetition on a revision mismatch', async (t) => {
  const { invoke, ctx } = fixture(t);
  for (const invalid of [
    { command: 'whoami' },
    { environment: {} },
    { args: [] },
    { path: '../' },
    { runner: 'shell' },
    { id: 'unknown' },
    { id: '../package' },
    { repetitions: 11 },
    { concurrency: 3 },
    { concurrency: 0 },
  ]) {
    await assert.rejects(invoke({ ...project, ...invalid }));
  }
  for (const field of ['tree', 'base']) {
    const saved = ctx.snapshot[field];
    ctx.snapshot[field] = '0'.repeat(40);
    const result = await invoke({ ...project, repetitions: 10, concurrency: 2 });
    assert.equal(result.status, 'failed');
    assert.match(result.stage, /commit and tree/);
    assert.deepEqual(result.runs, []);
    ctx.snapshot[field] = saved;
  }
});

test('missing Git returns one prerequisite diagnostic without starting the requested repetitions', async (t) => {
  const { invoke } = fixture(t);
  const previous = process.env.PATH;
  try {
    process.env.PATH = process.env.TMPDIR;
    const result = await invoke({ ...project, repetitions: 10, concurrency: 2 });
    assert.equal(result.status, 'failed');
    assert.match(result.stage, /Git/);
    assert.deepEqual(result.runs, []);
  } finally {
    process.env.PATH = previous;
  }
});

async function call(tools, args) {
  const { promise, resolve } = Promise.withResolvers();
  const turn = { id: 'current' };
  const connection = { send: resolve, turns: new Map([['investigation', { started: Promise.resolve({ turn }) }]]) };
  const params = { threadId: 'investigation', turnId: turn.id, tool, arguments: args };
  assert.ok(handleTurnTool(connection, { method: 'item/tool/call', id: 67, params }, tools));
  const reply = await promise;
  assert.equal(reply.id, 67);
  assert.ok(reply.result.success, JSON.stringify(reply));
  return JSON.parse(reply.result.contentItems[0].text);
}

const mac = { skip: process.platform !== 'darwin' };
test('Investigate returns the registered Git fixture result to the requesting turn', mac, async (t) => {
  const { tools } = fixture(t);
  const result = await call(tools, project);
  assert.equal(result.attemptId, 'investigating');
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.match(result.runs[0].output, /saving an inline rebuilt flow/);
});

function coverage(result) {
  for (const run of result.runs) {
    const passed = observedFocusedPasses(run.output);
    run.extra = [...passed].filter((name) => !result.expected.includes(name));
    run.missing = result.expected.filter((name) => !passed.has(name));
    run.passed = passed.size;
  }
  return result.runs.toSorted((a, b) => b.subprocessMs - a.subprocessMs)[0]?.index;
}

for (const runner of ['work', 'merge']) {
  test('Retro Merge Retry via Investigate ' + runner + ' isolated and concurrent', mac, async (t) => {
    const { tools } = fixture(t);
    for (const concurrency of [1, 2]) {
      const result = await call(tools, { id: 'retro-merge-retry', runner, repetitions: concurrency, concurrency });
      result.slowestRun = coverage(result);
      const file = join(evidence, 'retro-' + runner + '-' + concurrency + '.json');
      writeFileSync(file, JSON.stringify(result, null, 2));
      assert.equal(result.status, 'passed', JSON.stringify(result).slice(0, 5000));
      assert.equal(result.expected.length, 30);
      assert.equal(result.runs.length, concurrency);
      assert.equal(result.timeoutMs, runner === 'work' ? 120000 : null);
      for (const run of result.runs) {
        assert.deepEqual(run.missing, []);
        assert.match(run.output, runner === 'work' ? /PASS PR repair: Retro/ : /TAP version/);
      }
    }
  });
}
