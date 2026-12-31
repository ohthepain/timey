import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runVerificationProcess } from './verify-process.mjs';

const cancelled = 'Verification cancelled. No remaining checks were started.';
const args = ['-e', 'setTimeout(() => {}, 100)'];
const timeout = `Verification command timed out after 0.01 seconds: ${[process.execPath, ...args].join(' ')}`;

for (const [scenario, reason, code] of [
  ['cancellation with failed cleanup', cancelled, 'EPERM'],
  ['timeout with failed cleanup', timeout, 'EPERM'],
  ['normal cancellation', cancelled],
  ['already exited process', cancelled, 'ESRCH'],
]) {
  test(scenario, { skip: process.platform === 'win32' }, async (t) => {
    mkdirSync('.issues/evidence', { recursive: true });
    const dir = mkdtempSync('.issues/evidence/verify-process-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, 'command.log');
    if (code)
      t.mock.method(process, 'kill', () => {
        throw Object.assign(new Error('simulated failure'), { code });
      });
    const controller = new AbortController();
    const options = reason === timeout ? { timeoutMs: 10 } : { signal: controller.signal };
    const task = runVerificationProcess(process.execPath, args, options, log);
    if (reason === cancelled) controller.abort();
    const result = await task;
    const retained = readFileSync(log, 'utf8');
    t.diagnostic(JSON.stringify({ error: result.error, retained }));
    assert.equal(Boolean(result.timedOut), reason === timeout);
    if (code !== 'EPERM') {
      assert.equal(result.error, reason);
      if (!code) assert.notEqual(result.status, 0);
      return;
    }
    for (const message of [result.error, retained]) {
      assert.ok(message.startsWith(reason), message);
      assert.match(message.slice(reason.length), /Could not stop.*SIGTERM.*EPERM.*simulated failure/);
      assert.match(message.slice(reason.length), /Could not stop.*SIGKILL.*EPERM.*simulated failure/);
    }
  });
}

test('affected verification retries one expired deadline after a suspended runner and keeps the first log', async () => {
  const { recoverInterruptedCheck } = await import('./verify-process.mjs');
  const first = { timedOut: true, longestGapMs: 3691000, stdout: 'ok 1 - previous case', stderr: '' };
  let attempts = 0;
  const options = {
    timeoutMs: 1200000,
    signal: new AbortController().signal,
    unchanged: () => true,
    retain: (result) => result.stdout,
    retry: async () => {
      attempts++;
      return { status: 0 };
    },
  };
  const recovered = await recoverInterruptedCheck(first, options);
  assert.equal(recovered.status, 0);
  assert.equal(recovered.interrupted, first.stdout);
  assert.equal(attempts, 1);
  const repeat = await recoverInterruptedCheck(first, {
    ...options,
    retry: async () => {
      attempts++;
      return first;
    },
  });
  assert.equal(repeat.timedOut, true);
  assert.equal(attempts, 2);
});

test('recovery leaves ordinary failures, changed inputs, cancellation and uncertain cleanup alone', async () => {
  const { recoverInterruptedCheck } = await import('./verify-process.mjs');
  const first = { timedOut: true, longestGapMs: 3691000 };
  const options = {
    timeoutMs: 1200000,
    signal: new AbortController().signal,
    unchanged: () => true,
    retain: assert.fail,
    retry: assert.fail,
  };
  for (const overrides of [
    { timedOut: false },
    { longestGapMs: 15000 },
    { cleanupFailed: true },
    { stdout: 'not ok 1 - failure' },
    { stderr: 'FAIL PR repair: unrelated case\nAssertion failed' },
  ]) {
    const result = { ...first, ...overrides };
    assert.equal(await recoverInterruptedCheck(result, options), result);
  }
  assert.equal(await recoverInterruptedCheck(first, { ...options, signal: AbortSignal.abort() }), first);
  assert.equal(await recoverInterruptedCheck(first, { ...options, unchanged: () => false }), first);
});
