import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gitFixture } from './git-fixture.mjs';
import { confirmAttribution, failureKind, recoverVerification } from './factory-ui/delivery-recovery.mjs';

function fixture(t) {
  const { root, git } = gitFixture(t, 'verification-restart-');
  git('commit', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const folder = join(root, '.issues', 'evidence');
  return { git, ctx: { signal: new AbortController().signal }, workspace: { checkout: root, base }, folder };
}

test('verification restart preserves reservations and stops unchanged infrastructure after three retries', async (t) => {
  const input = fixture(t);
  let attempts = 0;
  const verify = async () => {
    attempts++;
    throw Object.assign(Error('Temporary failure'), { code: 'ECONNRESET' });
  };
  const controller = new AbortController();
  await assert.rejects(
    recoverVerification({ ...input, ctx: { signal: controller.signal, onProgress: () => controller.abort() }, verify }),
    { name: 'AbortError' }
  );
  await assert.rejects(recoverVerification({ ...input, verify }), /after 4 attempts/);
  await assert.rejects(recoverVerification({ ...input, verify }), /budget exhausted/);
  assert.equal(attempts, 4);
  assert.equal(input.git('rev-parse', 'HEAD'), input.workspace.base);
  input.git('commit', '--allow-empty', '-m', 'new revision');
  assert.equal(await recoverVerification({ ...input, verify: () => true }), true);
});

for (const moved of ['head', 'base'])
  test('stop before retry on moved ' + moved, async (t) => {
    const input = fixture(t);
    input.git('branch', 'comparison');
    input.workspace.base = 'comparison';
    let calls = 0;
    const verify = () => {
      calls++;
      input.git('commit', '--allow-empty', '-m', 'moved');
      if (moved === 'base') {
        input.git('branch', '-f', 'comparison', 'HEAD');
        input.git('checkout', '--detach', 'HEAD^');
      }
      throw Object.assign(Error('Temporary failure'), { code: 'ECONNRESET' });
    };
    await assert.rejects(recoverVerification({ ...input, verify }), /comparison base changed/);
    assert.equal(calls, 1);
  });

test('unknown, skipped and intermittent outcomes cannot establish a unique cause', async () => {
  for (const sequence of ['fppffp', 'fpuffp', 'fpffpp', 'fpffff', 'fpfffp']) {
    const probes = [];
    const check = () => ({ status: { p: 'passed', f: 'failed', u: 'unknown' }[sequence[probes.length]] });
    const result = await confirmAttribution({
      issues: ['a', 'b', 'c'],
      baseline: check,
      removal: check,
      signal: new AbortController().signal,
      probes,
    });
    assert.equal(result, sequence === 'fpfffp' ? 'a' : undefined);
  }
});

test('aborted comparison never returns a winner even after the final observation', async () => {
  for (let stop = 1; stop <= 6; stop++) {
    const controller = new AbortController();
    const probes = [];
    const check = (id) => {
      if (probes.length + 1 === stop) controller.abort();
      return { status: id === 'a' ? 'passed' : 'failed' };
    };
    await assert.rejects(
      confirmAttribution({
        issues: ['a', 'b', 'c'],
        baseline: check,
        removal: check,
        signal: controller.signal,
        probes,
      }),
      { name: 'AbortError' }
    );
    assert.equal(probes.length, stop);
  }
});

test('permission and setup errors take precedence over source symptoms', () => {
  for (const [code, kind] of [
    ['EPERM', 'permission'],
    ['EACCES', 'permission'],
    ['ETIMEDOUT', 'infrastructure'],
    ['ERR_ASSERTION', 'source'],
    ['ENOENT', 'unknown'],
  ]) {
    assert.equal(failureKind({ code }), kind);
  }
  assert.equal(
    failureKind({ code: 'ERR_ASSERTION', verificationFailure: { worktreeSetupError: 'setup' } }),
    'infrastructure'
  );
});
