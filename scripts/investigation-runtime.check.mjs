import { checkRenewal } from './session-renewal.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { git, digest } from './factory-ui/common.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';

import { handleTurnTool } from './factory-ui/issue-chat-runtime.mjs';

function fixture(t) {
  const root = process.cwd();
  mkdirSync(join(root, '.issues/evidence'), { recursive: true });
  const dir = mkdtempSync(join(root, '.issues/evidence/runtime-'));
  const { PATH, TMPDIR } = process.env;
  process.env.TMPDIR = dir;
  t.after(() => {
    process.env.PATH = PATH;
    if (TMPDIR) process.env.TMPDIR = TMPDIR;
    else delete process.env.TMPDIR;
    rmSync(dir, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const ctx = {
    issue: { id: 'auth-inquiry' },
    block: {},
    attempt: { id: 'auth-attempt' },
    snapshot: { checkout: root, base: git(root, 'rev-parse', 'HEAD') },
    signal: controller.signal,
  };
  const tools = investigationLocalEvidence({ root }, ctx);
  const invoke = (input = {}) => tools.invoke('factory_auth_runtime', input);
  return { dir, controller, invoke, tools, ctx };
}

function fakeInstall(dir, body, step = 'install') {
  process.env.PATH = dir + ':' + process.env.PATH;
  writeFileSync(
    join(dir, 'pnpm'),
    `#!/bin/sh
case "$*" in
 "${step}") ;;
 --version) exit 0;;
 "store path") echo "$TMPDIR/store/v11"; exit 0;;
esac
echo "$$" > "${dir}/pid"
echo "$TMPDIR" > "${dir}/checkout"
${body}
`,
    { mode: 0o755 }
  );
}

function assertClean(dir) {
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.ok(!existsSync(readFileSync(join(dir, 'checkout'), 'utf8').trim()));
}

test('missing prerequisite names the executable and removes the checkout', async (t) => {
  const { invoke, dir } = fixture(t);
  process.env.PATH = '/usr/bin:/bin';
  const result = await invoke();
  assert.equal(result.status, 'unverified');
  assert.match(result.stage, /missing or unable/);
  assert.deepEqual(readdirSync(dir), []);
});

test('failed frozen install retains a safe diagnostic and stops the process', async (t) => {
  const { invoke, dir } = fixture(t);
  fakeInstall(dir, 'echo secret-test-cookie >&2; exit 1');
  const result = await invoke();
  assert.equal(result.stage, 'pnpm install --frozen-lockfile');
  assert.doesNotMatch(JSON.stringify(result), /secret-test-cookie/);
  assertClean(dir);
});

test('cancelling during setup stops owned processes and removes disposable storage', async (t) => {
  const { invoke, dir, controller } = fixture(t);
  fakeInstall(dir, 'exec sleep 120');
  const pending = invoke();
  for (let count = 0; count < 200 && !existsSync(join(dir, 'checkout')); count++) await sleep(25);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assertClean(dir);
});

for (const step of ['--version', 'store path']) {
  for (const interrupt of ['cancel', 'timeout']) {
    test(`pnpm ${step} handles ${interrupt} and cleans up without disclosing output`, async (t) => {
      const { invoke, dir, controller, ctx } = fixture(t);
      const status = () => git(ctx.snapshot.checkout, 'status', '--porcelain');
      const before = status();
      fakeInstall(dir, 'echo secret-test-cookie; echo secret-test-cookie >&2; exec sleep 120', step);
      if (interrupt === 'timeout') ctx.prerequisiteTimeoutMs = 1000;
      const pending = invoke();
      for (let count = 0; count < 200 && !existsSync(join(dir, 'checkout')); count++) await sleep(25);
      const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
      process.kill(pid, 0);
      if (interrupt === 'cancel') {
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError', message: 'Cancelled during pnpm ' + step });
      } else {
        const result = await pending;
        assert.equal(result.status, 'unverified');
        assert.equal(result.stage, 'pnpm ' + step + ' timed out');
        assert.doesNotMatch(JSON.stringify(result), /secret-test-cookie/);
      }
      assertClean(dir);
      assert.deepEqual(readdirSync(dir).sort(), ['checkout', 'pid', 'pnpm']);
      assert.equal(status(), before);
    });
  }
}

test('auth investigation continues with retained observations from the clean inspected tree', async (t) => {
  const { invoke, tools, ctx, dir } = fixture(t);
  const root = process.cwd();
  const before = git(root, 'status', '--porcelain');
  assert.equal(before, '');
  await assert.rejects(invoke({ command: 'whoami' }));
  const turn = { id: 'inspecting', findings: ['Prior source finding'] };
  const turns = new Map([['inquiry', { started: Promise.resolve({ turn }) }]]);
  const { promise, resolve } = Promise.withResolvers();
  const connection = { turns, send: resolve };
  const params = { threadId: 'inquiry', turnId: turn.id, tool: 'factory_auth_runtime', arguments: {} };
  assert.ok(handleTurnTool(connection, { method: 'item/tool/call', id: 17, params }, tools));
  const reply = await promise;
  assert.equal(reply.id, 17);
  assert.equal(reply.result.success, true);
  const result = JSON.parse(reply.result.contentItems[0].text);
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.deepEqual((await turns.get('inquiry').started).turn.findings, ['Prior source finding']);
  assert.equal(result.commit, ctx.snapshot.base);
  assert.equal(result.tree, git(root, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(result.attemptId, ctx.attempt.id);
  assert.ok(result.cleanCheckout && result.frozenWorkspaceInstalled);
  assert.equal(result.linking.length, 4);
  for (const [name, mode] of Object.entries(result.sessions)) {
    for (const order of ['application', 'direct', 'concurrent']) {
      checkRenewal(mode[order], order, name === 'remembered');
      if (name === 'remembered') assert.equal(mode[order].pastExpiryStatus, 200);
    }
    assert.equal(mode.logout.replayStatus, 401);
    assert.equal(mode.independent.replayStatus, 200);
    assert.equal(mode.resetFirst.replayStatus, 401);
    assert.equal(mode.resetSecond.replayStatus, 401);
  }
  assert.deepEqual(await invoke(), result);
  assert.equal(git(root, 'status', '--porcelain'), before);
  assert.deepEqual(readdirSync(dir), []);
  const [retained] = tools.retain(dir);
  const body = readFileSync(retained.path, 'utf8');
  assert.equal(digest(body), retained.sha256);
  assert.deepEqual(JSON.parse(body), [{ name: 'factory_auth_runtime', result }]);
  assert.doesNotMatch(body, /session_token|password=|@example\.test|secret|Bearer /i);
  writeFileSync(join(root, '.issues/evidence/auth-runtime-proof.json'), body);
});
