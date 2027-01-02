import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  advanceBossRepair,
  authorizeBossRepairBase,
  authorizeBossRepairMerge,
} from './factory-ui/boss-repair-issue.mjs';
import { flowDeliveryProvider } from './factory-ui/flow-delivery.mjs';
import { mergeFlowPR } from './factory-ui/flow-merge.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { invalidateBlocks } from './factory-ui/flow-block-data.mjs';
import { BlockCatalog } from './factory-ui/block-catalog.mjs';
import { factoryRecoveryKind, factoryRestartRequest } from './factory-ui/flow-factory-blocker.mjs';
import { factoryGitFixture } from './git-fixture.mjs';

import { processBossRestarts } from './factory-ui/boss-restart.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { inspectReadiness } from './factory-ui/strategy-readiness.mjs';

const repository = 'fixture/factory';
const target = 'number_2';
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
function fixture(t, sourceKind = 'work', origin = {}) {
  const sourceIssue = {
    id: origin.issueId ?? 'original-issue',
    request_type: sourceKind === 'investigate' ? 'investigation' : 'bug',
  };
  const source = origin.attempt ?? sourceAttempt;
  const block = { id: origin.blockId ?? 'work', kind: sourceKind, attempts: [source] };
  const sourceFlow = { blocks: [block] };
  const request = factoryRestartRequest(sourceIssue, sourceFlow, block, source, 'fixture');
  const { root, git } = factoryGitFixture(t, 'boss-repair-');
  mkdirSync(join(root, '.issues'), { recursive: true });
  const settings = join(root, 'folder.md');
  writeFileSync(settings, readFileSync(settings, 'utf8').replace(/^branch:.*$/m, 'branch: ' + target));
  const connection = { provider: 'github', repository, remote: 'origin' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(connection));
  writeFileSync(join(root, '.issues/issue-delivery-config.json'), JSON.stringify({ ...connection, target: 'dev' }));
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
    [
      'operations/' + request.id,
      { value: { kind: factoryRecoveryKind, status: 'pending', input: request, runnerId: request.runnerId } },
    ],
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
      return { head: pr.head.sha, merge: { revision }, checks };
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
    git,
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

async function reviewFixture(t, origin) {
  const f = origin ? fixture(t, 'merge', origin) : fixture(t, 'investigate');
  const { controller, request, pr } = f;
  const { service } = controller;
  const records = await openFilesRecords({ id: 'coordination' }, { root: service.root, projectId: 'review' });
  const store = createCoordination(recordStore(records, null), { runnerId: request.runnerId });
  const record = await store.operation(request.id, factoryRecoveryKind, request);
  await f.advance();
  const { flow } = f.input();
  const issue = controller.selected(request.repairIssueId);
  const creation = await store.operation('create-' + issue.id, 'create', f.input());
  await store.updateOperation(creation, { status: 'confirmed' }, 'created');
  service.projectStores.coordination = store;
  controller.pendingBossRestarts = () => [request];
  controller.active.clear();
  flow.workspace = f.workspace;
  Object.assign(flow.destination, { pr: prNumber, url: prUrl });
  Object.assign(pr, { title: issue.title, state: 'open', mergeable: true, merged_at: null });
  attempt(flow, 'work', { head: f.head, focusedTests });
  attempt(flow, 'publish', { pr: prNumber, url: prUrl, title: issue.title, target, head: f.head });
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
  return { ...f, store, record, flow, merge, effects, poll, authorize, operations };
}

async function checkReadiness(f, approvedHead) {
  const { pr } = f;
  const head = pr.head.sha;
  const approved = Boolean(approvedHead);
  const check = { ...f.checks[0], __typename: 'CheckRun' };
  const live = {
    headRefOid: approvedHead ?? head,
    baseRefName: target,
    baseRefOid: 'base',
    mergeStateStatus: approved ? 'CLEAN' : 'BLOCKED',
    mergeable: 'MERGEABLE',
    reviewDecision: approved ? 'APPROVED' : 'REVIEW_REQUIRED',
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [check] } } } }] },
  };
  const provider = { ...f.provider, gh: async () => JSON.stringify([{ data: { repository: { pullRequest: live } } }]) };
  return inspectReadiness(provider, pr, branch, head, undefined, true);
}

async function retryMerge(f, approvedHead) {
  const { pr, merge, flow } = f;
  const head = pr.head.sha;
  const current = { id: 'merge-' + merge.attempts.length, status: 'running' };
  merge.attempts.push(current);
  try {
    await f.authorize();
    await checkReadiness(f, approvedHead);
  } catch (error) {
    if (!error.humanInput) {
      Object.assign(current, { status: 'blocked', summary: error.message });
      throw error;
    }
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
  const stores = f.controller.service.projectStores;
  stores.runnerId = 'unrelated';
  await assert.rejects(retryMerge(f, f.head), /owning runner/);
  stores.runnerId = f.request.runnerId;
  assert.equal((await f.poll()).status, 'pending');
  assert.deepEqual(f.effects, []);
  await f.poll();
  assert.equal(await retryMerge(f, f.head), 'merged');
  await assert.rejects(f.authorize(), /already merged/);
  await f.poll();
  await f.poll();
  assert.deepEqual(f.effects, ['merge', 'restart']);
  await assert.rejects(f.authorize(), /already merged/);
  assert.equal(f.started.filter(({ blockId }) => blockId === 'merge').length, 1);
});

async function strandedRun(t) {
  const f = await reviewFixture(t, {
    issueId: '20261231T040706113-a979824b7adf61b5',
    blockId: 'merge',
    attempt: { ...sourceAttempt, id: '68808ea9-5d0f-4164-ab39-00ca47db3bd0', endedAt: '2027-01-02T03:27:41.462Z' },
  });
  assert.equal(f.request.repairIssueId, '20270102T032741462-f537eadfdb07f0db');
  await f.store.updateOperation(
    f.record,
    {
      status: 'failed',
      error: 'This issue already has a Boss Run request.',
    },
    'failed'
  );
  for (let i = 0; i < 4; i++) {
    f.merge.attempts.push({
      id: 'denial-' + i,
      status: 'blocked',
      summary: 'The linked repair has no matching pending Boss recovery operation.',
    });
  }
  return f;
}

test('#758 Resume recovers the published repair after four denials and resumes #673 once', async (t) => {
  const f = await strandedRun(t);
  assert.equal(await retryMerge(f), 'waiting');
  assert.equal((await f.poll()).status, 'pending');
  assert.deepEqual(f.effects, []);
  assert.equal(await retryMerge(f, f.head), 'merged');
  await f.poll();
  f.operations.observeRestart = () => ({
    status: 'ready',
    readiness: { outcome: 'ready', observed: { revision: f.revision, pid: 2 } },
  });
  f.controller.resumeBossRestart = (request) => {
    assert.deepEqual(request, f.request);
    f.effects.push('resume');
    return { blockId: request.blockId };
  };
  assert.equal((await f.poll()).status, 'confirmed');
  await f.poll();
  assert.deepEqual(f.effects, ['merge', 'restart', 'resume']);
});

test('#758 Resume rejects changed publication evidence and cannot skip a failed Merge', async (t) => {
  const f = await strandedRun(t);
  const publication = f.flow.blocks.find((block) => block.kind === 'publish').attempts[0].result;
  publication.head = f.workspace.base;
  await assert.rejects(retryMerge(f, f.head), /matching pending Boss recovery/);
  publication.head = f.head;
  f.merge.attempts.unshift({ id: 'failed-check', status: 'blocked', summary: 'Required check failed.' });
  await assert.rejects(retryMerge(f, f.head), /matching pending Boss recovery/);
  assert.equal((await f.poll()).status, 'failed');
  assert.deepEqual(f.effects, []);
});

test('#758 duplicate Boss Run admission keeps recovery pending and preserves the existing ticket', async (t) => {
  const f = await reviewFixture(t);
  const queue = bossRunQueue(f.store);
  const issueId = f.request.repairIssueId;
  const existing = await queue.request({ issueId, kind: 'action', blockId: 'publish' });
  f.controller.start = () => queue.request({ issueId, kind: 'action', blockId: 'merge' });
  const saved = await f.poll();
  assert.equal(saved.status, 'pending', saved.error);
  assert.equal(await queue.has(existing), true);
  assert.deepEqual(f.effects, []);
});

async function strandedReview(t) {
  const f = await reviewFixture(t);
  assert.equal(await retryMerge(f), 'waiting');
  await f.store.updateOperation(
    f.record,
    {
      status: 'failed',
      error: 'Boss repair Merge was blocked. GitHub is waiting for a required review on this PR.',
    },
    'failed'
  );
  f.merge.attempts.push({
    id: 'rejected-retry',
    status: 'blocked',
    summary: 'The linked repair has no matching pending Boss recovery operation.',
  });
  return f;
}

test('Boss holds a conflicting locked PR until acceptance, fresh publication and required review', async (t) => {
  const f = await reviewFixture(t);
  const { controller, flow, request } = f;
  const issue = controller.selected(request.repairIssueId);
  const publish = flow.blocks.find((block) => block.kind === 'publish');
  flow.destination.branch = 'dev';
  publish.attempts.at(-1).result.target = 'dev';
  f.pr.base.ref = 'dev';
  assert.equal((await f.poll()).status, 'pending');
  await assert.rejects(f.authorize(), /protected GitHub destination.*changed/);
  const accept = (destination) => authorizeBossRepairBase(controller.service, { issue, flow }, destination);
  await assert.rejects(accept(flow.destination), /protected GitHub destination.*changed/);
  f.pr.base.ref = target;
  const corrected = { ...flow.destination, branch: target };
  await assert.rejects(accept({ ...corrected, pr: 999 }), /same published repair PR/);
  await accept(corrected);
  flow.destination = corrected;
  invalidateBlocks(flow, new Set([publish.id, f.merge.id]));
  assert.equal((await f.poll()).status, 'pending');
  await assert.rejects(f.authorize(), /Run Publish/);
  attempt(flow, 'publish', { pr: prNumber, url: prUrl, title: issue.title, target });
  assert.deepEqual(await f.advance(), { waitingReview: true });
  assert.equal(await retryMerge(f), 'waiting');
  assert.deepEqual(f.effects, []);
  assert.equal(await retryMerge(f, f.head), 'merged');
  assert.equal((await f.poll()).delivery.branch, target);
});

test('Accepting the corrected base can restore only a matching stranded repair review', async (t) => {
  const f = await strandedReview(t);
  const { controller, flow, request } = f;
  const issue = controller.selected(request.repairIssueId);
  const corrected = { ...flow.destination };
  flow.destination.branch = 'dev';
  flow.blocks.find((block) => block.kind === 'publish').attempts.at(-1).result.target = 'dev';
  await authorizeBossRepairBase(controller.service, { issue, flow }, corrected);
  assert.equal((await f.poll()).status, 'pending');
  assert.deepEqual(f.effects, []);
});

test('Continue recovers a stranded review once and still requires a fresh head and passing checks', async (t) => {
  const f = await strandedReview(t);
  assert.equal(await retryMerge(f), 'waiting');
  assert.equal((await f.poll()).status, 'pending');
  f.flow.destination.pr++;
  await assert.rejects(f.authorize(), /published repair PR/);
  f.flow.destination.pr = prNumber;
  assert.equal(await retryMerge(f), 'waiting');
  f.git('commit', '--allow-empty', '-qm', 'Refresh the repair head');
  f.pr.head.sha = f.git('rev-parse', 'HEAD');
  assert.notEqual(f.pr.head.sha, f.head);
  await assert.rejects(checkReadiness(f, f.head), /head or target changed/);
  assert.deepEqual(f.effects, []);
  assert.equal(await retryMerge(f), 'waiting');
  await f.poll();
  assert.equal(await retryMerge(f, f.pr.head.sha), 'merged');
  await f.poll();
  await f.poll();
  assert.deepEqual(f.effects, ['merge', 'restart']);
});

test('a stranded repair cannot move runners or supersede a later Investigate attempt', async (t) => {
  const f = await strandedReview(t);
  const { projectStores } = f.controller.service;
  projectStores.runnerId = 'another';
  await assert.rejects(retryMerge(f, f.head), /owning runner.*Retry.*original runner/i);
  projectStores.runnerId = f.request.runnerId;
  const source = f.controller.read(f.controller.selected(f.request.issueId));
  source.blocks[0].attempts.push({ ...sourceAttempt, id: 'later-investigation' });
  const issue = f.controller.selected(f.request.repairIssueId);
  await assert.rejects(
    authorizeBossRepairBase(f.controller.service, { issue, flow: f.flow }, f.flow.destination),
    /superseded/
  );
  await assert.rejects(retryMerge(f, f.head), /superseded.*current attempt/i);
  assert.equal((await f.poll()).status, 'failed');
  assert.deepEqual(f.effects, []);
});

test('a mismatched repair PR cannot reopen a failed recovery', async (t) => {
  const f = await strandedReview(t);
  f.flow.destination.pr++;
  await assert.rejects(retryMerge(f, f.head), /published repair PR|matching pending Boss recovery/);
  assert.equal((await f.poll()).status, 'failed');
  assert.deepEqual(f.effects, []);
});

test('a failed check after restoring a stranded review remains terminal', async (t) => {
  const f = await strandedReview(t);
  assert.equal(await retryMerge(f), 'waiting');
  await f.poll();
  f.checks[0].conclusion = 'FAILURE';
  await assert.rejects(retryMerge(f, f.head), /fail|pass/i);
  assert.equal((await f.poll()).status, 'failed');
  await assert.rejects(retryMerge(f, f.head), /matching pending Boss recovery/);
  assert.deepEqual(f.effects, []);
});

test('a PR waiting on review allows the next recovery to advance', async (t) => {
  const f = await reviewFixture(t);
  assert.equal(await retryMerge(f), 'waiting');
  const next = { ...f.request, id: 'zz-next', repairIssueId: 'next-repair' };
  await f.store.operation(next.id, factoryRecoveryKind, next);
  const visited = [];
  await processBossRestarts(f.store, f.controller, {
    ...f.operations,
    advanceRepair(request) {
      visited.push(request.id);
      if (request.id === f.request.id) return f.advance();
    },
  });
  assert.deepEqual(visited, [f.request.id, next.id]);
});

async function recordedMerge(t, f) {
  const { controller, flow, merge, workspace, provider } = f;
  const issue = controller.selected(flow.issueId);
  const service = { root: workspace.checkout, lifecycleRuns: {}, store: { runs: [], connected: new Set() } };
  const folder = join(service.root, '.issues', 'merge-evidence');
  const flows = createIssueFlows(service, {
    executor: {
      run: (ctx) => mergeFlowPR(service, ctx, workspace, folder, { provider }),
      close() {},
    },
  });
  t.after(() => flows.close());
  const current = { id: 'merge-test', status: 'running', details: [], executionConnection: 'fixture' };
  merge.attempts.push(current);
  const saved = await flows.store.save(flow, 0);
  await flows.executeBlock(
    issue,
    saved,
    merge,
    current.id,
    new AbortController(),
    { action: 'play' },
    { mergeWorkflow: { policy: 'automatic' } }
  );
  const record = flows.store
    .read(issue)
    .blocks.find((b) => b.kind === 'merge')
    .attempts.at(-1);
  assert.equal(record.status, 'blocked');
  assert.deepEqual(f.providerCalls, []);
  assert.equal(f.pr.merged_at, null);
  const evidence = record.evidence.map((file) => readFileSync(file.path, 'utf8'));
  assert.doesNotMatch(JSON.stringify([record, evidence]), /sensitiveFixture|ghp_|github_pat_/);
  t.diagnostic(record.summary);
  return record.summary;
}

for (const [setting, saved, observed, expected = saved] of [
  ['branch', target, null],
  ['branch', 'release/next', target],
  ['remote', 'upstream', 'origin'],
  ['repository', 'other/project', repository],
  ['branch', 'ghp_sensitiveFixture', target, '[redacted]'],
  ['remote', 'https://user:sensitiveFixture@github.com/example/project', 'origin', '[redacted]'],
  ['repository', 'example/github_pat_sensitiveFixture', repository, '[redacted]'],
]) {
  const condition = observed === null ? 'missing' : expected === saved ? 'changed' : 'redacted';
  test(`Merge records the blocked Boss repair ${setting} (${condition})`, async (t) => {
    const f = await reviewFixture(t);
    const { flow, workspace } = f;
    if (observed === null) {
      const path = join(workspace.checkout, 'folder.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace(/^branch:.*$/m, 'branch: null'));
    } else {
      const fields = { branch: flow.destination, remote: flow.target, repository: flow.bossRepair };
      fields[setting][setting] = saved;
    }
    const summary = await recordedMerge(t, f);
    assert.ok(summary.includes(observed === null ? 'configured branch is missing' : setting + ' differs'), summary);
    assert.ok(summary.includes('Expected (saved) ' + expected));
    assert.ok(summary.includes('observed (configured) ' + (observed ?? '(missing)')));
    await assert.rejects(f.authorize(), { message: summary });
  });
}

test('Merge hides credentials in the configured remote', async (t) => {
  const f = await reviewFixture(t);
  const remote = 'https://user:sensitiveFixture@github.com/example/project';
  writeFileSync(
    join(f.workspace.checkout, '.issues/git-settings.json'),
    JSON.stringify({ provider: 'github', repository, remote })
  );
  const summary = await recordedMerge(t, f);
  assert.match(summary, /remote differs.*Expected \(saved\) origin, observed \(configured\) \[redacted\]/);
  await assert.rejects(f.authorize(), { message: summary });
});

test('matching Boss repair destinations pass authorization and allow approved delivery', async (t) => {
  const f = await reviewFixture(t);
  const { controller, flow, merge, workspace, provider } = f;
  assert.equal(flowDeliveryProvider(controller.service, { flow, block: merge }, workspace, { provider }), provider);
  assert.equal(await f.authorize(), true);
  assert.equal(await retryMerge(f, f.head), 'merged');
  assert.deepEqual(f.effects, ['merge']);
});
