import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  readdirSync,
  unlinkSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { recordClosingApproval } from './factory-ui/closure-approval.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { saveCloseReplay, recoveredCloseReplays } from './factory-ui/close-replays.mjs';
import { flowClosureArtifact } from './factory-ui/flow-delivery.mjs';

const restart = ['node', '--test', 'scripts/restart-pull-browser.check.mjs'];
const other = ['node', '--test', 'scripts/factory-header.check.mjs'];

function retain(root, name, body) {
  const path = join(root, '.issues', name);
  writeFileSync(path, JSON.stringify(body));
  return { path, sha256: digest(readFileSync(path)) };
}

function standalone(t, exit = 0, invalidated = false, live) {
  const {
    queue: { root },
    source,
    input,
  } = deliveryFixture(t);
  const [issue] = readQueue(root).issues;
  const config = { provider: 'github', repository: 'test/fixture', remote: 'origin', target: 'dev' };
  retain(root, 'git-settings.json', config);
  const historical = invalidated && invalidatedWork(root, source, live);
  writeFileSync(join(source.root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  writeFileSync(join(source.root, '.gitignore'), 'node_modules/\n.issues/\n');
  source.git('add', '.gitignore', 'pnpm-lock.yaml');
  source.git('commit', '-qm', 'Candidate');
  const head = source.git('rev-parse', 'HEAD');
  const tree = source.git('rev-parse', 'HEAD^{tree}');
  const delivered = invalidated
    ? mergeCandidate(source)
    : { commit: source.git('commit-tree', tree, '-p', head, '-m', 'Delivery'), tree };
  source.git('update-ref', 'refs/heads/delivered-target', delivered.commit);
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
    blocks: [{ kind: 'work', id: 'work', attempts: [historical || { id: 'original', status: 'completed', result }] }],
  };
  if (invalidated) delete flow.merged.deliveryReceipt;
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
  async function review(checkApproval, mode = 'pass', replayLive = live) {
    const folder = mkdtempSync(join(root, '.issues', 'close-'));
    const replayBossProof = async ({ command, args, cwd, log, environment }) => {
      if (command === 'pnpm') {
        const modules = join(cwd, 'node_modules', '.pnpm');
        mkdirSync(modules, { recursive: true });
        cpSync(join(cwd, 'pnpm-lock.yaml'), join(modules, 'lock.yaml'));
        if (mode === 'wrong checkout') git(cwd, 'checkout', '--detach', head);
        if (mode === 'dirty checkout') writeFileSync(join(cwd, 'code.js'), 'changed');
        return '';
      }
      assert.equal(git(cwd, 'rev-parse', 'HEAD'), delivered.commit);
      assert.equal(git(cwd, 'rev-parse', 'HEAD^{tree}'), delivered.tree);
      assert.equal(git(cwd, 'status', '--porcelain'), '');
      assert.notEqual(cwd, source.root);
      if (mode === 'interrupted' && args.at(-1) === other[2]) {
        writeFileSync(log, '✔ Header works');
        return '✔ Header works\n';
      }
      assert.deepEqual([command, ...args], ['node', '--test', '--test-reporter=spec', restart[2]]);
      calls.push(cwd);
      const output = mode === 'fail' ? 'Restart failed' : '✔ Restart control opens\n';
      writeFileSync(log, output);
      if (mode === 'interrupted') throw Error('Executor interrupted');
      if (mode === 'fail') throw Object.assign(Error('failed'), { exitCode: 1 });
      if (mode !== 'no capture') {
        const capture = tutorial(mode === 'historical', replayLive);
        if (mode === 'wrong subject') capture.issueId = 'another';
        if (mode === 'malformed') capture.steps[0].before = '/9j/AA==';
        if (mode === 'changed') capture.steps[0].expected = 'Nothing happens.';
        writeFileSync(join(environment.TIMEY_FOCUSED_TEST_OUTPUT, 'tutorial-restart.json'), JSON.stringify(capture));
      }
      return output;
    };
    return flowClosureArtifact({ root }, ctx, workspace, folder, { provider, replayBossProof, checkApproval });
  }
  async function close(...args) {
    const before = calls.length;
    try {
      return await review();
    } catch (error) {
      if (!error.missingChecks) throw error;
      assert.equal(calls.length, before);
      assert.equal(error.missingChecks.commit, delivered.commit);
      return review(error.missingChecks.token, ...args);
    }
  }
  return { root, close, calls, ctx, pr, delivered, review };
}

const jpeg =
  '/9j/4AAQSkZJRgABAQAASABIAAD/wAARCAABAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD';

function tutorial(historical = false, live) {
  const step = {
    before: jpeg + (historical ? '876KKKAP/2Q==' : '+f+iiigD/2Q=='),
    after: jpeg + (historical ? '9mKKKKAP/2Q==' : 'n6KKKAP/Z'),
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    instruction: 'Click Restart',
    expected: 'The dialog opens.',
  };
  if (live) step.live = live;
  return { surface: 'Factory', steps: [step] };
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

function restartedReview({ root, ctx, pr }) {
  const input = JSON.stringify({ root, ctx, pr });
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {readFileSync,mkdtempSync} from 'node:fs';
    import {flowClosureArtifact} from './scripts/factory-ui/flow-delivery.mjs';
    const {root,ctx,pr}=JSON.parse(readFileSync(0,'utf8'));
    ctx.signal=new AbortController().signal;
    ctx.onProgress=()=>{};
    const provider={config:JSON.parse(readFileSync(root+'/.issues/git-settings.json')),async inspectExternalDelivery(){return pr}};
    const replayBossProof=()=>{throw Error('Unexpected execution during review')};
    try {
      await flowClosureArtifact({root},ctx,ctx.flow.workspace,mkdtempSync(root+'/.issues/review-'),{provider,replayBossProof});
      throw Error('Unexpected closure');
    } catch(error) {
      if(!error.missingChecks) throw error;
      console.log(JSON.stringify(error.missingChecks));
    }
  `,
      ],
      { input, encoding: 'utf8' }
    )
  );
}

test('Failed Close replay survives review and restart until an explicit retry', async (t) => {
  const fixture = standalone(t);
  const { review, calls, delivered } = fixture;
  const plan = () => review().catch((error) => error.missingChecks);
  const missing = await plan();
  await assert.rejects(review(missing.token, 'fail'), /Delivered replay failed/);
  const retry = await plan();
  const [failure] = retry.failures;
  assert.deepEqual(failure.command, restart);
  assert.equal(failure.exit, 1);
  assert.equal(readFileSync(failure.log.path, 'utf8'), 'Restart failed');
  assert.equal(retry.commit, delivered.commit);
  const fresh = restartedReview(fixture);
  assert.deepEqual(fresh.failures, retry.failures);
  assert.notEqual(fresh.token, retry.token);
  await assert.rejects(review(missing.token), /expired/);
  assert.equal(calls.length, 1);
  const passed = await review(retry.token);
  assert.equal(calls.length, 2);
  assert.equal(passed.featureProof.current.status, 'passed');
  const saved = JSON.parse(readFileSync(passed.deliveryRecord.path));
  assert.deepEqual(saved.featureProof.history, [failure]);
  assert.deepEqual((await review()).featureProof.history, [failure]);
  assert.equal(readFileSync(failure.log.path, 'utf8'), 'Restart failed');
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

function invalidatedWork(root, source, live) {
  mkdirSync(join(source.root, 'scripts/factory-ui'), { recursive: true });
  writeFileSync(join(source.root, restart[2]), 'captureTutorial();\n');
  writeFileSync(join(source.root, 'scripts/factory-ui/restart.js'), 'restart();\n');
  source.git('add', 'scripts');
  source.git('commit', '-qm', 'Work');
  const head = source.git('rev-parse', 'HEAD');
  const tree = source.git('rev-parse', 'HEAD^{tree}');
  const directory = 'factory-ui/flow-evidence/original';
  mkdirSync(join(root, '.issues', directory), { recursive: true });
  const proof = retain(root, directory + '/artifact-proof-proof.json', {
    candidate: head,
    tree,
    focusedTests: [{ command: restart, exitCode: 0, output: '✔ Restart control opens\n' }],
    walkthroughs: [{ ...tutorial(true, live), command: restart }],
  });
  return {
    id: 'original',
    status: 'completed',
    invalidatedAt: '2026-12-27T03:25:54.309Z',
    artifacts: { files: { proof } },
    result: { head, commit: head, tree, uncommitted: false, focusedTests: [other, restart] },
  };
}

function mergeCandidate(source) {
  writeFileSync(join(source.root, 'code.js'), 'export const value = 3;\n');
  source.git('commit', '-qam', 'Delivery');
  return { commit: source.git('rev-parse', 'HEAD'), tree: source.git('rev-parse', 'HEAD^{tree}') };
}

const restartControl = {
  name: 'Restart',
  tag: 'button',
  id: 'restart',
  page: 'issues',
  closure: false,
  event: 'click',
};

for (const [field, replacement] of Object.entries({
  name: 'Stop',
  id: 'stop',
  page: 'settings',
  tag: 'a',
  closure: true,
  event: 'contextmenu',
  key: 'Escape',
  metadata: null,
})) {
  test('Fixed saves no tutorial decision when replay changes live ' + field, async (t) => {
    const original = field === 'key' ? { ...restartControl, event: 'keydown', key: 'Enter' } : restartControl;
    const { root, close, calls } = standalone(t, 0, true, original);
    const changed = replacement === null ? null : { ...original, [field]: replacement };
    await assert.rejects(close('pass', changed), /tutorial controls/);
    assert.equal(calls.length, 1);
    assert.equal(existsSync(join(root, '.issues/tutorial-reviews')), false);
  });
}

test('Close supports #497 recordings without live metadata even when replay adds it', async (t) => {
  const { close } = standalone(t, 0, true);
  const result = await close('pass', restartControl);
  assert.deepEqual(result.walkthroughs, [{ ...tutorial(false, restartControl), command: restart }]);
});

test('Close recovers only the capture command from invalidated Work and reuses verified delivery evidence', async (t) => {
  const { root, close, ctx, calls, delivered } = standalone(t, 0, true, restartControl);
  const flow = structuredClone(ctx.flow);
  const first = await close();
  assert.deepEqual(first.tutorialRequirements, [{ id: ctx.issue.id, command: restart }]);
  assert.deepEqual(first.walkthroughs, [{ ...tutorial(false, restartControl), command: restart }]);
  const record = JSON.parse(readFileSync(first.deliveryRecord.path));
  assert.equal(record.workProof.tutorialRecovery.source.attemptId, 'original');
  assert.deepEqual(
    record.featureProof.current.checks.map((check) => check.command),
    [restart]
  );
  const [check] = record.featureProof.current.checks;
  assert.deepEqual(check.replay.candidate, delivered);
  assert.deepEqual(ctx.flow, flow);
  ctx.flow = JSON.parse(JSON.stringify(flow));
  const retry = await close();
  assert.deepEqual(retry.walkthroughs, first.walkthroughs);
  const saved = JSON.parse(readFileSync(retry.deliveryRecord.path));
  assert.deepEqual(saved.featureProof.current.checks[0].replay.record, check.replay.record);
  const pending = { ...ctx.issue, human_checks: [{ id: 'device', kind: 'evidence', status: 'pending' }] };
  assert.throws(() => recordClosingApproval({ root }, readQueue(root), pending, retry), /actual observation.*device/);
  writeFileSync(check.replay.files[0].path, 'altered');
  await assert.rejects(close(), /missing or altered Close tutorial/);

  assert.equal(calls.length, 1);
});

test('Close refuses missing, altered or ambiguous invalidated proof before starting replay', async (t) => {
  const { close, ctx, calls } = standalone(t, 0, true);
  const { attempts } = ctx.flow.blocks[0];
  const [attempt] = attempts;
  const { proof } = attempt.artifacts.files;
  attempts.push(structuredClone(attempt));
  await assert.rejects(close(), /ambiguous|multiple|conflict/i);
  attempts.pop();
  const original = JSON.parse(readFileSync(proof.path));
  async function reject(change, reason) {
    const body = structuredClone(original);
    change(body);
    writeFileSync(proof.path, JSON.stringify(body));
    proof.sha256 = digest(readFileSync(proof.path));
    await assert.rejects(close(), reason);
  }
  await reject((body) => (body.tree = 'b'.repeat(40)), /tree|candidate|revision/i);
  await reject((body) => (body.walkthroughs[0].issueId = 'another'), /subject|issue|owner/i);
  await reject((body) => body.walkthroughs.push({ ...tutorial(), command: other }), /ambiguous|multiple|conflict/i);
  await reject((body) => (body.focusedTests[0].exitCode = 1), /pass|fail/i);
  await reject(
    (body) => (body.walkthroughs[0].command = body.focusedTests[0].command = other),
    /unchanged|missing|inapplicable/i
  );
  const unsafe = ['node', '--test', 'scripts/../untrusted.check.mjs'];
  attempt.result.focusedTests = [unsafe];
  await reject(
    (body) => (body.walkthroughs[0].command = body.focusedTests[0].command = unsafe),
    /unsafe|eligible|allow|command|supported/i
  );
  writeFileSync(proof.path, 'tampered');
  await assert.rejects(close(), /proof|digest|restore/i);
  unlinkSync(proof.path);
  await assert.rejects(close(), /proof|missing|restore/i);
  assert.deepEqual(calls, []);
});

for (const mode of ['fail', 'no capture', 'wrong subject', 'malformed', 'changed', 'historical']) {
  test('Invalidated Work cannot supply a recording after replay with ' + mode, async (t) => {
    const { close, calls } = standalone(t, 0, true);
    await assert.rejects(close(mode), /failed|tutorial|capture|recording|subject/i);
    assert.equal(calls.length, 1);
  });
}

test('A different standalone delivery cannot substitute a tutorial exemption or switch subjects', async (t) => {
  const { root, close, ctx, calls, delivered } = standalone(t, 0, true);
  const id = '20261226T231826388-1111111111111111';
  ctx.issue.id = ctx.flow.issueId = id;
  const { head: commit, tree } = ctx.flow.merged;
  const key = digest(JSON.stringify([id, { commit, tree }, delivered, [id]]));
  mkdirSync(join(root, '.issues/tutorial-reviews'), { recursive: true });
  const path = 'tutorial-reviews/' + key + '.json';
  retain(root, path, { tutorialRequirements: [{ id, command: null, reason: 'No interaction' }] });
  await assert.rejects(close(), /conflicting tutorial decision/);
  retain(root, path, { tutorialRequirements: [{ id, command: other }] });
  await assert.rejects(close(), /conflicting tutorial decision/);
  assert.equal(calls.length, 0);
  retain(root, path, { tutorialRequirements: [{ id, command: restart }] });
  assert.deepEqual((await close()).tutorialRequirements, [{ id, command: restart }]);
  assert.equal(calls.length, 1);
});

test('Recovery rejects an unexpected candidate tree and checkout changes before the capture runs', async (t) => {
  const { ctx, close, calls } = standalone(t, 0, true);
  const { tree } = ctx.flow.merged;
  ctx.flow.merged.tree = 'b'.repeat(40);
  await assert.rejects(close(), /candidate tree/);
  ctx.flow.merged.tree = tree;
  await assert.rejects(close('wrong checkout'), /clean checkout/);
  await assert.rejects(close('dirty checkout'), /clean checkout/);
  assert.deepEqual(calls, []);
});

test('An existing pass without a capture needs a fresh recording but a failed check still blocks', async (t) => {
  const { root, ctx, close, calls, delivered } = standalone(t, 0, true);
  const { head: commit, tree } = ctx.flow.merged;
  const log = retain(root, 'earlier.log', 'previous output');
  const receipt = (exit) =>
    retain(root, 'merge.json', {
      candidate: { commit, tree },
      delivered,
      workProof: { attempts: [{ focusedTests: [restart] }] },
      focusedReplays: [{ candidate: delivered, command: restart, exit, log }],
    });
  ctx.flow.merged.deliveryReceipt = receipt(1);
  await assert.rejects(close(), /Delivered check failed/);
  assert.equal(calls.length, 0);
  ctx.flow.merged.deliveryReceipt = receipt(0);
  assert.deepEqual((await close()).walkthroughs, [{ ...tutorial(), command: restart }]);
  assert.equal(calls.length, 1);
});

test('Close never launches checks before separate approval and rejects a stale or reused token', async (t) => {
  const { review, calls, ctx } = standalone(t);
  const missing = async () => await review().catch((error) => error.missingChecks);
  const plan = await missing();
  assert.deepEqual(plan.commands, [restart]);
  assert.deepEqual(await missing(), plan);
  ctx.flow.revision = 'changed';
  await assert.rejects(review(plan.token), /expired/);
  const current = await missing();
  assert.deepEqual(calls, []);
  await assert.rejects(review(current.token, 'interrupted'), /interrupted/);
  await assert.rejects(review(current.token), /expired/);
  assert.equal(calls.length, 1);
});

function sharedReview(t) {
  const { root, ctx, delivered, review, calls } = standalone(t);
  const { issue, flow } = ctx;
  const { head: commit, tree } = flow.merged;
  const candidate = { commit, tree };
  const members = ['owner', issue.id];
  const shared = {
    members,
    leader: issue.id,
    selected: [{ issue: issue.id, candidate: { ...candidate, branch: flow.workspace.branch } }],
  };
  flow.merged.sharedDelivery = shared;
  const key = digest(JSON.stringify([shared, undefined, members, flow.target]));
  const peer = { issueId: issue.id, delivered, group: { key, members } };
  const owner = { ...peer, issueId: 'owner' };
  const attempt = flow.blocks[0].attempts[0];
  attempt.result.tree = 'b'.repeat(40);
  attempt.result.focusedTests = [other];
  attempt.result.tutorialRequirements = [{ id: issue.id, command: null, reason: 'Checks saved evidence.' }];
  attempt.artifacts = { files: { proof: retain(root, 'work.json', attempt.result) } };
  const receipt = retain(root, 'shared.json', { candidate, delivered, focusedReplays: [] });
  flow.merged.deliveryReceipt = receipt;
  function save(details, exit = 0) {
    const folder = mkdtempSync(join(root, '.issues', 'run-'));
    const path = join(folder, 'focused.log');
    writeFileSync(path, exit ? 'failed' : 'passed');
    const log = { path, issueId: details.issueId, sha256: digest(readFileSync(path)) };
    saveCloseReplay(root, receipt, details, { candidate: delivered, command: other, exit, log });
    return log;
  }
  const restore = (details) => recoveredCloseReplays(root, receipt, details, [{ command: other }]);
  return { root, peer, owner, save, restore, review, calls };
}

test('Close review recovers a shared pass after local log damage without launching checks', async (t) => {
  const { peer, owner, save, restore, review, calls } = sharedReview(t);
  const local = save(peer);
  const log = save(owner);
  assert.deepEqual(restore(peer)[0].log, local);
  writeFileSync(local.path, 'damaged');
  const artifact = await review();
  const record = JSON.parse(readFileSync(artifact.deliveryRecord.path));
  assert.deepEqual(record.featureProof.current.checks[0].replay.log, log);
  assert.deepEqual(calls, []);
});

test('Close review can recover shared proof after an unreadable local index', (t) => {
  const { root, peer, owner, save, restore } = sharedReview(t);
  save(peer, 1);
  const folder = join(root, '.issues/factory-ui/flow-evidence/close-replays');
  const [index] = readdirSync(folder);
  writeFileSync(join(folder, index), '{');
  const log = save(owner);
  assert.deepEqual(restore(peer)[0].log, log);
});

test('Close review preserves a verified local failure despite a shared pass', async (t) => {
  const { peer, owner, save, review, calls } = sharedReview(t);
  save(peer, 1);
  save(owner);
  await assert.rejects(review(), /Delivered check failed.*factory-header/);
  assert.deepEqual(calls, []);
});

test('Shared recovery rejects a different delivery, group, owner, environment or damaged owner log', (t) => {
  const { peer, owner, save, restore } = sharedReview(t);
  writeFileSync(save(peer).path, 'damaged');
  const log = save(owner);
  assert.deepEqual(restore(peer)[0].log, log);
  assert.deepEqual(restore({ ...peer, delivered: { ...peer.delivered, commit: 'moved' } }), []);
  assert.deepEqual(restore({ ...peer, group: { ...peer.group, key: 'different' } }), []);
  assert.deepEqual(restore({ ...peer, group: { ...peer.group, members: [peer.issueId] } }), []);
  const env = process.env;
  t.mock.property(process, 'env', { ...env, CI: env.CI === 'true' ? 'false' : 'true' });
  assert.deepEqual(restore(peer), []);
  t.mock.restoreAll();
  assert.deepEqual(restore(peer)[0].log, log);
  writeFileSync(log.path, 'changed');
  assert.deepEqual(restore(peer), []);
});
