import { ensureProjectStores, closeProjectStores } from './factory-ui/stores/runtime.mjs';
import { mergedDelivery } from './factory-ui/merged-issue.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryFixture } from './factory-workflow-fixture.mjs';
import { FactoryUI } from './factory-ui/service.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { git, writeJson } from './factory-ui/common.mjs';
import {
  mergeIssueStrategyPR,
  strategyView,
  startIssueStrategy,
  verifyExternalIssueDelivery,
  verifyIssueStrategyAgain,
  stopIssueStrategy,
} from './factory-ui/issue-strategy.mjs';
import { GitHubAppCredentials, githubAppCredentials } from './factory-ui/github-app.mjs';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { strategyPrompt } from './factory-ui/strategy-prompt.mjs';
import { runSolLoop } from './factory-ui/strategy-review.mjs';
import { saveConversationState } from './factory-ui/conversation-store.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { infrastructureFailure, repairableBlocker, retryInfrastructure } from './factory-ui/strategy-repair.mjs';
import { synchronizeStrategyTarget } from './factory-ui/strategy-target.mjs';
import { gitFixture } from './git-fixture.mjs';
import { validateSummary } from './factory-ui/checks.mjs';
import { publishStrategyPR } from './factory-ui/strategy-publication.mjs';
import { humanGuard } from './factory-ui/guard.mjs';
import { decideIssueAndCleanup } from './factory-ui/http.mjs';
import { DeliveryStore } from './issue-delivery-store.mjs';
import { recoverCancelledStrategyDelivery } from './factory-ui/strategy-delivery-recovery.mjs';
import { inspectPriorIssueInclusion } from './factory-ui/strategy-inclusion.mjs';
import { liveSavedRun } from './factory-saved-run-fixtures.mjs';

test('inclusion evidence reports PR changes separately from target updates and repairs', (t) => {
  const repo = gitFixture(t, 'timey-inclusion-');
  writeFileSync(join(repo.root, 'base.txt'), 'base\n');
  repo.git('add', 'base.txt');
  repo.git('commit', '-qm', 'base');
  const base = repo.git('rev-parse', 'HEAD');
  repo.git('branch', 'issue');

  writeFileSync(join(repo.root, 'target.txt'), 'target update\n');
  repo.git('add', 'target.txt');
  repo.git('commit', '-qm', 'target update');
  const target = repo.git('rev-parse', 'HEAD');
  repo.git('checkout', '-q', 'issue');
  repo.git('merge', '--no-edit', target);

  writeFileSync(join(repo.root, 'feature.txt'), 'issue feature\n');
  repo.git('add', 'feature.txt');
  repo.git('commit', '-qm', 'issue feature');
  const feature = repo.git('rev-parse', 'HEAD');
  writeFileSync(join(repo.root, 'repair.txt'), 'necessary repair\n');
  repo.git('add', 'repair.txt');
  repo.git('commit', '-qm', 'necessary repair');
  const repair = repo.git('rev-parse', 'HEAD');

  const report = inspectPriorIssueInclusion(
    {
      checkout: repo.root,
      base,
      repairs: [{ attempts: [{ before: feature, after: repair }] }],
    },
    target
  );

  assert.equal(report.base, base);
  assert.equal(report.head, repair);
  assert.equal(report.pullRequest.base, target);
  assert.equal(report.pullRequest.head, repair);
  assert.deepEqual(report.pullRequest.files, ['A\tfeature.txt', 'A\trepair.txt']);
  assert.deepEqual(report.targetUpdates.files, ['A\ttarget.txt']);
  assert.deepEqual(
    report.issueWork.commits.map((commit) => commit.revision),
    [feature]
  );
  assert.deepEqual(
    report.repairs.commits.map((commit) => commit.revision),
    [repair]
  );
});

function fixture(t) {
  const { queue, source } = deliveryFixture(t);
  queue.git('branch', '-M', 'main');
  writeJson(join(queue.root, '.issues/git-settings.json'), {
    provider: 'github',
    repository: 'fixture/timey',
    remote: 'origin',
    target: 'main',
  });
  const remote = join(queue.root, '.issues/target.git');
  queue.git('init', '--bare', '-q', remote);
  queue.git('remote', 'add', 'origin', remote);
  queue.git('push', 'origin', `${queue.git('rev-parse', 'HEAD')}:refs/heads/main`);
  const service = new FactoryUI(queue.root);
  t.after(() => service.close());
  service.ownServer = () => {};
  service.guard = () => [];
  service.strategySyncTarget = async (work) => {
    work.targetRevision = work.base;
    return false;
  };
  service.strategyDelay = async () => {};
  let calls = 0,
    merges = 0,
    checks = 0;
  service.issueTitleUpdates = [];
  service.codex.start = async (_cwd, _sandbox, retain) => {
    retain?.({ status: 'ready', threadId: 'owning-chat' });
    return 'owning-chat';
  };
  service.codex.resume = async () => {};
  service.codex.ready = async () => {};
  service.codex.call = async (method) => (method === 'thread/read' ? { thread: { status: { type: 'idle' } } } : {});
  const codexCall = service.codex.call;
  service.codex.call = async (method, params) => {
    if (method === 'thread/name/set') service.issueTitleUpdates.push(params.name);
    return codexCall(method, params);
  };
  service.codex.turn = async (_thread, cwd, prompt) => {
    calls++;
    assert.match(prompt, /No lifecycle roles or stage transitions/);
    assert.match(prompt, /Never push the target branch/);
    assert.equal(cwd, service.lifecycleRuns['20261025-one'].work.checkout);
    const repairing = prompt.includes('Required repair attempt:');
    if (repairing) {
      writeFileSync(join(cwd, 'repair.js'), `export const attempt = ${calls};\n`);
      git(cwd, 'add', 'repair.js');
      git(cwd, 'commit', '-qm', 'repair blocker');
    } else if (!existsSync(join(cwd, 'change.js'))) {
      writeFileSync(join(cwd, 'change.js'), 'export const changed = true;\n');
      git(cwd, 'add', 'change.js');
      git(cwd, 'commit', '-qm', 'issue implementation');
    }
    return JSON.stringify({
      outcome: 'completed',
      summary: 'Ready for handoff',
      pr: service.lifecycleRuns['20261025-one'].work.pr || null,
      publication: { title: 'Issue fix', body: 'Implemented and checked the issue.' },
      remaining: [],
      repair: repairing ? { approach: `Repair approach ${calls}`, evidence: [] } : null,
      blocker: null,
    });
  };
  service.check = async (cwd) => {
    checks++;
    return {
      head: git(cwd, 'rev-parse', 'HEAD'),
      tree: git(cwd, 'rev-parse', 'HEAD^{tree}'),
      summaries: [],
      passed: true,
    };
  };
  service.strategyProvider = () => ({
    publish: async () => ({ number: 12 }),
    inspect: () => ({}),
    findByBranch: async () => {
      const work = service.lifecycleRuns['20261025-one']?.work;
      if (!work?.pr || !work.prHead) return null;
      return {
        number: work.pr,
        state: work.merge ? 'closed' : 'open',
        merged_at: work.merge ? '2026-11-04T17:00:00Z' : null,
        merge_commit_sha: work.merge?.revision,
        head: { ref: work.branch, sha: work.prHead, repo: { full_name: 'fixture/timey' } },
        base: { ref: 'main', repo: { full_name: 'fixture/timey' } },
        html_url: 'https://github.com/fixture/timey/pull/' + work.pr,
      };
    },
    ready: (_pr, _branch, head) => ({
      head,
      number: 12,
      url: 'https://github.com/fixture/timey/pull/12',
      target: queue.git('rev-parse', 'HEAD'),
    }),
    merge: () => {
      merges++;
      return { url: 'https://github.com/fixture/timey/pull/12', revision: 'merge' };
    },
  });
  const issue = readQueue(queue.root).issues[0];
  const input = (strategy = 'full-stop') => ({
    issueId: issue.id,
    basis: strategyView(service, issue).basis,
    strategy,
    solRounds: 0,
    approved: true,
  });
  return { queue, source, service, issue, input, counts: () => ({ calls, merges, checks }) };
}

async function mergeReadyIssue(f) {
  const work = f.service.lifecycleRuns[f.issue.id].work;
  return mergeIssueStrategyPR(f.service, {
    issueId: f.issue.id,
    runId: work.runId,
    pr: work.pr,
    head: work.prHead,
  });
}

test('Full Stop uses one chat/branch, checks once and hands off without merge or stage transitions', async (t) => {
  const f = fixture(t);
  const olderBranch = 'codex/issue-' + f.issue.issueNumber;
  const olderHead = f.queue.git('rev-parse', 'HEAD');
  f.queue.git('branch', olderBranch, olderHead);
  const state = f.issue.state;
  const started = startIssueStrategy(f.service, f.input());
  assert.equal(started.accepted, true);
  assert.throws(() => startIssueStrategy(f.service, f.input()), /already working/);
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'handed-off', record.summary);
  assert.equal(record.workThreadId, 'owning-chat');
  assert.equal(record.work.branch, 'codex/1-work');
  assert.equal(f.queue.git('rev-parse', olderBranch), olderHead);
  assert.equal(readQueue(f.queue.root).issues[0].state, state);
  assert.deepEqual(f.counts(), { calls: 1, merges: 0, checks: 1 });
  assert.equal(readQueue(f.queue.root).actions.length, 0);
  const receipt = JSON.parse(readFileSync(record.work.receipt));
  assert.equal(receipt.actor, 'human');
  assert.equal(receipt.strategy, 'full-stop');
  const checkout = record.work.checkout;
  assert.throws(() => startIssueStrategy(f.service, f.input('full-send')), /saved issue strategy/);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].work.checkout, checkout);
  assert.equal(f.service.lifecycleRuns[f.issue.id].workThreadId, 'owning-chat');
  assert.deepEqual(f.counts(), { calls: 1, merges: 0, checks: 1 }, 'Continue reuses the unchanged checked PR');
});

test('Continue preserves the legacy issue worktree and open PR without republishing', async (t) => {
  const f = fixture(t);
  const { id } = f.issue;
  const branch = 'codex/issue-' + id;
  const checkout = join(f.queue.root, '.issues/issue-work', id);
  const base = f.queue.git('rev-parse', 'HEAD');
  f.queue.git('worktree', 'add', '-b', branch, checkout, base);
  f.service.lifecycleRuns[id] = {
    id: 'legacy',
    issueId: id,
    events: [],
    attempts: [],
    retriedRuns: [],
    chatCheckout: {
      checkout,
      branch,
      base,
      config: { provider: 'github', repository: 'fixture/timey', remote: 'origin', target: 'main' },
    },
  };
  const provider = f.service.strategyProvider();
  let publications = 0;
  f.service.strategyProvider = () => ({ ...provider, publish: async () => ({ number: 12 + publications++ }) });
  const run = async () => {
    startIssueStrategy(f.service, f.input());
    await f.service.lifecycleTasks.get(id);
    const { work, status, summary } = f.service.lifecycleRuns[id];
    assert.equal(status, 'handed-off', summary);
    assert.equal(work.pr, 12);
    assert.equal(work.branch, branch);
    assert.equal(work.checkout, checkout);
    assert.equal((await provider.findByBranch()).state, 'open');
    return f.queue.git('worktree', 'list', '--porcelain');
  };
  const before = await run();
  assert.equal(await run(), before);
  assert.equal(f.queue.git('branch', '--format=%(refname:short)', '--list', 'codex/*'), branch);
  assert.equal(publications, 1);
  t.diagnostic(JSON.stringify({ id, branch, checkout, openPR: 12, publications }));
});

test('Continue recognizes a manually merged, unchanged checked PR after pending checks without replaying work', async (t) => {
  const f = fixture(t);
  f.service.strategyReadinessTimeout = -1;
  const checkCandidate = f.service.check;
  f.service.check = async (cwd, base, folder) => {
    const checked = await checkCandidate(cwd, base, folder);
    const summaries = ['verification', 'step'].map((checkpoint) => {
      const summary = JSON.parse(readFileSync(join(f.source.root, '.issues', checkpoint + '.json')));
      summary.base = base;
      summary.snapshot_tree = checked.tree;
      const path = join(folder, 'fixture-' + checkpoint + '.json');
      writeJson(path, summary);
      return path;
    });
    return { ...checked, summaries };
  };
  const provider = f.service.strategyProvider();
  provider.ready = async () => {
    throw Object.assign(Error('PR checks are pending.'), { code: 'STRATEGY_PENDING' });
  };
  f.service.strategyProvider = () => provider;
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  const checkout = record.work.checkout;
  const prHead = record.work.verification.head;
  const checked = record.work.verification.checked;
  record.work.pr = null;
  assert.equal(record.status, 'blocked');
  assert.equal(record.work.prHead, prHead);
  assert.equal(f.service.store.runs.at(-1).result.checked.head, prHead);

  git(checkout, 'commit', '--allow-empty', '-qm', 'manual merge with matching tree');
  const mergeRevision = git(checkout, 'rev-parse', 'HEAD');
  provider.inspect = () => ({
    number: 12,
    state: 'closed',
    merged_at: '2026-11-04T17:00:00Z',
    merge_commit_sha: mergeRevision,
    html_url: 'https://github.com/fixture/timey/pull/12',
  });
  provider.findByBranch = async (branch) => ({
    number: 12,
    state: 'closed',
    merged_at: '2026-11-04T17:00:00Z',
    merge_commit_sha: mergeRevision,
    head: { ref: branch, sha: prHead, repo: { full_name: 'fixture/timey' } },
    base: { ref: 'main', repo: { full_name: 'fixture/timey' } },
    html_url: 'https://github.com/fixture/timey/pull/12',
  });
  const readinessHeads = [];
  provider.ready = async (_pr, branch, head) => {
    assert.equal(branch, record.work.branch);
    readinessHeads.push(head);
    return {
      number: 12,
      url: 'https://github.com/fixture/timey/pull/12',
      head,
      target: 'target-after-merge',
      checks: [{ name: 'verify', status: 'success' }],
      merged: true,
      merge: { url: 'https://github.com/fixture/timey/pull/12', revision: mergeRevision },
    };
  };
  f.service.strategyProvider = () => provider;

  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);

  assert.equal(record.status, 'merged', record.summary);
  assert.match(f.service.issueTitleUpdates.at(-1), / · waiting$/);
  assert.doesNotMatch(f.service.issueTitleUpdates.at(-1), / · archiveable$/);
  assert.equal(readQueue(f.queue.root).issues[0].accepted_result, undefined, 'merge does not accept the issue');
  assert.equal(record.work.pr, 12, 'the matching PR is recovered from the issue branch');
  assert.equal(record.work.prHead, prHead);
  assert.equal(record.work.verification.head, prHead);
  assert.equal(record.work.verification.checked, checked);
  assert.deepEqual(f.counts(), { calls: 1, merges: 0, checks: 1 });
  assert.equal(record.work.merge.revision, mergeRevision);
  assert.deepEqual(readinessHeads, [prHead], 'readiness stays bound to the verified PR head');
  assert.equal(f.service.store.runs.at(-1).result.checked, checked);
  const queue = readQueue(f.queue.root);
  const closed = f.service.decideIssue(f.issue.id, f.issue.state, 'close', decisionBasis(queue, queue.issues[0]));
  assert.equal(closed.state, 'closed');
  assert.equal(
    readQueue(f.queue.root, { location: 'closed', issueId: f.issue.id }).issues[0].accepted_result.revision,
    prHead
  );
  assert.deepEqual(
    f.counts(),
    { calls: 1, merges: 0, checks: 1 },
    'Fixed closure uses the retained result without work'
  );
});

test('Continue does not accept a manual merge that changed the checked candidate tree', async (t) => {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  const prHead = record.work.verification.head;
  const checkout = record.work.checkout;
  record.work.pr = 99;

  writeFileSync(join(checkout, 'change.js'), 'export const changed = false;\n');
  git(checkout, 'add', 'change.js');
  git(checkout, 'commit', '-qm', 'manual merge resolution changed verified content');
  const mergeRevision = git(checkout, 'rev-parse', 'HEAD');
  const provider = f.service.strategyProvider();
  provider.inspect = () => ({
    number: 12,
    state: 'closed',
    merged_at: '2026-11-04T17:00:00Z',
    merge_commit_sha: mergeRevision,
    html_url: 'https://github.com/fixture/timey/pull/12',
  });
  provider.findByBranch = async (branch) => ({
    number: 12,
    state: 'closed',
    merged_at: '2026-11-04T17:00:00Z',
    merge_commit_sha: mergeRevision,
    head: { ref: branch, sha: prHead, repo: { full_name: 'fixture/timey' } },
    base: { ref: 'main', repo: { full_name: 'fixture/timey' } },
    html_url: 'https://github.com/fixture/timey/pull/12',
  });
  provider.ready = async (_pr, _branch, head) => {
    if (head !== prHead) throw Error('The PR branch, target or candidate changed.');
    return { head, merged: true, merge: { revision: mergeRevision } };
  };
  f.service.strategyProvider = () => provider;

  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);

  assert.notEqual(record.status, 'merged');
  assert.deepEqual(
    record.work.prDiscrepancy && [record.work.prDiscrepancy.saved, record.work.prDiscrepancy.discovered],
    [99, 12]
  );
  assert.equal(record.work.merge, undefined);
  assert.equal(f.counts().merges, 0);
  assert.ok(f.counts().calls > 1, 'changed content stays on the repair path');
});

test('new strategy publication is server-owned, follows verification and retains the PR before readiness', async (t) => {
  const f = fixture(t);
  const provider = f.service.strategyProvider();
  let publications = 0;
  provider.publish = async (work, head, publication) => {
    publications++;
    assert.equal(f.counts().checks, 1);
    assert.equal(work.verification.head, head);
    assert.equal(publication.title, 'Issue fix');
    return { number: 12 };
  };
  provider.inspect = () => {
    assert.equal(f.service.lifecycleRuns[f.issue.id].work.pr, 12);
    return {};
  };
  f.service.strategyProvider = () => provider;
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'handed-off');
  assert.equal(publications, 1);
});

function publicationFixture() {
  const work = { branch: 'codex/issue-one' };
  const pr = {
    number: 12,
    state: 'open',
    draft: false,
    user: { login: 'factory[bot]' },
    head: { ref: work.branch, sha: 'head', repo: { full_name: 'fixture/timey' } },
    base: { ref: 'main', repo: { full_name: 'fixture/timey' } },
  };
  const calls = [];
  const provider = {
    config: { repository: 'fixture/timey', target: 'main' },
    credentials: { session: async () => ({ slug: 'factory' }) },
    gh: async (args) => {
      calls.push(args);
      if (args[1].includes('/pulls?')) return '[]';
      if (args[1].includes('/git/ref/')) return JSON.stringify({ object: { sha: 'head' } });
      return JSON.stringify(pr);
    },
  };
  return { work, pr, calls, provider, publication: { title: 'Fix issue', body: 'Changes and evidence.' } };
}

test('App publication validates author and exact pushed candidate without personal fallback', async () => {
  const f = publicationFixture();
  assert.equal((await publishStrategyPR(f.provider, f.work, 'head', f.publication)).number, 12);
  assert.ok(f.calls.at(-1).includes('draft=false'));
  f.provider.credentials = null;
  f.calls.length = 0;
  await assert.rejects(publishStrategyPR(f.provider, f.work, 'head', f.publication), /requires configured GitHub App/);
  assert.equal(f.calls.length, 0);
});

test('PR discovery on a reused issue branch filters older PRs and preserves explicit links', async () => {
  const provider = new StrategyProvider('/tmp', {
    repository: 'fixture/timey',
    target: 'dev',
    issueId: '20261130T174849211-dbfb29f08eafc1a1',
  });
  const old = { number: 67, merged_at: '2026-11-10T21:42:12Z' };
  const current = { number: 120, created_at: '2026-11-30T19:00:00Z' };
  provider.gh = async () => JSON.stringify([old, current]);
  assert.deepEqual(await provider.findIssueBranchPR('codex/reused'), current);
  assert.deepEqual(await provider.findIssueBranchPR('codex/reused', 67), old);
  provider.gh = async () => JSON.stringify([old]);
  assert.equal(await provider.findByBranch('codex/reused'), null);
});

test('external delivery requires a merged PR to the configured target, current target ancestry and passing checks', async () => {
  const provider = new StrategyProvider('/tmp', { repository: 'fixture/timey', target: 'dev' });
  const pr = {
    number: 19,
    state: 'closed',
    merged_at: '2026-11-04T18:00:00Z',
    merge_commit_sha: 'merge-sha',
    html_url: 'https://github.com/fixture/timey/pull/19',
    head: { sha: 'head-sha', repo: { full_name: 'contributor/timey' } },
    base: { ref: 'dev', repo: { full_name: 'fixture/timey' } },
  };
  const calls = [];
  provider.gh = async (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1].includes('/pulls/19')) return JSON.stringify(pr);
    if (args[0] === 'api' && args[1].includes('/compare/'))
      return JSON.stringify({ status: 'ahead', behind_by: 0, head_sha: 'target-sha' });
    return JSON.stringify({
      files: [{ path: 'src/feature.ts' }],
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    });
  };
  const result = await provider.inspectExternalDelivery(19);
  assert.equal(result.targetRevision, 'target-sha');
  assert.equal(result.mergeCommit, 'merge-sha');
  assert.deepEqual(result.files, ['src/feature.ts']);
  assert.equal(calls.length, 3);

  provider.gh = async (args) => {
    if (args[1].includes('/pulls/19')) return JSON.stringify({ ...pr, base: { ...pr.base, ref: 'main' } });
    throw Error('unexpected call');
  };
  await assert.rejects(provider.inspectExternalDelivery(19), /merged into fixture\/timey:dev/);

  provider.gh = async (args) => {
    if (args[1].includes('/pulls/19')) return JSON.stringify(pr);
    if (args[1].includes('/compare/')) return JSON.stringify({ status: 'behind', behind_by: 1 });
    throw Error('unexpected call');
  };
  await assert.rejects(provider.inspectExternalDelivery(19), /no longer contains/);
});

test('Fixed acceptance recovers a merged PR after its strategy run was cancelled', async (t) => {
  const f = fixture(t);
  const mergedAt = '2026-01-01T00:00:00Z';
  const queue = readQueue(f.queue.root);
  const issue = queue.issues[0];
  const run = f.service.store.add({ id: issue.id }, 'issue-work', queue.head);
  f.service.store.update(run, { issueId: issue.id, status: 'cancelled', summary: 'Old blocker retained.' });
  f.service.store.connected.delete(run.id);
  f.service.lifecycleRuns[issue.id] = {
    id: 'cancelled-strategy',
    issueId: issue.id,
    status: 'cancelled',
    events: [],
    work: {
      runId: run.id,
      pr: 19,
      branch: 'codex/issue-fixture',
      config: { repository: 'fixture/timey', target: 'main' },
    },
  };
  let inspections = 0;
  const original = StrategyProvider.prototype.inspectExternalDelivery;
  StrategyProvider.prototype.inspectExternalDelivery = async () => {
    inspections++;
    return {
      number: 19,
      url: 'https://github.com/fixture/timey/pull/19',
      target: 'main',
      targetRevision: 'target-sha',
      branch: 'codex/issue-fixture',
      head: 'merged-head',
      mergedAt,
      mergeCommit: 'merge-sha',
      checks: [{ name: 'Verify', conclusion: 'SUCCESS' }],
      files: ['src/feature.ts'],
    };
  };
  t.after(() => (StrategyProvider.prototype.inspectExternalDelivery = original));

  const recovered = await recoverCancelledStrategyDelivery(f.service, issue);
  assert.ok(recovered, JSON.stringify(f.service.lifecycleRuns[issue.id]));
  assert.deepEqual(await recoverCancelledStrategyDelivery(f.service, issue), recovered);

  const delivery = new DeliveryStore(f.queue.root, issue.id);
  rmSync(delivery.directory, { recursive: true });

  const result = await decideIssueAndCleanup(f.service, {
    issueId: issue.id,
    state: issue.state,
    kind: 'close',
    basis: decisionBasis(queue, issue),
    resolution: 'fixed',
  });

  assert.equal(result.state, queue.lifecycle.find((stage) => stage.role === 'closed').state);
  assert.equal(run.status, 'cancelled');
  assert.equal(inspections, 2);
  assert.equal(delivery.read().state, 'verified');
  assert.ok(existsSync(delivery.read().artifact.evidence[0].path));
  assert.match(f.service.lifecycleRuns[issue.id].summary, /checks passed.*Ready for your acceptance/);
});

test('merged strategy recovery rejects a PR that moved to another branch', async (t) => {
  const f = fixture(t);
  const issue = readQueue(f.queue.root).issues[0];
  f.service.lifecycleRuns[issue.id] = {
    id: 'cancelled-strategy',
    issueId: issue.id,
    status: 'cancelled',
    work: {
      runId: 'old-run',
      pr: 19,
      branch: 'codex/expected',
      config: { repository: 'fixture/timey', target: 'main' },
    },
  };
  const original = StrategyProvider.prototype.inspectExternalDelivery;
  StrategyProvider.prototype.inspectExternalDelivery = async () => ({ branch: 'codex/other' });
  t.after(() => (StrategyProvider.prototype.inspectExternalDelivery = original));
  await assert.rejects(recoverCancelledStrategyDelivery(f.service, issue), /different branch/);
  assert.notEqual(new DeliveryStore(f.queue.root, issue.id).read().source, 'merged-strategy-recovery');
  assert.equal(f.service.lifecycleRuns[issue.id].status, 'cancelled');
});

test('external delivery is recorded distinctly and never accepts the issue', async (t) => {
  const f = fixture(t);
  const issueState = f.issue.state;
  f.service.lifecycleRuns[f.issue.id] = {
    id: 'external',
    issueId: f.issue.id,
    events: [],
    attempts: [],
    retriedRuns: [],
  };
  const provider = StrategyProvider.prototype.inspectExternalDelivery;
  StrategyProvider.prototype.inspectExternalDelivery = async () => ({
    number: 19,
    url: 'https://github.com/fixture/timey/pull/19',
    target: 'main',
    targetRevision: 'target-sha',
    head: 'head-sha',
    mergedAt: '2026-11-04T18:00:00Z',
    mergeCommit: 'merge-sha',
    checks: [{ name: 'test', conclusion: 'SUCCESS' }],
    files: ['src/feature.ts'],
  });
  t.after(() => (StrategyProvider.prototype.inspectExternalDelivery = provider));
  const result = await verifyExternalIssueDelivery(f.service, {
    issueId: f.issue.id,
    number: 19,
    behaviorEvidence: 'Implements the requested behavior in src/feature.ts and retains the expected current behavior.',
  });
  assert.equal(result.delivery.status, 'verified-awaiting-acceptance');
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'verified-awaiting-acceptance');
  assert.equal(f.service.lifecycleRuns[f.issue.id].work.pr, undefined);
  assert.equal(f.issue.state, issueState);
});

test('partial external delivery records outstanding requirements and continuation avoids repeating covered behavior', async (t) => {
  const f = fixture(t);
  const provider = StrategyProvider.prototype.inspectExternalDelivery;
  let targetRevision = 'target-before';
  StrategyProvider.prototype.inspectExternalDelivery = async () => ({
    number: 19,
    url: 'https://github.com/fixture/timey/pull/19',
    target: 'main',
    targetRevision,
    head: 'head-sha',
    mergedAt: '2026-11-04T18:00:00Z',
    mergeCommit: 'merge-sha',
    checks: [{ name: 'test', conclusion: 'SUCCESS' }],
    files: ['src/feature.ts'],
  });
  t.after(() => (StrategyProvider.prototype.inspectExternalDelivery = provider));
  await verifyExternalIssueDelivery(f.service, {
    issueId: f.issue.id,
    number: 19,
    behaviorEvidence: 'Implements the first requested behavior in src/feature.ts and passes its checks.',
  });
  targetRevision = 'target-after-change';
  const result = await verifyExternalIssueDelivery(f.service, {
    issueId: f.issue.id,
    number: 19,
    behaviorEvidence: 'The current target was rechecked; src/feature.ts still implements the first behavior.',
    remainingCriteria: 'The second requested behavior is absent from the current target.',
  });
  assert.equal(result.delivery.status, 'partial-awaiting-acceptance');
  assert.equal(result.delivery.targetChangedSincePreviousCheck, true);
  assert.equal(result.delivery.previousTargetRevision, 'target-before');
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'partial-delivery');

  const originalTurn = f.service.codex.turn;
  f.service.codex.turn = async (...args) => {
    assert.match(args[2], /remainingCriteria.*second requested behavior/);
    assert.match(args[2], /do not repeat behavior already covered/);
    return originalTurn(...args);
  };
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].work.externalDelivery.status, 'partial-awaiting-acceptance');
});

test('an uncertain App create is discovered on retry; personal and closed PRs are preserved', async () => {
  const f = publicationFixture();
  let created = false;
  const original = f.provider.gh;
  f.provider.gh = async (args) => {
    if (created && args[1].includes('/pulls?')) return JSON.stringify([f.pr]);
    const result = await original(args);
    if (args.includes('POST')) {
      created = true;
      throw Object.assign(Error('connection reset'), { transient: true });
    }
    return result;
  };
  await assert.rejects(publishStrategyPR(f.provider, f.work, 'head', f.publication), /connection reset/);
  await publishStrategyPR(f.provider, f.work, 'head', f.publication);
  assert.equal(f.calls.filter((args) => args.includes('POST')).length, 1);
  f.pr.user.login = 'owner';
  await assert.rejects(publishStrategyPR(f.provider, f.work, 'head', f.publication), /personal account/);
  f.pr.user.login = 'factory[bot]';
  f.pr.state = 'closed';
  await assert.rejects(publishStrategyPR(f.provider, f.work, 'head', f.publication), /open, non-draft/);
  assert.equal(f.calls.filter((args) => args.includes('POST')).length, 1);
});

test('App publication refuses an unpushed candidate and wrong PR identity', async () => {
  const f = publicationFixture();
  await assert.rejects(publishStrategyPR(f.provider, f.work, 'other', f.publication), /Push the verified/);
  assert.equal(
    f.calls.some((args) => args.includes('POST')),
    false
  );
  f.pr.head.sha = 'other';
  await assert.rejects(publishStrategyPR(f.provider, f.work, 'head', f.publication), /candidate changed/);
});

test('a worker cannot introduce a personally published PR into new strategy work', async (t) => {
  const f = fixture(t);
  const owner = f.service.codex.turn;
  f.service.codex.turn = async (...args) => {
    const result = JSON.parse(await owner(...args));
    return JSON.stringify({ ...result, pr: 99 });
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'blocked');
  assert.match(record.summary, /server owns PR publication/);
  assert.equal(record.work.pr, null);
  assert.equal(f.counts().checks, 0);
  assert.equal(f.counts().merges, 0);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].work.pr, null, 'Continue cannot adopt the rejected worker PR');
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'blocked');
});

test('Full Send offers a separate protected Merge action after checks and keeps acceptance separate', async (t) => {
  const f = fixture(t);
  const guards = [];
  f.service.guard = (...args) => {
    guards.push(args);
    return humanGuard(...args);
  };
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'ready-to-merge', record.summary);
  assert.equal(f.counts().merges, 0, 'Finishing implementation does not merge automatically.');
  await mergeReadyIssue(f);
  assert.equal(record.status, 'merged', record.summary);
  assert.equal(f.counts().merges, 1);
  const mergeGuard = guards.find(([, , operation]) => operation === 'merge');
  assert.match(mergeGuard[1].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(mergeGuard[1].id, record.work.runId);
  assert.equal(mergeGuard[1].worker_revision, record.work.verification.head);
  assert.equal(mergeGuard[3], record.work.readiness.target);
  assert.equal(readQueue(f.queue.root).issues[0].state, f.issue.state);
});

test('Full Send reaches merge through the installed human-input guard', async (t) => {
  const f = fixture(t);
  f.service.guard = humanGuard;
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'ready-to-merge');
  await mergeReadyIssue(f);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'merged', record.summary);
  assert.equal(f.counts().merges, 1);
  assert.equal(readQueue(f.queue.root).issues[0].state, f.issue.state);
});

test('Merge records GitHub success and leaves unfinished local target work untouched', async (t) => {
  const f = fixture(t);
  const unfinished = join(f.queue.root, 'unfinished-local-work.txt');
  writeFileSync(unfinished, 'keep this work');
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  await mergeReadyIssue(f);
  const view = strategyView(f.service, f.issue);
  assert.equal(view.status, 'merged');
  assert.equal(view.merge.revision, 'merge');
  assert.equal(view.localDevUpdate.status, 'not-updated');
  assert.match(view.localDevUpdate.reason, /unfinished work/);
  assert.equal(readFileSync(unfinished, 'utf8'), 'keep this work');
  assert.match(view.summary, /GitHub/);
  assert.match(view.summary, /Local main update needs attention/);
});

test('Full Send Merge checks the current run identity through the installed guard', async (t) => {
  const f = fixture(t);
  const guards = [];
  f.service.guard = (...args) => {
    guards.push(args);
    return humanGuard(...args);
  };
  const first = startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'ready-to-merge');
  const continued = startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.notEqual(continued.runId, first.runId);
  const record = f.service.lifecycleRuns[f.issue.id];
  await mergeReadyIssue(f);
  assert.equal(record.status, 'merged', record.summary);
  assert.equal(f.counts().merges, 1);
  assert.equal(f.counts().checks, 1, 'Continue reuses the unchanged checked PR');
  const mergeGuard = guards.findLast(([, , operation]) => operation === 'merge');
  assert.equal(mergeGuard[1].id, continued.runId, 'Continue binds permission to its newly authorized run');
});

test('Full Send merge guard rejects an invalid strategy identity through the human-input helper', async (t) => {
  const f = fixture(t);
  f.service.guard = (root, action, operation, target, ...rest) =>
    humanGuard(root, operation === 'merge' ? { ...action, id: f.issue.id } : action, operation, target, ...rest);
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  await assert.rejects(() => mergeReadyIssue(f), /Exact candidate tuple required/);
  assert.equal(record.status, 'ready-to-merge');
  assert.equal(f.counts().merges, 0);
});

test('Full Send merge guard still blocks a required human check', async (t) => {
  const f = fixture(t);
  const report = join(f.queue.root, '.issues/20261025-one.md');
  const original = readFileSync(report, 'utf8');
  f.service.guard = (root, action, operation, target, ...rest) => {
    if (operation === 'merge')
      writeFileSync(
        report,
        original.replace(
          'state: verify',
          `state: verify\nhuman_checks:\n  - id: required-review\n    kind: judgment\n    status: pending\n    instructions: Review the verified candidate.\n    blocks: dependent-work\n    revision: ${action.worker_revision}\n    result: null`
        )
      );
    return humanGuard(root, action, operation, target, ...rest);
  };
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  await assert.rejects(() => mergeReadyIssue(f), /Human input blocks merge/);
  assert.equal(record.status, 'ready-to-merge');
  assert.equal(f.counts().merges, 0);
});

test('persistent failed checks stop after three repair approaches and preserve all evidence without merging', async (t) => {
  const f = fixture(t);
  f.service.check = async () => {
    throw Error('Required check failed');
  };
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'blocked');
  assert.match(record.summary, /Required check failed/);
  assert.equal(f.counts().calls, 4);
  assert.match(record.summary, /three repair approaches/);
  assert.equal(record.work.repairs[0].attempts.length, 3);
  assert.ok(existsSync(f.service.store.runs[0].repairEvidence));
  assert.equal(f.counts().merges, 0);
  assert.equal(git(record.work.checkout, 'status', '--porcelain'), '');
});

test('verification failure returns real evidence to the same owning chat, enforces Fallow and verifies the repaired candidate', async (t) => {
  const f = fixture(t);
  const prompts = [];
  const original = f.service.codex.turn;
  f.service.codex.turn = async (thread, cwd, prompt, ...args) => {
    prompts.push({ thread, prompt });
    return original(thread, cwd, prompt, ...args);
  };
  let checks = 0;
  const heads = [];
  const log = join(f.queue.root, 'failed-check.log');
  writeFileSync(log, 'actual failing test output');
  f.service.check = async (cwd, _base, _folder, options) => {
    assert.equal(options.auditPolicy, 'required');
    heads.push(git(cwd, 'rev-parse', 'HEAD'));
    if (++checks === 1)
      throw Object.assign(Error('Inherited publication-controls test failed.'), {
        verificationFailure: { logs: [log], summaries: [], blockerKey: 'publication-controls' },
      });
    return { head: heads.at(-1), passed: true };
  };
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'ready-to-merge', record.summary);
  assert.equal(checks, 2);
  assert.notEqual(heads[0], heads[1]);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((entry) => entry.thread === 'owning-chat'));
  assert.match(prompts[1].prompt, /Inherited publication-controls/);
  assert.ok(prompts[1].prompt.includes(log));
  assert.equal(record.work.repairs[0].attempts.length, 1);
  assert.equal(record.work.blockerRepair.version, 1);
  assert.equal(f.counts().merges, 0);
});

test('readiness conflicts are repaired and old verification is never used for the changed candidate', async (t) => {
  const f = fixture(t);
  const provider = f.service.strategyProvider();
  const ready = provider.ready;
  let reads = 0;
  provider.ready = (...args) => {
    if (++reads === 1) throw repairableBlocker('target-conflict', 'Resolve target merge conflicts.');
    return ready(...args);
  };
  f.service.strategyProvider = () => provider;
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'handed-off');
  assert.deepEqual(f.counts(), { calls: 2, checks: 2, merges: 0 });
});

test('pending CI is observed without spending a code repair or repeating candidate verification', async (t) => {
  const f = fixture(t);
  const provider = f.service.strategyProvider();
  const ready = provider.ready;
  let observations = 0;
  provider.ready = (...args) => {
    if (++observations < 3) throw Object.assign(Error('PR checks are pending.'), { code: 'STRATEGY_PENDING' });
    return ready(...args);
  };
  f.service.strategyProvider = () => provider;
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'handed-off');
  assert.deepEqual(f.counts(), { calls: 1, checks: 1, merges: 0 });
  assert.equal(observations, 3);
});

test('a timed-out Merge action reconciles GitHub before retrying and records the local update separately', async (t) => {
  const f = fixture(t);
  const provider = f.service.strategyProvider();
  const ready = provider.ready;
  let merged = false;
  let writes = 0;
  provider.ready = (...args) => ({
    ...ready(...args),
    ...(merged ? { merged: true, merge: { url: 'merged-pr', revision: 'merged' } } : {}),
  });
  provider.merge = () => {
    writes++;
    merged = true;
    throw Object.assign(Error('ETIMEDOUT after merge'), { code: 'ETIMEDOUT' });
  };
  f.service.strategyProvider = () => provider;
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'ready-to-merge');
  await mergeReadyIssue(f);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'merged', record.summary);
  assert.equal(record.work.merge.revision, 'merged');
  assert.equal(writes, 1);
  assert.equal(f.counts().checks, 1);
  assert.equal(record.work.localDevUpdate.status, 'updated');
  assert.equal(record.events.at(-1).message.includes('Local main updated'), true);
});

test('repeating an approach stops and explicit Continue retains history without waking inactive work', async (t) => {
  const f = fixture(t);
  const owner = f.service.codex.turn;
  f.service.codex.turn = async (...args) => {
    const result = JSON.parse(await owner(...args));
    if (result.repair) result.repair.approach = 'The same approach';
    return JSON.stringify(result);
  };
  f.service.check = async () => {
    throw Error('Required check failed');
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.match(record.summary, /repeated an earlier repair approach/);
  const previous = JSON.stringify(record.work.repairs);
  assert.equal(f.service.lifecycleTasks.size, 0);
  f.service.check = async (cwd) => ({ head: git(cwd, 'rev-parse', 'HEAD'), passed: true });
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'handed-off');
  assert.equal(JSON.stringify(record.work.repairs), previous);
});

test('strict strategy evidence rejects a previously skipped audit and a passing warning verdict', (t) => {
  const { input } = deliveryFixture(t);
  const summary = JSON.parse(readFileSync(input.verification[0]));
  const fallow = summary.checks.find((check) => check.name === 'fallow');
  const options = { auditPolicy: 'required' };
  validateSummary(summary, summary.base, summary.snapshot_tree, options);
  fallow.skipped = true;
  fallow.command = ['skipped'];
  assert.throws(() => validateSummary(summary, summary.base, summary.snapshot_tree, options), /enforced Fallow/);
  delete fallow.skipped;
  const raw = JSON.parse(readFileSync(fallow.log, 'utf8'));
  raw.verdict = 'warn';
  raw.attribution.gate = 'new-only';
  raw.attribution.complexity_introduced = 1;
  writeFileSync(fallow.log, JSON.stringify(raw));
  assert.throws(() => validateSummary(summary, summary.base, summary.snapshot_tree, options), /raw Fallow evidence/);
});

test('a repair with no committed change stops without repeating unchanged checks', async (t) => {
  const f = fixture(t);
  const owner = f.service.codex.turn;
  f.service.codex.turn = async (thread, cwd, prompt, ...args) =>
    prompt.includes('Required repair attempt:')
      ? JSON.stringify({
          outcome: 'completed',
          summary: 'No change',
          pr: null,
          remaining: [],
          repair: { approach: 'Observe again', evidence: [] },
        })
      : owner(thread, cwd, prompt, ...args);
  let checks = 0;
  f.service.check = async () => {
    checks++;
    throw Error('Required check failed');
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.match(f.service.lifecycleRuns[f.issue.id].summary, /no committed source change/);
  assert.equal(checks, 1);
});

test('explicit permission denial stops immediately without repair or infrastructure retries', async (t) => {
  const f = fixture(t);
  let checks = 0;
  f.service.check = async () => {
    checks++;
    throw Object.assign(Error('Permission denied by the user'), { code: 'EACCES' });
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.match(f.service.lifecycleRuns[f.issue.id].summary, /Permission denied/);
  assert.equal(f.counts().calls, 1);
  assert.equal(checks, 1);
  assert.equal(f.service.lifecycleRuns[f.issue.id].work.repairs, undefined);
});

test('an empty repair commit cannot masquerade as source progress or trigger unchanged verification', async (t) => {
  const f = fixture(t);
  const owner = f.service.codex.turn;
  f.service.codex.turn = async (thread, cwd, prompt, ...args) => {
    if (!prompt.includes('Required repair attempt:')) return owner(thread, cwd, prompt, ...args);
    git(cwd, 'commit', '--allow-empty', '-qm', 'empty repair');
    return JSON.stringify({
      outcome: 'completed',
      summary: 'Empty commit',
      pr: null,
      remaining: [],
      repair: { approach: 'Empty commit', evidence: [] },
    });
  };
  let checks = 0;
  f.service.check = async () => {
    checks++;
    throw Error('Required check failed');
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.match(f.service.lifecycleRuns[f.issue.id].summary, /no committed source change/);
  assert.equal(checks, 1);
});

test('temporary infrastructure failures receive only three delayed retries and never retry an explicit denial', async (t) => {
  const f = fixture(t);
  const record = { issueId: f.issue.id, events: [], work: {} };
  const delays = [];
  f.service.strategyDelay = async (ms) => delays.push(ms);
  let calls = 0;
  await assert.rejects(
    retryInfrastructure(f.service, record, async () => {
      calls++;
      throw Error('HTTP 503');
    }),
    /503/
  );
  assert.equal(calls, 4);
  assert.deepEqual(delays, [1000, 2000, 4000]);
  calls = 0;
  await assert.rejects(
    retryInfrastructure(f.service, record, async () => {
      calls++;
      throw Error('HTTP 403 permission denied');
    }),
    /403/
  );
  assert.equal(calls, 1);
});

test('common DNS, connection and Git transport failures are retryable without disguising denied access', () => {
  for (const message of [
    'ENOTFOUND api.github.com',
    'ECONNREFUSED',
    'fatal: Could not resolve host: github.com',
    'Failed to connect to github.com port 443',
    'Operation timed out',
  ])
    assert.equal(infrastructureFailure(Error(message)), true, message);
  assert.equal(infrastructureFailure(Object.assign(Error('EACCES permission denied'), { transient: true })), false);
});

test('GitHub App authentication preserves retryable transport failures while rejecting actual access denials', async (t) => {
  const f = fixture(t);
  const record = { issueId: f.issue.id, events: [], work: {} };
  let requests = 0;
  const auth = new GitHubAppCredentials(
    { appId: 1, repository: 'fixture/timey', privateKey: 'unused' },
    'fixture/timey',
    {
      request: async () => {
        requests++;
        throw Object.assign(Error('fetch failed'), { cause: Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }) });
      },
    }
  );
  await assert.rejects(
    retryInfrastructure(f.service, record, () => auth.api('app', 'unused')),
    /authentication request failed/
  );
  assert.equal(requests, 4);
  requests = 0;
  auth.request = async () => {
    requests++;
    return { ok: false, status: 403 };
  };
  await assert.rejects(
    retryInfrastructure(f.service, record, () => auth.api('app', 'unused')),
    /HTTP 403/
  );
  assert.equal(requests, 1);
  auth.request = async () => ({ ok: false, status: 503 });
  await assert.rejects(auth.api('app', 'unused'), (error) => error.transient === true);
});

test('GitHub App response-body failures retain safe diagnostics and bounded retries', async (t) => {
  const f = fixture(t);
  const record = { issueId: f.issue.id, events: [], work: {} };
  for (const [error, diagnostic] of [
    [Object.assign(Error('secret body'), { name: 'TimeoutError' }), 'timeout'],
    [Object.assign(Error('secret body'), { cause: { code: 'UND_ERR_SOCKET' } }), 'connection interrupted'],
    [new SyntaxError('secret body'), 'malformed JSON'],
  ]) {
    let requests = 0;
    const auth = new GitHubAppCredentials(
      { appId: 1, repository: 'fixture/timey', privateKey: 'unused' },
      'fixture/timey',
      {
        request: async () => {
          requests++;
          return {
            ok: true,
            status: 201,
            json: async () => {
              throw error;
            },
          };
        },
      }
    );
    await assert.rejects(
      retryInfrastructure(f.service, record, () => auth.api('app/installations/9/access_tokens', 'secret')),
      (failure) => {
        assert.equal(failure.transient, true);
        assert.ok(failure.message.includes('installation token'));
        assert.ok(failure.message.includes(diagnostic));
        assert.doesNotMatch(failure.message, /secret/);
        assert.equal(failure.cause, undefined);
        return true;
      }
    );
    assert.equal(requests, 4);
    auth.request = async () => ({ ok: true, json: async () => ({ id: 1 }) });
    assert.deepEqual(await auth.api('app', 'secret'), { id: 1 });
  }
});

test('repair after an externally merged PR uses a linked follow-up branch without replacing completed work', async (t) => {
  const f = fixture(t);
  const original = f.service.codex.turn;
  f.service.codex.turn = async (...args) => {
    const result = JSON.parse(await original(...args));
    if (!args[2].includes('Required repair attempt:')) {
      f.service.lifecycleRuns[f.issue.id].work.pr = 12;
      result.pr = 12;
    }
    return JSON.stringify(result);
  };
  const provider = f.service.strategyProvider();
  provider.publish = async () => ({ number: 13 });
  provider.inspect = (number) =>
    number === 12
      ? {
          merged_at: '2026-11-01T00:00:00Z',
          html_url: 'https://github.com/fixture/timey/pull/12',
          head: { ref: f.service.lifecycleRuns[f.issue.id].work.branch },
          base: { ref: 'main' },
        }
      : {};
  f.service.strategyProvider = () => provider;
  let checks = 0;
  f.service.check = async (cwd) => {
    if (++checks === 1) throw Error('Required check failed');
    return { head: git(cwd, 'rev-parse', 'HEAD'), passed: true };
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'handed-off', record.summary);
  assert.match(record.work.branch, /^codex\/issue-1-repair-/);
  assert.match(record.work.branch, /-repair-/);
  assert.equal(record.work.pr, 13);
  assert.equal(record.work.followup.originalPr, 12);
  assert.equal(record.work.followup.status, 'ready');
  assert.ok(existsSync(join(record.work.checkout, 'change.js')));
});

test('an earlier issue resumes with a shared fix from a later merged PR and preserves conflicts for the owner', async (t) => {
  const upstream = gitFixture(t, 'strategy-upstream-');
  writeFileSync(join(upstream.root, 'feature.js'), 'export const value = 1;\n');
  upstream.git('add', '.');
  upstream.git('commit', '-qm', 'base');
  upstream.git('branch', '-M', 'main');
  const checkout = gitFixture(t, 'strategy-sync-');
  writeFileSync(join(checkout.root, '.git/info/exclude'), '.issues/\n');
  checkout.git('remote', 'add', 'origin', upstream.root);
  checkout.git('fetch', 'origin');
  checkout.git('checkout', '-b', 'codex/issue', 'origin/main');
  const service = { root: checkout.root, lifecycleRuns: {} };
  const record = {
    issueId: 'sync',
    events: [],
    work: { checkout: checkout.root, branch: 'codex/issue', config: { remote: 'origin', target: 'main' } },
  };
  writeFileSync(join(upstream.root, 'shared-fix.js'), 'export const earlierIssueFix = true;\n');
  upstream.git('add', '.');
  upstream.git('commit', '-qm', 'later issue PR #37 merges shared fix');
  assert.equal(await synchronizeStrategyTarget(service, record), true);
  assert.equal(await synchronizeStrategyTarget(service, record), false);
  assert.equal(readFileSync(join(checkout.root, 'shared-fix.js'), 'utf8'), 'export const earlierIssueFix = true;\n');
  writeFileSync(join(checkout.root, 'feature.js'), 'export const value = 2;\n');
  checkout.git('add', '.');
  checkout.git('commit', '-qm', 'issue side');
  writeFileSync(join(upstream.root, 'feature.js'), 'export const value = 3;\n');
  upstream.git('add', '.');
  upstream.git('commit', '-qm', 'target side');
  await assert.rejects(synchronizeStrategyTarget(service, record), (error) => error.code === 'target-conflict');
  assert.ok(checkout.git('ls-files', '-u').includes('feature.js'));
  assert.equal(checkout.git('branch', '--show-current'), 'codex/issue');
  assert.equal(upstream.git('show', 'main:feature.js'), 'export const value = 3;');
});

test('Fixed closure shows the saved strategy failure while obsolete closure cancels and retains its work', async (t) => {
  const f = fixture(t);
  f.service.codex.turn = async () =>
    JSON.stringify({
      outcome: 'blocked',
      summary: 'Opened PR #33, but the required GitHub test check failed.',
      pr: 33,
      remaining: ['test:factory passed 621/622 tests; publication-controls expected one control but found two.'],
    });
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  const before = readFileSync(join(f.queue.root, '.issues', f.issue.id + '.md'), 'utf8');
  const saved = JSON.stringify(record);
  const calls = f.counts();
  const queue = readQueue(f.queue.root);
  const issue = queue.issues[0];
  const basis = decisionBasis(queue, issue);
  assert.throws(
    () => f.service.decideIssue(issue.id, issue.state, 'close', basis),
    (error) => {
      assert.match(error.message, /PR #33/);
      assert.match(error.message, /test:factory passed 621\/622/);
      assert.match(error.message, /Close with reason/);
      return true;
    }
  );
  assert.equal(readFileSync(join(f.queue.root, '.issues', f.issue.id + '.md'), 'utf8'), before);
  assert.equal(JSON.stringify(record), saved);
  assert.deepEqual(f.counts(), calls, 'Closure must not run checks, AI work or merges.');
  const closed = f.service.decideIssue(issue.id, issue.state, 'close', basis, 'Superseded by other work.', 'obsolete');
  assert.equal(closed.state, 'closed');
  const result = readQueue(f.queue.root, { location: 'closed', issueId: issue.id }).issues[0];
  assert.equal(result.closure.reason, 'obsolete');
  assert.equal(result.accepted_result, undefined);
  assert.notEqual(JSON.stringify(record), saved);
  assert.equal(record.status, 'cancelled');
  assert.equal(record.work.implementation.outcome, 'blocked');
  assert.match(record.events.at(-1).message, /Stopped issue action cancelled/);
  assert.deepEqual(f.counts(), calls);
});

test('start requires current scope and explicit strategy permission; selecting or reading never runs work', (t) => {
  const f = fixture(t);
  writeJson(join(f.queue.root, '.issues/git-settings.json'), {
    provider: 'github',
    repository: 'fixture/timey',
    remote: 'origin',
    target: 'dev',
  });
  const view = strategyView(f.service, f.issue);
  assert.equal(view.strategy, 'full-stop');
  assert.equal(view.remote, 'origin');
  assert.equal(view.target, 'dev');
  assert.doesNotMatch(JSON.stringify(view), /undefined/);
  assert.deepEqual(f.counts(), { calls: 0, merges: 0, checks: 0 });
  assert.throws(() => startIssueStrategy(f.service, { ...f.input(), approved: false }), /Explicitly start/);
  assert.throws(() => startIssueStrategy(f.service, { ...f.input(), basis: 'stale' }), /issue or strategy changed/);
  assert.throws(() => startIssueStrategy(f.service, { ...f.input(), solRounds: 20 }), /three rounds/);
  assert.equal(f.service.store.runs.length, 0);
});

test('a new issue starts from freshly fetched target while preserving main checkout commits', async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.queue.root, 'unpublished.js'), 'export const privateWork = true;\n');
  git(f.queue.root, 'add', 'unpublished.js');
  git(f.queue.root, 'commit', '-qm', 'unpublished coordinator work');
  const coordinatorHead = git(f.queue.root, 'rev-parse', 'HEAD');

  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);

  const work = f.service.lifecycleRuns[f.issue.id].work;
  const target = git(f.queue.root, 'rev-parse', 'refs/remotes/origin/main');
  assert.equal(work.base, target);
  assert.equal(git(work.checkout, 'merge-base', 'HEAD', target), target);
  assert.equal(git(work.checkout, 'branch', '--show-current'), work.branch);
  assert.equal(existsSync(join(work.checkout, 'unpublished.js')), false);
  assert.equal(git(f.queue.root, 'rev-parse', 'HEAD'), coordinatorHead);
  assert.equal(readFileSync(join(f.queue.root, 'unpublished.js'), 'utf8'), 'export const privateWork = true;\n');
});

test('a new issue excludes unapproved coordinator commits and preserves the main checkout', async (t) => {
  const f = fixture(t);
  const target = git(f.queue.root, 'rev-parse', 'HEAD');
  writeFileSync(join(f.queue.root, 'earlier-fix.js'), 'export const earlier = true;\n');
  git(f.queue.root, 'add', 'earlier-fix.js');
  git(f.queue.root, 'commit', '-qm', 'Fix a separate issue');
  const earlier = git(f.queue.root, 'rev-parse', 'HEAD');
  f.service.strategySyncTarget = async (work) => {
    work.targetRevision = target;
    return false;
  };
  const provider = f.service.strategyProvider();
  const ready = provider.ready;
  provider.ready = async (...args) => ({ ...(await ready(...args)), target });
  f.service.strategyProvider = () => provider;

  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);

  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'handed-off', record.summary);
  assert.ok(record.work.startingInclusion.commits.some((commit) => commit.revision === earlier));
  assert.equal(existsSync(join(record.work.checkout, 'earlier-fix.js')), false);
  assert.equal(f.counts().calls, 1);
  assert.equal(git(f.queue.root, 'rev-parse', 'HEAD'), earlier);
});

test('an explicit commit-specific dependency reason permits intended earlier work', async (t) => {
  const f = fixture(t);
  const target = git(f.queue.root, 'rev-parse', 'HEAD');
  writeFileSync(join(f.queue.root, 'shared-contract.js'), 'export const contract = true;\n');
  git(f.queue.root, 'add', 'shared-contract.js');
  git(f.queue.root, 'commit', '-qm', 'Add a shared contract');
  const dependency = git(f.queue.root, 'rev-parse', 'HEAD');
  f.service.strategySyncTarget = async (work) => {
    work.targetRevision = target;
    return false;
  };
  const provider = f.service.strategyProvider();
  const ready = provider.ready;
  provider.ready = async (...args) => ({ ...(await ready(...args)), target });
  f.service.strategyProvider = () => provider;
  const input = f.input();
  input.instruction = `Include commit ${dependency} intentionally: This contract is required by the selected issue.`;

  startIssueStrategy(f.service, input);
  await f.service.lifecycleTasks.get(f.issue.id);

  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'handed-off', record.summary);
  assert.equal(record.work.startingInclusion.included[0].source, dependency);
  assert.match(record.work.startingInclusion.included[0].reason, /required by the selected issue/);
  assert.equal(record.work.inclusionCheck.phase, 'PR publication');
  assert.equal(f.counts().calls, 1);
});

test('an existing dirty issue checkout is preserved and reported before work starts', async (t) => {
  const f = fixture(t);
  const issueWork = join(f.queue.root, '.issues/issue-work');
  mkdirSync(issueWork, { recursive: true });
  const checkout = join(issueWork, f.issue.id);
  const base = git(f.queue.root, 'rev-parse', 'HEAD');
  const branch = `codex/issue-${f.issue.issueNumber}`;
  git(f.queue.root, 'worktree', 'add', '-b', branch, checkout, base);
  writeFileSync(join(checkout, 'saved-work.js'), 'export const saved = true;\n');
  f.service.lifecycleRuns[f.issue.id] = {
    id: 'prior-run',
    issueId: f.issue.id,
    events: [],
    attempts: [],
    retriedRuns: [],
    work: {
      checkout,
      branch,
      base,
      config: { provider: 'github', repository: 'fixture/timey', remote: 'origin', target: 'main' },
    },
  };
  f.service.strategySyncTarget = async (work) => {
    work.targetRevision = base;
    return false;
  };

  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);

  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'blocked');
  assert.match(record.summary, /uncommitted changes/);
  assert.match(record.summary, /saved-work\.js/);
  assert.equal(readFileSync(join(checkout, 'saved-work.js'), 'utf8'), 'export const saved = true;\n');
  assert.equal(f.counts().calls, 0);
  assert.ok(existsSync(record.work.inclusionCheck.evidencePath));
});

test('an existing issue checkout on a different branch stops with the expected and actual branch', async (t) => {
  const f = fixture(t);
  const issueWork = join(f.queue.root, '.issues/issue-work');
  mkdirSync(issueWork, { recursive: true });
  const checkout = join(issueWork, f.issue.id);
  const base = git(f.queue.root, 'rev-parse', 'HEAD');
  const expectedBranch = `codex/issue-${f.issue.issueNumber}`;
  const actualBranch = 'codex/fix-another-issue';
  git(f.queue.root, 'worktree', 'add', '-b', actualBranch, checkout, base);
  f.service.lifecycleRuns[f.issue.id] = {
    id: 'prior-run',
    issueId: f.issue.id,
    events: [],
    attempts: [],
    retriedRuns: [],
    work: {
      checkout,
      branch: expectedBranch,
      base,
      config: { provider: 'github', repository: 'fixture/timey', remote: 'origin', target: 'main' },
    },
  };

  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);

  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'blocked');
  assert.match(record.summary, new RegExp(expectedBranch));
  assert.match(record.summary, new RegExp(actualBranch));
  assert.match(record.summary, /No work was started/);
  assert.equal(f.counts().calls, 0);
});

test('an existing active assignment is not replaced by a strategy worker', (t) => {
  const f = fixture(t);
  liveSavedRun(f.service.store, { id: 'existing', issueId: f.issue.id }, 'issue-work', f.queue.head);
  assert.throws(() => startIssueStrategy(f.service, f.input()), /still connected/);
  assert.equal(f.counts().calls, 0);
});

function providerFixture() {
  const config = { repository: 'fixture/timey', target: 'main' };
  const provider = new StrategyProvider('.', config, join(tmpdir(), 'timey-provider-fixture-no-credentials'));
  provider.credentials = null;
  const pr = {
    number: 12,
    user: { login: 'fixture' },
    state: 'open',
    mergeable: true,
    draft: false,
    head: { ref: 'codex/issue-one', sha: 'head', repo: { full_name: config.repository } },
    base: { ref: 'main', sha: 'base', repo: { full_name: config.repository } },
    html_url: 'https://github.com/fixture/timey/pull/12',
  };
  const commands = [];
  const view = { headRefOid: 'head', baseRefName: 'main', baseRefOid: 'base', mergeStateStatus: 'CLEAN' };
  const passingCheck = {
    __typename: 'CheckRun',
    name: 'verify',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    isRequired: true,
  };
  const settings = {
    checks: [passingCheck],
    allowMergeCommit: true,
    classicReviews: false,
    classicProtection: {},
    strict: true,
    ciBypass: 'never',
    reviewBypass: 'always',
  };
  provider.gh = (args) => {
    commands.push(args);
    if (args.includes('graphql')) {
      const commits = { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: settings.checks } } } }] };
      return JSON.stringify([{ data: { repository: { pullRequest: { ...view, commits } } } }]);
    }
    if (args[1] === 'user') return JSON.stringify({ login: 'fixture' });
    const ciRule = {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: settings.strict,
        required_status_checks: [{ context: 'verify' }],
      },
    };
    if (args[1]?.includes('/rules/branches/'))
      return JSON.stringify([
        [
          { ...ciRule, ruleset_id: 42 },
          { type: 'pull_request', ruleset_id: 43 },
        ],
      ]);
    if (args[1]?.endsWith('/rulesets/42'))
      return JSON.stringify({
        id: 42,
        enforcement: 'active',
        current_user_can_bypass: settings.ciBypass,
        rules: [ciRule],
      });
    if (args[1]?.endsWith('/rulesets/43'))
      return JSON.stringify({
        id: 43,
        enforcement: 'active',
        current_user_can_bypass: settings.reviewBypass,
        rules: [],
      });
    if (args[1]?.endsWith('/merge')) return JSON.stringify({ merged: true, sha: 'merged' });
    if (args[1] === 'repos/fixture/timey')
      return JSON.stringify({
        allow_merge_commit: settings.allowMergeCommit,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      });
    if (args[1]?.endsWith('/protection'))
      return JSON.stringify({
        ...settings.classicProtection,
        required_pull_request_reviews: settings.classicReviews ? {} : null,
      });
    return '{}';
  };
  const ready = (options) => provider.ready(pr, pr.head.ref, pr.head.sha, options);
  return { provider, pr, commands, settings, view, passingCheck, ready };
}

test('GitHub merge readiness accepts no checks and unsuccessful optional checks', async () => {
  const f = providerFixture();
  f.settings.checks = [];
  assert.deepEqual((await f.ready()).checks, []);
  f.view.mergeStateStatus = 'UNSTABLE';
  f.settings.checks = [
    f.passingCheck,
    { name: 'optional lint', status: 'COMPLETED', conclusion: 'FAILURE' },
    { name: 'optional benchmark', status: 'IN_PROGRESS' },
  ];
  assert.equal((await f.ready()).checks.length, 3);
});

void test('GitHub reports completed Verify suites and running Early checks as Merge progress', async () => {
  const f = providerFixture();
  f.view.mergeStateStatus = 'BLOCKED';
  const checkSuite = {
    app: { slug: 'github-actions' },
    workflowRun: { workflow: { name: 'Verify' } },
  };
  const check = { __typename: 'CheckRun', checkSuite, status: 'COMPLETED', conclusion: 'SUCCESS' };
  f.settings.checks = [
    { ...check, name: 'Early checks' },
    { ...check, name: 'Flow browser (1/2)' },
    { ...check, name: 'Flow browser (2/2)', status: 'IN_PROGRESS', conclusion: null },
    { ...check, name: 'Non-browser tests (1/2)', conclusion: 'SKIPPED' },
    { ...check, name: 'Non-browser tests (2/2)', conclusion: 'FAILURE' },
    { ...check, name: 'Classic Factory browser', checkSuite: { ...checkSuite, app: { slug: 'other' } } },
  ];
  await assert.rejects(f.ready({ waitForChecks: true }), {
    code: 'STRATEGY_PENDING',
    ciProgress: {
      head: f.pr.head.sha,
      completedSuites: ['Early checks', 'Flow browser (1/2)', 'Non-browser tests (2/2)'],
      earlyChecksRunning: false,
    },
  });
  const active = { ...check, name: 'Early checks', status: 'IN_PROGRESS', conclusion: null };
  f.settings.checks = [{ ...active, checkSuite: { ...checkSuite, app: { slug: 'other' } } }];
  await assert.rejects(f.ready({ waitForChecks: true }), {
    code: 'STRATEGY_PENDING',
    ciProgress: { head: f.pr.head.sha, completedSuites: [], earlyChecksRunning: false },
  });
  f.settings.checks = [active];
  await assert.rejects(f.ready({ waitForChecks: true }), {
    code: 'STRATEGY_PENDING',
    ciProgress: { head: f.pr.head.sha, completedSuites: [], earlyChecksRunning: true },
  });
  f.settings.checks.push(f.passingCheck);
  f.view.mergeStateStatus = 'CLEAN';
  assert.equal((await f.ready({ waitForChecks: true })).head, f.pr.head.sha);
});

test('Merge sees a failed Verify shard while the required aggregate check is still running', async () => {
  const f = providerFixture();
  f.view.mergeStateStatus = 'BLOCKED';
  const shard = {
    __typename: 'CheckRun',
    name: 'Non-browser tests 1',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    detailsUrl: 'https://github.com/fixture/timey/actions/runs/77/job/88',
    checkSuite: {
      app: { slug: 'github-actions' },
      workflowRun: { runAttempt: 1, workflow: { name: 'Verify' } },
    },
  };
  f.settings.checks = [shard, { ...f.passingCheck, status: 'IN_PROGRESS', conclusion: null }];
  await assert.rejects(f.ready({ waitForChecks: true }), { code: 'ci-failure', earlyVerificationFailure: true });
  f.settings.checks = [
    { ...shard, checkSuite: { ...shard.checkSuite, app: { slug: 'another-app' } } },
    f.settings.checks[1],
  ];
  await assert.rejects(f.ready({ waitForChecks: true }), { code: 'STRATEGY_PENDING' });
});

test('GitHub readiness rejects drafts, changed PR identity and queue enrollment', async () => {
  const f = providerFixture();
  assert.equal((await f.ready()).head, 'head');
  await assert.rejects(() => f.provider.ready({ ...f.pr, draft: true }, 'codex/issue-one', 'head'), /non-draft/);
  await assert.rejects(() => f.provider.ready(f.pr, 'codex/issue-one', 'other'), /candidate changed/);
  f.view.headRefOid = 'new-head';
  await assert.rejects(() => f.ready(), /head or target changed/);
  f.view.headRefOid = 'head';
  f.view.baseRefName = 'other';
  await assert.rejects(() => f.ready(), /head or target changed/);
  f.view.baseRefName = 'main';
  f.view.mergeQueueEntry = { id: 'queue' };
  await assert.rejects(() => f.ready(), /merge queue/);
});

test('Merge waits for GitHub to clear BLOCKED after the required batch check succeeds', async () => {
  const f = providerFixture();
  const name = 'Batch contribution checks';
  const workflow = 'Verify batch contribution';
  f.provider.config.batchCheck = { name, workflow };
  const checkSuite = { app: { slug: 'github-actions' }, workflowRun: { workflow: { name: workflow } } };
  f.settings.checks = [{ ...f.passingCheck, name, checkSuite }];
  f.view.mergeStateStatus = 'BLOCKED';
  await assert.rejects(f.ready(), /outstanding merge requirements/);
  await assert.rejects(f.ready({ waitForChecks: true }), { code: 'STRATEGY_PENDING' });
  f.view.mergeStateStatus = 'CLEAN';
  assert.equal((await f.ready({ waitForChecks: true })).head, f.pr.head.sha);
});

test('GitHub readiness distinguishes required checks, required reviews and other blockers', async () => {
  const f = providerFixture();
  f.view.mergeStateStatus = 'BLOCKED';
  f.settings.checks = [{ ...f.passingCheck, status: 'IN_PROGRESS' }];
  await assert.rejects(() => f.ready(), /pending: verify/);
  f.settings.checks = [{ ...f.passingCheck, conclusion: 'FAILURE' }];
  await assert.rejects(
    () => f.ready(),
    (error) => error.code === 'ci-failure'
  );
  f.settings.checks = [];
  await assert.rejects(() => f.ready(), /outstanding merge requirements/);
  f.view.reviewDecision = 'REVIEW_REQUIRED';
  await assert.rejects(
    () => f.ready(),
    (error) => {
      assert.match(error.message, /waiting for a required review/);
      assert.equal(error.humanInput.kind, 'pr-review');
      assert.match(error.humanInput.message, /eligible reviewer.*Continue/);
      return true;
    }
  );
  f.view.reviewDecision = 'CHANGES_REQUESTED';
  await assert.rejects(
    () => f.ready(),
    (error) => error.code === 'review-findings'
  );
  f.view.reviewDecision = 'APPROVED';
  f.view.mergeStateStatus = 'BEHIND';
  await assert.rejects(
    () => f.ready(),
    (error) => error.code === 'target-outdated'
  );
  f.view.mergeStateStatus = 'UNKNOWN';
  await assert.rejects(
    () => f.ready(),
    (error) => error.code === 'STRATEGY_PENDING'
  );
});

test('GitHub readiness recognizes a conflicting PR even when its merge state says blocked', async () => {
  const f = providerFixture();
  Object.assign(f.view, { mergeStateStatus: 'BLOCKED', mergeable: 'CONFLICTING', reviewDecision: 'APPROVED' });
  await assert.rejects(() => f.ready({ waitForChecks: true }), { code: 'target-conflict' });
});

test('GitHub readiness recognizes an advanced destination before diagnosing a generic PR blocker', async () => {
  const f = providerFixture();
  Object.assign(f.view, {
    mergeStateStatus: 'BLOCKED',
    mergeable: 'MERGEABLE',
    baseRef: { target: { oid: 'advanced-base' } },
    reviewDecision: 'APPROVED',
  });
  await assert.rejects(() => f.ready({ waitForChecks: true }), { code: 'target-outdated' });
});

test('readiness reconciles a merged candidate and records its latest check attempts', async () => {
  const f = providerFixture();
  Object.assign(f.pr, { merged_at: 'now', merge_commit_sha: 'merged', state: 'closed', mergeable: false });
  f.settings.checks = [
    { ...f.passingCheck, conclusion: 'FAILURE', startedAt: '2026-11-01T00:00:00Z' },
    { ...f.passingCheck, startedAt: '2026-11-02T00:00:00Z' },
    { __typename: 'CheckRun', name: 'security', status: 'COMPLETED', conclusion: 'FAILURE' },
  ];
  const result = await f.ready();
  assert.equal(result.merged, true);
  assert.equal(result.merge.revision, 'merged');
  assert.equal(result.merge.mergedAt, f.pr.merged_at);
  assert.equal(result.merge.branch, f.pr.base.ref);
  assert.deepEqual(result.checks, f.settings.checks.slice(1));
});

test('the GitHub merge request pins the exact head and uses an ordinary merge commit', async () => {
  const f = providerFixture();
  f.provider.inspect = () => ({ ...f.pr, merged_at: 'now', merge_commit_sha: 'merged' });
  const merge = await f.provider.merge(12, 'head');
  assert.equal(merge.revision, 'merged');
  assert.equal(merge.mergedAt, 'now');
  assert.equal(merge.branch, f.pr.base.ref);
  assert.deepEqual(f.commands[1], [
    'api',
    'repos/fixture/timey/pulls/12/merge',
    '--method',
    'PUT',
    '-f',
    'sha=head',
    '-f',
    'merge_method=merge',
  ]);
});

test('Full Send stops before merging when the repository disallows merge commits', async () => {
  const f = providerFixture();
  f.settings.allowMergeCommit = false;
  await assert.rejects(() => f.provider.merge(12, 'head'), /enable merge commits/i);
  assert.ok(!f.commands.some((args) => args[1]?.endsWith('/merge')));
});

test('Flow Full Send needs protected target freshness before the final head check and merge request', async () => {
  const f = providerFixture();
  f.provider.inspect = () => ({ ...f.pr, merged_at: 'now', merge_commit_sha: 'merged' });
  let finalChecks = 0;
  const merge = () =>
    f.provider.merge(12, 'head', {
      requireFreshTarget: true,
      beforeMerge() {
        finalChecks++;
        f.commands.push(['final candidate check']);
      },
    });
  f.settings.strict = false;
  await assert.rejects(merge, { code: 'target-protection' });
  f.settings.strict = true;
  f.settings.ciBypass = 'pull_requests_only';
  await assert.rejects(merge, { code: 'target-protection' });
  assert.equal(finalChecks, 0);
  assert.ok(!f.commands.some((args) => args[1]?.endsWith('/merge')));

  f.settings.ciBypass = 'never';
  f.commands.length = 0;
  assert.equal((await merge()).revision, 'merged');
  assert.deepEqual(
    f.commands.slice(-3).map((args) => args[1] ?? args[0]),
    ['repos/fixture/timey/rulesets/42', 'final candidate check', 'repos/fixture/timey/pulls/12/merge']
  );

  f.settings.strict = false;
  f.settings.classicProtection = {
    enforce_admins: { enabled: true },
    required_status_checks: { strict: true, checks: [{ context: 'verify' }] },
  };
  assert.equal((await merge()).revision, 'merged');
  assert.equal(finalChecks, 2);
});

test('Full Stop retains its review bypass for handoff and requires independent CI protection', async () => {
  const f = providerFixture();
  Object.assign(f.view, { reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' });
  const handoff = { handoff: true };
  assert.equal((await f.ready(handoff)).head, 'head');
  await assert.rejects(() => f.ready(), /waiting for a required review/);
  f.settings.reviewBypass = 'never';
  await assert.rejects(() => f.ready(handoff), /required human review/);
  f.settings.reviewBypass = 'always';
  f.settings.classicReviews = true;
  await assert.rejects(() => f.ready(handoff), /required human review/);
  f.settings.classicReviews = false;
  f.settings.strict = false;
  await assert.rejects(() => f.ready(handoff), /strict required checks/);
  f.settings.strict = true;
  f.settings.ciBypass = 'always';
  await assert.rejects(() => f.ready(handoff), /administrators/);
});
test('Sol Loop is optional and unavailable Sol never silently substitutes a model', async () => {
  const service = { codex: { ready: async () => {}, call: async () => ({ data: [{ id: 'other' }] }) } };
  await assert.rejects(
    runSolLoop(service, { work: {} }, {}, {}, () => {
      throw Error('Must not start owner');
    }),
    /no Sol model/
  );
  const prompt = strategyPrompt('/repo', { id: 'one' }, { strategy: 'full-stop', config: {}, solRounds: 0 });
  assert.match(prompt, /Sol Loop was not selected/);
  assert.match(prompt, /Never merge/);
});

test('optional Sol review can run after Full Stop without repeating implementation', async (t) => {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const owner = f.service.codex.turn;
  let reviews = 0;
  f.service.codex.start = async () => 'sol-review-chat';
  const call = f.service.codex.call;
  f.service.codex.call = async (method, params) =>
    method === 'model/list' ? { data: [{ id: 'gpt-6.1-sol' }] } : call(method, params);
  f.service.codex.turn = async (thread, cwd, prompt, schema, extra, settings) => {
    if (thread === 'sol-review-chat') {
      reviews++;
      assert.equal(settings.model, 'gpt-6.1-sol');
      return JSON.stringify({ verdict: 'approve', summary: 'Scoped change approved', findings: [] });
    }
    return owner(thread, cwd, prompt, schema, extra, settings);
  };
  startIssueStrategy(f.service, { ...f.input(), operation: 'review', solRounds: 3 });
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'handed-off', record.summary);
  assert.equal(reviews, 1);
  assert.equal(record.workThreadId, 'owning-chat');
  assert.equal(f.counts().calls, 1, 'No new implementation turn is needed for an approved saved candidate');
  assert.equal(record.work.review.rounds, 1);
});

test('Sol budget exhaustion retains findings and stops rather than inventing approval or extra rounds', async (t) => {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const owner = f.service.codex.turn;
  f.service.codex.start = async () => 'sol-review-chat';
  const call = f.service.codex.call;
  f.service.codex.call = async (method, params) =>
    method === 'model/list' ? { data: [{ id: 'gpt-6.1-sol' }] } : call(method, params);
  let reviews = 0;
  f.service.codex.turn = async (thread, cwd, prompt, schema, extra, settings) => {
    if (thread === 'sol-review-chat') {
      reviews++;
      return JSON.stringify({
        verdict: 'changes',
        summary: 'A scoped bug remains',
        findings: [{ id: 'S1', severity: 'should', detail: 'Fix the actual intended case.' }],
      });
    }
    return owner(thread, cwd, prompt, schema, extra, settings);
  };
  startIssueStrategy(f.service, { ...f.input(), operation: 'review', solRounds: 1 });
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'blocked');
  assert.match(record.summary, /round budget/);
  assert.equal(reviews, 1);
  assert.equal(f.counts().merges, 0);
  assert.ok(existsSync(record.work.review.ledger));
});

test('Sol findings in a newly created issue chat resume its owner rather than replaying chat startup', async (t) => {
  const f = fixture(t);
  const start = f.service.codex.start;
  f.service.codex.start = async (...args) => (args[1] === 'read-only' ? 'sol-review-chat' : start(...args));
  const call = f.service.codex.call;
  f.service.codex.call = async (method, ...args) =>
    method === 'model/list' ? { data: [{ id: 'gpt-6.1-sol' }] } : call(method, ...args);
  const owner = f.service.codex.turn;
  f.service.codex.turn = async (thread, ...args) =>
    thread === 'sol-review-chat'
      ? JSON.stringify({
          verdict: 'changes',
          summary: 'A scoped finding',
          findings: [{ id: 'S1', severity: 'should', detail: 'Fix it.' }],
        })
      : owner(thread, ...args);
  startIssueStrategy(f.service, { ...f.input(), solRounds: 1 });
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.match(record.summary, /round budget/);
  assert.equal(f.counts().calls, 2);
  assert.equal(record.workThreadId, 'owning-chat');
  assert.equal(f.counts().merges, 0);
});

test('No new actions pauses a Full Send before merge even if readiness just became available', async (t) => {
  const f = fixture(t);
  let merges = 0;
  f.service.strategyProvider = () => ({
    publish: async () => ({ number: 12 }),
    inspect: () => ({}),
    ready: (_pr, _branch, head) => {
      f.service.lifecycleRuns[f.issue.id].pauseRequested = true;
      return { head, number: 12, url: 'https://github.com/fixture/timey/pull/12', target: 'base' };
    },
    merge: () => {
      merges++;
    },
  });
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'paused');
  assert.equal(merges, 0);
});

test('comments during strategy work save feedback without starting another writer or chat', async (t) => {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input());
  await f.service.issueChats.control({ issueId: f.issue.id, operation: 'pause' });
  const response = await f.service.issueChats.send({
    issueId: f.issue.id,
    id: 'during-work',
    mode: 'comment',
    text: 'Keep the existing behavior.',
  });
  assert.match(response.disposition, /queue/);
  const entry = f.service.issueChats.view(f.issue.id).queue.entries.find((entry) => entry.id === 'during-work');
  assert.equal(entry.status, 'waiting');
  assert.equal(f.counts().calls, 0);
  await f.service.issueChats.control({
    issueId: f.issue.id,
    operation: 'remove',
    id: entry.id,
    revision: entry.revision,
  });
  await f.service.issueChats.control({ issueId: f.issue.id, operation: 'resume' });
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.counts().calls, 1);
  assert.equal(f.service.issueChats.connections.size, 0);
});

test('strategy execution replaces discussion-only instructions in the same writable chat', async (t) => {
  const f = fixture(t);
  saveConversationState(f.queue.root, f.issue.id, {
    threadId: 'discussion-chat',
    status: 'idle',
  });
  const resumes = [];
  f.service.codex.start = async () => assert.fail('The existing issue chat must be reused.');
  f.service.codex.resume = async (...args) => resumes.push(args);
  const owner = f.service.codex.turn;
  f.service.codex.turn = async (thread, cwd, prompt, ...args) => {
    assert.equal(thread, 'discussion-chat');
    assert.deepEqual(resumes.at(-1), [thread, cwd, 'workspace-write']);
    assert.match(prompt, /Earlier discussion-only instructions apply only to their original turns/);
    assert.match(prompt, /This is the explicit factory handler for implementation and PR operations/);
    assert.match(prompt, /Backlog and empty lifecycle history do not block this authorized strategy/);
    assert.match(prompt, /Never override an actual sandbox restriction or permission denial/);
    return owner(thread, cwd, prompt, ...args);
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'handed-off', record.summary);
  assert.equal(record.workThreadId, 'discussion-chat');
  assert.equal(f.counts().calls, 1);
  assert.equal(f.counts().merges, 0);
});

test('Reply and continue explicitly resumes the same strategy and owning chat', async (t) => {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  const firstChat = record.workThreadId;
  await assert.rejects(
    f.service.issueChats.send({
      issueId: f.issue.id,
      id: 'stale-reply',
      mode: 'answer',
      updated: 'old',
      text: 'Continue.',
    }),
    /strategy changed/
  );
  const response = await f.service.issueChats.send({
    issueId: f.issue.id,
    id: 'explicit-reply',
    mode: 'answer',
    updated: record.updated,
    text: 'Keep the existing scope and finish the PR.',
  });
  assert.equal(response.accepted, true);
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].workThreadId, firstChat);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'handed-off');
  assert.equal(f.counts().calls, 2);
  assert.equal(f.counts().merges, 0);
});

test('installation credentials sign JWTs, restrict repository, share refresh and renew expiring tokens', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'timey-app-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPath = join(directory, 'key.pem');
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  let time = 1000000000000,
    minted = 0;
  const auth = new GitHubAppCredentials(
    { appId: 5, repository: 'fixture/timey', privateKeyPath: keyPath },
    'fixture/timey',
    {
      now: () => time,
      request: async (url, options) => {
        const jwt = options.headers.Authorization.slice(7);
        const [header, payload, signature] = jwt.split('.');
        assert.ok(
          verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url'))
        );
        const claims = JSON.parse(Buffer.from(payload, 'base64url'));
        assert.equal(claims.iss, '5');
        assert.equal(claims.iat, Math.floor(time / 1000) - 60);
        if (url.endsWith('/app')) return { ok: true, json: async () => ({ id: 5, slug: 'factory' }) };
        if (url.endsWith('/installation')) return { ok: true, json: async () => ({ id: 9, app_id: 5 }) };
        assert.equal(url, 'https://api.github.com/app/installations/9/access_tokens');
        assert.deepEqual(JSON.parse(options.body), { repositories: ['timey'] });
        minted++;
        return {
          ok: true,
          json: async () => ({ token: 'secret-' + minted, expires_at: new Date(time + 3600000).toISOString() }),
        };
      },
    }
  );
  const [first, second] = await Promise.all([auth.session(), auth.session()]);
  assert.equal(first.token, second.token);
  assert.equal(minted, 1);
  time += 3550000;
  assert.notEqual((await auth.session()).token, first.token);
  assert.equal(minted, 2);
  const failing = new GitHubAppCredentials(auth.config, 'fixture/timey', {
    request: async () => {
      throw Error('secret-token');
    },
  });
  await assert.rejects(
    () => failing.session(),
    (e) => e.message === 'GitHub App authentication request failed.'
  );
  assert.throws(() => new GitHubAppCredentials(auth.config, 'other/repo'), /different repository/);
});

test('installation credentials can be loaded from server environment settings', (t) => {
  const names = [
    'FACTORY_GITHUB_APP_ID',
    'FACTORY_GITHUB_APP_PRIVATE_KEY',
    'FACTORY_GITHUB_APP_INSTALL_ID',
    'FACTORY_CREDENTIAL_PROJECT_ROOT',
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  process.env.FACTORY_CREDENTIAL_PROJECT_ROOT = '/tmp/project';
  process.env.FACTORY_GITHUB_APP_ID = '5';
  process.env.FACTORY_GITHUB_APP_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----';
  process.env.FACTORY_GITHUB_APP_INSTALL_ID = '9';
  const credentials = githubAppCredentials('/tmp/project', 'fixture/timey');
  assert.equal(credentials.config.appId, 5);
  assert.equal(credentials.config.installationId, 9);
  assert.equal(credentials.config.repository, 'fixture/timey');
  assert.equal(credentials.config.privateKey, '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----');
});

test('Full Stop handoff honors the app review bypass without user identity lookup or CI bypass', async () => {
  const f = providerFixture();
  f.provider.credentials = { session: async () => ({ slug: 'factory' }) };
  f.settings.reviewBypass = 'pull_requests_only';
  Object.assign(f.view, { reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' });
  const handoff = { handoff: true };
  assert.equal((await f.ready(handoff)).head, 'head');
  assert.ok(!f.commands.some((args) => args[1] === 'user'));
  f.settings.ciBypass = 'always';
  await assert.rejects(() => f.ready(handoff), /prevent this credential/);
});

test('editable chat prepares the normal issue checkout without starting a delivery strategy', async (t) => {
  const f = fixture(t);
  const cwd = await f.service.prepareIssueChatCheckout(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.work, undefined);
  assert.equal(record.chatCheckout.checkout, cwd);
  assert.equal(git(cwd, 'branch', '--show-current'), 'codex/1-work');
  assert.deepEqual(f.counts(), { calls: 0, merges: 0, checks: 0 });
  assert.equal(await f.service.prepareIssueChatCheckout(f.issue.id), cwd);
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  assert.equal(f.service.lifecycleRuns[f.issue.id].work.checkout, cwd);
  assert.equal(f.service.lifecycleRuns[f.issue.id].status, 'handed-off');
});

test('pausing after verification retains confirmed proof before stopping later operations', async (t) => {
  const f = fixture(t);
  const check = f.service.check;
  f.service.check = async (...args) => {
    const checked = await check(...args);
    f.service.lifecycleRuns[f.issue.id].pauseRequested = true;
    return checked;
  };
  startIssueStrategy(f.service, f.input());
  await f.service.lifecycleTasks.get(f.issue.id);
  const record = f.service.lifecycleRuns[f.issue.id];
  assert.equal(record.status, 'paused');
  assert.equal(record.work.verification.checked.passed, true);
  assert.equal(record.work.verification.head, git(record.work.checkout, 'rev-parse', 'HEAD'));
  assert.equal(record.work.pr, null);
});

test('protected merge holds a non-cancellable issue operation and records local update separately', async (t) => {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input('full-send'));
  await f.service.lifecycleTasks.get(f.issue.id);
  const reportPath = join(f.queue.root, '.issues', f.issue.id + '.md');
  writeFileSync(
    reportPath,
    readFileSync(reportPath, 'utf8').replace('state: verify', 'title: Canonical merge fixture\nstate: verify')
  );
  await ensureProjectStores(f.service, { fresh: true });
  f.service.ensureIssueFlows();
  t.after(() => closeProjectStores(f.service));
  let operation;
  const entered = Promise.withResolvers();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  f.service.issueChats.reconcileFactoryOperation = async (issueId, input, perform) => {
    assert.equal(issueId, f.issue.id);
    operation = input;
    entered.resolve();
    await held;
    return perform();
  };
  const merging = mergeReadyIssue(f);
  await entered.promise;
  assert.equal(operation.kind, 'merge');
  assert.equal(operation.cancellable, false);
  assert.equal(f.counts().merges, 0);
  const owned = f.service.flows.active.get(f.issue.id);
  release();
  await merging;
  await owned.task;
  const work = f.service.lifecycleRuns[f.issue.id].work;
  assert.equal(f.counts().merges, 1);
  assert.ok(work.merge);
  assert.ok(work.localDevUpdate);
  assert.ok(work.localDevUpdatedAt);
  const canonical = await f.service.projectStores.readIssue(f.issue.id);
  assert.equal(
    mergedDelivery(canonical.flow).revision,
    work.merge.revision,
    'A confirmed Classic merge freezes the canonical issue.'
  );
  const recordedAt = work.mergedAt;
  const updatedAt = work.localDevUpdatedAt;
  f.service.issueChats.view = () => ({ queue: { operation } });
  const provider = f.service.strategyProvider();
  provider.ready = async () => ({ merged: true, merge: work.merge });
  f.service.strategyProvider = () => provider;
  await assert.rejects(mergeReadyIssue(f), /merged.*read-only|issue has merged/i);
  assert.equal(f.counts().merges, 1, 'a confirmed canonical merge cannot restart delivery');
  assert.equal(work.mergedAt, recordedAt);
  assert.equal(work.localDevUpdatedAt, updatedAt);
});

async function completedCanonicalStrategy(t, strategy = 'full-send') {
  const f = fixture(t);
  startIssueStrategy(f.service, f.input(strategy));
  await f.service.lifecycleTasks.get(f.issue.id);
  const reportPath = join(f.queue.root, '.issues', f.issue.id + '.md');
  writeFileSync(
    reportPath,
    readFileSync(reportPath, 'utf8').replace('state: verify', 'title: Saved candidate fixture\nstate: verify')
  );
  await ensureProjectStores(f.service, { fresh: true });
  f.service.ensureIssueFlows();
  t.after(() => closeProjectStores(f.service));
  return f;
}

test('Verify again checks the saved isolated candidate without another model turn or source change', async (t) => {
  const f = await completedCanonicalStrategy(t);
  const work = f.service.lifecycleRuns[f.issue.id].work;
  const candidate = git(work.checkout, 'rev-parse', 'HEAD');
  const sourceHead = f.queue.git('rev-parse', 'HEAD');
  const before = f.counts();
  const issue = readQueue(f.queue.root).issues.find((entry) => entry.id === f.issue.id);
  const verify = strategyView(f.service, issue).verifyAgain;
  const started = await verifyIssueStrategyAgain(f.service, { issueId: issue.id, ...verify });
  await f.service.flows.active.get(issue.id)?.task;
  assert.equal(started.head, candidate);
  assert.equal(f.counts().checks, before.checks + 1);
  assert.equal(f.counts().calls, before.calls);
  assert.equal(git(work.checkout, 'rev-parse', 'HEAD'), candidate);
  assert.equal(f.queue.git('rev-parse', 'HEAD'), sourceHead);
  assert.equal(f.service.lifecycleRuns[issue.id].status, 'completed');
  assert.equal(await f.service.projectStores.records.get('claims/' + issue.id), null);
  const shared = await f.service.projectStores.readIssue(issue.id);
  const attempt = shared.flow.retiredBlocks.findLast((block) => block.operation === 'classic').attempts.at(-1);
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.result.classic.lifecycle.work.verification.head, candidate);
  await assert.rejects(
    verifyIssueStrategyAgain(f.service, { issueId: issue.id, ...verify, basis: 'stale-display' }),
    /saved commit changed/
  );
  await f.service.flows.active.get(issue.id)?.task.catch(() => {});
  assert.equal(f.counts().checks, before.checks + 1);
});

test('Stop interrupts the active strategy turn and retains its committed candidate until that turn settles', async (t) => {
  const f = await completedCanonicalStrategy(t, 'full-stop');
  const work = f.service.lifecycleRuns[f.issue.id].work;
  const candidate = git(work.checkout, 'rev-parse', 'HEAD');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalTurn = f.service.codex.turn;
  let interrupts = 0;
  const originalCall = f.service.codex.call;
  f.service.codex.call = async (method, params) => {
    if (method === 'turn/interrupt') {
      interrupts++;
      return {};
    }
    return originalCall(method, params);
  };
  f.service.codex.turn = async (threadId, ...args) => {
    const turn = { started: Promise.resolve({ turn: { id: 'active-saved-candidate-turn' } }) };
    f.service.codex.turns.set(threadId, turn);
    entered.resolve();
    await release.promise;
    f.service.codex.turns.delete(threadId);
    return originalTurn(threadId, ...args);
  };
  const issue = readQueue(f.queue.root).issues.find((entry) => entry.id === f.issue.id);
  const started = await startIssueStrategy(f.service, {
    ...f.input('full-stop'),
    basis: strategyView(f.service, issue).basis,
    instruction: 'Inspect the saved candidate and retain its existing commit while responding to this follow-up.',
  });
  const active = f.service.flows.active.get(f.issue.id);
  await Promise.race([
    entered.promise,
    active.task.then(() => assert.fail(f.service.lifecycleRuns[f.issue.id].summary)),
  ]);
  await stopIssueStrategy(f.service, { issueId: f.issue.id, runId: started.runId });
  assert.ok(interrupts > 0);
  assert.ok(
    await f.service.projectStores.records.get('claims/' + f.issue.id),
    'Stop must await the provider outcome before releasing ownership.'
  );
  assert.equal(git(work.checkout, 'rev-parse', 'HEAD'), candidate);
  release.resolve();
  await assert.rejects(active.task, /Stopped from the Classic strategy controls/);
  assert.equal(await f.service.projectStores.records.get('claims/' + f.issue.id), null);
  assert.equal(git(work.checkout, 'rev-parse', 'HEAD'), candidate);
  assert.equal(git(work.checkout, 'status', '--porcelain'), '');
  assert.equal(f.counts().merges, 0);
  const shared = await f.service.projectStores.readIssue(f.issue.id);
  const attempt = shared.flow.retiredBlocks.findLast((block) => block.operation === 'classic').attempts.at(-1);
  assert.equal(attempt.status, 'stopped');
  assert.equal(attempt.result.classic.lifecycle.work.checkout, work.checkout);
});
