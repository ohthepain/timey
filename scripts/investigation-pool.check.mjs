import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { git } from './factory-ui/common.mjs';
import { investigationSnapshot, removeInvestigationSnapshot } from './factory-ui/investigation-snapshot.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';
import { withBenchmarkDatabase } from './factory-ui/investigation-tests.mjs';

const root = process.cwd();
const evidence = join(root, '.issues/evidence');
const request = { runner: 'project', id: 'factory-postgres-pool', repetitions: 5 };
test(
  'Investigate replays the pool comparison and releases the fixture after errors',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    mkdirSync(evidence, { recursive: true });
    const dir = mkdtempSync(join(evidence, 'pool-'));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    t.after(() => {
      if (before) process.env.TMPDIR = before;
      else delete process.env.TMPDIR;
      rmSync(dir, { recursive: true, force: true });
    });
    await checkFailure(dir);
    const snapshot = investigationSnapshot(root, git(root, 'rev-parse', 'HEAD'), dir);
    try {
      const tools = investigationLocalEvidence(
        { root },
        {
          issue: { id: 'investigation' },
          attempt: { id: 'pool' },
          block: {},
          snapshot,
          signal: new AbortController().signal,
        }
      );
      const result = await tools.invoke('factory_test_runtime', request);
      const [{ path }] = tools.retain(dir);
      const [saved] = JSON.parse(readFileSync(path, 'utf8'));
      rmSync(path);
      const file = join(evidence, 'pool-' + result.commit + '.json');
      writeFileSync(file, JSON.stringify({ request, result: saved.result }, null, 2));
      console.log(file);
      checkResult(result, saved.result);
      assert.equal(git(snapshot.checkout, 'status', '--porcelain'), '');
      assert(!existsSync(join(snapshot.checkout, 'node_modules')));
    } finally {
      removeInvestigationSnapshot(snapshot);
    }
    assert.deepEqual(readdirSync(dir), []);
  }
);

async function checkFailure(dir) {
  let client;
  await assert.rejects(
    withBenchmarkDatabase(dir, async ({ port, password }) => {
      client = new pg.Client({ host: '127.0.0.1', port, password, database: 'usage_fixture', user: 'benchmark' });
      throw Error('injected failure');
    }),
    /injected failure/
  );
  await assert.rejects(client.connect(), { code: 'ECONNREFUSED' });
  assert.deepEqual(readdirSync(dir), []);
}

function checkResult(result, saved) {
  const failure = result.runs.find((run) => run.status !== 'passed');
  assert.equal(result.status, 'passed', failure?.output?.slice(-2500) || result.stage);
  assert.equal(result.runs.length, request.repetitions);
  for (const run of result.runs) {
    assert.equal(run.retainedSamples, 9);
    assert.equal(run.output.match(/^result /gm)?.length, 9);
  }
  for (const run of saved.runs) assert.equal(run.measurements.length, 9);
}
