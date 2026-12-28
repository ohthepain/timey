import assert from 'node:assert/strict';
import { unlinkSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { flowClosureArtifact } from './factory-ui/flow-delivery.mjs';

const restart = ['node', '--test', 'scripts/restart-pull-browser.check.mjs'];
const other = ['node', '--test', 'scripts/factory-header.check.mjs'];

function retain(root, name, body) {
  const path = join(root, '.issues', name);
  writeFileSync(path, JSON.stringify(body));
  return { path, sha256: digest(readFileSync(path)) };
}

function standalone(t, exit = 0) {
  const {
    queue: { root },
    source,
    input,
  } = deliveryFixture(t);
  const [issue] = readQueue(root).issues;
  const config = { provider: 'github', repository: 'test/fixture', remote: 'origin', target: 'dev' };
  retain(root, 'git-settings.json', config);
  writeFileSync(join(source.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(source.root, '.gitignore'), 'node_modules/\n.issues/\n');
  source.git('add', '.gitignore', 'pnpm-lock.yaml');
  source.git('commit', '-qm', 'Candidate');
  const head = source.git('rev-parse', 'HEAD');
  const tree = source.git('rev-parse', 'HEAD^{tree}');
  const delivered = { commit: source.git('commit-tree', tree, '-p', head, '-m', 'Delivery'), tree };
  const candidate = { commit: head, tree };
  const log = retain(root, 'passing.log', 'passed');
  const deliveryReceipt = retain(root, 'receipt.json', {
    candidate,
    delivered,
    focusedReplays: [{ command: other, candidate, log, exit }],
  });
  const branch = source.git('branch', '--show-current');
  const workspace = { checkout: source.root, branch, base: input.base };
  const result = {
    head,
    tree,
    focusedTests: [other, restart],
    tutorialRequirements: [{ id: issue.id, command: restart }],
  };
  const flow = {
    issueId: issue.id,
    routeType: 'bug',
    target: { branch: 'dev', remote: 'origin' },
    workspace,
    merged: { head, tree, pr: 17, revision: delivered.commit, deliveryReceipt },
    blocks: [{ kind: 'work', id: 'work', attempts: [{ id: 'original', status: 'completed', result }] }],
  };
  const ctx = {
    issue,
    flow,
    block: {},
    input: { confirmed: true },
    signal: new AbortController().signal,
    onProgress() {},
  };
  const pr = {
    number: 17,
    head,
    branch,
    target: 'dev',
    targetRevision: delivered.commit,
    mergeCommit: delivered.commit,
    mergedAt: '2026-12-27T00:00:00Z',
  };
  const provider = {
    config,
    async inspectExternalDelivery() {
      return pr;
    },
  };
  const calls = [];
  async function close(mode = 'pass') {
    const folder = mkdtempSync(join(root, '.issues', 'close-'));
    const replayBossProof = async ({ command, args, cwd, log, environment }) => {
      if (command === 'pnpm') {
        const modules = join(cwd, 'node_modules', '.pnpm');
        mkdirSync(modules, { recursive: true });
        cpSync(join(cwd, 'pnpm-lock.yaml'), join(modules, 'lock.yaml'));
        return '';
      }
      assert.equal(git(cwd, 'rev-parse', 'HEAD'), delivered.commit);
      assert.equal(git(cwd, 'status', '--porcelain'), '');
      assert.notEqual(cwd, source.root);
      if (mode === 'interrupted' && args.at(-1) === other[2]) {
        writeFileSync(log, '✔ Header works');
        return '✔ Header works\n';
      }
      assert.deepEqual([command, ...args], ['node', '--test', '--test-reporter=spec', restart[2]]);
      calls.push(cwd);
      const output = '✔ Restart control opens\n';
      writeFileSync(log, output);
      if (mode === 'interrupted') throw Error('Executor interrupted');
      if (mode === 'fail') throw Object.assign(Error('failed'), { exitCode: 1 });
      if (mode === 'pass') saveTutorial(environment.TIMEY_FOCUSED_TEST_OUTPUT);
      return output;
    };
    return flowClosureArtifact({ root }, ctx, workspace, folder, { provider, replayBossProof });
  }
  return { close, calls, ctx, pr, delivered };
}

function saveTutorial(folder) {
  const step = {
    before: '/9j/AA==',
    after: '/9j/BB==',
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    instruction: 'Click Restart',
    expected: 'The dialog opens.',
  };
  writeFileSync(join(folder, 'tutorial-restart.json'), JSON.stringify({ surface: 'Factory', steps: [step] }));
}

test('standalone Close reuses the passing check and retains only the missing replay on the delivered commit', async (t) => {
  const { close, calls, ctx, delivered } = standalone(t);
  const artifact = await close();
  assert.deepEqual(artifact.delivered, delivered);
  assert.deepEqual(
    artifact.walkthroughs.map((row) => row.command),
    [restart]
  );
  const record = JSON.parse(readFileSync(artifact.deliveryRecord.path));
  assert.equal(record.verificationRerun, true);
  const [, check] = record.featureProof.current.checks;
  assert.deepEqual(check.replay.candidate, delivered);
  for (const file of [check.replay.record, check.replay.log, ...check.replay.files]) {
    assert.equal(file.issueId, ctx.issue.id);
    assert.equal(digest(readFileSync(file.path)), file.sha256);
    assert.ok(artifact.evidence.some((row) => row.sha256 === file.sha256));
  }
  assert.deepEqual((await close()).walkthroughs, artifact.walkthroughs);
  assert.equal(calls.length, 1);
  assert.equal(existsSync(calls[0]), false);
  writeFileSync(check.replay.log.path, 'corrupt');
  await assert.rejects(close('fail'), /failed|passing|missing/i);
  assert.equal(calls.length, 2);
});

test('standalone Close rejects a changed merge and requires explicit acceptance before replay', async (t) => {
  const { ctx, pr, calls, close } = standalone(t);
  ctx.input.confirmed = false;
  await assert.rejects(close(), /Accept the recorded result explicitly/);
  ctx.input.confirmed = true;
  pr.mergeCommit = pr.head;
  await assert.rejects(close(), /does not match the recorded issue candidate/);
  assert.deepEqual(calls, []);
});

test('standalone Close rejects failed checks and passing checks without the required tutorial', async (t) => {
  const { close, calls } = standalone(t);
  await assert.rejects(close('fail'), /failed|passing|missing/i);
  await assert.rejects(close('no capture'), /Missing verified Daily tutorial/);
  assert.equal(calls.length, 2);
});

test('Close blocks an unavailable delivered revision and damaged Merge receipt before executing checks', async (t) => {
  const { ctx, pr, calls, close } = standalone(t);
  const { deliveryReceipt } = ctx.flow.merged;
  writeFileSync(deliveryReceipt.path, 'corrupt');
  await assert.rejects(close(), /Restore the original Merge receipt/);
  delete ctx.flow.merged.deliveryReceipt;
  pr.mergeCommit = ctx.flow.merged.revision = 'a'.repeat(40);
  await assert.rejects(close(), /Restore the recorded delivered revision/);
  assert.deepEqual(calls, []);
});

test('Close never replaces a retained failure with a new pass', async (t) => {
  const { close, calls } = standalone(t, 1);
  await assert.rejects(close(), /Delivered check failed.*factory-header/);
  assert.deepEqual(calls, []);
});

test('Close rejects a missing result or a modified recording on retry', async (t) => {
  const { close, calls } = standalone(t);
  const replay = async () =>
    JSON.parse(readFileSync((await close()).deliveryRecord.path)).featureProof.current.checks[1].replay;
  unlinkSync((await replay()).record.path);
  writeFileSync((await replay()).files[0].path, 'corrupt');
  await assert.rejects(close('fail'), /Delivered replay failed/);
  assert.equal(calls.length, 3);
});

test('Close keeps completed proof if the next executor call is interrupted', async (t) => {
  const { close, ctx, calls } = standalone(t);
  delete ctx.flow.merged.deliveryReceipt;
  await assert.rejects(close('interrupted'), /Executor interrupted/);
  const artifact = await close();
  assert.equal(artifact.verifiedChecks.length, 2);
  assert.equal(calls.length, 2);
});
