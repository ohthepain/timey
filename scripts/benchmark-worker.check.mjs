import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { benchmark } from './benchmark-worker.mjs';
import { benchmarkResult } from './benchmark-result.mjs';

test('two simulated volumes use identical Git and SQLite fixtures with independent health probes', async (t) => {
  const dir = mkdtempSync(resolve('node_modules/trial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roots = { local: join(dir, 'local'), efs: join(dir, 'efs') };
  for (const root of Object.values(roots)) mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(dir, 'example'), 'fixture-private-data');
  git('add', 'example');
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture'
  );
  const revision = git('rev-parse', 'HEAD');
  git('bundle', 'create', 'source.bundle', 'HEAD');
  const result = benchmarkResult.parse(await benchmark(revision, join(dir, 'source.bundle'), roots));
  t.diagnostic(JSON.stringify({ simulatedVolumes: true, ...result }));
  assert.equal(result.revision, revision);
  assert.doesNotMatch(JSON.stringify(result), /fixture-private-data/);
  for (const row of result.trials) {
    for (const probe of [row.web, row.factory]) {
      assert.ok(probe.samples > 0);
      assert.ok(probe.max >= probe.p99 && probe.p99 >= probe.p95 && probe.p95 >= probe.p50);
      assert.ok(probe.maxConsecutiveMisses <= probe.timeouts);
    }
    assert.ok(row.eventLoopDelayMs.max > 0);
    assert.ok(Object.values(row.operationsMs).every((ms) => ms > 0));
  }
  for (const root of Object.values(roots)) assert.deepEqual(readdirSync(root), []);
});
