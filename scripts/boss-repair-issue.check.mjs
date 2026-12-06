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
