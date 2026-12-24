import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { advanceBossRepair, authorizeBossRepairMerge } from './factory-ui/boss-repair-issue.mjs';
import { BlockCatalog } from './factory-ui/block-catalog.mjs';
import { factoryRecoveryKind, factoryRestartRequest } from './factory-ui/flow-factory-blocker.mjs';
import { factoryGitFixture } from './git-fixture.mjs';

const repository = 'fixture/factory';
const target = 'protected';
const branch = 'codex/issue-199';
const prNumber = 42;
const prUrl = 'https://github.com/' + repository + '/pull/42';
const focusedTests = [['node', '--test', 'scripts/factory-guard.check.mjs']];
const proof = { path: '/saved/focused-checks.log', sha256: 'b'.repeat(64) };
const sourceAttempt = {
  id: 'original-attempt',
  status: 'blocked',
  factoryBlocker: { reason: 'The Factory worktree guard rejects a valid managed checkout.', runnerId: 'fixture' },
  endedAt: '2026-12-01T17:47:55.735Z',
};
function fixture(t, sourceKind = 'work') {
  const sourceIssue = { id: 'original-issue', request_type: sourceKind === 'investigate' ? 'investigation' : 'bug' };
  const block = { id: 'work', kind: sourceKind, attempts: [sourceAttempt] };
  const sourceFlow = { blocks: [block] };
  const request = factoryRestartRequest(sourceIssue, sourceFlow, block, sourceAttempt, 'fixture');
  const { root, git } = factoryGitFixture(t, 'boss-repair-');
  mkdirSync(join(root, '.issues'), { recursive: true });
  writeFileSync(
    join(root, '.issues/issue-delivery-config.json'),
    JSON.stringify({ provider: 'github', repository, target, remote: 'origin' })
  );
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'scripts/factory-ui.mjs'), 'export const fixture = true;\n');
  git('add', 'scripts/factory-ui.mjs');
  git('commit', '-qm', 'Fixture policy');
  git('remote', 'add', 'origin', 'https://github.com/' + repository);
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', branch);
  writeFileSync(join(root, 'factory-guard.mjs'), 'export const acceptsManagedCheckouts = true;\n');
  git('add', 'factory-guard.mjs');
  git('commit', '-qm', 'Repair Factory guard');
  const head = git('rev-parse', 'HEAD');
  const revision = 'a'.repeat(40);
  const repo = { full_name: repository };
  const checks = [{ name: 'Factory checks', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS' }];
  const pr = {
    number: prNumber,
    html_url: prUrl,
    head: { ref: branch, sha: head, repo },
    base: { ref: target, repo },
    merged_at: request.createdAt,
    merge_commit_sha: revision,
  };
  const started = [];
  const milestones = [];
  const operations = new Map([
    ['operations/' + request.id, { value: { kind: factoryRecoveryKind, status: 'pending', input: request } }],
  ]);
  const providerCalls = [];
  const projectStores = {
    runnerId: request.runnerId,
    coordination: { get: (key) => operations.get(key) },
    async createIssue(input) {
      assert.equal(operations.has('operations/' + input.operationId), false);
      operations.set('operations/' + input.operationId, { value: { status: 'confirmed', input } });
    },
    async refresh() {},
  };
  const provider = {
    config: { repository, target },
    inspect(number) {
      assert.equal(number, prNumber);
      providerCalls.push('inspect');
      return pr;
    },
    targetFreshnessProtection() {
      providerCalls.push('protection');
    },
    ready() {
      providerCalls.push('checks');
      return { head, merge: { revision }, checks };
    },
  };
  const input = () => operations.get('operations/create-' + request.repairIssueId)?.value.input;
  const controller = {
    active: new Set(),
    service: {
      root,
      projectStores,
      runtimeIdentity: { revision: base },
      serverControl: { allow() {} },
      ownServer() {},
    },
    catalog: new BlockCatalog(root),
    selected(id) {
      if (id === sourceIssue.id) return sourceIssue;
      assert.equal(id, request.repairIssueId);
      return parse(input().report.split('---')[1]);
    },
    read: (issue) => (issue.id === sourceIssue.id ? sourceFlow : input().flow),
    async checkDefinition() {},
    async start(issue, flow, action, _catalog, publication) {
      started.push({ ...action, publication });
      controller.active.add(issue.id);
    },
    deliveryProvider: () => provider,
  };
  controller.service.flows = controller;
  return {
    input,
    request,
    controller,
    operations,
    started,
    pr,
    provider,
    providerCalls,
    head,
    revision,
    checks,
    workspace: { checkout: root, branch, base },
    advance: () => advanceBossRepair(controller, request, (stage) => milestones.push(stage)),
    milestones,
  };
}

function attempt(flow, id, result, status = 'completed') {
  const artifacts = { files: id === 'work' ? { proof } : {} };
  flow.blocks.find((block) => block.id === id).attempts.push({ id: id + '-attempt', status, result, artifacts });
}

test('Boss carries one Investigate repair through focused Work, one PR and protected merge confirmation', async (t) => {
  const f = fixture(t, 'investigate');
  const { request } = f;
  await f.advance();
  await f.advance();
  const { flow } = f.input();
  const issue = f.controller.selected(request.repairIssueId);
  assert.equal(issue.source_issue, request.issueId);
  assert.equal(issue.source_attempt, request.attemptId);
  assert.match(issue.title, /^Boss fix Factory Investigate failure/);
  assert.match(flow.blocks[0].data.fields.goal, /blocked Investigate/);
  assert.match(flow.blocks[0].data.fields.knownFacts, /rejects a valid managed checkout/);
  assert.equal(flow.destination.branch, target);
  assert.equal(f.operations.size, 2);
  assert.deepEqual(
    f.started.map(({ blockId }) => blockId),
    ['work']
  );

  f.controller.active.clear();
  flow.workspace = f.workspace;
  attempt(flow, 'work', { head: f.head, focusedTests });
  await f.advance();
  assert.equal(f.started.at(-1).publication, 'play');
  assert.equal(f.started.at(-1).blockId, 'publish');

  f.controller.active.clear();
  f.pr.title = issue.title;
  attempt(flow, 'publish', { pr: prNumber, url: prUrl, title: issue.title, target });
  await f.advance();
  assert.equal(f.started.at(-1).blockId, 'merge');
  assert.equal(f.started.at(-1).confirmed, true);

  f.controller.active.clear();
  attempt(flow, 'merge', { pr: prNumber, revision: f.revision, url: prUrl });
  const delivery = await f.advance();
  assert.equal(delivery.revision, f.revision);
  assert.equal(delivery.pr, prNumber);
  assert.equal(delivery.branch, target);
  assert.deepEqual(delivery.work.focusedTests, focusedTests);
  assert.deepEqual(delivery.work.proof, proof);
  assert.deepEqual(delivery.checks, f.checks);
  assert.deepEqual(f.providerCalls, ['inspect', 'protection', 'checks']);
  assert.deepEqual(await f.advance(), delivery);
  assert.deepEqual(
    f.started.map(({ blockId }) => blockId),
    ['work', 'publish', 'merge']
  );
  assert.deepEqual([...new Set(f.milestones)], ['repair', 'work', 'publish']);
});

test('only the exact live recovery operation grants repair Merge policy', async (t) => {
  const f = fixture(t);
  const { request } = f;
  await f.advance();
  const { flow } = f.input();
  const issue = f.controller.selected(request.repairIssueId);
  const authorize = (ctx) => authorizeBossRepairMerge(f.controller.service, ctx, f.provider);
  assert.equal(await authorize({ issue, flow }), true);
  await assert.rejects(authorize({ issue: { ...issue, id: 'other-issue' }, flow }), /matching pending Boss recovery/);
  await assert.rejects(
    authorize({ issue, flow: { ...flow, destination: { branch: 'other-target' } } }),
    /protected GitHub destination.*changed/
  );
  f.operations.get('operations/' + request.id).value.status = 'failed';
  await assert.rejects(authorize({ issue, flow }), /matching pending Boss recovery/);
});

test('Boss stops before Publish without passing focused Work evidence', async (t) => {
  const f = fixture(t);
  await f.advance();
  f.controller.active.clear();
  const { flow } = f.input();
  flow.workspace = f.workspace;
  attempt(flow, 'work', { head: f.head, focusedTests: [] });
  await assert.rejects(f.advance(), /passing focused checks/);
  assert.deepEqual(
    f.started.map(({ blockId }) => blockId),
    ['work']
  );
  assert.deepEqual(f.providerCalls, []);
});

import { processBossRestarts } from './factory-ui/boss-restart.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { inspectReadiness } from './factory-ui/strategy-readiness.mjs';

async function reviewFixture(t) {
  const f = fixture(t, 'investigate');
  const { controller, request, pr } = f;
  const { service } = controller;
  const records = await openFilesRecords({ id: 'coordination' }, { root: service.root, projectId: 'review' });
  const store = createCoordination(recordStore(records, null), { runnerId: request.runnerId });
  const record = await store.operation(request.id, factoryRecoveryKind, request);
  await f.advance();
  const { flow } = f.input();
  const issue = controller.selected(request.repairIssueId);
  await store
    .operation('create-' + issue.id, 'create', f.input())
    .then((saved) => store.updateOperation(saved, { status: 'confirmed' }, 'created'));
  service.projectStores.coordination = store;
  controller.pendingBossRestarts = () => [request];
  controller.active.clear();
  flow.workspace = f.workspace;
  Object.assign(flow.destination, { pr: prNumber, url: prUrl });
  Object.assign(pr, { title: issue.title, state: 'open', mergeable: true, merged_at: null });
  attempt(flow, 'work', { head: f.head, focusedTests });
  attempt(flow, 'publish', { pr: prNumber, url: prUrl, title: issue.title, target });
  await f.advance();
  controller.active.clear();
  const merge = flow.blocks.find((b) => b.kind === 'merge');
  const effects = [];
  const operations = {
    runnerId: request.runnerId,
    canAdvance: () => true,
    advanceRepair: f.advance,
    prepareRestart: () => ({ revision: f.revision, previousPid: 1 }),
    scheduleRestart: () => effects.push('restart'),
    observeRestart: () => (effects.includes('restart') ? { status: 'draining' } : undefined),
  };
  async function poll() {
    for (let i = 0; i < 5; i++) await processBossRestarts(store, controller, operations);
    return (await store.get(record.key)).value;
  }
  const authorize = () =>
    authorizeBossRepairMerge(service, { issue, flow, block: merge, attempt: merge.attempts.at(-1) }, f.provider);
  return { ...f, store, flow, merge, effects, poll, authorize };
}

async function retryMerge(f, approvedHead) {
  const { pr, merge, flow } = f;
  const head = pr.head.sha;
  const approved = approvedHead === head;
  const check = { ...f.checks[0], __typename: 'CheckRun' };
  const live = {
    headRefOid: head,
    baseRefName: target,
    baseRefOid: 'base',
    mergeStateStatus: approved ? 'CLEAN' : 'BLOCKED',
    mergeable: 'MERGEABLE',
    reviewDecision: approved ? 'APPROVED' : 'REVIEW_REQUIRED',
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [check] } } } }] },
  };
  const provider = { ...f.provider, gh: async () => JSON.stringify([{ data: { repository: { pullRequest: live } } }]) };
  const current = { id: 'merge-' + merge.attempts.length, status: 'running' };
  merge.attempts.push(current);
  await f.authorize();
  try {
    await inspectReadiness(provider, pr, branch, head, undefined, true);
  } catch (error) {
    if (!error.humanInput) throw error;
    Object.assign(current, {
      status: 'blocked',
      summary: error.message,
      result: { humanInput: { ...error.humanInput, repository, pr: pr.number, url: pr.html_url, head } },
    });
    return 'waiting';
  }
  await f.authorize();
  f.effects.push('merge');
  pr.merged_at = f.request.createdAt;
  Object.assign(current, {
    status: 'completed',
    result: { pr: flow.destination.pr, revision: f.revision, url: prUrl },
  });
  return 'merged';
}

test('Boss preserves review waits and schedules one restart after approval on the same PR', async (t) => {
  const f = await reviewFixture(t);
  assert.equal(await retryMerge(f), 'waiting');
  const saved = await f.poll();
  t.diagnostic(JSON.stringify({ status: saved.status, error: saved.error }));
  assert.equal(await retryMerge(f), 'waiting');
  assert.equal(saved.status, 'pending');
  assert.deepEqual(f.effects, []);
  await f.poll();
  assert.equal(await retryMerge(f, f.head), 'merged');
  await f.poll();
  await f.poll();
  assert.deepEqual(f.effects, ['merge', 'restart']);
});
