import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFixerRuntime } from './factory-ui/fixer-runtime.mjs';

function fixture(t) {
  const directory = join(process.cwd(), '.issues/evidence');
  mkdirSync(directory, { recursive: true });
  const root = mkdtempSync(join(directory, 'database-wait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const service = { root, ownServer() {}, serverControl: { phase: () => 'idle' } };
  const clock = { time: 0, online: false, probes: 0, resumes: 0, diagnoses: 0 };
  const flows = {
    fixerScan() {},
    fixerState() {
      clock.probes++;
      if (!clock.online) return { status: 'waiting', database: true };
      return clock.resumes ? { status: 'finished' } : { status: 'retryable', fingerprint: 'original-attempt' };
    },
    fixerResume() {
      clock.resumes++;
      return { status: 'resumed' };
    },
  };
  const open = () =>
    createFixerRuntime(service, {
      openFlows: () => flows,
      now: () => clock.time,
      onCompletion() {},
      onMessage() {},
      advise() {
        clock.diagnoses++;
      },
    });
  const fixer = open();
  fixer.report({ issueId: 'example', attemptId: 'publish', runId: 'run', code: 'STORE_UNAVAILABLE', database: true });
  return { clock, open, fixer };
}

test('database retries survive restart, warn, and recover beyond the normal Fixer lifetime', async (t) => {
  const { clock, open, fixer } = fixture(t);
  assert.equal(fixer.assignments()[0].databaseWait.message, 'Waiting for database');
  await fixer.tick();
  fixer.close();
  const restored = open();
  for (const time of [14999, 15000, 44999, 45000, 104999, 105000, 13 * 3600000]) {
    clock.time = time;
    await restored.tick();
  }
  const [waiting] = restored.assignments();
  assert.equal(clock.probes, 5);
  assert.deepEqual(
    waiting.databaseRetries.map(({ at, retryAt }) => retryAt - at),
    [15000, 30000, 60000, 60000, 60000]
  );
  assert.match(waiting.databaseWait.message, /Warning/);
  assert.equal(waiting.status, 'active');
  clock.online = true;
  clock.time = waiting.databaseWait.retryAt;
  await restored.tick();
  await restored.tick();
  const [done] = restored.assignments();
  assert.equal(done.status, 'finished');
  assert.equal(done.databaseWait, undefined);
  assert.deepEqual(done.databaseRetries, waiting.databaseRetries);
  assert.equal(clock.resumes, 1);
  assert.equal(clock.diagnoses, 0);
  restored.close();
});

for (const action of ['pause', 'stop']) {
  test('a database retry honors ' + action + ' over restart', async (t) => {
    const { clock, open, fixer } = fixture(t);
    await fixer.tick();
    fixer.control('example', action);
    fixer.close();
    clock.time = 60000;
    clock.online = true;
    const restored = open();
    await restored.tick();
    assert.equal(clock.resumes, 0);
    assert.equal(clock.probes, 1);
    assert.equal(restored.assignments()[0].status, action === 'pause' ? 'paused' : 'stopped');
    restored.close();
  });
}
