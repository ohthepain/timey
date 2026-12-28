import { manualFlowClosureArtifact } from './factory-ui/flow-executor.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareClosureProject } from './flow-browser-manual-close.mjs';
import { writeBrowserIssue } from './flow-browser-fixture.mjs';
import { flowChromeFixture } from './flow-chrome-fixture.mjs';
import { captureTutorial } from './capture-tutorial.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { createSourceCheckpoint } from './factory-ui/stores/source-checkpoints.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { decideIssueAndCleanup } from './factory-ui/http.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { readQueue } from './factory-ui/data.mjs';

const id = '20261218-flow-contribution';
const batch = { issue: '20261218-flow-batch', branch: 'boss/batch/example' };
const config = { provider: 'github', repository: 'test/fixture', remote: 'origin', target: 'number_2' };
const command = ['node', '--test', 'scripts/example.check.mjs'];

function retain(root, name, data) {
  const path = join(root, '.issues', name);
  writeFileSync(path, JSON.stringify(data));
  return { path, sha256: digest(readFileSync(path)) };
}

function github(root, pr, delivery) {
  const provider = new StrategyProvider(root, config);
  const check = {
    __typename: 'CheckRun',
    name: 'Verify',
    isRequired: true,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
  };
  const ancestry = { status: 'identical', behind_by: 0 };
  provider.inspect = async (number) => (number === 216 ? pr : delivery);
  provider.gh = async ([verb, path]) => {
    if (verb === 'pr') return JSON.stringify({ files: [{ path: 'example.txt' }] });
    if (path.includes('/compare/')) return JSON.stringify(ancestry);
    assert.equal(path, 'graphql');
    const pullRequest = {
      headRefOid: delivery.head.sha,
      baseRefName: config.target,
      baseRefOid: delivery.merge_commit_sha,
      baseRef: { target: { oid: delivery.merge_commit_sha } },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [check] } } } }] },
    };
    return JSON.stringify([{ data: { repository: { pullRequest } } }]);
  };
  return { provider, check };
}

async function setup(service) {
  const { root, flows } = service;
  writeFileSync(join(root, '.gitignore'), '/.issues/\n');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-qm', 'Ignore issue storage');
  prepareClosureProject(service, root, process.cwd());
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  await writeBrowserIssue(service, { id, title: 'Deliver a Boss contribution', body: 'Check the delivered change.' });
  await writeBrowserIssue(service, { id: batch.issue, title: 'Deliver the batch', body: 'Combine contributions.' });
  const stores = service.projectStores;
  const checkout = join(root, '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'worktree', 'add', '-b', branch, checkout, base);
  function commit(text) {
    writeFileSync(join(checkout, 'example.txt'), text);
    git(checkout, 'add', 'example.txt');
    git(checkout, 'commit', '-qm', text);
    return { commit: git(checkout, 'rev-parse', 'HEAD'), tree: git(checkout, 'rev-parse', 'HEAD^{tree}') };
  }
  commit('Work');
  const checkpoint = await createSourceCheckpoint({
    checkout,
    base,
    projectId: stores.projectId,
    artifacts: await stores.issueArtifacts(id),
  });
  const candidate = commit('Reviewed contribution');
  const revision = git(root, 'commit-tree', candidate.tree, '-p', candidate.commit, '-m', 'Integrate');
  git(checkout, 'switch', '--detach', revision);
  const tested = {
    ...commit('Combine contributions'),
    parents: [revision],
  };
  git(checkout, 'switch', branch);
  git(root, 'switch', '-c', 'number_2');
  git(root, 'merge', '--no-ff', '-qm', 'Deliver', tested.commit);
  const merge = { commit: git(root, 'rev-parse', 'HEAD'), tree: git(root, 'rev-parse', 'HEAD^{tree}') };
  const included = { pr: 216, head: candidate.commit, revision };
  const delivery = { pr: 220, revision: merge.commit, tested, merge: { ...merge, parents: [base, tested.commit] } };
  const boss = new BossDelivery(stores.coordination, config.repository, 'number_2');
  await boss.update((target) => {
    target.batches = [{ ...batch, issueReady: true, included: { [id]: included }, delivery }];
  });
  const receipt = retain(root, 'contribution.json', { candidate, checks: [{ name: 'Verify', conclusion: 'SUCCESS' }] });
  const log = retain(root, 'focused.log', 'Passed');
  const final = retain(root, 'batch.json', {
    candidate: { commit: tested.commit, tree: tested.tree },
    focusedReplays: [{ candidate: { head: tested.commit, tree: tested.tree }, command, exit: 0, log }],
  });
  const batchFlow = flows.read(flows.selected(batch.issue));
  batchFlow.blocks
    .find((b) => b.kind === 'merge')
    .attempts.push({
      id: 'final',
      status: 'completed',
      result: { pr: 220, head: tested.commit, revision: merge.commit, deliveryReceipt: final },
    });
  await flows.store.save(batchFlow, batchFlow.revision);
  const flow = flows.read(flows.selected(id));
  flow.target = { branch: 'number_2', remote: 'origin' };
  flow.resolvedBranch = 'number_2';
  flow.autoClose = false;
  flow.workspace = { checkout, branch, base, pr: 216 };
  flow.sourceCheckpoint = checkpoint;
  flow.workspaceRunnerId = stores.runnerId;
  flow.blocks.find((b) => b.kind === 'request').data.fields = { type: 'feature' };
  flow.blocks
    .find((b) => b.kind === 'work')
    .attempts.push({
      id: 'work',
      status: 'completed',
      result: { head: checkpoint.head, tree: checkpoint.tree, focusedTests: [command] },
    });
  flow.blocks
    .find((b) => b.kind === 'merge')
    .attempts.push({
      id: 'merge',
      status: 'completed',
      result: { ...included, tree: candidate.tree, batch, deliveryReceipt: receipt },
    });
  const pull = (number, ref, sha, target, revision) => ({
    number,
    html_url: 'https://github.com/test/fixture/pull/' + number,
    state: 'closed',
    merged_at: new Date().toISOString(),
    merge_commit_sha: revision,
    head: { ref, sha, repo: { full_name: config.repository } },
    base: { ref: target, repo: { full_name: config.repository } },
  });
  const pr = pull(216, branch, candidate.commit, batch.branch, revision);
  const last = pull(220, batch.branch, tested.commit, 'number_2', merge.commit);
  const { provider, check } = github(root, pr, last);
  flows.deliveryOptions = { provider, replayBossProof: false };
  return { flow, pr, last, check, receipt, final, candidate, merge, boss, log };
}

test('Boss Close reviews and accepts the same contribution after restoring earlier Work', async (t) => {
  const app = await flowChromeFixture(t);
  const { service } = app;
  const { flows, root } = service;
  const f = await setup(service);
  const { flow } = f;
  const first = await manualFlowClosureArtifact(service, flows.selected(id), flow, flows.deliveryOptions);
  assert.equal(first.checkout, flow.workspace.checkout);
  git(root, 'worktree', 'remove', first.checkout);
  const saved = await flows.store.save({ ...flow, workspaceRunnerId: 'other-runner' }, flow.revision);
  t.diagnostic(JSON.stringify({ checkpoint: flow.sourceCheckpoint.head, original: flow.workspace.branch }));
  const reviewWithWorkspace = (fields) =>
    manualFlowClosureArtifact(
      service,
      flows.selected(id),
      { ...saved, workspace: { ...saved.workspace, ...fields } },
      flows.deliveryOptions
    );
  await assert.rejects(reviewWithWorkspace({ pr: 217 }), /linked issue PR/);
  await assert.rejects(reviewWithWorkspace({ branch: null }), /recorded source branch/);
  const restored = await flows.manualClosureArtifact(id, saved.revision);
  assert.equal(git(restored.checkout, 'rev-parse', 'HEAD'), flow.sourceCheckpoint.head);
  t.diagnostic(git(restored.checkout, 'branch', '--show-current'));
  assert.notEqual(git(restored.checkout, 'branch', '--show-current'), flow.workspace.branch);
  for (const artifact of [first, restored]) verifyRecord(t, f, artifact.deliveryRecord);
  await mismatches(t, service, f, saved);

  await closeInBrowser(app, flows.selected(id), f.candidate);
  for (;;) {
    const task = flows.active.get(id)?.task ?? flows.closureTasks.get(id);
    if (!task) break;
    await task;
  }
  const closed = flows.selected(id);
  assert.equal(closed.closure.reason, 'fixed');
  assert.equal(closed.closure.source, 'manual');
  verifyRecord(
    t,
    f,
    closed.accepted_result.evidence.find((e) => e.source?.endsWith('merged-delivery.json'))
  );
});
function verifyRecord(t, f, file) {
  const record = JSON.parse(readFileSync(file.path));
  assert.equal(record.number, 216);
  assert.equal(record.mergeCommit, f.pr.merge_commit_sha);
  assert.equal(record.branch, f.flow.workspace.branch);
  assert.deepEqual(record.testedIssueCandidate, f.candidate);
  assert.deepEqual(record.delivered, f.merge);
  assert.equal(record.deliveryReceipt.sha256, f.receipt.sha256);
  assert.equal(record.batchReceipt.sha256, f.final.sha256);
  assert.equal(record.batchCI.checks[0].conclusion, 'SUCCESS');
  assert.equal(record.featureProof.current.checks[0].status, 'passed');
  t.diagnostic(
    JSON.stringify({
      branch: record.branch,
      candidate: record.testedIssueCandidate,
      delivered: record.delivered,
      receipt: record.deliveryReceipt.sha256,
      batch: record.batchReceipt.sha256,
    })
  );
}

async function mismatches(t, service, { pr, last, check, boss, log }, saved) {
  const { flows, root } = service;
  const issue = flows.selected(id);
  const input = {
    issueId: id,
    kind: 'close',
    state: issue.state,
    basis: decisionBasis(readQueue(root, { issueId: id }), issue),
    resolution: 'fixed',
    flowRevision: saved.revision,
  };
  await rejectReceipts(t, service, { boss, log }, saved, input);
  const before = await boss.batch(batch.issue);
  const source = /The linked PR source or repository changed. Reconcile the PR on GitHub./;
  for (const [name, obj, key, value, error] of [
    ['source', pr.head, 'ref', 'other', source],
    ['head repository', pr.head.repo, 'full_name', 'other/repo', source],
    ['base repository', pr.base.repo, 'full_name', 'other/repo', source],
    ['PR number', pr, 'number', 217, source],
    ['head', pr.head, 'sha', last.head.sha, /integrated PR/],
    ['merge', pr, 'merge_commit_sha', last.merge_commit_sha, /integrated PR/],
    ['origin', pr.base, 'ref', 'other', /integrated PR/],
    ['final merge', last, 'merge_commit_sha', pr.merge_commit_sha, /final Boss batch PR/],
    ['tested head', last.head, 'sha', pr.head.sha, /final Boss batch PR/],
    ['required check', check, 'conclusion', 'FAILURE', /Failed checks/],
  ]) {
    await t.test(name, async () => {
      const old = obj[key];
      obj[key] = value;
      try {
        await assert.rejects(decideIssueAndCleanup(service, input), error);
        assert.equal(flows.selected(id).closed, false);
        assert.deepEqual(flows.read(flows.selected(id)).blocks, saved.blocks);
        assert.deepEqual(await boss.batch(batch.issue), before);
      } finally {
        obj[key] = old;
      }
    });
  }
}

async function closeInBrowser({ browser, server, service }, issue, candidate) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/?issue=' + issue.id);
  const control = page.locator('[data-close-issue]');
  const screen = page.locator('body');
  const dialog = page.getByRole('dialog', { name: 'Close this issue' });
  const confirm = dialog.locator('#confirm-issue-closure');
  await control.scrollIntoViewIfNeeded();
  await captureTutorial('Factory', [
    {
      screen,
      control,
      instruction: 'Open Close on the delivered issue.',
      expected: 'Factory asks you to confirm the closure.',
      async act() {
        await control.click();
        await dialog.locator('#closure-reason').waitFor();
        assert.equal(await dialog.locator('#closure-reason').inputValue(), 'fixed');
        assert.equal(service.flows.selected(issue.id).closed, false);
      },
    },
    {
      screen,
      control: confirm,
      instruction: 'Confirm Fixed after reviewing the delivery.',
      expected: 'Factory closes the issue using the merged candidate.',
      async act() {
        const response = page.waitForResponse((r) => r.url().endsWith('/api/issue-decision'));
        await confirm.click();
        const result = await response;
        assert.equal(result.status(), 200, await result.text());
        await dialog.waitFor({ state: 'hidden' });
        const closed = service.flows.selected(issue.id);
        assert.equal(closed.closed, true);
        assert.equal(closed.accepted_result.revision, candidate.commit);
      },
    },
  ]);
}

async function rejectReceipts(t, service, { boss, log }, saved, input) {
  const stores = service.projectStores;
  const read = () => stores.coordination.get(boss.key);
  const { value } = await read();
  const save = async (target) => assert.ok(await boss.save((await read()).revision, target));
  const review = () => service.flows.manualClosureArtifact(id, saved.revision);
  for (const [name, edit, error] of [
    ['receipt head', (b) => (b.included[id].head = saved.sourceCheckpoint.head), /contribution does not match/],
    ['receipt revision', (b) => (b.included[id].revision = saved.sourceCheckpoint.head), /Resolved|Wait for the final/],
    ['final commit', (b) => (b.delivery.merge.commit = saved.sourceCheckpoint.head), /final Boss batch PR/],
    ['tested tree', (b) => (b.delivery.tested.tree = saved.sourceCheckpoint.tree), /final Boss batch PR/],
    [
      'final tree',
      (b) => (b.delivery.merge.tree = b.delivery.tested.tree = saved.sourceCheckpoint.tree),
      /final Boss batch PR/,
    ],
  ]) {
    await t.test(name, async () => {
      const changed = structuredClone(value);
      edit(changed.batches[0]);
      await save(changed);
      try {
        await assert.rejects(review, error);
      } finally {
        await save(value);
      }
    });
  }
  await t.test('changed retained proof', async () => {
    const original = readFileSync(log.path);
    writeFileSync(log.path, 'changed');
    try {
      const artifact = await review();
      assert.notEqual(artifact.bossFocusedProof.current.checks[0].status, 'passed');
      await assert.rejects(decideIssueAndCleanup(service, input), /retained passing focused proof/);
    } finally {
      writeFileSync(log.path, original);
    }
  });
}
