import { resolvedDelivery } from './factory-ui/issue-resolution.mjs';
import { test as nodeTest } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { JSDOM } from 'jsdom';
import { flowBrowserScenarioNames, flowBrowserSmokeArgs, flowBrowserSmokeCases } from './browser-scenario-policy.mjs';
import { captureFixture } from './factory-capture-fixture.mjs';
import { configureFixtureIdentity } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { retainFlowEvidence } from './factory-ui/stores/flow-evidence.mjs';
import { resolveIssueStorage } from './factory-ui/stores/settings.mjs';
import { prepareBatchWorkspace } from './factory-ui/boss-batch-flow.mjs';
import { batchProvider } from './factory-ui/boss-batch-github.mjs';
import { projectBatchHead } from './factory-ui/boss-batch-isolation.mjs';
import { batchFinalBranch, sealedBatchMembership, withBatchQueues } from './factory-ui/boss-batches.mjs';
import { bossExchange, bossMessages } from './factory-ui/boss-chat.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { bossRunQueue } from './factory-ui/boss-run-queue.mjs';
import { startBossRuntime } from './factory-ui/boss-runtime.mjs';
import { reconcileBossQueue } from './factory-ui/boss-reconcile.mjs';
import { serverControl } from './factory-ui/server-control.mjs';
import { bossSuiteInputs, readBossSuite, saveBossSuite, sharedSuiteInputs } from './factory-ui/boss-local-suite.mjs';
import { bossClosureProof, bossContributionProof, bossContributionSnapshot } from './factory-ui/boss-batch-proof.mjs';
import { flowClosureArtifact } from './factory-ui/flow-delivery.mjs';
import { groupClosureProof } from './factory-ui/flow-group-closure.mjs';
import { scheduleMorning } from './factory-ui/boss-handoff.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { mergeFlowPR } from './factory-ui/flow-merge.mjs';
import { runWorkVerification } from './factory-ui/flow-verification.mjs';
import { mergeRepairHistory } from './factory-ui/merge-repair-history.mjs';
import { receiptFeatureProof } from './factory-ui/flow-repair-evidence.mjs';
import { mergedIssueState } from './factory-ui/merged-issue.mjs';
import { issueDependencyBlocker } from './factory-ui/flow-issue-dependencies.mjs';
import { cleanEnvironment, digest, git } from './factory-ui/common.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { decisionBasis } from './factory-ui/recorded-result.mjs';
import { createCoordination } from './factory-ui/stores/coordination.mjs';
import { openFilesRecords } from './factory-ui/stores/providers/files.mjs';
import { recordStore } from './factory-ui/stores/providers/records.mjs';
import { openIssueStore } from './factory-ui/stores/providers.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { createProjectStores } from './factory-ui/stores/project-stores.mjs';
import { recoverOwnership } from './factory-ui/stores/recovery.mjs';
import { createFixerRuntime } from './factory-ui/fixer-runtime.mjs';
import { bossBrowserChecks, bossCompatibilityChecks, bossStartupCheck, prRepairPaths } from './verify-ci-suites.mjs';
import { formatArgs } from './format-files.mjs';
import { fallowAuditScope } from './verify-scope.mjs';

const repository = 'fixture/disposable';
const target = 'number_2';
const published = ['2026-11-30T00:01:00Z', '2026-11-30T00:02:00Z', '2026-11-30T00:03:00Z'];
const cases = [];
const test = (...args) => cases.push(args);
const testCommand = ['node', '--test', 'scripts/boss-batch.check.mjs'];

async function fixture(t, { withLockfile = false, destination = target } = {}) {
  const evidence = join(process.cwd(), '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const root = mkdtempSync(join(evidence, 'boss-batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-b', destination);
  configureFixtureIdentity(root, 'Boss batch fixture', 'boss@example.invalid');
  writeFileSync(join(root, '.gitignore'), '.issues/\nnode_modules/\n');
  git(root, 'add', '.gitignore');
  if (withLockfile) {
    writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    git(root, 'add', 'pnpm-lock.yaml');
  }
  git(root, 'commit', '-m', 'Initial disposable target');
  git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  mkdirSync(join(root, '.issues'));
  writeFileSync(
    join(root, '.issues/git-settings.json'),
    JSON.stringify({
      provider: 'github',
      repository,
      remote: 'origin',
      target: destination,
    })
  );
  let clock = '2026-12-01T04:30:00.000Z';
  const reopen = async () => {
    const options = { root, projectId: 'batch' };
    const artifacts = await openArtifactStore({ id: 'artifacts', kind: 'files' }, options);
    const records = await openFilesRecords({ id: 'coordination' }, options);
    const store = createCoordination(recordStore(records, artifacts));
    store.now = () => clock;
    return new BossDelivery(store, repository, destination);
  };
  const boss = await reopen();
  await boss.enable({ batching: true });
  return {
    root,
    destination,
    boss,
    reopen,
    setClock(value) {
      clock = value;
    },
  };
}

function addChange(root, file, contents = file + '\n') {
  writeFileSync(join(root, file), contents);
  git(root, 'add', '--', file);
  git(root, 'commit', '-m', file);
  return git(root, 'rev-parse', 'HEAD');
}

function pullRequest(f, world, issue, number, at, branch = 'issue/' + issue) {
  const checkout = join(f.root, '.issues', branch.split('/').at(-1));
  const base = git(f.root, 'rev-parse', f.destination);
  git(f.root, 'worktree', 'add', '-b', branch, checkout, base);
  const sha = addChange(checkout, issue + '.txt');
  world.createPR(number, branch, sha);
  return { issue, number, at, checkout, base, branch };
}

function pushRefspec(args) {
  return args.find((arg) => arg.includes(':refs/heads/'));
}

function repositoryWorld(root, destination = target, mergeTimestamp = () => '2026-12-01T05:00:00Z') {
  const refs = new Map([[destination, git(root, 'rev-parse', destination)]]);
  const prs = new Map();
  const retargeted = [];
  const dependencyInstalls = [];
  const approvalPolicyReads = [];
  const approvalPolicy = { rules: [[]], classic: null, error: null };
  let onReady;
  let afterMerge;
  const provider = {
    config: { repository, target: destination },
    credentials: {},
    async inspect(number) {
      return structuredClone(prs.get(number));
    },
    async findIssueBranchPR(branch) {
      return structuredClone([...prs.values()].find((pr) => pr.head.ref === branch));
    },
    async findByBranch(branch) {
      return this.findIssueBranchPR(branch);
    },
    async publish({ branch }, head) {
      assert.equal(refs.get(branch), head);
      const pr = createPR(prs.size + 100, branch, head);
      pr.base.ref = this.config.target;
      return structuredClone(pr);
    },
    async targetFreshnessProtection() {
      assert.equal(this.config.batchCheck.name, 'Batch contribution checks');
    },
    async gh(args) {
      const [, path] = args;
      if (path === 'graphql')
        return JSON.stringify({
          data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
        });
      if (path.includes('/git/ref')) return refsResponse(refs, path, args);
      if (path.includes('/git/commits/')) return gitCommitResponse(root, path.split('/').at(-1));
      const target = encodeURIComponent(destination);
      if (path === `repos/${repository}/rules/branches/${target}?per_page=100`) {
        approvalPolicyReads.push(path);
        assert.deepEqual(args.slice(2), ['--paginate', '--slurp']);
        return JSON.stringify(approvalPolicy.rules);
      }
      if (path === `repos/${repository}/branches/${target}/protection`) {
        approvalPolicyReads.push(path);
        if (approvalPolicy.error) throw approvalPolicy.error;
        if (approvalPolicy.classic)
          return JSON.stringify({ url: 'https://api.github.com/' + path, ...approvalPolicy.classic });
        throw Object.assign(Error('GitHub API returned HTTP 404'), {
          githubStatus: 404,
          githubResponse: { message: 'Branch not protected' },
        });
      }
      assert.equal(args[3], 'PATCH');
      const pr = prs.get(Number(path.split('/').at(-1)));
      pr.base.ref = args[5].slice('base='.length);
      retargeted.push({ pr: pr.number, branch: pr.base.ref });
      return JSON.stringify(pr);
    },
    async ready(pr, branch, head) {
      assert.equal(pr.head.ref, branch);
      assert.equal(pr.head.sha, head);
      assert.equal(pr.base.ref, this.config.target);
      const base = refs.get(pr.base.ref);
      await onReady?.(pr);
      return {
        head,
        target: base,
        checks: [{ name: this.config.batchCheck?.name ?? 'test', isRequired: true }],
        ...(pr.merged_at && {
          merge: { url: pr.html_url, revision: pr.merge_commit_sha, branch: pr.base.ref, mergedAt: pr.merged_at },
        }),
      };
    },
    async merge(number, head, { beforeMerge, requireFreshTarget }) {
      assert.equal(requireFreshTarget, true);
      await beforeMerge();
      const pr = prs.get(number);
      const base = refs.get(pr.base.ref);
      assert.equal(git(root, 'merge-base', head, base), base);
      const tree = git(root, 'rev-parse', head + '^{tree}');
      const revision = git(root, 'commit-tree', tree, '-p', base, '-p', head, '-m', 'Disposable PR ' + number);
      refs.set(pr.base.ref, revision);
      for (const open of prs.values()) if (open.head.ref === pr.base.ref) open.head.sha = revision;
      Object.assign(pr, { merged_at: mergeTimestamp(pr), state: 'closed', merge_commit_sha: revision });
      await afterMerge?.(pr);
      return { url: pr.html_url, revision, branch: pr.base.ref, mergedAt: pr.merged_at };
    },
  };
  const createPR = (number, branch, sha) => {
    const repo = { full_name: repository };
    prs.set(number, {
      number,
      state: 'open',
      draft: false,
      html_url: 'https://example.invalid/pr/' + number,
      base: { ref: destination, repo },
      head: { ref: branch, sha, repo },
    });
    return prs.get(number);
  };
  return {
    refs,
    prs,
    approvalPolicy,
    approvalPolicyReads,
    retargeted,
    dependencyInstalls,
    provider,
    createPR,
    onReady(fn) {
      onReady = fn;
    },
    afterMerge(fn) {
      afterMerge = fn;
    },
    async execute({ command, args, cwd, log }) {
      if (command === 'node') {
        assert.deepEqual([command, ...args], testCommand);
        writeFileSync(log, 'Contribution check passed.\n');
        return '';
      }
      if (command === 'pnpm') {
        assert.deepEqual(args, ['install', '--frozen-lockfile']);
        const installed = join(cwd, 'node_modules/.pnpm');
        mkdirSync(installed, { recursive: true });
        writeFileSync(join(installed, 'lock.yaml'), readFileSync(join(cwd, 'pnpm-lock.yaml')));
        installFixtureFormatter(cwd);
        writeFileSync(log, 'Frozen fixture dependencies installed.\n');
        dependencyInstalls.push(cwd);
        return '';
      }
      assert.equal(command, 'git');
      if (args[0] === 'fetch') {
        const [source, tracking] = args.at(-1).slice(1).split(':');
        return git(cwd, 'update-ref', tracking, refs.get(source.slice('refs/heads/'.length)));
      }
      if (args[0] === 'push') {
        const [sha, ref] = pushRefspec(args).split(':');
        const branch = ref.slice('refs/heads/'.length);
        assert.ok(!branch.startsWith('boss/batch/'), 'Do not push directly to a protected integration branch.');
        const pr = [...prs.values()].find(({ head }) => head.ref === branch);
        if (pr) pr.head.sha = sha;
        refs.set(branch, sha);
        return '';
      }
      if (args[0] === 'merge' && args.includes('--no-edit')) assertBatchMergeDependencies(cwd);
      return git(cwd, ...args);
    },
  };
}

function installFixtureFormatter(checkout, status = 0) {
  const formatter = join(checkout, 'node_modules/.bin/vp');
  mkdirSync(dirname(formatter), { recursive: true });
  writeFileSync(formatter, '#!/bin/sh\n[ "$*" = "fmt --help" ] || exit 2\nexit ' + status + '\n', { mode: 0o755 });
}

function assertBatchMergeDependencies(checkout) {
  const branch = git(checkout, 'branch', '--show-current');
  if (branch.startsWith('boss/batch/') && existsSync(join(checkout, 'pnpm-lock.yaml')))
    assert.ok(existsSync(join(checkout, 'node_modules/.pnpm/lock.yaml')));
}

function refsResponse(refs, path, args) {
  if (args[3] === 'POST') {
    const branch = args[5].slice('ref=refs/heads/'.length);
    assert.ok(!refs.has(branch));
    refs.set(branch, args[7].slice('sha='.length));
    return '{}';
  }
  const branch = path.split('/git/ref/heads/')[1];
  if (!refs.has(branch)) throw Object.assign(Error('HTTP 404'), { githubStatus: 404 });
  return JSON.stringify({ ref: 'refs/heads/' + branch, object: { sha: refs.get(branch) } });
}

function gitCommitResponse(root, commit) {
  const [sha, tree, ...parents] = git(root, 'show', '-s', '--format=%H %T %P', commit).split(' ');
  return JSON.stringify({ sha, tree: { sha: tree }, parents: parents.map((parent) => ({ sha: parent })) });
}

function mergeContext(
  f,
  pr,
  attemptId,
  {
    batch,
    contribution,
    previous = [],
    prepareMerge = false,
    signal = new AbortController().signal,
    prerequisites,
    publishOnly,
    onProgress = () => {},
    onMergePullRequest,
    workResult = { focusedTests: [testCommand] },
    workProofFile,
  } = {}
) {
  const attempt = { id: attemptId, startedAt: f.boss.store.now() };
  const kind = publishOnly ? 'publish' : 'merge';
  const block = { id: kind, kind, attempts: [...previous, attempt] };
  const flow = {
    issueId: pr.issue,
    destination: { branch: f.destination, pr: pr.number },
    target: { remote: 'origin', branch: f.destination },
    ...(batch && { bossBatch: batch.id }),
    ...(contribution && { bossContribution: contribution }),
    blocks: [
      { kind: 'publish', attempts: [{ status: 'completed', endedAt: pr.at, result: { pr: pr.number } }] },
      {
        kind: 'work',
        attempts: [
          {
            status: 'completed',
            result: workResult,
            ...(workProofFile && { id: 'original-work', artifacts: { files: { proof: workProofFile } } }),
          },
        ],
      },
      { kind: 'merge', ...block },
    ],
  };
  return {
    attempt,
    signal,
    block,
    flow,
    issue: { id: pr.issue, title: 'Disposable Boss issue' },
    batchPrerequisites: prerequisites && (async (ids) => new Map(ids.map((id) => [id, prerequisites[id] ?? []]))),
    onProgress,
    onMergePullRequest,
    input: { prepareMerge },
    definition: { mergeWorkflow: { policy: 'automatic', pollSeconds: 1, checkTimeoutSeconds: 5, repairAttempts: 1 } },
  };
}

async function runMerge(f, world, pr, id, runs, setup) {
  if (f.destination === target && pr.number && !setup?.batch && !setup?.group && !setup?.contribution) {
    if (!pr.contribution) {
      const batch = await f.boss.reserveWorkBatch(pr.issue, 'work-' + pr.issue);
      pr.contribution = { batchId: batch.id, branch: batch.branch, base: pr.base };
    }
    setup = { ...setup, contribution: pr.contribution };
  }
  const ctx = mergeContext(f, pr, id, setup);
  if (setup?.group) ctx.issue.issue_group = setup.group;
  if (setup?.githubIssue) ctx.issue.github_issue = setup.githubIssue;
  const service = {
    root: f.root,
    githubIssueFolders: setup?.githubIssueFolders,
    flows: setup?.flows,
    autoRestart: setup?.autoRestart,
    sharedIssues: setup?.sharedIssues,
    guard() {},
    projectStores: setup?.projectStores ?? {
      coordination: f.boss.store,
      async readIssue() {
        throw Object.assign(Error('No report for the disposable contribution.'), { code: 'STORE_ISSUE_MISSING' });
      },
    },
  };
  const folder = join(f.root, '.issues', 'evidence', id);
  mkdirSync(folder, { recursive: true });
  return mergeFlowPR(service, ctx, pr, folder, {
    shared: setup?.shared,
    authorizeMembers: setup?.authorizeMembers,
    provider: world.provider,
    execute: world.execute,
    mergeDelay: setup?.mergeDelay ?? (() => {}),
    repair: setup?.repair,
    verifyWork:
      setup?.verifyWork ??
      (async (_ctx, workspace) => {
        await setup?.verifyLocal?.(workspace);
        return { evidence: [] };
      }),
    async verifyBossCompatibility(_ctx, workspace) {
      const head = git(workspace.checkout, 'rev-parse', 'HEAD');
      return (await setup?.verifyCompatibility?.(head, workspace)) ?? [];
    },
    async verifyStack(_ctx, workspace, folder, _execute, commands, _observeCheck, onFailure) {
      const head = git(workspace.checkout, 'rev-parse', 'HEAD');
      const tree = git(workspace.checkout, 'rev-parse', 'HEAD^{tree}');
      runs.push({ issue: ctx.issue.id, head, tree, base: workspace.base, kind: commands ? 'focused' : 'full' });
      if (commands) assert.deepEqual(commands, setup?.expectedFocusedCommands ?? [testCommand]);
      return setup?.verifySuite?.({ head, tree, folder, workspace, commands, onFailure });
    },
  });
}

for (const scenario of ['transient', 'diagnosed', 'persistent', 'actionable finding']) {
  test('Merge Fallow audit handles ' + scenario, async (t) => {
    const f = await fixture(t);
    addChange(f.root, '.gitignore', '.issues/\nnode_modules\n');
    addChange(f.root, 'package.json', '{"name":"fallow-audit-fixture","private":true}\n');
    const base = addChange(f.root, 'pnpm-lock.yaml', readFileSync('pnpm-lock.yaml'));
    const world = repositoryWorld(f.root);
    const pr = pullRequest(f, world, 'fallow-audit', 1, published[0]);
    const head = git(pr.checkout, 'rev-parse', 'HEAD');
    symlinkSync(resolve('node_modules'), join(pr.checkout, 'node_modules'), 'dir');
    const message = `could not create a temporary worktree for base ref '${base}'`;
    const setupError = { error: true, message, exit_code: 2 };
    const finding = scenario === 'actionable finding';
    const report = {
      kind: 'audit',
      version: '3.35.0',
      schema_version: 13,
      verdict: finding ? 'fail' : 'pass',
      attribution: { gate: 'new-only' },
      dead_code: {
        workspace_diagnostics: [],
        total_issues: Number(finding),
        unused_files: finding ? [{ path: 'fallow-audit.txt', introduced: true }] : [],
      },
    };
    const audits = [];
    const repairs = [];
    const command = join(f.root, '.issues', 'fallow-fixture');
    const merge = runMerge(f, world, pr, 'fallow-audit', [], {
      verifyWork(ctx, workspace, folder) {
        return runWorkVerification(ctx, workspace, folder, async (input) => {
          const recovered =
            (scenario === 'transient' && audits.length) || (scenario === 'diagnosed' && audits.length >= 2);
          const output = finding || recovered ? report : setupError;
          const exit = output.exit_code ?? Number(finding);
          writeFileSync(
            command,
            `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(output))});\nprocess.exitCode = ${exit};\n`,
            { mode: 0o755 }
          );
          audits.push({ head: git(input.cwd, 'rev-parse', 'HEAD'), base: input.args.at(-1), exit });
          t.diagnostic(JSON.stringify({ scenario, candidate: audits.at(-1), output }));
          return executeCommand({
            ...input,
            environment: { ...input.environment, TIMEY_FALLOW_COMMAND: command, TIMEY_FALLOW_ENFORCE: '1' },
          }).catch((error) => {
            if (!error.commandOutput?.includes('FAIL fallow:')) t.diagnostic(error.commandOutput);
            throw error;
          });
        });
      },
      repair(error, _round, { failedChecks }) {
        repairs.push({ code: error.code, checks: failedChecks.map(({ name, reasons }) => ({ name, reasons })) });
        return { status: 'blocked', summary: 'Fixture stopped after recording the repair handoff.' };
      },
    });
    if (['transient', 'diagnosed'].includes(scenario)) {
      const result = await merge;
      assert.equal(result.result.head, head);
      assert.ok(world.prs.get(pr.number).merged_at);
      assert.ok(
        result.evidence.some(({ path }) => path.endsWith('command.log') && readFileSync(path, 'utf8').includes(message))
      );
    } else {
      await assert.rejects(merge, (error) => {
        if (!finding) assert.equal(error.code, 'fallow-worktree-setup', error.message);
        assert.ok(
          error.message.includes(finding ? 'Tests or verification checks failed (fallow)' : message),
          error.message
        );
        t.diagnostic(error.message);
        return true;
      });
      assert.equal(world.prs.get(pr.number).merged_at, undefined);
    }
    assert.deepEqual(
      audits,
      { 'actionable finding': [1], transient: [2, 0], diagnosed: [2, 2, 0], persistent: [2, 2, 2, 2] }[scenario].map(
        (exit) => ({ head, base, exit })
      )
    );
    assert.equal(repairs.length, Number(finding));
    if (finding) {
      assert.equal(repairs[0].code, 'ci-failure');
      assert.equal(repairs[0].checks[0].name, 'fallow');
      assert.ok(repairs[0].checks[0].reasons.includes('Introduced unused file: fallow-audit.txt'));
    }
    t.diagnostic(JSON.stringify({ audits, repairs, merged: Boolean(world.prs.get(pr.number).merged_at) }));
  });
}

test('Boss Merge rechecks the linked GitHub issue immediately before the merge write', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const pr = pullRequest(f, world, 'github-linked', 1, published[0]);
  const githubIssue = { workflow: true, repository, number: 42, id: 'linked-issue-id' };
  let state = 'open';
  const authorizeDelivery = t.mock.fn(async (issue) => {
    assert.equal(issue.id, pr.issue);
    assert.deepEqual(issue.github_issue, githubIssue);
    assert.equal(state, 'open');
  });
  const merge = world.provider.merge;
  world.provider.merge = function (...args) {
    assert.ok(authorizeDelivery.mock.callCount() > 0);
    state = 'closed';
    return merge.apply(this, args);
  };
  await assert.rejects(
    runMerge(f, world, pr, 'github-closure-before-merge', [], {
      githubIssue,
      flows: { githubClaims: { authorizeDelivery } },
      githubIssueFolders: {
        client: () => ({
          async get(number) {
            assert.equal(number, githubIssue.number);
            return { node_id: githubIssue.id, state, state_reason: state === 'closed' ? 'completed' : null };
          },
        }),
      },
    }),
    /GitHub.*closed/i
  );
  assert.equal(world.prs.get(pr.number).state, 'open');
  assert.ok(!world.prs.get(pr.number).merged_at);
  assert.equal(world.refs.get(target), pr.base);
});

test('Boss only publishes verified contributions, directly to the batch after earlier issues land', async (t) => {
  const f = await fixture(t);
  const base = addChange(f.root, 'shared.txt', 'original\n');
  const world = repositoryWorld(f.root);
  const firstBatch = await f.boss.reserveWorkBatch('first', 'first-work');
  const secondBatch = await f.boss.reserveWorkBatch('second', 'second-work');
  assert.equal(firstBatch.id, secondBatch.id);
  const contribution = { batchId: firstBatch.id, branch: firstBatch.branch, base };
  const work = (issue) => {
    const checkout = join(f.root, '.issues', issue);
    const branch = 'issue/' + issue;
    git(f.root, 'worktree', 'add', '-b', branch, checkout, base);
    addChange(checkout, 'shared.txt', issue + '\n');
    return { checkout, branch, issue, base };
  };
  const first = work('first');
  const second = work('second');
  const writes = [];
  const verified = new Set();
  const execute = world.execute;
  world.execute = (input) => {
    if (input.args[0] === 'push') {
      const [head, ref] = pushRefspec(input.args).split(':');
      assert.ok(verified.has(head), 'Factory pushed before the local checks passed.');
      writes.push(ref.slice('refs/heads/'.length));
    }
    return execute(input);
  };
  const publish = world.provider.publish;
  world.provider.publish = async function (workspace, head, details) {
    assert.ok(verified.has(head), 'Factory opened a PR before the local checks passed.');
    assert.equal(this.config.target, firstBatch.branch);
    return publish.call(this, workspace, head, details);
  };
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  world.onReady(async ({ head }) => {
    if (head.ref !== first.branch) return;
    ready.resolve();
    await release.promise;
  });
  const runs = [];
  const firstMerge = runMerge(f, world, first, 'direct-first', runs, {
    contribution,
    verifySuite({ head }) {
      verified.add(head);
      return [];
    },
  });
  await Promise.race([firstMerge, ready.promise]);
  const secondMerge = runMerge(f, world, second, 'direct-second', runs, {
    contribution,
    verifySuite({ head, workspace }) {
      assert.notEqual(workspace.base, base, 'The second contribution must contain the first.');
      assert.equal(git(workspace.checkout, 'merge-base', 'HEAD', workspace.base), workspace.base);
      if (!existsSync(join(workspace.checkout, 'test-fix.txt')))
        throw Object.assign(Error('The combined focused check failed.'), { verificationFailure: {} });
      verified.add(head);
      return [];
    },
    repair(error) {
      assert.deepEqual(writes, [first.branch]);
      assert.equal(world.prs.size, 1);
      if (error.code === 'target-conflict') {
        writeFileSync(join(second.checkout, 'shared.txt'), 'first and second\n');
        git(second.checkout, 'add', 'shared.txt');
        git(second.checkout, 'commit', '--no-edit');
      } else {
        assert.match(error.message, /combined focused check failed/);
        addChange(second.checkout, 'test-fix.txt');
      }
      return {};
    },
  });
  try {
    await waitForQueue(f, second.issue);
  } finally {
    release.resolve();
  }
  const [a, b] = await Promise.all([firstMerge, secondMerge]);
  assert.equal(a.result.batch.branch, firstBatch.branch);
  assert.equal(b.result.batch.branch, firstBatch.branch);
  assert.equal(b.result.target, a.result.revision);
  assert.deepEqual(writes, [first.branch, second.branch]);
  assert.deepEqual(world.retargeted, []);
  assert.deepEqual(
    [...world.prs.values()].map(({ base }) => base.ref),
    [firstBatch.branch, firstBatch.branch]
  );
  assert.equal(world.refs.get(target), base);
});

function writeContributionBrowserProof(input, command) {
  const output = input.environment.TIMEY_FLOW_BROWSER_OUTPUT;
  mkdirSync(output, { recursive: true });
  const screenshot = Buffer.from('Contribution browser screenshot fixture');
  const name = 'contribution.png';
  writeFileSync(join(output, name), screenshot);
  writeFileSync(
    join(output, 'results.json'),
    JSON.stringify({
      candidate: {
        revision: git(input.cwd, 'rev-parse', 'HEAD'),
        tree: git(input.cwd, 'rev-parse', 'HEAD^{tree}'),
        clean: true,
      },
      command,
      passed: true,
      results: [{ name: flowBrowserScenarioNames[command.at(-1)], passed: true }],
      files: [{ name, sha256: digest(screenshot) }],
    })
  );
  writeFileSync(input.log, 'The fixture browser scenario passed.\n');
}

for (const conflict of [true, false]) {
  const label = conflict
    ? 'Boss contribution retains repaired PR #219 Work checks through receipt and Close'
    : 'Boss contribution retains exact Metrics browser proof after a target refresh without a repair';
  test(label, async (t) => {
    const f = await fixture(t);
    const workSelector = conflict ? '--project-discuss' : '--project-navigation';
    const omitted = ['node', 'scripts/flow-browser.mjs', '--folder-delete-selection'];
    const browser = ['node', 'scripts/flow-browser.mjs', ...(conflict ? [] : ['--ci-part=1a-inbox']), workSelector];
    const notes = ['node', '--test', 'scripts/local-notes.check.mjs'];
    const failed = ['node', '--test', '--test-name-pattern=Local Notes fault', 'scripts/local-notes.check.mjs'];
    const missingLog = [
      'node',
      '--test',
      '--test-name-pattern=Unretained Local Notes',
      'scripts/local-notes.check.mjs',
    ];
    const [metrics] = metricsCommands;
    const hosted = 'Observe the protected batch contribution on the hosted runner.';
    const registry = 'scripts/browser-scenario-policy.mjs';
    const registerScenarios = (selectors) =>
      'export const flowBrowserScenarioNames = ' +
      JSON.stringify(Object.fromEntries(selectors.map((flag) => [flag, flowBrowserScenarioNames[flag]]))) +
      ';\n';
    const paths = ['scripts/factory-ui/flow-merge.mjs', 'scripts/factory-ui/flow-closure.mjs'];
    mkdirSync(join(f.root, 'scripts/factory-ui'), { recursive: true });
    addChange(f.root, registry, registerScenarios([workSelector, omitted.at(-1)]));
    for (const path of paths) addChange(f.root, path, '// common base\n');

    const world = repositoryWorld(f.root);
    const pr = pullRequest(f, world, 'retained-proof', conflict ? 219 : 413, published[0]);
    if (conflict) for (const path of paths) addChange(pr.checkout, path, '// Work-side change\n');
    const workHead = git(pr.checkout, 'rev-parse', 'HEAD');
    const workTree = git(pr.checkout, 'rev-parse', 'HEAD^{tree}');
    world.prs.get(pr.number).head.sha = workHead;
    const workProofFile = retainFixture(f.root, 'work-proof.json', { head: workHead, tree: workTree });
    const focusedTests = conflict ? [notes, failed, missingLog, browser, omitted] : [metrics, browser, omitted];
    const batch = await f.boss.reserveWorkBatch(pr.issue, 'original-work');
    if (conflict) for (const path of paths) addChange(f.root, path, '// target-side change\n');
    const comparison = addChange(f.root, registry, registerScenarios([workSelector]));
    world.refs.set(batch.branch, comparison);

    const execute = world.execute;
    world.execute = async (input) => {
      const argv = [input.command, ...input.args];
      if (argv[1] === browser[1]) {
        assert.deepEqual(argv, browser);
        writeContributionBrowserProof(input, argv);
        return '';
      }
      if (JSON.stringify(argv) === JSON.stringify(missingLog)) return '';
      if (JSON.stringify(argv) === JSON.stringify(failed)) {
        writeFileSync(input.log, 'The Local Notes fault was reproduced.\n');
        throw Object.assign(Error('Local Notes fault'), { exitCode: 1 });
      }
      if (JSON.stringify(argv) === JSON.stringify(notes)) {
        writeFileSync(input.log, 'The focused Local Notes check passed.\n');
        return '';
      }
      if (JSON.stringify(argv) === JSON.stringify(metrics)) {
        const output = input.environment.TIMEY_FOCUSED_TEST_OUTPUT;
        mkdirSync(output, { recursive: true });
        writeFileSync(join(output, 'merge-conflict-metrics.png'), 'Metrics screenshot fixture');
        writeFileSync(
          join(output, 'factory-telemetry.json'),
          JSON.stringify({ source: git(input.cwd, 'rev-parse', 'HEAD') })
        );
        writeFileSync(input.log, 'The Metrics browser assertion passed.\n');
        return '';
      }
      return execute(input);
    };
    const ready = world.provider.ready;
    world.provider.ready = async function (...args) {
      const result = await ready.apply(this, args);
      return { ...result, checks: result.checks.map((check) => ({ ...check, conclusion: 'SUCCESS' })) };
    };
    const id = 'contribution-proof';
    let repairs = 0;
    const result = await runMerge(f, world, pr, id, [], {
      contribution: { batchId: batch.id, branch: batch.branch, base: pr.base },
      workResult: { head: workHead, tree: workTree, focusedTests, hostedProof: [hosted] },
      workProofFile,
      expectedFocusedCommands: conflict ? [notes, failed, missingLog] : [metrics],
      repair(error) {
        assert.ok(conflict, error.message);
        assert.equal(error.code, 'target-conflict');
        repairs += 1;
        for (const path of paths) {
          writeFileSync(join(pr.checkout, path), '// Work and target-side changes\n');
          git(pr.checkout, 'add', '--', path);
        }
        git(pr.checkout, 'commit', '--no-edit');
        return {};
      },
    });
    assert.equal(repairs, Number(conflict));
    const receipt = evidenceJson(result, 'Candidate delivery receipt');
    const head = result.result.head;
    const tree = git(pr.checkout, 'rev-parse', 'HEAD^{tree}');
    const repairAttemptId = conflict ? id + '-repair-1' : undefined;
    assert.notEqual(tree, workTree);
    assert.equal(receipt.checks[0].conclusion, 'SUCCESS');
    const [work] = receipt.workProof.attempts;
    assert.deepEqual([work.head, work.tree, work.file.sha256], [workHead, workTree, workProofFile.sha256]);
    assert.equal(digest(readFileSync(workProofFile.path)), workProofFile.sha256);
    assert.equal(receipt.workProof.hostedProof[0].check, hosted);
    const allReplays = [...receipt.browserReplays, ...(receipt.focusedReplays ?? []), ...(receipt.bossChecks ?? [])];
    const replay = allReplays.find(({ command }) => JSON.stringify(command) === JSON.stringify(browser));
    assert.deepEqual(replay.coverage, [{ command: browser, scenarios: [flowBrowserScenarioNames[workSelector]] }]);
    assert.equal(replay.exit, 0);
    assert.equal(replay.repairAttemptId, repairAttemptId);
    assert.deepEqual([replay.candidate.head ?? replay.candidate.commit, replay.candidate.tree], [head, tree]);
    assert.equal(digest(readFileSync(replay.log.path)), replay.log.sha256);
    assert.equal(digest(readFileSync(replay.results.path)), replay.results.sha256);
    assert.equal(digest(readFileSync(replay.files[0].path)), replay.files[0].sha256);
    const metricsReplay = allReplays.find(({ command }) => JSON.stringify(command) === JSON.stringify(metrics));
    if (conflict) {
      const checks = [notes, failed, missingLog].map((check) =>
        allReplays.find(({ command }) => JSON.stringify(command) === JSON.stringify(check))
      );
      assert.deepEqual(
        checks.map(({ exit }) => exit),
        [0, 1, 0]
      );
      for (const { candidate, repairAttemptId: repairId, log } of checks) {
        assert.deepEqual([candidate.head ?? candidate.commit, candidate.tree, repairId], [head, tree, repairAttemptId]);
        if (log) assert.equal(digest(readFileSync(log.path)), log.sha256);
      }
      assert.ok(checks[0].log);
      assert.ok(checks[1].log);
      assert.equal(checks[2].log, undefined);
    } else {
      assert.deepEqual(metricsReplay.candidate, { head, tree });
      assert.equal(metricsReplay.exit, 0);
      assert.equal(metricsReplay.repairAttemptId, undefined);
      assert.equal(digest(readFileSync(metricsReplay.log.path)), metricsReplay.log.sha256);
      for (const artifact of ['factory-telemetry.json', 'merge-conflict-metrics.png']) {
        const file = metricsReplay.files.find(({ path }) => path.endsWith('/' + artifact));
        assert.equal(digest(readFileSync(file.path)), file.sha256);
      }
    }

    const close = receiptFeatureProof(
      f.root,
      result.result.deliveryReceipt,
      { head, tree },
      {
        delivered: { commit: result.result.revision, tree },
        workProof: receipt.workProof,
        boss: { checkout: pr.checkout, commands: focusedTests, receipt: {} },
      }
    );
    const verdicts = new Map(close.current.checks.map(({ command, status }) => [JSON.stringify(command), status]));
    assert.equal(verdicts.get(JSON.stringify(browser)), 'passed');
    assert.equal(verdicts.get(JSON.stringify(omitted)), 'missing');
    if (conflict) {
      assert.equal(verdicts.get(JSON.stringify(notes)), 'passed');
      assert.equal(verdicts.get(JSON.stringify(failed)), 'failed');
      assert.equal(verdicts.get(JSON.stringify(missingLog)), 'missing');
    } else {
      const metric = close.current.checks.find(({ command }) => JSON.stringify(command) === JSON.stringify(metrics));
      assert.equal(metric.status, 'passed');
      assert.deepEqual(metric.replay.files, metricsReplay.files);
    }
    assert.equal(close.outstandingHosted[0].check, hosted);
    t.diagnostic(
      JSON.stringify({
        work: { head: workHead, tree: workTree },
        candidate: { head, tree, comparison },
        repairAttemptId,
        command: replay.command,
        screenshot: replay.files[0].sha256,
        metrics: metricsReplay && { command: metricsReplay.command, files: metricsReplay.files },
        coverage: replay.coverage,
        verdicts: [...verdicts],
        hosted,
      })
    );
  });
}

test('a direct Boss contribution leaves GitHub unchanged on a failed local check and reconciles a lost PR response', async (t) => {
  const f = await fixture(t);
  const base = git(f.root, 'rev-parse', target);
  const world = repositoryWorld(f.root);
  const batch = await f.boss.reserveWorkBatch('first', 'first-work');
  const contribution = { batchId: batch.id, branch: batch.branch, base };
  const checkout = join(f.root, '.issues', 'first');
  const branch = 'issue/first';
  git(f.root, 'worktree', 'add', '-b', branch, checkout, base);
  addChange(checkout, 'shared.txt', 'contribution\n');
  const work = { checkout, branch, issue: 'first', base };
  const runs = [];
  await assert.rejects(
    runMerge(f, world, work, 'failed-local-check', runs, {
      contribution,
      verifySuite() {
        throw Object.assign(Error('The local check failed.'), { verificationFailure: {} });
      },
      repair(error) {
        throw error;
      },
    }),
    /local check failed/
  );
  assert.equal(world.prs.size, 0);
  assert.equal(world.refs.has(branch), false);

  const publish = world.provider.publish;
  world.provider.publish = async function (...args) {
    assert.equal(world.prs.size, 0, 'Factory attempted to open a second contribution PR.');
    await publish.apply(this, args);
    throw Object.assign(Error('Connection reset after PR creation'), { code: 'ECONNRESET' });
  };
  const result = await runMerge(f, world, work, 'retried-first-publication', runs, {
    contribution,
    previous: [{ id: 'failed-local-check', status: 'blocked' }],
  });
  assert.equal(world.prs.size, 1);
  assert.equal(world.prs.get(result.result.pr).base.ref, batch.branch);
  assert.equal(result.result.batch.branch, batch.branch);
});

test('direct Boss publication blocks empty changes, queue reports, and a batch that lost the Work base', async (t) => {
  const f = await fixture(t);
  const original = git(f.root, 'rev-parse', target);
  const base = addChange(f.root, 'previous.txt');
  const world = repositoryWorld(f.root);
  const batch = await f.boss.reserveWorkBatch('first', 'first-work');
  const contribution = { batchId: batch.id, branch: batch.branch, base };
  const checkout = join(f.root, '.issues', 'first');
  const branch = 'issue/first';
  git(f.root, 'worktree', 'add', '-b', branch, checkout, base);
  const work = { checkout, branch, issue: 'first', base };
  const runs = [];
  const credentials = world.provider.credentials;
  delete world.provider.credentials;
  await assert.rejects(
    runMerge(f, world, work, 'missing-contribution-app', runs, { contribution }),
    /requires configured GitHub App credentials/
  );
  assert.equal(world.refs.has(batch.branch), false);
  world.provider.credentials = credentials;
  await assert.rejects(
    runMerge(f, world, work, 'empty-contribution', runs, {
      contribution,
      previous: [{ id: 'missing-contribution-app', status: 'blocked' }],
    }),
    /No changes to publish/
  );
  const report = '.issues/20261201-report.md';
  mkdirSync(join(checkout, '.issues'));
  writeFileSync(join(checkout, report), 'Only the issue queue can publish this report.\n');
  git(checkout, 'add', '-f', report);
  git(checkout, 'commit', '-m', 'Change shared issue report');
  await assert.rejects(
    runMerge(f, world, work, 'queue-report-contribution', runs, {
      contribution,
      sharedIssues: { branch: 'issue-queue' },
      previous: [{ id: 'empty-contribution', status: 'blocked' }],
    }),
    /Shared issue reports require a separate queue PR/
  );
  world.refs.set(batch.branch, original);
  await assert.rejects(
    runMerge(f, world, work, 'missing-original-base', runs, {
      contribution,
      previous: [{ id: 'queue-report-contribution', status: 'blocked' }],
    }),
    /no longer contains the original Work base/
  );
  assert.equal(world.refs.has(branch), false);
  assert.equal(world.prs.size, 0);
  assert.equal(runs.length, 0);
});

async function current(f) {
  return (await f.boss.store.get(f.boss.key)).value;
}

function finalPullRequest(f, world, batch, number = 20) {
  const checkout = join(f.root, '.issues', batch.issue);
  const base = world.refs.get(batch.branch);
  git(f.root, 'worktree', 'add', '-b', batch.branch, checkout, base);
  world.createPR(number, batch.branch, base);
  return { issue: batch.issue, number, at: published[2], checkout, base, branch: batch.branch };
}

async function batchMergeNotices(boss) {
  const records = await bossMessages(boss.store);
  return records
    .filter(({ type }) => type === 'batch-merge')
    .flatMap((record) => bossExchange(record))
    .map(({ text }) => text);
}

test('issue refresh includes a Boss contribution without a confirmed merge', async (t) => {
  const { service } = captureFixture(t);
  const flows = createIssueFlows(service);
  t.after(() => flows.close());
  const issueId = '20261025-existing';
  const { issues } = await flows.view();
  const status = issues.find(({ id }) => id === issueId).status;
  const flow = flows.read(flows.selected(issueId));
  flow.bossContribution = { branch: 'boss/batch/pending' };
  await flows.store.save(flow, flow.revision);

  const refreshed = await flows.view();
  assert.equal(refreshed.issues.find(({ id }) => id === issueId).status, status);
  const selected = await flows.view(issueId, { selectedOnly: true });
  assert.equal(selected.issues.find(({ id }) => id === issueId).status, status);
});

test('published Merge requests integrate in order, then final Merge retests the exact combined candidate after target movement', async (t) => {
  const f = await fixture(t, { withLockfile: true });
  const world = repositoryWorld(f.root, target, ({ base }) => {
    if (base.ref === target) return new Date(Date.parse(world.prs.get(second.number).merged_at) + 900000).toISOString();
    return new Date().toISOString();
  });
  const first = pullRequest(f, world, 'first', 1, published[0]);
  const second = pullRequest(f, world, 'second', 2, published[1]);
  const parked = pullRequest(f, world, 'published-only', 3, published[2]);
  assert.deepEqual((await current(f)).queue, []);
  const runs = [];
  const firstReady = Promise.withResolvers();
  const release = Promise.withResolvers();
  world.onReady(async ({ number }) => {
    if (number !== first.number) return;
    firstReady.resolve();
    await release.promise;
  });
  const firstMerge = runMerge(f, world, first, 'first-merge', runs, { signal: t.signal });
  await Promise.race([firstReady.promise, firstMerge]);
  const secondQueued = Promise.withResolvers();
  const secondMerge = runMerge(f, world, second, 'second-merge', runs, {
    signal: t.signal,
    onProgress(message) {
      if (message.startsWith('Waiting for the Boss delivery slot:')) secondQueued.resolve();
    },
  });
  const queueTimeout = setTimeout(() => secondQueued.reject(Error('Merge did not request its delivery slot.')), 60_000);
  try {
    await Promise.race([secondQueued.promise, secondMerge]);
    assert.deepEqual(
      (await current(f)).queue.map(({ issue }) => issue),
      ['first', 'second']
    );
  } finally {
    clearTimeout(queueTimeout);
    release.resolve();
  }
  const [a, b] = await Promise.all([firstMerge, secondMerge]);
  assert.equal(a.summary, 'Integrated into the Boss batch.');
  assert.equal(b.summary, a.summary);
  const pendingTiming = bossTimingTrace(b);
  const [pending] = pendingTiming.bossDelivery;
  assert.equal(pending.issueId, second.issue);
  assert.equal(pending.contribution.revision, b.result.revision);
  assert.equal(pending.delivery, null);
  const batchEntry = world.prs.get(second.number).merged_at;
  assert.equal(pending.batchToTarget.startedAt, batchEntry);
  assert.equal(pending.batchToTarget.finishedAt, null);
  assert.equal(pending.batchToTarget.elapsedMs, null);
  assert.match(pending.batchToTarget.unknown, /missing start or finish/);
  const granted = pendingTiming.intervals.find(({ phase }) => phase === 'boss-slot-granted');
  const waiting = pendingTiming.intervals.find(({ phase }) => phase === 'boss-slot-wait');
  const firstWait = pendingTiming.intervals.find(({ phase }) => phase === 'boss-slot-state');
  assert.equal(firstWait?.ownerIssue, first.issue);
  assert.equal(firstWait.operation, 'another Merge');
  assert.ok(firstWait.queuedAt && firstWait.changedAt);
  assert.equal(pending.slotWait.startedAt, waiting.startedAt);
  assert.equal(pending.slotWait.finishedAt, granted.startedAt);
  assert.ok(pending.slotWait.finishedAt <= batchEntry);
  assert.equal(pending.slotWait.elapsedMs, Date.parse(granted.startedAt) - Date.parse(waiting.startedAt));
  assert.ok(pending.slotWait.elapsedMs > 0);
  const integratedFlow = { target: { branch: target }, blocks: [], merged: a.result };
  const pendingContribution = await f.boss.contribution(first.issue);
  assert.equal(resolvedDelivery(integratedFlow, pendingContribution), undefined);
  const integrated = mergedIssueState(integratedFlow, pendingContribution);
  assert.equal(integrated.readOnly, true);
  assert.equal(integrated.batchDeliveryPending, true);
  assert.match(integrated.readOnlyReason, /Delivery is pending/);
  assert.equal(mergedIssueState(integratedFlow, a.result.batch).batchDeliveryPending, true);
  assert.equal(world.prs.get(parked.number).base.ref, target);
  const [batch] = (await current(f)).batches;
  assert.equal(batch.sealedAt, undefined);
  assert.deepEqual(Object.keys(batch.included), ['first', 'second']);
  const snapshotService = {
    root: f.root,
    projectStores: { readIssue: async () => ({ flow: { blocks: [] }, report: '', number: 385 }) },
  };
  const contributions = await bossContributionSnapshot(snapshotService, batch);
  assert.deepEqual(
    contributions.map(({ requirements }) => requirements.map(({ command }) => command)),
    [[testCommand], [testCommand]],
    'Landing preserves receipt commands before the child Merge result is saved.'
  );
  assert.ok(!batch.delivery);
  assert.ok(
    Object.values(batch.included).every(
      ({ revision }) => git(f.root, 'merge-base', revision, world.refs.get(batch.branch)) === revision
    )
  );
  const finalPR = finalPullRequest(f, world, batch);
  const catalogKey = 'catalog/' + batch.issue;
  await f.boss.store.commit(
    'fixture-batch-issue',
    [{ key: catalogKey, revision: null }],
    [{ key: catalogKey, value: { id: batch.issue, number: 123, state: 'active' } }]
  );
  const batchLink = `[Boss batch · ${batch.id.slice(0, 8)} Issue #123](/?issue=${batch.issue})`;
  const mergeLinks =
    '\n\nIncluded issues: [first](/?issue=first), [second](/?issue=second)' +
    '\n\n[PR #20](https://github.com/fixture/disposable/pull/20)';
  const startNotice = batchLink + ' merge started.' + mergeLinks;
  const endNotice = batchLink + ' merge finished.' + mergeLinks;
  const restarted = { ...f, boss: await f.reopen() };
  assert.equal((await restarted.boss.batch(batch.issue)).branch, batch.branch);
  assert.deepEqual(await batchMergeNotices(restarted.boss), []);
  world.onReady(async ({ number }) => {
    if (number !== finalPR.number || runs.filter(({ kind }) => kind === 'full').length !== 1) return;
    const sealed = await restarted.boss.batch(batch.issue);
    assert.ok(sealed.sealedAt);
    assert.equal(sealed.reason, 'drain');
    assert.deepEqual(sealedBatchMembership(sealed), batch.included);
    const sealedProof = await bossContributionSnapshot(snapshotService, sealed);
    assert.deepEqual(
      sealedProof.map(({ id, requirements }) => ({ id, requirements })),
      contributions.map(({ id, requirements }) => ({ id, requirements }))
    );
    assert.deepEqual(await batchMergeNotices(restarted.boss), [startNotice]);
    world.refs.set(target, addChange(f.root, 'late-target.txt'));
    world.onReady(null);
  });
  const interrupted = new AbortController();
  const compatibility = [];
  world.afterMerge(({ number }) => {
    if (number !== finalPR.number) return;
    interrupted.abort();
    throw interrupted.signal.reason;
  });
  await assert.rejects(
    runMerge(restarted, world, finalPR, 'final-merge', runs, {
      batch,
      signal: interrupted.signal,
      verifySuite: passingFullSuite,
      verifyCompatibility(head) {
        assert.ok(!runs.some((run) => run.kind === 'full' && run.head === head));
        compatibility.push(head);
      },
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      const { intervals } = JSON.parse(readFileSync(error.evidence.find(({ key }) => key === 'mergeTiming').path));
      const repairReady = intervals.find(({ phase }) => phase === 'repair-pr-readiness');
      const publication = intervals.find(({ phase, pr }) => phase === 'publication' && pr === repairReady.pr);
      const checked = intervals.filter(({ phase }) => phase === 'boss-compatibility');
      assert.deepEqual(
        checked.map(({ revision }) => revision),
        compatibility
      );
      for (const { revision, startedAt } of checked) {
        const available = intervals.find(
          (entry) => entry.phase === 'candidate-available' && entry.revision === revision
        );
        assert.ok(available.finishedAt <= startedAt);
      }
      assert.ok(
        checked.some(
          ({ revision, finishedAt }) => revision === repairReady.revision && finishedAt <= publication.startedAt
        )
      );
      assert.equal(repairReady.attemptId, 'final-merge');
      assert.equal(publication.revision, repairReady.revision);
      assert.equal(publication.tree, repairReady.tree);
      assert.ok(intervals.some(({ phase, revision }) => phase === 'push' && revision === repairReady.revision));
      return true;
    }
  );
  assert.equal((await restarted.boss.contribution(first.issue)).status, 'Integrated');
  assert.ok((await current(restarted)).writes['final-merge'].tested);
  const resumed = { ...f, boss: await f.reopen() };
  assert.deepEqual(await batchMergeNotices(resumed.boss), [startNotice]);
  world.afterMerge(() => assert.fail('The resumed operation tried to merge the same PR twice.'));
  const final = await runMerge(resumed, world, finalPR, 'final-resume', runs, {
    batch,
    previous: [{ id: 'final-merge', status: 'stopped' }],
  });
  assert.equal(final.result.pr, finalPR.number);
  const repair = [...world.prs.values()].find(({ head }) => head.ref.startsWith('boss/repair/'));
  assert.equal(repair?.base.ref, batch.branch);
  assert.ok(repair.merged_at);
  assert.equal(final.result.head, repair.merge_commit_sha);
  assert.equal(world.prs.size, 5);
  assert.deepEqual(world.dependencyInstalls, [second.checkout, finalPR.checkout]);
  const stored = await resumed.boss.batch(batch.issue);
  assert.equal((await restarted.boss.contribution(first.issue)).status, 'Delivered');
  assert.equal((await restarted.boss.contribution(second.issue)).status, 'Delivered');
  const deliveredContribution = await resumed.boss.contribution(first.issue);
  assert.equal(resolvedDelivery(integratedFlow, deliveredContribution)?.revision, stored.delivery.revision);
  assert.equal(resolvedDelivery(integratedFlow, { ...deliveredContribution, issue: 'another-batch' }), undefined);
  assert.equal(resolvedDelivery(integratedFlow, { ...deliveredContribution, status: 'Deferred' }), undefined);
  const batchFlow = { target: { branch: target }, blocks: [], bossBatch: batch.id, merged: final.result };
  assert.equal(resolvedDelivery(batchFlow)?.revision, stored.delivery.revision);
  const { branch: _branch, mergedAt: _mergedAt, ...legacyDelivery } = stored.delivery;
  batchFlow.merged = { ...final.result, batchDelivery: legacyDelivery };
  assert.equal(resolvedDelivery(batchFlow)?.revision, stored.delivery.revision);
  const { branch: _finalBranch, ...legacyFinalMerge } = batchFlow.merged;
  batchFlow.merged = { ...legacyFinalMerge, mergeOrigin: 'factory-confirmed' };
  batchFlow.destination = { branch: target, pr: final.result.pr };
  assert.equal(resolvedDelivery(batchFlow)?.revision, stored.delivery.revision);
  const delivered = mergedIssueState(integratedFlow, deliveredContribution);
  assert.equal(delivered.batchDeliveryPending, false);
  assert.equal(delivered.readOnly, true);
  assert.match(delivered.readOnlyReason, /Close it when ready/);
  assert.deepEqual(
    runs.map(({ kind }) => kind),
    ['focused', 'focused', 'full', 'full']
  );
  assert.equal(stored.delivery.tested.commit, final.result.head);
  assert.equal(stored.delivery.tested.verificationCommit, runs.at(-1).head);
  assert.equal(stored.delivery.merge.tree, runs.at(-1).tree);
  assert.equal(stored.delivery.revision, world.refs.get(target));
  assert.deepEqual(stored.delivery.merge.parents, [runs.at(-1).base, final.result.head]);
  assert.deepEqual(final.result.batchDelivery, stored.delivery);
  const finalTiming = bossTimingTrace(final);
  const deliveredTiming = finalTiming.bossDelivery.find(({ issueId }) => issueId === second.issue);
  assert.equal(deliveredTiming.batchIssueId, batch.issue);
  assert.equal(deliveredTiming.contribution.receiptSha256, b.result.deliveryReceipt.sha256);
  assert.deepEqual(deliveredTiming.slotWait, pending.slotWait);
  assert.deepEqual(deliveredTiming.delivery, {
    pr: final.result.pr,
    revision: stored.delivery.revision,
    branch: target,
  });
  assert.deepEqual(deliveredTiming.batchToTarget, {
    startedAt: batchEntry,
    finishedAt: world.prs.get(finalPR.number).merged_at,
    elapsedMs: 900000,
  });
  assert.deepEqual(JSON.parse(readFileSync(final.result.deliveryReceipt.path)).bossDelivery, finalTiming.bossDelivery);
  t.diagnostic(JSON.stringify({ runnerRevision: finalTiming.runnerRevision, pending, delivered: deliveredTiming }));
  const notices = await batchMergeNotices(resumed.boss);
  assert.deepEqual(notices, [startNotice, endNotice]);
  t.diagnostic(
    JSON.stringify({
      integrated: batch.included,
      parked: parked.number,
      batch: batch.issue,
      runs,
      delivery: stored.delivery,
      notices,
    })
  );
});

function bossTimingTrace(outcome) {
  const file = outcome.evidence.find(({ key }) => key === 'mergeTiming');
  const content = readFileSync(file.path);
  assert.equal(digest(content), file.sha256);
  return JSON.parse(content);
}

test('Final Boss Merge waits for human action when target approvals are required or unknown', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const contribution = pullRequest(f, world, 'approval-policy', 1, published[0]);
  await runMerge(f, world, contribution, 'integrate', []);
  assert.deepEqual(world.approvalPolicyReads, [], 'Contribution merges keep their existing gates.');

  const [batch] = (await current(f)).batches;
  const pr = finalPullRequest(f, world, batch);
  const requests = [];
  const options = { batch, autoRestart: { enqueue: (request) => requests.push(request) } };
  const base = world.refs.get(target);
  const { approvalPolicy } = world;
  const reviews = {
    required_approving_review_count: 0,
    require_last_push_approval: false,
    require_code_owner_review: false,
  };
  const rule = (parameters) => ({ type: 'pull_request', parameters: { ...reviews, ...parameters } });
  const classic = (count) => ({
    required_pull_request_reviews: { required_approving_review_count: count, require_code_owner_reviews: false },
  });
  const cases = [
    ['ruleset', { rules: [[], [rule({ required_approving_review_count: 1 })]] }, /requires approval/],
    ['code-owner', { rules: [[rule({ require_code_owner_review: true })]] }, /requires approval/],
    ['last-push', { rules: [[rule({ require_last_push_approval: true })]] }, /requires approval/],
    ['team', { rules: [[rule({ required_reviewers: [{ minimum_approvals: 1 }] })]] }, /requires approval/],
    ['classic', { classic: classic(1), rules: [[]] }, /requires approval/],
    ['missing', { error: Object.assign(Error('Not found'), { githubStatus: 404 }) }, /Could not confirm/],
    ['malformed', { error: null, rules: [[{ type: 'pull_request' }]] }, /Could not confirm/],
  ];
  for (const [id, settings, message] of cases) {
    Object.assign(approvalPolicy, settings);
    const outcome = await runMerge(f, world, pr, id, [], options);
    assert.equal(outcome.status, 'blocked');
    assert.match(outcome.summary, message);
    assert.equal(outcome.result.pr, pr.number);
    assert.ok(outcome.result.deliveryReceipt);
    assert.equal(world.prs.get(pr.number).state, 'open');
    assert.equal(world.refs.get(target), base);
    const saved = await current(f);
    assert.deepEqual(saved.writes, {});
    assert.equal(saved.batches[0].delivery, undefined);
    assert.deepEqual(requests, []);
  }

  Object.assign(approvalPolicy, {
    classic: classic(0),
    rules: [[rule({ required_reviewers: [{ minimum_approvals: 0 }] })]],
  });
  const delivered = await runMerge(f, world, pr, 'approved-policy', [], options);
  assert.equal(delivered.result.revision, world.refs.get(target));
  assert.ok(delivered.result.deliveryReceipt);
  assert.equal(requests.length, 1);
  assert.equal(world.approvalPolicyReads.length, (cases.length + 1) * 2);
});

test('Auto-restart receives only confirmed Boss target merges, including one-item and multi-item batches', async (t) => {
  for (const count of [1, 2]) {
    const f = await fixture(t);
    const world = repositoryWorld(f.root);
    const requests = [];
    const autoRestart = { enqueue: (request) => requests.push(request) };
    const options = { autoRestart };
    const contributions = Array.from({ length: count }, (_, index) =>
      pullRequest(f, world, 'contribution-' + index, index + 1, published[index])
    );
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    world.onReady(async ({ number }) => {
      if (number === contributions[0].number) {
        started.resolve();
        await release.promise;
      }
    });
    const first = runMerge(f, world, contributions[0], 'first', [], options);
    await Promise.race([started.promise, first]);
    const second = count === 2 ? runMerge(f, world, contributions[1], 'second', [], options) : null;
    if (second) await waitForQueue(f, contributions[1].issue);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(requests, [], 'Partial merges to the batch branch do not request a restart.');

    const [batch] = (await current(f)).batches;
    assert.equal(Object.keys(batch.included).length, count);
    const pr = finalPullRequest(f, world, batch);
    const prepared = await runMerge(f, world, pr, 'prepare-only', [], { ...options, batch, prepareMerge: true });
    assert.equal(prepared.status, 'blocked');
    assert.equal(world.prs.get(pr.number).state, 'open');
    assert.deepEqual(requests, [], 'An open, checked PR does not request a restart.');

    const merge = world.provider.merge;
    world.provider.merge = async () => {
      throw Error('Fixture GitHub refused the merge.');
    };
    await assert.rejects(runMerge(f, world, pr, 'refused', [], { ...options, batch }), /refused the merge/);
    assert.deepEqual(requests, [], 'A failed merge does not request a restart.');
    world.provider.merge = merge;

    const result = await runMerge(f, world, pr, 'delivered', [], {
      ...options,
      batch,
      previous: [{ id: 'refused', status: 'failed' }],
    });
    assert.equal(result.result.revision, world.refs.get(target));
    assert.deepEqual(requests, [
      {
        branch: target,
        repository,
        remote: 'origin',
        id: 'delivered',
        source: 'batch',
        trigger: batch.id,
        revision: result.result.revision,
        delivery: {
          pr: pr.number,
          issues: [
            { id: batch.issue, title: 'Disposable Boss issue' },
            ...contributions.map(({ issue }) => ({ id: issue, title: issue })),
          ],
        },
      },
    ]);
    const observed = await runMerge(f, world, pr, 'observe-merged', [], { ...options, batch });
    assert.equal(observed.result.alreadyMerged, true);
    assert.equal(requests.length, 1, 'Observing an already merged PR does not request another restart.');
    t.diagnostic(
      JSON.stringify({
        contributions: count,
        openPR: 'no restart',
        failed: 'no restart',
        partial: 'no restart',
        alreadyMerged: 'no restart',
        request: requests[0],
      })
    );
  }
});

test('a confirmed final Boss PR completes Merge without rerunning the local suite', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const contribution = pullRequest(f, world, 'first', 1, published[0]);
  await runMerge(f, world, contribution, 'integrate-first', []);
  const [batch] = (await current(f)).batches;
  const finalPR = finalPullRequest(f, world, batch);
  const { revision } = await world.provider.merge(finalPR.number, finalPR.base, {
    beforeMerge: async () => {},
    requireFreshTarget: true,
  });
  const runs = [];
  const observed = await runMerge(f, world, finalPR, 'observe-external-merge', runs, {
    batch,
    verifyLocal: () => assert.fail('Merge ran local verification after GitHub confirmed delivery.'),
    verifyCompatibility: () => assert.fail('Merge ran compatibility checks after delivery.'),
  });
  assert.deepEqual(runs, []);
  assert.equal(observed.result.revision, revision);
  assert.equal(observed.result.alreadyMerged, true);
  const delivery = (await f.boss.batch(batch.issue)).delivery;
  assert.equal(delivery.pr, finalPR.number);
  assert.equal(delivery.revision, revision);
  assert.equal(delivery.branch, target);
  assert.equal(delivery.mergedAt, world.prs.get(finalPR.number).merged_at);
  assert.equal(delivery.tested, undefined);
  assert.equal((await f.boss.contribution(contribution.issue)).status, 'Delivered');
});

for (const mode of ['single', 'sequential', 'stacked']) {
  test(`Boss merges a ${mode} master directly into number_2 under the delivery slot`, async (t) => {
    const f = await fixture(t);
    const world = repositoryWorld(f.root);
    const pr = pullRequest(f, world, 'master', 1, published[0]);
    const group = { children: [{ id: 'child', title: 'Child', wording: 'Do the work' }] };
    if (mode !== 'single') group[mode] = true;
    const workResult = { focusedTests: [testCommand] };
    if (mode === 'stacked')
      workResult.stackedVerification = {
        head: git(pr.checkout, 'rev-parse', 'HEAD'),
        target: pr.base,
        children: ['child'],
      };
    const requests = [];
    world.onReady(async () => {
      assert.equal((await current(f)).holder, 'master-merge');
    });
    const { result } = await runMerge(f, world, pr, 'master-merge', [], {
      group,
      workResult,
      autoRestart: { enqueue: (request) => requests.push(request) },
    });
    assert.equal(result.revision, world.refs.get(target));
    assert.equal(world.prs.get(pr.number).base.ref, target);
    assert.deepEqual(world.retargeted, []);
    assert.equal(await f.boss.contribution(pr.issue), undefined);
    assert.equal((await current(f)).holder, null);
    assert.equal(requests[0].revision, result.revision);
  });
}

test('Auto-restart names the issue and exact revision of a confirmed direct Boss merge', async (t) => {
  const destination = 'dev';
  const f = await fixture(t, { destination });
  const world = repositoryWorld(f.root, destination);
  const pr = pullRequest(f, world, 'direct-issue', 1, published[0]);
  const requests = [];
  const outcome = await runMerge(f, world, pr, 'direct-issue-merge', [], {
    autoRestart: { enqueue: (request) => requests.push(request) },
  });
  assert.equal(outcome.result.revision, world.refs.get(destination));
  const { intervals } = bossTimingTrace(outcome);
  const released = intervals.find((row) => row.phase === 'boss-slot-release');
  const reported = intervals.find((row) => row.phase === 'boss-result-recording');
  assert.ok(Date.parse(released.finishedAt) <= Date.parse(reported.startedAt));
  assert.equal((await current(f)).holder, null);
  assert.deepEqual(requests, [
    {
      id: 'direct-issue-merge',
      source: 'issue',
      trigger: pr.issue,
      repository,
      branch: destination,
      remote: 'origin',
      revision: outcome.result.revision,
      delivery: { pr: pr.number, issues: [{ id: pr.issue, title: 'Disposable Boss issue' }] },
    },
  ]);
});

test('Merge stops before a GitHub write when Boss coordination storage is missing', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const pr = pullRequest(f, world, 'missing-store', 1, published[0]);
  const before = world.refs.get(target);
  await assert.rejects(
    runMerge(f, world, pr, 'missing-store', [], {
      projectStores: {},
      autoRestart: { enqueue: () => assert.fail('A blocked merge requested Auto-restart.') },
    }),
    /Merge requires Boss coordination/
  );
  assert.equal(world.refs.get(target), before);
  assert.deepEqual(world.retargeted, []);
});

async function integrateRecoveryBatch(f, world, ids, runs) {
  const issues = ids.map((id, i) => pullRequest(f, world, id, i + 1, published[i]));
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  world.onReady(async ({ number }) => {
    if (number !== issues[0].number) return;
    ready.resolve();
    await release.promise;
  });
  const first = runMerge(f, world, issues[0], 'prepare-' + issues[0].issue, runs);
  await Promise.race([ready.promise, first]);
  const rest = [];
  for (const issue of issues.slice(1)) {
    rest.push(runMerge(f, world, issue, 'prepare-' + issue.issue, runs));
    await waitForQueue(f, issue.issue);
  }
  release.resolve();
  await Promise.all([first, ...rest]);
  world.onReady(null);
  const [batch] = (await current(f)).batches;
  return { issues, batch, finalPR: finalPullRequest(f, world, batch) };
}

async function batchRecoveryStores(root, runnerId) {
  const options = { root, projectId: 'batch' };
  const artifacts = await openArtifactStore({ id: 'artifacts', kind: 'files' }, options);
  const issues = await openIssueStore({ id: 'issues', kind: 'files' }, { ...options, artifacts });
  const records = recordStore(await openFilesRecords({ id: 'coordination' }, options), artifacts);
  return createProjectStores({ ...options, runnerId, records, artifacts, issueStores: { issues } });
}

test('Boss recovers an interrupted final Merge reservation without sealing the batch', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['child'], []);
  const original = await batchRecoveryStores(f.root, 'waiting-original');
  const context = mergeContext(f, finalPR, 'waiting-merge', { batch });
  const { issueId } = context.flow;
  await original.importIssue({
    id: issueId,
    storeId: 'issues',
    operationId: 'import-waiting-batch',
    report: `---\nid: ${issueId}\ntitle: Waiting batch\nstate: backlog\n---\n\nBatch recovery fixture.\n`,
    flow: { ...context.flow, revision: 1, workspace: finalPR, blocks: [{ ...context.block, attempts: [] }] },
  });
  const { owner } = await original.beginAttempt({
    issueId,
    blockId: context.block.id,
    attempt: context.attempt,
    expectedRevision: 1,
    operationId: 'admit-waiting-batch',
  });
  await f.boss.admission('another-contribution', 'active-contribution');
  assert.equal(await f.boss.admission(issueId, owner.attemptId, undefined, batch.id), false);
  const replacement = await batchRecoveryStores(f.root, 'waiting-replacement');
  const service = {
    root: f.root,
    projectStores: replacement,
    ownServer() {},
    flows: {
      active: new Map(),
      service: { root: f.root },
      deliveryProvider: () => ({ config: { repository } }),
    },
  };
  const view = await recoverOwnership(service, {
    issueId,
    attemptId: owner.attemptId,
    runnerId: owner.runnerId,
    ownerToken: owner.token,
    operationId: 'recover-waiting-batch',
    confirmed: true,
    reason: 'Confirmed the runner stopped before the Boss delivery slot was granted.',
  });
  assert.equal(view.ownership, null);
  assert.equal((await f.boss.batch(issueId)).sealedAt, undefined);
  assert.equal((await current(f)).holder, 'active-contribution');
  assert.equal((await current(f)).queue.find(({ attempt }) => attempt === owner.attemptId).state, 'paused');
  await f.boss.finish('active-contribution');
  assert.equal(await f.boss.admission(issueId, 'replacement-merge', undefined, batch.id), true);
  assert.ok((await f.boss.batch(issueId)).sealedAt);
});

test('Boss batch Merge recovers its exact claim after a suite outage and runner replacement', async (t) => {
  for (const mode of [
    'finish receipt',
    'proven interruption',
    'confirmed landing',
    'ambiguous outcome and operator holds',
  ]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t);
      const world = repositoryWorld(f.root);
      const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['child'], []);
      const original = await batchRecoveryStores(f.root, 'outage-original');
      const context = mergeContext(f, finalPR, 'outage-merge', { batch });
      const { issueId } = context.flow;
      const flow = { ...context.flow, revision: 1, workspace: finalPR };
      flow.blocks = [{ ...context.block, attempts: [] }];
      await original.importIssue({
        id: issueId,
        storeId: 'issues',
        operationId: 'import-outage-batch',
        report: `---\nid: ${issueId}\ntitle: Interrupted batch\nstate: backlog\n---\n\nBatch recovery fixture.\n`,
        flow,
      });
      const { owner } = await original.beginAttempt({
        issueId,
        blockId: context.block.id,
        attempt: context.attempt,
        expectedRevision: 1,
        operationId: 'admit-outage-batch',
      });

      const controller = new AbortController();
      const enteredSuite = Promise.withResolvers();
      const merge = runMerge(f, world, finalPR, owner.attemptId, [], {
        batch,
        projectStores: original,
        signal: controller.signal,
        verifySuite: ({ workspace, folder }) => {
          mkdirSync(folder, { recursive: true });
          return executeCommand({
            command: process.execPath,
            args: ['-e', 'console.log("suite started"); setInterval(() => {}, 1000)'],
            cwd: workspace.checkout,
            log: join(folder, 'interrupted-suite.log'),
            signal: controller.signal,
            onProgress: () => enteredSuite.resolve(),
          });
        },
      });
      t.after(() => controller.abort());
      await Promise.race([merge, enteredSuite.promise]);
      assert.equal((await current(f)).holder, owner.attemptId);
      const disconnected = async () => {
        throw Object.assign(Error('Coordination disconnected during the suite.'), { code: 'STORE_UNAVAILABLE' });
      };
      original.coordination.get = disconnected;
      original.coordination.commit = disconnected;
      controller.abort();
      await assert.rejects(merge, { name: 'AbortError' });
      assert.equal((await current(f)).holder, owner.attemptId);

      const other = await batchRecoveryStores(f.root, 'outage-replacement');
      const claimKey = 'claims/' + issueId;
      const finishId = 'finish-' + owner.attemptId;
      const saved = () => other.readIssue(issueId).then(({ flow }) => flow);
      assert.equal((await saved()).blocks[0].attempts[0].status, 'running');
      assert.equal((await other.coordination.get(claimKey)).value.token, owner.token);
      const autoplay = new Map();
      const service = {
        root: f.root,
        projectStores: other,
        ownServer() {},
        flows: { active: new Map(), autoplay, service: { root: f.root }, deliveryProvider: () => world.provider },
      };
      const pr = world.prs.get(finalPR.number);
      const input = {
        issueId,
        attemptId: owner.attemptId,
        runnerId: owner.runnerId,
        ownerToken: owner.token,
        operationId: 'interrupted-batch',
        confirmed: true,
        reason: 'Observed the suite process exit and checked the outstanding Git and GitHub operations.',
      };
      if (mode === 'finish receipt') {
        await other.coordination.operation(finishId, 'finish-attempt', {
          owner,
          result: { status: 'failed', summary: 'The exact saved suite result.' },
        });
        service.flows.deliveryProvider = () =>
          assert.fail('Recovery queried GitHub before handling the finish receipt.');
      }
      if (mode === 'confirmed landing') {
        const head = pr.head.sha;
        const identity = {
          pr: pr.number,
          branch: target,
          head,
          target: world.refs.get(target),
          tested: { commit: head, tree: git(f.root, 'rev-parse', head + '^{tree}') },
        };
        const reconnected = await batchRecoveryStores(f.root, owner.runnerId);
        const writer = new BossDelivery(reconnected.coordination, repository, target);
        await writer.grant(owner.attemptId, identity);
        await writer.markWrite(owner.attemptId, identity);
        const landed = await world.provider.merge(pr.number, head, { beforeMerge() {}, requireFreshTarget: true });
        const view = await recoverOwnership(service, input);
        assert.equal(view.merged, true);
        assert.equal(view.ownership, null);
        assert.equal(view.canRestart, false);
        assert.equal((await f.boss.batch(issueId)).delivery.revision, landed.revision);
        assert.equal((await current(f)).holder, null);
        assert.equal((await current(f)).writes[owner.attemptId], undefined);
        const recovered = await saved();
        const attempt = recovered.blocks[0].attempts[0];
        const manifest = (await other.coordination.get('evidence/' + issueId)).value;
        const receipt = manifest.files.filter(({ path }) => path === attempt.result.deliveryReceipt.path);
        assert.equal(receipt.length, 1);
        assert.deepEqual(receipt[0].attemptIds, [owner.attemptId]);
        assert.equal(attempt.result.target, identity.target);
        assert.equal(attempt.mergeTimingTail.at(-1).phase, 'result-confirmation');
        await recoverOwnership(service, input);
        assert.equal((await saved()).revision, recovered.revision);
        return;
      }
      if (mode.startsWith('ambiguous')) {
        await assert.rejects(recoverOwnership(service, { ...input, confirmed: false }), {
          code: 'STORE_RECOVERY_CONFIRMATION',
        });
        pr.state = 'closed';
        await assert.rejects(recoverOwnership(service, input), /PR outcome is uncertain/);
        pr.state = 'open';
        autoplay.set(issueId, { userPaused: true });
        await assert.rejects(recoverOwnership(service, input), { code: 'STORE_RECOVERY_HELD' });
        autoplay.clear();
        const fixer = createFixerRuntime(service, { generation: 'before-restart' });
        fixer.control(issueId, 'pause');
        service.fixer = createFixerRuntime(service, { generation: 'after-restart' });
        await assert.rejects(recoverOwnership(service, input), { code: 'STORE_RECOVERY_HELD' });
        service.fixer.control(issueId, 'play');
        await other.requestStop({
          issueId,
          attemptId: owner.attemptId,
          ownerToken: owner.token,
          operationId: 'stop-merge',
        });
        await assert.rejects(recoverOwnership(service, input), { code: 'STORE_RECOVERY_HELD' });
        const currentFlow = await saved();
        await assert.rejects(
          other.beginAttempt({
            issueId,
            blockId: context.block.id,
            attempt: { id: 'blocked-retry' },
            expectedRevision: currentFlow.revision,
            operationId: 'blocked-retry',
          }),
          { code: 'STORE_CLAIMED' }
        );
        assert.equal(currentFlow.blocks[0].attempts[0].status, 'running');
        assert.equal((await other.coordination.get(claimKey)).value.token, owner.token);
        assert.equal((await current(f)).holder, owner.attemptId);
        return;
      }
      assert.equal((await recoverOwnership(service, input)).ownership, null);
      const recovered = await saved();
      assert.equal(recovered.blocks[0].attempts[0].status, mode === 'finish receipt' ? 'failed' : 'uncertain');
      if (mode === 'finish receipt') {
        assert.equal(recovered.blocks[0].attempts[0].summary, 'The exact saved suite result.');
        assert.equal((await other.coordination.get('operations/' + finishId)).value.status, 'confirmed');
      } else {
        assert.ok(recovered.blocks[0].attempts[0].reconciledAt);
        assert.equal((await current(f)).holder, null);
      }
      const retry = await other.beginAttempt({
        issueId,
        blockId: context.block.id,
        attempt: { id: 'guarded-retry' },
        expectedRevision: recovered.revision,
        operationId: 'guarded-retry',
      });
      const replay = await recoverOwnership(service, input);
      assert.equal(replay.ownership.ownerToken, retry.owner.token);
      assert.equal((await saved()).revision, recovered.revision + 1);
    });
  }
});

function disposableSuite(fails, failureKind = 'assertion') {
  return ({ head, tree, folder, workspace, commands }) => {
    if (commands) return [];
    mkdirSync(folder, { recursive: true });
    const path = join(folder, 'verification.json');
    const passed = !fails(workspace.checkout);
    writeFileSync(
      path,
      JSON.stringify({
        revision: head,
        snapshot_tree: tree,
        base: workspace.base,
        checks: [
          {
            name: 'combined fixture assertion',
            command: ['node', 'fixture.mjs'],
            passed,
            ...(!passed && { failureKind }),
          },
        ],
      })
    );
    const evidence = [{ path, key: 'report', label: 'Disposable full suite' }];
    if (!passed)
      throw Object.assign(Error('The disposable combined check failed.'), {
        evidence,
        verificationFailure: { summaries: [path] },
      });
    return evidence;
  };
}

function passingFullSuite({ head, tree, workspace }, amend = () => {}) {
  const { checkout, base } = workspace;
  const directory = join(checkout, '.issues', 'evidence', 'test-suite-' + head + '-' + base);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'stack-summary.json');
  const changed = git(checkout, 'diff', '--name-only', base, head).split('\n').filter(Boolean);
  const at = new Date().toISOString();
  const completion = { passed: true, startedAt: at, finishedAt: at };
  const checks = fixtureSuiteCommands(checkout, base, changed).map(([name, ...command]) => {
    const log = join(directory, name + '.log');
    writeFileSync(log, 'Disposable verification completed\n');
    const preflight = bossBrowserChecks.some(([check]) => check === name);
    return {
      name,
      command,
      log,
      ...completion,
      ...(command[0] === 'skipped' ? { skipped: true } : { exit: 0 }),
      ...(preflight && { expectedCases: ['fixture scenario'], runnerCommand: command }),
      ...((name === 'browser' || preflight) && {
        artifacts: [fixtureBrowserArtifact(directory, name, command, head, tree)],
      }),
    };
  });
  const report = {
    revision: head,
    base,
    snapshot_tree: tree,
    checkpoint: 'verification',
    snapshot: 'working-tree',
    invocation: [
      process.execPath,
      fileURLToPath(new URL('./verify.mjs', import.meta.url)),
      '--base',
      base,
      '--boss-browser-preflight',
    ],
    changed_files: changed,
    checks,
    phases: ['snapshot', 'execution-preflight'].map((name) => ({ name, ...completion })),
    ...completion,
  };
  amend(report);
  writeFileSync(path, JSON.stringify(report));
  return [{ path, key: 'report', label: 'Verification summary' }];
}

function fixtureBrowserArtifact(directory, name, command, head, tree) {
  const folder = join(directory, name, 'flow');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'results.json');
  const contents = JSON.stringify({
    candidate: { revision: head, tree },
    command: ['node', ...command.slice(1)],
    passed: true,
    results: fixtureBrowserCases(name, command).map((name) => ({
      name,
      passed: true,
    })),
  });
  writeFileSync(path, contents);
  return { path, sha256: digest(contents) };
}

function fixtureBrowserCases(name, command) {
  if (name === 'browser') return flowBrowserSmokeCases;
  if (name === 'boss-merge-browser') return command.map((arg) => flowBrowserScenarioNames[arg]).filter(Boolean);
  return ['fixture scenario'];
}

function fixtureSuiteCommands(checkout, base, changed) {
  const bin = (name) => join(checkout, 'node_modules', '.bin', name);
  const enforceFallow = ['1', 'true'].includes(process.env.TIMEY_FALLOW_ENFORCE);
  const scope = changed.length ? [fallowAuditScope(changed)] : ['--gate', 'all'];
  return [
    ...(changed.length ? [['format-changed', bin('vp'), 'fmt', '--check', ...formatArgs(changed)]] : []),
    enforceFallow
      ? [
          'fallow',
          process.env.TIMEY_FALLOW_COMMAND || bin('fallow'),
          'audit',
          '--base',
          base,
          '--format',
          'json',
          '--no-cache',
          ...scope,
        ]
      : ['fallow', 'skipped'],
    ...(changed.length && prRepairPaths.some((path) => existsSync(join(checkout, path)))
      ? [['affected-compatibility', process.execPath, 'scripts/pr-repair-tests.mjs', '--affected', '--base', base]]
      : []),
    [bossStartupCheck, process.execPath, '--test', 'scripts/factory-header.check.mjs'],
    ...bossBrowserChecks.map(([name]) => [name, process.execPath, 'scripts/flow-browser.mjs', '--project-issues']),
    ['browser', process.execPath, ...flowBrowserSmokeArgs],
    ['factory', 'pnpm', 'run', 'test:factory'],
    ['typecheck', bin('tsc'), '--noEmit'],
    ['tests', bin('vp'), 'test', 'run'],
    ['build', 'pnpm', 'run', 'build'],
  ];
}

function evidenceJson(result, label) {
  return JSON.parse(readFileSync(result.evidence.find((item) => item.label === label).path, 'utf8'));
}

function observeProtectedRepair(world, finalPR, finishRepair) {
  const events = [];
  const { execute, provider } = world;
  const { findByBranch, publish, ready, merge } = provider;
  world.execute = (input) => {
    if (input.args[0] === 'push') events.push({ action: 'push', ref: pushRefspec(input.args) });
    return execute(input);
  };
  provider.findByBranch = async function (branch) {
    const pr = await findByBranch.call(this, branch);
    if (branch.startsWith('boss/repair/')) events.push({ action: 'repair lookup', pr: pr?.number });
    return pr;
  };
  provider.publish = function (...args) {
    events.push({ action: 'publish', branch: args[0].branch });
    return publish.apply(this, args);
  };
  provider.ready = async function (...args) {
    const result = await ready.apply(this, args);
    const [pr] = args;
    events.push({ action: 'checks passed', pr: pr.number, head: result.head, check: result.checks[0].name });
    return result;
  };
  provider.merge = async function (number, head, ...args) {
    events.push({ action: 'merge request', pr: number, head });
    const result = await merge.call(this, number, head, ...args);
    return number === finalPR.number ? result : finishRepair(result, world.prs.get(number));
  };
  return events;
}

const staleBatchDependencies = 'installed dependencies do not match the snapshot lockfile';
const batchInstallFailure = 'Fixture package archive is unavailable.';
const staleDependencyDiagnostic = `Execution preflight: ${staleBatchDependencies}. Run pnpm install --frozen-lockfile in this checkout.`;

function installBatchLockfileHooks(root, checkout, installedLock) {
  const hooks = join(root, '.git', 'hooks');
  git(root, 'config', 'core.hooksPath', hooks);
  mkdirSync(join(checkout, '.issues'), { recursive: true });
  mkdirSync(dirname(installedLock), { recursive: true });
  writeFileSync(installedLock, readFileSync(join(checkout, 'pnpm-lock.yaml')));
  installFixtureFormatter(checkout);
  const hookRuns = join(checkout, '.issues', 'lockfile-hooks.log');
  for (const hook of ['pre-merge-commit', 'pre-commit']) {
    writeFileSync(
      join(hooks, hook),
      '#!/bin/sh\nset -eu\n' +
        `echo '${hook}' >> .issues/lockfile-hooks.log\n` +
        'git show :pnpm-lock.yaml > .issues/staged-lock.yaml\n' +
        'cmp -s .issues/staged-lock.yaml node_modules/.pnpm/lock.yaml || {\n' +
        `echo '${staleDependencyDiagnostic}' >&2\n` +
        'exit 1\n}\n',
      { mode: 0o755 }
    );
  }
  return () => readFileSync(hookRuns, 'utf8').trim().split('\n');
}

function pendingBatchLockfileMerge(checkout) {
  assert.equal(git(checkout, 'diff', '--name-only', '--diff-filter=U'), '');
  return {
    parents: ['HEAD', 'MERGE_HEAD'].map((rev) => git(checkout, 'rev-parse', rev)),
    tree: git(checkout, 'write-tree'),
    status: git(checkout, 'status', '--porcelain'),
    lock: git(checkout, 'show', ':pnpm-lock.yaml'),
  };
}

for (const mode of ['fresh Merge', 'Retry against an advanced batch', 'Retry with a modified index']) {
  test(`Boss contribution handles a staged dependency lockfile change on ${mode}`, async (t) => {
    const f = await fixture(t, { withLockfile: true });
    const world = repositoryWorld(f.root);
    const work = await contributionWithoutPR(f, 'lockfile-child');
    const { checkout, contribution, head } = work;
    const installed = join(checkout, 'node_modules/.pnpm/lock.yaml');
    const lock = "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: false\n";
    const incoming = addChange(f.root, 'pnpm-lock.yaml', lock);
    const advanced = mode === 'Retry against an advanced batch';
    const tip = advanced ? addChange(f.root, 'advanced-batch.txt') : incoming;
    const hooks = installBatchLockfileHooks(f.root, checkout, installed);
    world.refs.set(contribution.branch, incoming);
    const execute = world.execute;
    world.execute = async (input) => {
      const { command, args, log } = input;
      if (command === 'node' && args[2] === 'early') {
        assert.deepEqual(args, [
          'scripts/verify.mjs',
          '--ci-suite',
          'early',
          '--base',
          world.refs.get(contribution.branch),
        ]);
        writeFileSync(log, 'Disposable early verification passed.\n');
        return '';
      }
      if (command === 'git' && ['merge', 'commit'].includes(args[0])) return executeCommand(input);
      return execute(input);
    };
    const previous = [];
    if (mode !== 'fresh Merge') {
      const args = ['merge', '--no-edit', '--no-overwrite-ignore', incoming];
      await assert.rejects(
        executeCommand({
          command: 'git',
          args,
          cwd: checkout,
          log: join(f.root, '.issues', 'prior-merge.log'),
          signal: new AbortController().signal,
          onProgress() {},
        }),
        { commandOutput: new RegExp(staleBatchDependencies) }
      );
      previous.push({
        id: 'legacy-merge',
        status: 'blocked',
        step: 'git ' + args.join(' '),
        output: staleDependencyDiagnostic,
      });
    }
    if (mode === 'Retry with a modified index') {
      writeFileSync(join(checkout, 'local.txt'), 'Keep the staged operator edit.\n');
      git(checkout, 'add', 'local.txt');
      const staged = pendingBatchLockfileMerge(checkout);
      await assert.rejects(
        runMerge(f, world, work, 'unsafe-lockfile-retry', [], { contribution, previous }),
        /cannot confirm.*belong to this attempt/i
      );
      assert.deepEqual(pendingBatchLockfileMerge(checkout), staged);
      assert.deepEqual(hooks(), ['pre-merge-commit']);
      assert.deepEqual(world.dependencyInstalls, []);
      assert.equal(world.refs.get(contribution.branch), incoming);
      assert.equal(world.prs.size, 0);
      return;
    }
    world.refs.set(contribution.branch, tip);
    const result = await runMerge(f, world, work, 'recover-contribution-lockfile', [], {
      contribution,
      previous,
      repair() {
        assert.fail('A clean staged lockfile merge must recover without a repair turn.');
      },
    });
    const recovered = advanced ? git(checkout, 'rev-parse', result.result.head + '^1') : result.result.head;
    assert.deepEqual(git(checkout, 'show', '-s', '--format=%P', recovered).split(' '), [head, incoming]);
    assert.deepEqual(hooks(), ['pre-merge-commit', 'pre-commit', ...(advanced ? ['pre-merge-commit'] : [])]);
    assert.equal(readFileSync(installed, 'utf8'), lock);
    assert.deepEqual(world.dependencyInstalls, [checkout]);
    assert.equal(result.result.target, tip);
    assert.equal(world.refs.get(contribution.branch), result.result.revision);
    assert.equal(git(checkout, 'status', '--porcelain'), '');
  });
}

function beforeFormatterMerge(checkout) {
  return {
    head: git(checkout, 'rev-parse', 'HEAD'),
    index: git(checkout, 'ls-files', '--stage'),
    mergeHead: existsSync(resolve(checkout, git(checkout, 'rev-parse', '--git-path', 'MERGE_HEAD'))),
  };
}

for (const condition of ['fresh worktree', 'missing', 'unusable', 'failed install', 'still unusable']) {
  test('Boss final Merge probes the staged formatter before Git merge: ' + condition, async (t) => {
    const f = await fixture(t, { withLockfile: true });
    const world = repositoryWorld(f.root);
    const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['child'], []);
    const { checkout } = finalPR;
    const incoming = addChange(f.root, 'target-sync.txt');
    world.refs.set(target, incoming);
    if (condition !== 'fresh worktree') {
      const installed = join(checkout, 'node_modules/.pnpm/lock.yaml');
      mkdirSync(dirname(installed), { recursive: true });
      writeFileSync(installed, readFileSync(join(checkout, 'pnpm-lock.yaml')));
    }
    if (condition === 'unusable') installFixtureFormatter(checkout, 1);
    const start = beforeFormatterMerge(checkout);
    const execute = world.execute;
    const events = [];
    world.execute = async (input) => {
      if (input.command === 'pnpm') {
        events.push('install');
        if (condition === 'failed install') {
          writeFileSync(input.log, batchInstallFailure + '\n');
          throw Error(batchInstallFailure);
        }
        await execute(input);
        if (condition === 'still unusable') installFixtureFormatter(checkout, 1);
        return '';
      }
      if (input.command === 'git' && input.args[0] === 'merge' && input.args.includes('--no-edit')) {
        execFileSync(join(checkout, 'node_modules/.bin/vp'), ['fmt', '--help'], { cwd: checkout });
        events.push('merge with usable formatter');
      }
      if (input.command === 'node' && input.args[2] === 'early') {
        writeFileSync(input.log, 'Disposable early verification passed.\n');
        return '';
      }
      return execute(input);
    };
    const run = runMerge(f, world, finalPR, 'first-final-merge', [], { batch, verifySuite: passingFullSuite });
    if (condition === 'failed install' || condition === 'still unusable') {
      await assert.rejects(run, (error) => {
        assert.match(error.message, /formatter preflight for node_modules\/\.bin\/vp failed/i);
        const log = error.evidence.find(({ label }) => label === 'Dependency installation diagnostics');
        const output = readFileSync(log.path, 'utf8').trim();
        assert.equal(
          output,
          condition === 'failed install' ? batchInstallFailure : 'Frozen fixture dependencies installed.'
        );
        t.diagnostic(JSON.stringify({ diagnostic: error.message, setupOutput: output }));
        return true;
      });
      assert.deepEqual(events, ['install']);
      assert.deepEqual(beforeFormatterMerge(checkout), start);
      assert.equal(start.mergeHead, false);
    } else {
      await run;
      assert.deepEqual(events, ['install', 'merge with usable formatter']);
    }
    t.diagnostic(JSON.stringify({ condition, events, start, end: beforeFormatterMerge(checkout) }));
  });
}

async function batchLockfileSyncFixture(t, outcome) {
  const f = await fixture(t, { withLockfile: true });
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['child'], []);
  const { checkout, base } = finalPR;
  const lock = "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: false\n";
  const foreignTarget = addChange(f.root, 'pnpm-lock.yaml', lock);
  const incoming = addChange(f.root, 'target-sync.txt');
  world.refs.set(target, incoming);
  const installed = join(checkout, 'node_modules/.pnpm/lock.yaml');
  const startingLock = git(checkout, 'show', 'HEAD:pnpm-lock.yaml');
  const hookRuns = installBatchLockfileHooks(f.root, checkout, installed);
  assert.equal(readFileSync(installed, 'utf8').trim(), startingLock);
  const events = observeProtectedRepair(world, finalPR, (result) => result);
  const execute = world.execute;
  const installs = [];
  let pending;
  world.execute = async (input) => {
    const { command, args, cwd, log } = input;
    if (command === 'node' && args[2] === 'early') {
      assert.deepEqual(args, ['scripts/verify.mjs', '--ci-suite', 'early', '--base', incoming]);
      writeFileSync(log, 'Disposable early verification passed.\n');
      return '';
    }
    if (command === 'pnpm') {
      installs.push(readFileSync(join(cwd, 'pnpm-lock.yaml'), 'utf8'));
      if (outcome === 'failed install') {
        writeFileSync(log, batchInstallFailure + '\n');
        throw Error(batchInstallFailure);
      }
    }
    if (command === 'git' && args[0] === 'commit') return executeCommand(input);
    if (command !== 'git' || args[0] !== 'merge' || args.at(-1) !== incoming) return execute(input);
    const mergeParent = outcome === 'foreign pending merge' ? foreignTarget : incoming;
    try {
      return await executeCommand({ ...input, args: [...args.slice(0, -1), mergeParent] });
    } catch (error) {
      pending = pendingBatchLockfileMerge(cwd);
      assert.deepEqual(pending.parents, [base, mergeParent]);
      assert.equal(pending.lock, lock.trim());
      assert.match(error.commandOutput, new RegExp(staleBatchDependencies));
      t.diagnostic(error.commandOutput.trim());
      throw error;
    }
  };
  const run = (runs, verifySuite) =>
    runMerge(f, world, finalPR, 'batch-lockfile-sync', runs, {
      batch,
      verifySuite,
      repair() {
        assert.fail('A staged lockfile mismatch must not start a repair turn.');
      },
    });
  return {
    world,
    finalPR,
    checkout,
    lock,
    installed,
    startingLock,
    hookRuns,
    events,
    installs,
    run,
    pending: () => pending,
  };
}

test('Boss batch Merge recovers a staged dependency lockfile change before protected delivery', async (t) => {
  const f = await batchLockfileSyncFixture(t, 'success');
  const runs = [];
  let prepared;
  const result = await f.run(runs, (candidate) => {
    if (!prepared) {
      prepared = candidate.head;
      assert.equal(candidate.tree, f.pending().tree);
      assert.deepEqual(git(f.checkout, 'show', '-s', '--format=%P', prepared).split(' '), f.pending().parents);
      assert.deepEqual(f.hookRuns(), ['pre-merge-commit', 'pre-commit']);
      assert.equal(readFileSync(f.installed, 'utf8'), f.lock);
      assert.deepEqual(
        f.events.filter(({ action }) => action === 'push' || action === 'merge request'),
        []
      );
    }
    return passingFullSuite(candidate);
  });
  assert.ok(prepared, 'The recovered merge must reach candidate verification.');
  assert.equal(runs[0].head, prepared);
  assert.deepEqual(f.installs, [f.lock]);
  assert.ok(f.events.some(({ action, check }) => action === 'checks passed' && check === 'Batch contribution checks'));
  assert.equal(f.world.prs.get(f.finalPR.number).merged_at != null, true);
  assert.equal(f.world.refs.get(target), result.result.revision);
  assert.equal(git(f.checkout, 'status', '--porcelain'), '');
  t.diagnostic(
    JSON.stringify({ staged: f.pending(), hooks: f.hookRuns(), verified: runs[0], delivered: result.result.revision })
  );
});

for (const outcome of ['failed install', 'foreign pending merge']) {
  test(`Boss batch Merge recovers a staged dependency lockfile change safely with a ${outcome}`, async (t) => {
    const f = await batchLockfileSyncFixture(t, outcome);
    const refs = new Map(f.world.refs);
    const run = f.run([], () => assert.fail('An unresolved dependency blocker reached candidate verification.'));
    await assert.rejects(run, (error) => {
      assert.match(
        error.message,
        outcome === 'failed install' ? /package archive is unavailable/i : /cannot confirm.*belong to this attempt/i
      );
      const logs = error.evidence
        .filter(({ path }) => path.endsWith('.log'))
        .map(({ path }) => readFileSync(path, 'utf8'));
      assert.ok(logs.some((log) => log.includes(staleBatchDependencies)));
      if (outcome === 'failed install') assert.ok(logs.some((log) => log.includes(batchInstallFailure)));
      t.diagnostic(JSON.stringify({ blocker: error.message, logs, staged: f.pending(), installs: f.installs.length }));
      return true;
    });
    assert.deepEqual(pendingBatchLockfileMerge(f.checkout), f.pending());
    assert.deepEqual(f.hookRuns(), ['pre-merge-commit']);
    assert.equal(readFileSync(f.installed, 'utf8').trim(), f.startingLock);
    assert.deepEqual(f.installs, outcome === 'failed install' ? [f.lock] : []);
    assert.deepEqual(f.world.refs, refs);
    assert.deepEqual(
      f.events.filter(({ action }) => ['push', 'publish', 'merge request'].includes(action)),
      []
    );
  });
}

function reverseRepairParents(root, world, batch, finalPR, repair, base) {
  const { sha: head } = repair.head;
  const tree = git(root, 'rev-parse', head + '^{tree}');
  const revision = git(root, 'commit-tree', tree, '-p', head, '-p', base, '-m', 'Reversed repair parents');
  world.refs.set(batch.branch, revision);
  world.prs.get(finalPR.number).head.sha = revision;
  repair.merge_commit_sha = revision;
  return { revision };
}

async function prepareProtectedRetry(t, { wrongParents, beforeRepair, amendReport }) {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['child'], []);
  const base = world.refs.get(batch.branch);
  const destination = addChange(f.root, 'advanced-target.txt');
  world.refs.set(target, destination);
  const interrupted = new AbortController();
  const interrupt = () => {
    interrupted.abort();
    throw interrupted.signal.reason;
  };
  const events = observeProtectedRepair(world, finalPR, (result, repair) => {
    if (wrongParents) return reverseRepairParents(f.root, world, batch, finalPR, repair, base);
    if (!beforeRepair && !interrupted.signal.aborted) interrupt();
    return result;
  });
  if (beforeRepair)
    world.onReady(({ head }) => {
      if (head.ref.startsWith('boss/repair/')) interrupt();
    });
  const runs = [];
  const attempt = 'protected-batch-merge';
  let report;
  const firstError = await runMerge(f, world, finalPR, attempt, runs, {
    batch,
    signal: interrupted.signal,
    verifySuite(candidate) {
      [report] = passingFullSuite(candidate, amendReport);
      return [report];
    },
  }).then(
    () => assert.fail('Merge must stop before adopting the repair result.'),
    (error) => error
  );
  world.onReady(null);
  const repair = [...world.prs.values()].find(({ head }) => head.ref.startsWith('boss/repair/'));
  const prepared = repair.head.sha;
  assert.deepEqual(
    runs.map(({ head }) => head),
    [prepared]
  );
  assert.equal(git(finalPR.checkout, 'rev-parse', 'HEAD'), prepared);
  assert.deepEqual(
    events.filter(({ action }) => action === 'merge request').map(({ pr }) => pr),
    [repair.number]
  );
  if (!beforeRepair) {
    assert.ok(
      events.some(
        ({ action, pr, check }) =>
          action === 'checks passed' && pr === repair.number && check === 'Batch contribution checks'
      )
    );
  }
  return {
    f,
    world,
    batch,
    finalPR,
    base,
    destination,
    repair,
    prepared,
    runs,
    report,
    events,
    first: events.splice(0),
    firstError,
    previous: [{ id: attempt, status: wrongParents ? 'failed' : 'stopped', evidence: firstError.evidence }],
  };
}

function retryProtectedMerge({ f, world, batch, finalPR, runs, events, previous }) {
  return runMerge(f, world, finalPR, 'protected-batch-retry', runs, {
    batch,
    previous,
    verifyLocal({ checkout }) {
      events.push({ action: 'local preflight', head: git(checkout, 'rev-parse', 'HEAD') });
    },
    verifyCompatibility(head) {
      events.push({ action: 'Boss compatibility', head });
    },
    verifySuite(candidate) {
      events.push({ action: 'full verification', head: candidate.head });
      return passingFullSuite(candidate);
    },
  });
}

function compatibilityPass(workspace, head) {
  const { checkout, base } = workspace;
  const directory = mkdtempSync(join(checkout, '.issues/evidence/compatibility-fixture-'));
  const path = join(directory, 'summary.json');
  const at = new Date().toISOString();
  const completed = { passed: true, startedAt: at, finishedAt: at };
  const tree = git(checkout, 'rev-parse', head + '^{tree}');
  const changed = git(checkout, 'diff', '--name-only', base, head).split('\n').filter(Boolean);
  const commands = [
    ...fixtureSuiteCommands(checkout, base, changed).filter(([name]) => ['fallow', 'format-changed'].includes(name)),
    ...bossCompatibilityChecks.map(([name, ...args]) => [name, process.execPath, ...args]),
  ];
  const checks = commands.map(([name, ...command]) => {
    const log = join(directory, name + '.log');
    writeFileSync(log, 'Disposable compatibility check passed.\n');
    return {
      name,
      command,
      log,
      ...completed,
      ...(command[0] === 'skipped' ? { skipped: true } : { exit: 0 }),
      ...(name === 'boss-merge-browser' && {
        artifacts: [fixtureBrowserArtifact(directory, name, command, head, tree)],
      }),
    };
  });
  writeFileSync(
    path,
    JSON.stringify({
      revision: head,
      snapshot_tree: tree,
      base,
      checkpoint: 'verification',
      snapshot: 'working-tree',
      invocation: [
        process.execPath,
        fileURLToPath(new URL('./verify.mjs', import.meta.url)),
        '--boss-compatibility',
        '--base',
        base,
      ],
      phases: ['snapshot', 'execution-preflight'].map((name) => ({ name, ...completed })),
      changed_files: changed,
      checks,
      ...completed,
    })
  );
  return { path, key: 'report', label: 'Verification summary' };
}

async function stopCompatibilityMerge(t, change) {
  const f = await fixture(t);
  if (change === 'target') git(f.root, 'commit', '--allow-empty', '-m', 'Advance target without changing its tree');
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['child'], []);
  if (change === 'target') world.refs.set(target, git(f.root, 'rev-parse', target + '^'));
  const events = observeProtectedRepair(world, finalPR, (result) => result);
  const original = world.prs.get(finalPR.number).head.sha;
  const destination = world.refs.get(target);
  const interrupted = new AbortController();
  const passes = [];
  const setup = {
    batch,
    verifySuite: passingFullSuite,
    verifyCompatibility(head, workspace) {
      mkdirSync(join(workspace.checkout, '.issues/evidence'), { recursive: true });
      const evidence = compatibilityPass(workspace, head);
      const report = JSON.parse(readFileSync(evidence.path));
      if (change === 'incomplete pass' && !passes.length) {
        report.checks.pop();
        writeFileSync(evidence.path, JSON.stringify(report));
      }
      passes.push({ head, target: workspace.base, evidence });
      return [evidence];
    },
  };
  const id = 'compatibility-stopped';
  const waiting = Object.assign(Error('Required Verify check is pending.'), {
    code: 'STRATEGY_PENDING',
    githubChecks: [{ name: 'test', isRequired: true, status: 'IN_PROGRESS' }],
  });
  world.onReady(({ number }) => {
    if (number === finalPR.number) throw waiting;
  });
  await assert.rejects(
    runMerge(f, world, finalPR, id, [], {
      ...setup,
      signal: interrupted.signal,
      mergeDelay() {
        assert.equal(passes.length, 1, 'Merge reached the required-check wait after compatibility passed.');
        interrupted.abort();
        interrupted.signal.throwIfAborted();
      },
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      assert.ok(error.evidence.some(({ path }) => path === passes[0].evidence.path));
      return true;
    }
  );
  const [first] = passes;
  assert.equal(first.head, original);
  assert.equal(first.target, destination);
  assert.equal(world.prs.get(finalPR.number).state, 'open');
  assert.equal(events.filter(({ action }) => action === 'merge request').length, 0);
  world.onReady(null);
  return { f, world, finalPR, setup, id, passes, first };
}

function changeCompatibilityRetry(change, { f, world, finalPR, first }) {
  const { checkout } = finalPR;
  if (change === 'candidate') {
    git(checkout, 'commit', '--allow-empty', '-m', 'Change candidate without changing its tree');
    const head = git(checkout, 'rev-parse', 'HEAD');
    world.refs.set(finalPR.branch, head);
    world.prs.get(finalPR.number).head.sha = head;
  }
  if (change === 'target') world.refs.set(target, git(f.root, 'rev-parse', target));
  if (change === 'verification inputs') git(checkout, 'config', 'core.abbrev', '15');
  if (change === 'missing log') rmSync(JSON.parse(readFileSync(first.evidence.path)).checks[0].log);
}

for (const change of ['none', 'candidate', 'target', 'verification inputs', 'missing log', 'incomplete pass']) {
  test('Protected Boss Merge compatibility Retry with ' + change, async (t) => {
    const fixture = await stopCompatibilityMerge(t, change);
    const { f, world, finalPR, setup, id, passes, first } = fixture;
    const originalDigest = digest(readFileSync(first.evidence.path));
    changeCompatibilityRetry(change, fixture);
    const retry = await runMerge({ ...f, boss: await f.reopen() }, world, finalPR, 'compatibility-retry', [], {
      ...setup,
      previous: [{ id, status: 'stopped' }],
    });
    assert.equal(retry.result.pr, finalPR.number);
    const originalEvidence = retry.evidence.find(({ path }) => path === first.evidence.path);
    if (change === 'none') {
      assert.equal(passes.length, 1, 'The same PR and inputs must reuse the completed pass.');
      assert.equal(originalEvidence?.sha256, originalDigest);
      assert.equal(digest(readFileSync(originalEvidence.path)), originalDigest);
    } else {
      assert.equal(originalEvidence, undefined);
      const last = passes.at(-1);
      assert.notEqual(last, first);
      assert.equal(last.head, retry.result.head);
      assert.equal(last.target, retry.result.target);
      assert.equal(last.head === first.head, change !== 'candidate');
      assert.equal(last.target === first.target, change !== 'target');
      assert.ok(retry.evidence.some(({ path }) => path === last.evidence.path));
    }
    t.diagnostic(
      JSON.stringify({
        change,
        pr: retry.result.pr,
        originalDigest,
        retained: originalEvidence?.sha256,
        compatibilityRuns: passes.map(({ head, target }) => ({ head, target })),
      })
    );
  });
}

test('Protected Boss batch Retry rejects wrong ordered parents', async (t) => {
  const state = await prepareProtectedRetry(t, { wrongParents: true });
  const { f, finalPR, base, repair, prepared, events, firstError, runs } = state;
  const [tree, ...parents] = git(f.root, 'show', '-s', '--format=%T %P', repair.merge_commit_sha).split(' ');
  assert.equal(tree, git(f.root, 'rev-parse', prepared + '^{tree}'));
  assert.deepEqual(parents, [prepared, base]);
  assert.match(firstError.message, /protected batch update did not land the prepared candidate/i);
  await assert.rejects(retryProtectedMerge(state), /protected batch update did not land the prepared candidate/i);
  assert.deepEqual(
    runs.map(({ head }) => head),
    [prepared]
  );
  assert.equal(git(finalPR.checkout, 'rev-parse', 'HEAD'), prepared);
  assert.deepEqual(
    events.filter(({ action }) => action === 'merge request'),
    []
  );
  assert.ok(events.some(({ action, pr }) => action === 'repair lookup' && pr === repair.number));
});

const protectedRetryCases = [
  { title: 'reuses a checked repair on its refreshed commit', reuses: true },
  { title: 'reuses the prepared result before landing an existing repair', beforeRepair: true, reuses: true },
  {
    title: 'reuses a checked repair when the stopped checkout already adopted it',
    beforeRetry(_t, { finalPR, repair }) {
      git(finalPR.checkout, 'merge', '--ff-only', repair.merge_commit_sha);
    },
    reuses: true,
  },
  {
    title: 'reruns when the browser smoke check loses its results artifact',
    beforeRetry(_t, { report }) {
      const { checks } = JSON.parse(readFileSync(report.path, 'utf8'));
      rmSync(checks.find(({ name }) => name === 'browser').artifacts[0].path);
    },
  },
  {
    title: 'reruns for a new unverified commit with the same tree and target',
    beforeRetry(_t, { finalPR, repair }) {
      git(finalPR.checkout, 'merge', '--ff-only', repair.merge_commit_sha);
      git(finalPR.checkout, 'commit', '--allow-empty', '-m', 'Independent candidate');
    },
    changesHead: true,
  },
  {
    title: 'reruns for a different candidate tree',
    beforeRetry(_t, { finalPR, repair }) {
      git(finalPR.checkout, 'merge', '--ff-only', repair.merge_commit_sha);
      addChange(finalPR.checkout, 'repair-tree-changed.txt');
    },
    changesTree: true,
  },
  {
    title: 'reruns for a different target commit with the same tree',
    beforeRetry(_t, { f, world, destination }) {
      world.refs.set(
        target,
        git(f.root, 'commit-tree', destination + '^{tree}', '-p', destination, '-m', 'Advance destination')
      );
    },
    changesTarget: true,
  },
];

for (const binaryChanged of [false, true]) {
  const title = binaryChanged ? 'reruns after Chrome changes' : 'reuses proof when Chrome launch changes only ctime';
  test('Protected Boss batch Retry ' + title, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'boss-chrome-'));
    const chrome = join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    t.after(() => {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    });
    mkdirSync(dirname(chrome), { recursive: true });
    writeFileSync(chrome, 'Chrome 1', { mode: 0o755 });
    const modified = new Date('2025-01-01T00:00:00Z');
    utimesSync(chrome, modified, modified);
    const state = await prepareProtectedRetry(t, {
      amendReport() {
        const before = statSync(chrome, { bigint: true });
        chmodSync(chrome, 0o700);
        chmodSync(chrome, 0o755);
        const after = statSync(chrome, { bigint: true });
        assert.notEqual(after.ctimeNs, before.ctimeNs);
        assert.equal(after.mtimeNs, before.mtimeNs);
      },
    });
    if (binaryChanged) {
      writeFileSync(chrome, 'Chrome 2');
      utimesSync(chrome, modified, modified);
    }
    assert.equal(state.firstError.name, 'AbortError');
    const outcome = await retryProtectedMerge(state);
    checkProtectedRetry(state, outcome, { reuses: !binaryChanged });
  });
}

for (const scenario of protectedRetryCases) {
  test('Protected Boss batch Retry ' + scenario.title, async (t) => {
    const state = await prepareProtectedRetry(t, scenario);
    assert.equal(state.firstError.name, 'AbortError');
    await scenario.beforeRetry?.(t, state);
    const outcome = await retryProtectedMerge(state);
    checkProtectedRetry(state, outcome, scenario);
    t.diagnostic(
      JSON.stringify({
        tree: outcome.result.batchDelivery.tested.tree,
        tested: outcome.result.batchDelivery.tested,
        runs: state.runs,
        first: state.first,
        retry: state.events,
      })
    );
  });
}

function checkProtectedRetry(
  state,
  { result, evidence },
  { reuses, beforeRepair, changesHead, changesTree, changesTarget }
) {
  const { world, finalPR, base, destination, repair, prepared, runs, report, events } = state;
  const refreshed = world.prs.get(repair.number).merge_commit_sha;
  const { tested, merge } = result.batchDelivery;
  const unchanged = ![changesHead, changesTree, changesTarget].some(Boolean);
  const [original, rerun] = runs;
  const verification = rerun ?? original;
  assert.deepEqual(merge.parents, [verification.base, result.head]);
  assert.equal(tested.commit, result.head);
  assert.equal(tested.tree, verification.tree);
  assert.equal(tested.verificationCommit ?? tested.commit, verification.head);
  assert.equal(runs.length, reuses ? 1 : 2);
  assert.equal(tested.tree === original.tree, !changesTree);
  assert.equal(verification.base === destination, !changesTarget);
  if (unchanged) checkRetriedRepair(state, verification, refreshed, reuses, beforeRepair, evidence);
  for (const action of ['local preflight', 'Boss compatibility'])
    assert.ok(
      events.some((event) => event.action === action && event.head === result.head),
      action
    );
  assert.ok(
    events.some(
      ({ action, pr, head, check }) =>
        action === 'checks passed' && pr === finalPR.number && head === result.head && check === 'test'
    )
  );
  assert.equal(events.filter(({ action, pr }) => action === 'merge request' && pr === finalPR.number).length, 1);
  if (!reuses) return;
  const proofs = evidence.filter(({ key }) => key === 'reusedLocalSuite');
  const revisions = beforeRepair ? [prepared, result.head] : [result.head];
  assert.equal(proofs.length, revisions.length);
  for (const [index, proof] of proofs.entries()) {
    const saved = readFileSync(proof.path);
    assert.equal(digest(saved), proof.sha256);
    const { candidate, source } = JSON.parse(saved);
    assert.deepEqual(candidate, { revision: revisions[index], tree: original.tree, target: destination });
    assert.equal(source.head, prepared);
    assert.equal(source.attempt, state.previous[0].id);
    assert.deepEqual(source.report, { path: report.path, sha256: digest(readFileSync(report.path)) });
  }
  assert.deepEqual(merge.parents, [destination, refreshed]);
  assert.deepEqual(git(finalPR.checkout, 'show', '-s', '--format=%P', refreshed).split(' '), [base, prepared]);
}

function checkRetriedRepair({ events, finalPR, repair }, verification, refreshed, reuses, beforeRepair, evidence) {
  if (!reuses) {
    assert.equal(verification.head, refreshed);
    assert.ok(!evidence.some(({ key }) => key === 'reusedLocalSuite'));
  }
  assert.ok(events.some(({ action, pr }) => action === 'repair lookup' && pr === repair.number));
  assert.deepEqual(
    events.filter(({ action }) => action === 'push' || action === 'publish'),
    []
  );
  assert.deepEqual(
    events.filter(({ action }) => action === 'merge request'),
    [
      ...(beforeRepair ? [{ action: 'merge request', pr: repair.number, head: repair.head.sha }] : []),
      { action: 'merge request', pr: finalPR.number, head: refreshed },
    ]
  );
}

test('Boss batch recovery repairs the original batch and verifies its exact landed tree', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['flaky', 'healthy'], runs);
  const failingSuite = disposableSuite(() => true);
  const verified = new Set();
  const execute = world.execute;
  world.execute = (input) => {
    if (input.args[0] === 'push')
      assert.ok(
        verified.has(pushRefspec(input.args).split(':')[0]),
        'Factory pushed an unverified protected batch repair.'
      );
    return execute(input);
  };
  const result = await runMerge(f, world, finalPR, 'successful-batch-repair', runs, {
    batch,
    verifySuite(candidate) {
      const evidence = existsSync(join(candidate.workspace.checkout, 'repair.txt'))
        ? passingFullSuite(candidate)
        : failingSuite(candidate);
      verified.add(candidate.head);
      return evidence;
    },
    repair() {
      addChange(finalPR.checkout, 'repair.txt');
      return {};
    },
  });
  const stored = await f.boss.batch(batch.issue);
  const repair = evidenceJson(result, 'Merge repair index').attempts[0];
  assert.deepEqual(stored.included, batch.included);
  assert.equal(stored.deferrals, undefined);
  assert.equal(repair.failure.revision.commit, runs.filter(({ kind }) => kind === 'full')[0].head);
  assert.equal(stored.delivery.tested.commit, result.result.head);
  assert.equal(stored.delivery.tested.verificationCommit, runs.at(-1).head);
  assert.equal(stored.delivery.merge.tree, runs.at(-1).tree);
  assert.equal(stored.delivery.revision, world.refs.get(target));
  t.diagnostic(JSON.stringify({ repair: repair.failure.revision, delivered: stored.delivery }));
});

test('Final Boss publication starts repair while an original candidate check is still running', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['flaky'], []);
  const original = git(finalPR.checkout, 'rev-parse', 'HEAD');
  const originalTree = git(finalPR.checkout, 'rev-parse', 'HEAD^{tree}');
  world.prs.delete(finalPR.number);
  delete finalPR.number;
  const attemptId = 'repair-before-suite-finishes';
  const pendingCheck = Promise.withResolvers();
  const runs = [];
  const repairs = [];
  let slowFinished = false;
  let verifiedTree;
  const publish = world.provider.publish;
  world.provider.publish = function (workspace, head, details) {
    assert.ok(verifiedTree, 'Publication requires a fresh full suite.');
    assert.equal(git(f.root, 'rev-parse', head + '^{tree}'), verifiedTree);
    return publish.call(this, workspace, head, details);
  };

  const result = await runMerge(f, world, finalPR, attemptId, runs, {
    batch,
    publishOnly: true,
    async verifySuite({ head, tree, folder, workspace, onFailure }) {
      if (head !== original) {
        assert.ok(slowFinished, 'The original verification must finish before the next full suite.');
        assert.equal(head, repairs[0]);
        assert.ok(existsSync(join(workspace.checkout, 'repair.txt')));
        verifiedTree = tree;
        return passingFullSuite({ head, tree, workspace });
      }
      mkdirSync(folder, { recursive: true });
      const startedAt = new Date().toISOString();
      const log = join(folder, 'fast.log');
      writeFileSync(log, 'FAIL: The expected repair is missing.\n');
      const fast = { name: 'flow-browser-1', passed: false, log, startedAt, finishedAt: new Date().toISOString() };
      const failure = (file, checks) => {
        const path = join(folder, file);
        writeFileSync(path, JSON.stringify({ revision: head, snapshot_tree: tree, base: workspace.base, checks }));
        return Object.assign(Error('The disposable browser check failed.'), {
          exitCode: 1,
          evidence: [{ path, key: 'report' }],
          verificationFailure: { summaries: [path] },
        });
      };
      onFailure?.(failure('first-failure.json', [fast]));
      const deadline = setTimeout(() => pendingCheck.resolve(false), 5000);
      try {
        assert.equal(await pendingCheck.promise, true, 'Repair never started while the slow check was pending.');
      } finally {
        clearTimeout(deadline);
      }
      slowFinished = true;
      const slowLog = join(folder, 'slow.log');
      writeFileSync(slowLog, 'FAIL: This observation still belongs to the original candidate.\n');
      const slow = {
        name: 'flow-browser-2',
        passed: false,
        log: slowLog,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
      const late = {
        name: 'factory',
        passed: false,
        startedAt: slow.finishedAt,
        finishedAt: slow.finishedAt,
      };
      throw failure('verification.json', [fast, slow, late]);
    },
    repair(error, _round, { failedChecks }) {
      try {
        assert.equal(slowFinished, false);
        const [path] = error.verificationFailure.summaries;
        const report = JSON.parse(readFileSync(path, 'utf8'));
        assert.equal(report.revision, original);
        assert.equal(report.snapshot_tree, originalTree);
        assert.equal(report.base, world.refs.get(target));
        assert.deepEqual(
          failedChecks.map(({ name }) => name),
          ['flow-browser-1']
        );
        assert.match(readFileSync(failedChecks[0].log, 'utf8'), /expected repair is missing/);
        repairs.push(addChange(finalPR.checkout, 'repair.txt'));
        return {};
      } finally {
        pendingCheck.resolve(true);
      }
    },
  });

  assert.equal(repairs.length, 1);
  assert.deepEqual(
    runs.map(({ head }) => head),
    [original, repairs[0]]
  );
  const timing = JSON.parse(readFileSync(result.evidence.find(({ key }) => key === 'mergeTiming').path, 'utf8'));
  const request = timing.intervals.find(({ phase }) => phase === 'repair-request');
  const late = timing.intervals.find(
    ({ phase, name, revision }) => phase === 'local-suite-check' && name === 'factory' && revision === original
  );
  assert.ok(late.startedAt > request.startedAt);
  assert.deepEqual([late.revision, late.tree, late.status], [original, originalTree, 'failed']);
  const {
    publish: [history],
  } = await mergeRepairHistory(
    { root: f.root },
    batch.issue,
    [{ id: 'publish', attempts: [{ id: attemptId, startedAt: timing.startedAt, evidence: result.evidence }] }],
    []
  );
  assert.deepEqual(
    history.rounds.map(({ suites }) =>
      suites.map(({ name }) => name).filter((name) => name !== 'Boss compatibility suite')
    ),
    [['flow-browser-1', 'flow-browser-2', 'factory']]
  );
});

test('Final Boss Merge starts repair of a published failed shard before repeating local checks', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['first'], []);
  const failedHead = world.prs.get(finalPR.number).head.sha;
  const name = 'Non-browser tests (1/2)';
  const endpoint = `repos/${repository}/actions/jobs/88`;
  const gh = world.provider.gh;
  world.provider.gh = function (args, outputPath) {
    if (args[1]?.endsWith('/actions/runs/77'))
      return JSON.stringify({ head_sha: failedHead, run_attempt: 1, status: 'in_progress' });
    if (args[1] === endpoint)
      return JSON.stringify({
        id: 88,
        run_id: 77,
        run_attempt: 1,
        head_sha: failedHead,
        status: 'completed',
        conclusion: 'failure',
        name,
      });
    if (args[1] === endpoint + '/logs')
      return writeFileSync(outputPath, 'AssertionError: disposable hosted check failed.');
    if (args[1] === 'download') throw Error('Shard artifact unavailable');
    return gh.call(this, args, outputPath);
  };
  world.onReady((pr) => {
    if (pr.head.sha !== failedHead) return;
    throw Object.assign(Error('The completed hosted shard failed.'), {
      code: 'ci-failure',
      earlyVerificationFailure: true,
      githubChecks: [{ name, url: `https://github.com/${repository}/actions/runs/77/job/88` }],
    });
  });
  const runs = [];
  let repaired = false;
  const result = await runMerge(f, world, finalPR, 'early-shard-repair', runs, {
    batch,
    verifyLocal() {
      assert.equal(repaired, true, 'Begin repair before repeating local checks on a known failing candidate.');
    },
    repair(error) {
      assert.match(readFileSync(error.evidence.at(-1).path, 'utf8'), /disposable hosted check failed/);
      assert.equal(runs.length, 0);
      repaired = true;
      addChange(finalPR.checkout, 'repair.txt');
      return {};
    },
  });
  assert.notEqual(result.result.head, failedHead);
  assert.equal(result.result.revision, world.refs.get(target));
});

test('Final Boss Merge opens its own PR after local verification and reuses the result on the same candidate', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['first'], []);
  world.prs.delete(finalPR.number);
  delete finalPR.number;
  const verified = [];
  const links = [];
  const ready = world.provider.ready;
  let polls = 0;
  world.provider.ready = function (pr, branch, head, options) {
    if (options?.waitForChecks) {
      assert.deepEqual(links, [{ number: pr.number, url: pr.html_url, title: pr.title }]);
      if (polls++ === 0)
        throw Object.assign(Error('Waiting for required GitHub checks to appear.'), { code: 'STRATEGY_PENDING' });
    }
    return ready.call(this, pr, branch, head, options);
  };
  const publish = world.provider.publish;
  world.provider.publish = function (workspace, head, details) {
    assert.deepEqual(verified, [head]);
    return publish.call(this, workspace, head, details);
  };
  const result = await runMerge(f, world, finalPR, 'merge-without-published-pr', [], {
    batch,
    onMergePullRequest: (pr) => links.push(pr),
    verifySuite({ head }) {
      verified.push(head);
      return [];
    },
  });
  assert.deepEqual(verified, [result.result.head]);
  assert.equal(polls, 2);
  assert.equal(result.result.revision, world.refs.get(target));
  assert.equal((await f.boss.batch(batch.issue)).delivery.pr, result.result.pr);
});

test('Boss Merge retains a failed compatibility check and repair output before a PR exists', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['first'], []);
  world.prs.delete(finalPR.number);
  delete finalPR.number;
  const findPR = world.provider.findIssueBranchPR;
  world.provider.findIssueBranchPR = async (branch) => (await findPR.call(world.provider, branch)) ?? null;
  const head = git(finalPR.checkout, 'rev-parse', 'HEAD');
  const log = join(f.root, '.issues', 'failed-compatibility.log');
  const diagnostic = 'The fixture could not import its runtime.';
  const name = 'Fixture runtime compatibility';
  writeFileSync(log, diagnostic);
  const report = join(f.root, '.issues', 'failed-compatibility.json');
  writeFileSync(
    report,
    JSON.stringify({
      revision: head,
      checks: [{ name, passed: false, log }],
    })
  );
  const check = { path: log, key: 'log', label: name };
  const attempts = [];
  for (const [index, stop] of [
    'A repair dependency was unavailable.',
    'The worker could not reproduce the assertion.',
  ].entries()) {
    const id = 'compatibility-without-pr-' + index;
    const reply = join(f.root, '.issues', id + '-repair.log');
    writeFileSync(reply, stop);
    await assert.rejects(
      runMerge(f, world, finalPR, id, [], {
        batch,
        previous: attempts,
        verifyCompatibility() {
          throw Object.assign(Error(diagnostic), {
            verificationFailure: { summaries: [report] },
            evidence: [check],
          });
        },
        repair(error, _round, handoff) {
          assert.equal(error.failedRevision, head);
          assert.equal(handoff.failedChecks[0].name, name);
          assert.equal(readFileSync(handoff.failedChecks[0].log, 'utf8'), diagnostic);
          return { status: 'blocked', summary: stop, evidence: [{ path: reply, label: 'Repair output' }] };
        },
      }),
      (error) => {
        assert.ok(error.message.includes(name));
        assert.ok(error.message.includes(diagnostic));
        assert.ok(error.message.includes(stop));
        assert.ok(error.message.includes(head.slice(0, 12)));
        assert.doesNotMatch(error.message, /Cannot destructure|html_url/);
        assert.ok(error.evidence.some(({ path }) => path === log));
        assert.ok(error.evidence.some(({ path }) => path === reply));
        const [repair] = evidenceJson(error, 'Merge repair index').attempts;
        const result = evidenceJson(error, 'Merge repair result');
        assert.equal(repair.failure.revision.commit, head);
        assert.equal(repair.failure.revision.pullRequest, undefined);
        assert.equal(repair.failure.checks[0].name, name);
        assert.equal(readFileSync(repair.failure.checks[0].log.path, 'utf8'), diagnostic);
        assert.ok(repair.failure.handoffEventId);
        assert.equal(result.handoffEventId, repair.failure.handoffEventId);
        assert.ok(result.message.includes(stop));
        attempts.push({ id, status: 'blocked', summary: error.message, evidence: error.evidence });
        t.diagnostic(
          JSON.stringify({
            attempt: id,
            candidate: head,
            check: name,
            log: diagnostic,
            stop,
            handoff: result.handoffEventId,
          })
        );
        return true;
      }
    );
  }
  assert.equal(git(finalPR.checkout, 'rev-parse', 'HEAD'), head);
  assert.equal(world.prs.has(finalPR.number), false);
});

test('Protected Boss Merge recovers the same checked PR after a 22P05 delivery write failure', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  mkdirSync(join(f.root, 'scripts'));
  writeFileSync(
    join(f.root, 'scripts/browser-scenario-policy.mjs'),
    'export const flowBrowserScenarioNames = ' +
      JSON.stringify({ '--project-issues': flowBrowserScenarioNames['--project-issues'] }) +
      ';'
  );
  git(f.root, 'add', 'scripts');
  git(f.root, 'commit', '-m', 'Register focused browser fixture');
  world.refs.set(target, git(f.root, 'rev-parse', 'HEAD'));
  const commands = [
    ['node', '--test', 'scripts/first.check.mjs'],
    ['node', '--test', 'scripts/second.check.mjs'],
    ['node', 'scripts/flow-browser.mjs', '--project-issues'],
  ];
  const hosted = 'Observe a protected repair retry on the hosted runner';
  const executed = [];
  const execute = world.execute;
  world.execute = async (input) => {
    const command = [input.command, ...input.args];
    if (!commands.some((entry) => JSON.stringify(entry) === JSON.stringify(command))) return execute(input);
    executed.push(command);
    writeFileSync(input.log, 'Passing focused check ran before the store outage.\n');
    if (!input.environment?.TIMEY_FLOW_BROWSER_OUTPUT) return;
    const output = input.environment.TIMEY_FLOW_BROWSER_OUTPUT;
    mkdirSync(output, { recursive: true });
    const path = join(output, 'proof.png');
    writeFileSync(path, 'Browser screenshot bytes');
    writeFileSync(
      join(output, 'results.json'),
      JSON.stringify({
        candidate: {
          revision: git(input.cwd, 'rev-parse', 'HEAD'),
          tree: git(input.cwd, 'rev-parse', 'HEAD^{tree}'),
          clean: true,
        },
        command,
        passed: true,
        results: [{ name: flowBrowserScenarioNames['--project-issues'], passed: true }],
        files: [{ name: 'proof.png', sha256: digest(readFileSync(path)) }],
      })
    );
  };
  const childPR = pullRequest(f, world, 'child', 1, published[0]);
  await runMerge(f, world, childPR, 'prepare-child', [], {
    workResult: { focusedTests: [testCommand, ...commands], hostedProof: [hosted] },
    expectedFocusedCommands: [testCommand, commands[0], commands[1]],
  });
  executed.length = 0;
  const [batch] = (await current(f)).batches;
  const finalPR = finalPullRequest(f, world, batch);
  const projectStores = {
    coordination: f.boss.store,
    async readIssue(id) {
      assert.equal(id, 'child');
      return { report: '---\ntitle: Child contribution\n---\n' };
    },
  };
  const head = git(finalPR.checkout, 'rev-parse', 'HEAD');
  const tree = git(finalPR.checkout, 'rev-parse', 'HEAD^{tree}');
  const destination = world.refs.get(target);
  const checks = [
    {
      name: 'test',
      isRequired: true,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      detailsUrl: 'https://github.com/' + repository + '/actions/runs/50/job/51',
      checkSuite: { status: 'COMPLETED', workflowRun: { runAttempt: 1 } },
    },
  ];
  const ready = world.provider.ready;
  world.provider.ready = async function (...args) {
    return { ...(await ready.apply(this, args)), checks };
  };
  const merges = [];
  world.afterMerge((pr) => merges.push(pr.number));
  const attempts = [];
  const commit = f.boss.store.commit.bind(f.boss.store);
  const failure = Object.assign(Error('The dedicated Factory database operation failed (22P05).'), { code: '22P05' });
  t.mock.method(f.boss.store, 'commit', (operation, expected, writes) => {
    const delivery = writes
      .find(({ key }) => key === f.boss.key)
      ?.value.batches.find(({ id }) => id === batch.id)?.delivery;
    if (delivery && !attempts.length) {
      attempts.push({ operation, delivery });
      throw failure;
    }
    return commit(operation, expected, writes);
  });

  const runs = [];
  const attempt = 'before-delivery-write';
  const verifySuite = disposableSuite(() => false);
  await assert.rejects(runMerge(f, world, finalPR, attempt, runs, { batch, verifySuite, projectStores }), failure);
  const delivered = world.prs.get(finalPR.number).merge_commit_sha;
  assert.equal(attempts[0].delivery.revision, delivered);
  assert.deepEqual(attempts[0].delivery.tested, {
    commit: head,
    tree,
    parents: git(finalPR.checkout, 'show', '-s', '--format=%P', head).split(' '),
  });
  assert.equal(attempts[0].delivery.target, destination);
  assert.equal((await f.boss.batch(batch.issue)).delivery, undefined);
  const { value: interrupted } = await f.boss.store.get(f.boss.key);
  assert.equal(interrupted.writes[attempt].pr, finalPR.number);

  const pullRequests = [...world.prs.keys()];
  world.provider.publish = () => assert.fail('Retry must reconcile the existing PR.');
  const result = await runMerge(f, world, finalPR, 'retry-delivery-write', runs, {
    batch,
    previous: [{ id: attempt, status: 'blocked', evidence: failure.evidence }],
    verifySuite,
    projectStores,
  });
  assert.deepEqual(
    runs.map(({ head, tree, base }) => ({ head, tree, base })),
    [{ head, tree, base: destination }]
  );
  assert.deepEqual([...world.prs.keys()], pullRequests);
  assert.deepEqual(merges, [finalPR.number]);
  assert.equal(result.result.revision, delivered);
  const saved = (await f.boss.batch(batch.issue)).delivery;
  assert.deepEqual(saved, attempts[0].delivery);
  const receipt = evidenceJson(result, 'Candidate delivery receipt');
  assert.deepEqual(receipt.candidate, saved.tested);
  assert.deepEqual(
    receipt.jobs.map(({ runId, jobId }) => [runId, jobId]),
    [['50', '51']]
  );
  assert.deepEqual(receipt.checks, checks);
  assert.deepEqual(executed, commands);
  assert.deepEqual(
    [...receipt.bossChecks, ...receipt.browserReplays].map(({ command }) => command),
    [testCommand, ...commands]
  );
  const proof = bossClosureProof(f.root, result.result.deliveryReceipt, { head, tree });
  const [child] = proof.children;
  assert.equal(child.outstandingProof, hosted);
  const passing = child.requirements.filter(({ status }) => status === 'satisfied');
  assert.equal(passing.length, commands.length + 1);
  for (const { result: observed, evidence } of passing) {
    assert.equal(observed.recoveredFrom.attemptId, attempt);
    assert.deepEqual(observed.candidate, { commit: head, tree });
    for (const file of evidence) assert.equal(digest(readFileSync(file.path)), file.sha256);
  }
  const { value: completed } = await f.boss.store.get(f.boss.key);
  assert.equal(completed.writes[attempt], undefined);
  t.diagnostic(
    JSON.stringify({
      attempt,
      failedOperation: attempts[0].operation,
      finalPR: finalPR.number,
      head,
      tree,
      target: destination,
      delivered,
      jobs: receipt.jobs,
      localSuiteRuns: runs.length,
      childProof: child,
    })
  );
});

const deliveryCases = cases.length;

test('Final Boss publication resolves conflicts and passes the full suite before pushing a repair or opening its PR', async (t) => {
  const f = await fixture(t);
  const replayTest = 'scripts/disposable-repair.check.mjs';
  const replayCase = 'the repaired candidate meets the fixture requirement';
  const browserCase = 'Folder deletion reviews the selection, explains blockers and rechecks on confirmation';
  const vitestFile = 'src/lib/example.test.ts';
  const vitestCase = 'Example > repairs the selected case';
  mkdirSync(join(f.root, 'scripts'));
  addChange(
    f.root,
    'scripts/browser-scenario-policy.mjs',
    `export const flowBrowserScenarioNames = { '--folder-delete-selection': ${JSON.stringify(browserCase)} };\n`
  );
  addChange(
    f.root,
    replayTest,
    `import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

test(${JSON.stringify(replayCase)}, () => {
  assert.ok(existsSync('test-fix.txt'), 'The required repair is missing.');
});
test('an unrelated fixture must not run in the focused check', () => assert.fail('Unexpected case'));
`
  );
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['first'], []);
  world.prs.delete(finalPR.number);
  delete finalPR.number;
  const targetHead = addChange(f.root, 'first.txt', 'Independent target change\n');
  world.refs.set(target, targetHead);
  const verified = new Set();
  const writes = [];
  const checks = [];
  const failedCommand = ['node', '--test', `--test-name-pattern=^${replayCase}$`, replayTest];
  const browserCommand = ['node', 'scripts/flow-browser.mjs', '--ci-part=1a', '--folder-delete-selection'];
  const vitestCommand = [
    'pnpm',
    'exec',
    'vp',
    'test',
    'run',
    vitestFile,
    '--reporter=verbose',
    `--testNamePattern=(?:^|.* > )${vitestCase}$`,
  ];
  const execute = world.execute;
  world.execute = async (input) => {
    if (input.command === 'pnpm' && input.args.includes(vitestFile)) {
      assert.deepEqual([input.command, ...input.args], vitestCommand);
      checks.push({ kind: 'focused', command: vitestCommand });
      writeFileSync(input.log, ` ✓ ${vitestFile} > ${vitestCase} 5ms\n`);
      return '';
    }
    if (input.command === 'node') {
      const command = [input.command, ...input.args];
      checks.push({ kind: 'focused', command });
      if (command.includes(replayTest)) {
        // Node skips nested test files when the parent test context is inherited.
        return executeCommand({ ...input, environment: { NODE_TEST_CONTEXT: undefined } });
      }
      if (command[1] === 'scripts/flow-browser.mjs') {
        assert.deepEqual(command, browserCommand);
        const ranCase = existsSync(join(input.cwd, 'browser-fix.txt'));
        writeFileSync(input.log, ranCase ? `PASS ${browserCase}\n` : 'No scenarios ran.\n');
      } else writeFileSync(input.log, 'focused check passed\n');
      return '';
    }
    if (input.args[0] === 'push') {
      const head = pushRefspec(input.args).split(':')[0];
      assert.ok(verified.has(head), 'Factory pushed without passing the full local suite.');
      writes.push('repair push');
    }
    return execute(input);
  };
  const publish = world.provider.publish;
  world.provider.publish = function (workspace, head, details) {
    const tested = [...verified];
    assert.equal(tested.length, 1, 'A verified, unchanged tree must not run the full suite again.');
    assert.equal(
      git(f.root, 'rev-parse', head + '^{tree}'),
      git(f.root, 'rev-parse', tested[0] + '^{tree}'),
      'Factory opened a PR with a different tree than the tested candidate.'
    );
    writes.push(workspace.branch === batch.branch ? 'batch PR' : 'repair PR');
    return publish.call(this, workspace, head, details);
  };
  const result = await runMerge(f, world, finalPR, 'publish-after-local-checks', [], {
    batch,
    publishOnly: true,
    verifySuite({ head, tree, workspace }) {
      if (checks.some(({ kind }) => kind === 'full')) {
        assert.ok(
          checks.some(({ command }) => command?.includes(failedCommand[2])),
          'Full suite restarted before the failed test was replayed.'
        );
      }
      const suiteCheck = { kind: 'full', head, passed: false };
      checks.push(suiteCheck);
      assert.equal(workspace.base, targetHead);
      assert.equal(git(workspace.checkout, 'merge-base', 'HEAD', targetHead), targetHead);
      if (!existsSync(join(workspace.checkout, 'test-fix.txt'))) {
        const evidence = join(workspace.checkout, '.issues/evidence/failed-check.json');
        mkdirSync(dirname(evidence), { recursive: true });
        const nodeLog = join(dirname(evidence), 'factory.log');
        const browserLog = join(dirname(evidence), 'browser.log');
        const vitestLog = join(dirname(evidence), 'tests.log');
        writeFileSync(nodeLog, `✖ failing tests:\n\ntest at ${replayTest}:5:1\n✖ ${replayCase} (2.31ms)\n`);
        writeFileSync(browserLog, `START ${browserCase}\nFAIL ${browserCase}\n`);
        writeFileSync(vitestLog, ` FAIL  ${vitestFile} > ${vitestCase}\n`);
        writeFileSync(
          evidence,
          JSON.stringify({
            revision: head,
            snapshot_tree: tree,
            base: workspace.base,
            checks: [
              {
                name: 'flow-browser-1',
                command: [process.execPath, 'scripts/flow-browser.mjs', '--ci-part=1a'],
                passed: false,
                log: browserLog,
              },
              { name: 'tests', command: ['/test-bin/vp', 'test', 'run'], passed: false, log: vitestLog },
              { name: 'factory', command: ['pnpm', 'run', 'test:factory'], passed: false, log: nodeLog },
            ],
          })
        );
        throw Object.assign(Error('The full local suite failed.'), {
          verificationFailure: { summaries: [evidence] },
        });
      }
      verified.add(head);
      suiteCheck.passed = true;
      return passingFullSuite({ head, tree, workspace });
    },
    repair(error) {
      assert.deepEqual(writes, []);
      if (error.code === 'target-conflict') {
        writeFileSync(join(finalPR.checkout, 'first.txt'), 'first and independent target change\n');
        git(finalPR.checkout, 'add', 'first.txt');
        git(finalPR.checkout, 'commit', '--no-edit');
      } else {
        if (error.message.includes('full local suite failed')) addChange(finalPR.checkout, 'replay-fix.txt');
        else if (error.message.includes('--folder-delete-selection')) addChange(finalPR.checkout, 'browser-fix.txt');
        else {
          assert.match(error.message, /Focused repair check failed/);
          addChange(finalPR.checkout, 'test-fix.txt');
        }
      }
      return {};
    },
  });
  assert.deepEqual(writes, ['repair push', 'repair PR', 'batch PR']);
  const failedReplay = checks.findIndex(
    ({ kind, command }) => kind === 'focused' && JSON.stringify(command) === JSON.stringify(failedCommand)
  );
  const passingReplay = checks.findIndex(
    ({ kind, command }, index) =>
      index > failedReplay && kind === 'focused' && JSON.stringify(command) === JSON.stringify(failedCommand)
  );
  const finalSuite = checks.findLastIndex(({ kind }) => kind === 'full');
  assert.equal(checks.filter(({ command }) => JSON.stringify(command) === JSON.stringify(browserCommand)).length, 4);
  assert.equal(checks.filter(({ command }) => command === vitestCommand).length, 3);
  assert.equal(checks.filter(({ kind }) => kind === 'full').length, 2);
  assert.ok(failedReplay >= 0, 'Factory replays the command from the retained failed check.');
  assert.ok(passingReplay > failedReplay, 'A materially changed repair retries the retained failed command.');
  assert.ok(
    checks.slice(failedReplay + 1, passingReplay).every(({ kind }) => kind !== 'full'),
    'Factory does not run the full suite between focused replays.'
  );
  assert.ok(passingReplay < finalSuite, 'Factory finishes the focused replay before the final suite.');
  const timingFile = result.evidence.find(({ key }) => key === 'mergeTiming');
  const timing = JSON.parse(readFileSync(timingFile.path, 'utf8'));
  const replayIntervals = timing.intervals.filter(
    ({ phase, command }) => phase === 'focused-command' && JSON.stringify(command) === JSON.stringify(failedCommand)
  );
  const suiteIntervals = timing.intervals.filter(({ phase }) => /suite/.test(phase));
  const browserIntervals = timing.intervals.filter(
    ({ command }) => JSON.stringify(command) === JSON.stringify(browserCommand)
  );
  assert.deepEqual(
    browserIntervals.map(({ status }) => status),
    ['failed', 'passed', 'passed', 'passed']
  );
  assert.deepEqual(
    replayIntervals.map(({ status }) => status),
    ['failed', 'passed', 'passed']
  );
  assert.notEqual(replayIntervals[0].revision, replayIntervals[1].revision);
  assert.equal(replayIntervals.at(-1).revision, result.result.head);
  assert.equal(browserIntervals.at(-1).revision, result.result.head);
  assert.ok(suiteIntervals.some(({ status }) => status === 'failed'));
  assert.equal(checks.findLast(({ kind }) => kind === 'full').passed, true);
  t.diagnostic(JSON.stringify({ replays: replayIntervals, fullSuites: suiteIntervals }));
  assert.equal(world.prs.get(result.result.pr).base.ref, target);
  assert.notEqual(result.result.head, [...verified][0]);
});

test('An unresolved full suite failure leaves the final batch and repair branches unpublished', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['first'], []);
  world.prs.delete(finalPR.number);
  delete finalPR.number;
  const findIssueBranchPR = world.provider.findIssueBranchPR;
  world.provider.findIssueBranchPR = async function (branch) {
    return (await findIssueBranchPR.call(this, branch)) ?? null;
  };
  const refs = new Map(world.refs);
  const prs = new Map(world.prs);
  const progress = [];
  const runs = [];
  await assert.rejects(
    runMerge(f, world, finalPR, 'fail-before-publish', runs, {
      batch,
      publishOnly: true,
      onProgress(message) {
        progress.push(message);
      },
      verifySuite: disposableSuite(() => true),
      repair() {
        addChange(finalPR.checkout, 'unsuccessful-repair.txt');
        return {};
      },
    }),
    (error) => {
      assert.match(error.message, /held the batch|repair attempts/);
      assert.match(error.message, /The disposable combined check failed\./);
      assert.equal(evidenceJson(error, 'Disposable full suite').checks[0].passed, false);
      return true;
    }
  );
  assert.ok(progress.some((message) => message.includes('does not identify a supported focused command')));
  assert.ok(runs.length > 1, 'The repaired candidate needs another full verification.');
  assert.ok(runs.every(({ kind }) => kind === 'full'));
  assert.deepEqual(world.refs, refs);
  assert.deepEqual(world.prs, prs);
});

test('Boss Merge confirms the original browser failure before publishing its batch PR', async (t) => {
  const { root, service } = captureFixture(t);
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'branch', target, base);
  git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  const config = { provider: 'github', repository, target, remote: 'origin' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const head = addChange(root, 'browser-candidate.txt');
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  const batch = generateBatch('browser-failure', {
    included: { '20261025-existing': { pr: 1, revision: head, head } },
  });
  git(root, 'branch', batch.branch, head);
  const world = repositoryWorld(root);
  world.refs.set(batch.branch, head);
  world.provider.findIssueBranchPR = async () => null;
  const name = 'flow-browser-1';
  const browserError = 'Error: the browser timed out opening the selected issue.';
  const stop = 'The worker could not reproduce the failing locator.';
  const flows = createIssueFlows(service, {
    observer: {
      async observe() {
        return {};
      },
    },
    deliveryOptions: {
      provider: world.provider,
      execute: world.execute,
      async verifyWork() {
        return { evidence: [] };
      },
      async verifyBossCompatibility() {
        return [];
      },
      async verifyStack(_ctx, workspace, folder) {
        mkdirSync(folder, { recursive: true });
        const path = join(folder, 'verification.json');
        const log = join(folder, 'browser.log');
        writeFileSync(log, browserError);
        writeFileSync(
          path,
          JSON.stringify({
            revision: git(workspace.checkout, 'rev-parse', 'HEAD'),
            snapshot_tree: git(workspace.checkout, 'rev-parse', 'HEAD^{tree}'),
            base: workspace.base,
            checks: [{ name, log, exit: 1, passed: false }],
          })
        );
        throw Object.assign(Error(browserError), {
          evidence: [{ path, label: 'Verification summary' }],
          verificationFailure: { summaries: [path] },
        });
      },
      async repair(_error, _round, { folder }) {
        const path = join(folder, 'worker.log');
        writeFileSync(path, stop);
        return { status: 'blocked', summary: stop, evidence: [{ path, label: 'Repair output' }] };
      },
    },
  });
  t.after(() => flows.close());
  await ensureProjectStores(service, { fresh: true });
  const stores = service.projectStores;
  const boss = new BossDelivery(stores.coordination, repository, target);
  await boss.enable({ batching: true });
  await boss.update((state) => {
    state.batches = [batch];
  });
  const issue = await flows.prepareBossBatch(config, batch);
  await flows.action({
    action: 'start',
    issueId: batch.issue,
    blockId: 'merge',
    confirmed: true,
    revision: flows.read(issue).revision,
  });
  await flows.active.get(batch.issue)?.task;

  const { flow } = await stores.readIssue(batch.issue);
  const attempt = flow.blocks.find(({ kind }) => kind === 'merge').attempts.at(-1);
  assert.equal(attempt.status, 'blocked');
  assert.equal(attempt.confirmationFailure, undefined);
  assert.ok(attempt.summary.includes(browserError), attempt.summary);
  assert.ok(attempt.summary.includes(name));
  assert.ok(attempt.summary.includes(stop));
  assert.equal(flow.destination.pr, undefined);
  assert.equal(world.prs.size, 0);
  assert.equal(world.refs.get(batch.branch), head);
  const { value: receipt } = await stores.coordination.get('operations/finish-' + attempt.id);
  assert.equal(receipt.status, 'confirmed');
  const [repair] = evidenceJson(attempt, 'Merge repair index').attempts;
  assert.deepEqual(repair.failure.revision, { commit: head, tree, parents: [base], comparisonTarget: base });
  const [check] = repair.failure.checks;
  assert.equal(check.name, name);
  assert.equal(readFileSync(check.log.path, 'utf8'), browserError);
  assert.ok(repair.failure.handoffEventId);
  const output = attempt.evidence.find(({ label }) => label === 'Repair output');
  assert.equal(readFileSync(output.path, 'utf8'), stop);
  t.diagnostic(
    JSON.stringify({
      status: attempt.status,
      summary: attempt.summary,
      candidate: repair.failure.revision,
      check: { name, log: browserError },
      handoff: repair.failure.handoffEventId,
      repairOutput: stop,
    })
  );
});

test('Boss batch recovery defers an isolated failure and its dependents, then rechecks a replacement PR', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const { issues, batch, finalPR } = await integrateRecoveryBatch(f, world, ['fault', 'healthy', 'dependent'], runs);
  const [fault] = issues;
  const prerequisites = { dependent: ['fault'], 'later-dependent': ['fault'] };
  const verifySuite = disposableSuite(
    (checkout) => existsSync(join(checkout, 'fault.txt')) && !existsSync(join(checkout, 'fixed.txt'))
  );
  const result = await runMerge(f, world, finalPR, 'defer-batch-fault', runs, {
    batch,
    prerequisites,
    verifySuite,
    repair() {
      return {};
    },
  });
  const decision = evidenceJson(result, 'Boss batch failure isolation');
  const repair = evidenceJson(result, 'Merge repair index').attempts[0];
  assert.equal(decision.failure.head, repair.failure.revision.commit);
  assert.equal(decision.failure.tree, repair.failure.revision.tree);
  assert.deepEqual(
    decision.probes.map(({ issue, status }) => [issue, status]),
    [
      [undefined, 'failed'],
      ['fault', 'passed'],
      ['healthy', 'failed'],
      ['dependent', 'failed'],
      [undefined, 'failed'],
      ['fault', 'passed'],
      [undefined, 'passed'],
    ]
  );
  assert.deepEqual(decision.probes[1].excluded, ['fault', 'dependent']);
  assert.equal(decision.probes[1].candidate.tree, decision.probes.at(-1).candidate.tree);
  assert.equal(decision.probes.at(-1).candidate.head, decision.rebuilt);
  const restarted = { ...f, boss: await f.reopen() };
  const stored = await restarted.boss.batch(batch.issue);
  assert.deepEqual(Object.keys(stored.included), ['healthy']);
  assert.deepEqual(stored.deferrals.fault.contribution, batch.included.fault);
  assert.match((await restarted.boss.contribution('dependent')).reason, /requires fault/);
  assert.equal(git(fault.checkout, 'rev-parse', 'HEAD'), batch.included.fault.head);
  assert.ok(world.prs.get(fault.number).merged_at);
  assert.equal(stored.delivery.tested.commit, world.prs.get(finalPR.number).head.sha);
  assert.equal(stored.delivery.tested.commit, runs.at(-1).head);
  assert.equal(stored.delivery.merge.tree, runs.at(-1).tree);
  assert.equal(stored.delivery.revision, world.refs.get(target));
  assert.deepEqual(git(f.root, 'ls-tree', '--name-only', world.refs.get(target)).split('\n'), [
    '.gitignore',
    'healthy.txt',
  ]);

  await assert.rejects(runMerge(restarted, world, fault, 'retry-original-fault', runs), /remains deferred/);
  const dependent = pullRequest(f, world, 'later-dependent', 50, published[1]);
  await assert.rejects(
    runMerge(restarted, world, dependent, 'dependent-retry', runs, { prerequisites }),
    /prerequisite fault/
  );
  assert.equal(world.prs.get(dependent.number).base.ref, target);

  const replacement = pullRequest(f, world, 'fault', 51, published[0], 'issue/fixed-fault');
  await assert.rejects(
    runMerge(restarted, world, replacement, 'still-faulty', runs, { verifySuite, repair: () => ({}) }),
    /combined check failed/
  );
  assert.equal((await restarted.boss.contribution('fault')).status, 'Deferred');
  assert.equal(world.prs.get(replacement.number).state, 'open');
  world.refs.set(target, stored.delivery.revision);
  const { checkout } = replacement;
  addChange(checkout, 'fixed.txt');
  const candidate = git(checkout, 'rev-parse', 'HEAD');
  world.refs.set(replacement.branch, candidate);
  world.prs.get(replacement.number).head.sha = candidate;
  world.onReady(({ number }) => {
    if (number === replacement.number)
      throw Object.assign(Error('Protected receiving branch refuses the replacement.'), { code: 'target-protection' });
  });
  await assert.rejects(
    runMerge(restarted, world, replacement, 'protected-fault', runs, {
      verifySuite,
      previous: [{ id: 'still-faulty', status: 'failed' }],
    }),
    /Protected receiving branch refuses the replacement/
  );
  assert.equal((await restarted.boss.contribution('fault')).status, 'Deferred');
  world.onReady(null);
  const rejoined = await runMerge(restarted, world, replacement, 'fixed-fault', runs, {
    verifySuite,
    previous: [
      { id: 'still-faulty', status: 'failed' },
      { id: 'protected-fault', status: 'failed' },
    ],
  });
  assert.equal((await restarted.boss.contribution('fault')).status, 'Integrated');
  assert.equal(rejoined.result.pr, replacement.number);
  assert.deepEqual(
    runs.slice(-2).map(({ kind, base }) => [kind, base]),
    [
      ['focused', rejoined.result.target],
      ['full', rejoined.result.target],
    ]
  );
  assert.equal(runs.at(-1).head, rejoined.result.head);
  assert.equal(rejoined.result.rejoin.merge.tree, runs.at(-1).tree);
  assert.deepEqual(rejoined.result.rejoin.checks, ['combined fixture assertion']);
  assert.deepEqual((await restarted.boss.batch(batch.issue)).deferrals, stored.deferrals);
  t.diagnostic(
    JSON.stringify({
      probes: decision.probes,
      deferred: stored.deferrals,
      delivered: stored.delivery,
      rejoined: rejoined.result,
    })
  );
});

test('Boss batch recovery holds a failure shared by every isolation candidate', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['one', 'two'], runs);
  const initial = world.refs.get(target);
  await assert.rejects(
    runMerge(f, world, finalPR, 'hold-unknown-cause', runs, {
      batch,
      verifySuite: disposableSuite(() => true),
      repair: () => ({}),
    }),
    (error) => {
      assert.match(error.message, /could not be isolated/);
      const { probes } = evidenceJson(error, 'Boss batch failure isolation');
      assert.deepEqual(
        probes.map(({ status }) => status),
        ['failed', 'failed', 'failed']
      );
      t.diagnostic(JSON.stringify({ heldTarget: initial, probes }));
      return true;
    }
  );
  assert.equal(world.refs.get(target), initial);
  assert.equal(world.prs.get(finalPR.number).state, 'open');
  assert.deepEqual((await f.boss.batch(batch.issue)).included, batch.included);
});

async function stageLegacySuccessor(f, world, batch, runs, later) {
  const successor = generateBatch('legacy-successor', {
    base: batch.tip,
    included: {},
    sealedAt: null,
    rolledOver: [],
    repairs: [],
  });
  await f.boss.update(({ batches }) => {
    batches[0].sealedAt = f.boss.store.now();
    batches.push(successor);
  });
  await runMerge(f, world, later, 'later-contribution', runs);
  const [, next] = (await current(f)).batches;
  assert.equal(next.base, batch.tip);
  return next;
}

test('Boss batch recovery excludes inherited contributions after an earlier batch defers them', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['fault'], runs);
  const later = pullRequest(f, world, 'later', 21, published[1]);
  const next = await stageLegacySuccessor(f, world, batch, runs, later);
  const initial = world.refs.get(target);
  const verifySuite = disposableSuite((checkout) => existsSync(join(checkout, 'fault.txt')));
  const deferred = await runMerge(f, world, finalPR, 'all-deferred', runs, {
    batch,
    verifySuite,
    repair: () => ({}),
  });
  assert.match(deferred.summary, /deferred every contribution/);
  assert.equal(world.refs.get(target), initial);
  const nextPR = finalPullRequest(f, world, next, 22);
  const delivered = await runMerge(f, world, nextPR, 'deliver-later', runs, { batch: next, verifySuite });
  assert.equal(git(f.root, 'ls-tree', '--name-only', world.refs.get(target)).split('\n').at(-1), 'later.txt');
  assert.equal(git(f.root, 'ls-tree', '--name-only', world.refs.get(target), 'fault.txt'), '');
  assert.equal(delivered.result.batchDelivery.merge.tree, runs.at(-1).tree);
  t.diagnostic(JSON.stringify({ stagedBase: next.base, delivered: delivered.result.batchDelivery }));
});

test('a later legacy batch delivers only its own contribution and preserves an earlier blocked batch for retry', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['earlier'], runs);
  const later = pullRequest(f, world, 'later', 21, published[1]);
  const next = await stageLegacySuccessor(f, world, batch, runs, later);
  await f.boss.update(({ batches }) => {
    batches[0].stoppedAttempt = 'earlier-blocked';
  });
  const staleTarget = addChange(f.root, 'upstream.txt');
  world.refs.set(target, staleTarget);
  const nextPR = finalPullRequest(f, world, next, 22);
  let refreshedTarget;
  world.onReady(({ head, base }) => {
    if (head.ref !== batchFinalBranch(next.id) || base.ref !== target || refreshedTarget) return;
    refreshedTarget = addChange(f.root, 'upstream-during-checks.txt');
    world.refs.set(target, refreshedTarget);
  });
  const delivered = await runMerge(f, world, nextPR, 'deliver-later', runs, { batch: next });
  assert.ok(refreshedTarget);
  assert.equal(delivered.result.target, refreshedTarget);
  const files = (revision) => git(f.root, 'ls-tree', '--name-only', revision).split('\n');
  const expectedFiles = ['.gitignore', 'later.txt', 'upstream-during-checks.txt', 'upstream.txt'];
  assert.deepEqual(files(delivered.result.revision), expectedFiles);
  assert.notEqual(git(f.root, 'merge-base', delivered.result.revision, batch.tip), batch.tip);
  assert.deepEqual([world.prs.get(nextPR.number).state, world.prs.get(finalPR.number).state], ['open', 'open']);
  assert.notEqual(delivered.result.pr, nextPR.number);
  const earlier = await f.boss.batch(batch.issue);
  assert.equal(earlier.delivery, undefined);
  assert.deepEqual(earlier.included, batch.included);
  const retried = await runMerge(f, world, finalPR, 'retry-earlier', runs, { batch: earlier });
  assert.deepEqual(files(retried.result.revision), [expectedFiles[0], 'earlier.txt', ...expectedFiles.slice(1)]);
  assert.equal(retried.result.target, delivered.result.revision);
  t.diagnostic(JSON.stringify({ staleTarget, delivered: delivered.result.revision, retried: retried.result.revision }));
});

test('a legacy batch conflict names its contribution and leaves other batches deliverable', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['earlier'], runs);
  const later = pullRequest(f, world, 'later', 21, published[1]);
  const next = await stageLegacySuccessor(f, world, batch, runs, later);
  const conflicting = addChange(f.root, 'later.txt', 'upstream edits the same file\n');
  world.refs.set(target, conflicting);
  const nextPR = finalPullRequest(f, world, next, 22);
  const missingRepair = Object.assign(Error('Stop with the conflict saved.'), { terminalStatus: 'interrupted' });
  const progress = [];
  await assert.rejects(
    runMerge(f, world, nextPR, 'conflicting-later', runs, {
      batch: next,
      onProgress: (message) => progress.push(message),
      repair() {
        throw missingRepair;
      },
    }),
    missingRepair
  );
  assert.match(
    progress.join('\n'),
    /Boss batch .* conflicts with its target\. Could not replay later:[\s\S]*CONFLICT.*later\.txt/
  );
  const independentCheckout = join(f.root, '.issues/issue-work', next.issue + '-final');
  assert.equal(git(independentCheckout, 'diff', '--name-only', '--diff-filter=U'), 'later.txt');
  assert.equal(world.refs.get(target), conflicting);
  assert.equal((await f.boss.batch(next.issue)).delivery, undefined);
  assert.equal(world.prs.get(nextPR.number).state, 'open');
  const delivered = await runMerge(f, world, finalPR, 'deliver-earlier', runs, { batch });
  assert.equal(git(f.root, 'show', delivered.result.revision + ':later.txt'), 'upstream edits the same file');
  assert.equal(git(f.root, 'show', delivered.result.revision + ':earlier.txt'), 'earlier.txt');
  const repaired = await runMerge(f, world, nextPR, 'recover-later', runs, {
    batch: next,
    previous: [{ id: 'conflicting-later', status: 'failed', evidence: missingRepair.evidence }],
    repair(_error, _round, { workspace }) {
      assert.equal(workspace?.checkout, independentCheckout, 'The repair must run in the final batch checkout.');
      writeFileSync(join(workspace.checkout, 'later.txt'), 'upstream and later\n');
      git(workspace.checkout, 'add', '--', 'later.txt');
      git(workspace.checkout, 'commit', '--no-edit');
      return {};
    },
  });
  assert.equal(git(f.root, 'show', repaired.result.revision + ':later.txt'), 'upstream and later');
  assert.equal(git(f.root, 'show', repaired.result.revision + ':earlier.txt'), 'earlier.txt');
});

test('Boss Merge records a failed local browser shard, its repair handoff and CI on the repaired candidate', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const pr = pullRequest(f, world, 'browser-repair', 1, published[0]);
  const start = git(pr.checkout, 'rev-parse', 'HEAD');
  const originalTree = git(pr.checkout, 'rev-parse', 'HEAD^{tree}');
  const ready = world.provider.ready;
  world.provider.ready = async function (...args) {
    const result = await ready.apply(this, args);
    const startedAt = new Date(Date.now() - 10).toISOString();
    result.checks.push({
      detailsUrl: 'https://github.com/' + repository + '/actions/runs/50/job/1',
      startedAt,
      completedAt: new Date().toISOString(),
      checkSuite: { status: 'COMPLETED', workflowRun: { runAttempt: 2 } },
    });
    return result;
  };
  const repairs = [];
  const result = await runMerge(f, world, pr, 'browser-merge', [], {
    verifySuite({ head, folder }) {
      if (head !== start) return [];
      mkdirSync(folder, { recursive: true });
      const time = new Date().toISOString();
      const path = join(folder, 'verification.json');
      writeFileSync(
        path,
        JSON.stringify({
          revision: head,
          checks: [{ name: 'flow-browser-part-2', startedAt: time, finishedAt: time, passed: false }],
        })
      );
      throw Object.assign(Error('Browser shard failed'), {
        verificationFailure: {},
        evidence: [{ key: 'report', path }],
      });
    },
    repair(_error, _round, { conversation }) {
      conversation.turnId = 'repair-turn';
      repairs.push(addChange(pr.checkout, 'browser-shard-fix.txt'));
      return { status: 'completed' };
    },
  });
  const report = JSON.parse(readFileSync(result.evidence.find(({ key }) => key === 'mergeTiming').path));
  const interval = (phase) => report.intervals.find((entry) => entry.phase === phase);
  const shard = interval('local-suite-check');
  assert.deepEqual(
    [shard.name, shard.status, shard.revision, shard.tree],
    ['flow-browser-part-2', 'failed', start, originalTree]
  );
  assert.equal(interval('local-suite').revision, start);
  const repair = interval('repair');
  assert.equal(repair.sourceEventId, interval('repair-handoff').id);
  assert.equal(repair.turnId, 'repair-turn');
  assert.equal(repair.repairedRevision, repairs[0]);
  const ci = interval('first-ci-discovery');
  assert.deepEqual([ci.revision, ci.runId, ci.runAttempt], [repairs[0], '50', 2]);
  assert.equal(ci.repairAttemptId, repair.repairAttemptId);
  assert.equal(ci.runnerRevision, report.runnerRevision);
  assert.equal(interval('ci-queue').elapsedMs, null);
  assert.equal(report.coveredMs + report.unclassifiedMs, report.elapsedMs);
});

test('Boss Merge retains a slot outage and a later check outage across separate retries', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const pr = pullRequest(f, world, 'store-retry', 1, published[1]);
  await f.boss.admission('other-issue', 'holder', published[0]);
  const outage = Object.assign(Error('Coordination offline'), { code: 'STORE_UNAVAILABLE' });
  let offline = false;
  const get = f.boss.store.get.bind(f.boss.store);
  t.mock.method(f.boss.store, 'get', (key) => {
    if (offline) throw outage;
    return get(key);
  });
  await assert.rejects(
    runMerge(f, world, pr, 'slot-outage', [], {
      onProgress(message) {
        if (message.includes('Waiting for the Boss delivery slot')) offline = true;
      },
    }),
    outage
  );
  const timingPath = (attempt, name = 'merge-timing.json') => join(f.root, '.issues', 'evidence', attempt, name);
  const readTiming = (attempt) => JSON.parse(readFileSync(timingPath(attempt), 'utf8'));
  const request = readTiming('slot-outage').intervals.filter(({ phase }) => phase === 'boss-slot-request');
  assert.deepEqual(
    request.map(({ status }) => status),
    ['queued', 'failed']
  );
  assert.deepEqual(request[1].storeError, { phase: 'boss-slot-request', code: 'STORE_UNAVAILABLE' });
  assert.ok(request[1].revision && request[1].tree);
  offline = false;
  await f.boss.finish('slot-outage');
  await f.boss.finish('holder');
  await assert.rejects(
    runMerge(f, world, pr, 'audit-outage', [], {
      previous: [{ id: 'slot-outage', status: 'blocked' }],
      verifyLocal() {
        throw outage;
      },
    }),
    outage
  );
  const original = readFileSync(timingPath('audit-outage', 'merge-timing-live.json'), 'utf8');
  const audit = readTiming('audit-outage');
  const failed = audit.intervals.find(({ phase }) => phase === 'local-preflight');
  assert.equal(audit.resumedFrom.attemptId, 'slot-outage');
  assert.deepEqual(failed.storeError, { phase: 'local-preflight', code: 'STORE_UNAVAILABLE' });
  assert.ok(failed.revision && failed.tree && failed.target);
  await runMerge(f, world, pr, 'store-recovered', [], {
    previous: [{ id: 'audit-outage', status: 'blocked' }],
  });
  const retry = readTiming('store-recovered');
  assert.equal(retry.resumedFrom.attemptId, 'audit-outage');
  assert.ok(retry.intervals.some(({ phase, status }) => phase === 'boss-slot-request' && status === 'granted'));
  assert.ok(retry.intervals.some(({ phase, status }) => phase === 'merge-confirmation' && status === 'completed'));
  assert.equal(readFileSync(timingPath('audit-outage', 'merge-timing-live.json'), 'utf8'), original);
  t.diagnostic(JSON.stringify({ queuedAndFailed: request, laterFailure: failed, retryOf: retry.resumedFrom }));
});

async function waitForQueue(f, issue) {
  for (let count = 0; count < 100; count++) {
    if ((await current(f)).queue.some((entry) => entry.issue === issue)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Merge did not request its delivery slot.');
}

test('a paused preparation waiter releases the next issue to prepare', async (t) => {
  const f = await fixture(t);
  const first = await contributionWithoutPR(f, 'first');
  const second = await contributionWithoutPR(f, 'second');
  const third = await contributionWithoutPR(f, 'third');
  const requests = [first, second, third].map((work, index) => ({
    issueId: work.issue,
    attempt: work.issue,
    batchBranch: work.contribution.branch,
    publishedAt: published[index],
  }));
  await f.boss.requestSlot(requests[0]);
  await f.boss.requestSlot(requests[1]);
  await f.boss.requestSlot(requests[2]);
  const basis = { batchBranch: first.contribution.branch, candidateRef: 'issue/first', candidateHead: 'candidate' };
  await f.boss.setPreparationBasis('first', basis);
  assert.equal(await f.boss.claimPreparation(requests[1], basis), true);

  await f.boss.finish('second', { paused: true });

  assert.equal(await f.boss.claimPreparation(requests[2], basis), true);
});

async function contributionWithoutPR(f, issue) {
  const batch = await f.boss.reserveWorkBatch(issue, 'work-' + issue);
  const checkout = join(f.root, '.issues', issue);
  const branch = 'issue/' + issue;
  const base = git(f.root, 'rev-parse', f.destination);
  git(f.root, 'worktree', 'add', '-b', branch, checkout, base);
  const head = addChange(checkout, issue + '.txt');
  return { issue, checkout, branch, head, base, contribution: { batchId: batch.id, branch: batch.branch, base } };
}

function holdContributionChecks(world, holder) {
  const ready = world.provider.ready;
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let pending = true;
  world.provider.ready = function (pr, branch, head, options) {
    if (pending && branch === holder.branch && options?.waitForChecks)
      throw Object.assign(Error('Waiting for the contribution checks.'), {
        code: 'STRATEGY_PENDING',
        ciProgress: { head, completedSuites: [], earlyChecksRunning: true },
      });
    return ready.call(this, pr, branch, head, options);
  };
  return {
    waiting: waiting.promise,
    delay() {
      waiting.resolve();
      return release.promise;
    },
    release() {
      pending = false;
      release.resolve();
    },
  };
}

function assertUnpublishedContribution(world, work) {
  assert.equal(world.refs.has(work.branch), false, 'Preparation must not push the queued branch.');
  assert.equal(
    [...world.prs.values()].some(({ head }) => head.ref === work.branch),
    false
  );
  assert.equal(git(work.checkout, 'rev-parse', 'HEAD'), work.head, 'The main issue checkout is unchanged.');
}

async function observeQueuedPreparation(f, world, { first, second, third }, checks) {
  const observed = { prepared: Promise.withResolvers(), preparation: [], promotions: [] };
  const tasks = [];
  tasks.push(runMerge(f, world, first, 'first', [], { contribution: first.contribution, mergeDelay: checks.delay }));
  try {
    await Promise.race([checks.waiting, tasks[0]]);
    assert.equal((await current(f)).holder, 'first');
    tasks.push(mergeWithPreparationObservation(f, world, second, observed));
    await waitForQueue(f, second.issue);
    tasks.push(mergeWithPreparationObservation(f, world, third, observed));
    await waitForQueue(f, third.issue);
    assert.equal(
      await Promise.race([observed.prepared.promise.then(() => true), delay(5000, false, { ref: false })]),
      true,
      'The next contribution did not prepare before the current GitHub checks finished.'
    );
    await delay(1100);
    assert.deepEqual(observed.preparation, ['second']);
    assert.equal((await current(f)).holder, 'first');
    assertUnpublishedContribution(world, second);
    assertUnpublishedContribution(world, third);
  } finally {
    checks.release();
    await Promise.allSettled(tasks);
  }
  return { ...observed, results: (await Promise.all(tasks)).map(({ result }) => result) };
}

function mergeWithPreparationObservation(f, world, work, { preparation, prepared, promotions }) {
  return runMerge(f, world, work, work.issue, [], {
    contribution: work.contribution,
    onProgress(message) {
      if (message.includes('Reused the prepared Boss contribution')) promotions.push(work.issue);
    },
    verifyLocal({ checkout }) {
      if (checkout === work.checkout) return;
      assert.equal(readFileSync(join(checkout, 'first.txt'), 'utf8'), 'first.txt\n');
      assert.equal(readFileSync(join(checkout, work.issue + '.txt'), 'utf8'), work.issue + '.txt\n');
      preparation.push(work.issue);
      prepared.resolve();
    },
  });
}

function advanceBatchAfterMerge(f, world, first) {
  const landedTarget = Promise.withResolvers();
  world.afterMerge(({ head, base, merge_commit_sha }) => {
    if (head.ref !== first.branch) return;
    const checkout = join(f.root, '.issues', 'advanced-batch-target');
    git(f.root, 'worktree', 'add', '--detach', checkout, merge_commit_sha);
    const advanced = addChange(checkout, 'advanced-target.txt');
    world.refs.set(base.ref, advanced);
    landedTarget.resolve(advanced);
  });
  return landedTarget;
}

for (const advanced of [false, true]) {
  const outcome = advanced ? 'and rechecks a changed batch tip' : 'while the holder waits for GitHub checks';
  test('only the next Boss contribution prepares ' + outcome, async (t) => {
    const f = await fixture(t);
    const world = repositoryWorld(f.root);
    const first = await contributionWithoutPR(f, 'first');
    const second = await contributionWithoutPR(f, 'second');
    const third = await contributionWithoutPR(f, 'third');
    assert.equal(second.contribution.batchId, first.contribution.batchId);
    assert.equal(third.contribution.batchId, first.contribution.batchId);
    const newTarget = advanced && advanceBatchAfterMerge(f, world, first);
    const checks = holdContributionChecks(world, first);
    observePrivateFetches(world);
    const observed = await observeQueuedPreparation(f, world, { first, second, third }, checks);
    assert.deepEqual(observed.promotions, advanced ? [] : ['second']);
    assertNoFetchRefs(f.root);
    assert.deepEqual(
      observed.results.map(({ pr }) => pr),
      [...world.prs.keys()]
    );
    assert.ok([...world.prs.values()].every(({ merged_at }) => merged_at));
    if (newTarget) {
      assert.equal(observed.results[1].target, await newTarget.promise);
      assert.equal(git(second.checkout, 'show', 'HEAD:advanced-target.txt'), 'advanced-target.txt');
    }
  });
}

const conflictFiles = [' shared a.txt', 'shared b.txt'];

function sharedBase(f, world) {
  for (const path of conflictFiles) addChange(f.root, path, 'Base\n');
  world.refs.set(f.destination, git(f.root, 'rev-parse', 'HEAD'));
}

function conflictingPR(f, world, issue, number) {
  const pr = pullRequest(f, world, issue, number, published[number - 1]);
  for (const path of conflictFiles) addChange(pr.checkout, path, issue + '\n');
  const head = git(pr.checkout, 'rev-parse', 'HEAD');
  world.prs.get(number).head.sha = head;
  return { ...pr, head };
}

function unresolvedPaths(checkout) {
  const output = execFileSync('git', ['-C', checkout, 'ls-files', '--unmerged', '-z'], {
    encoding: 'utf8',
    env: cleanEnvironment(),
  });
  return [
    ...new Set(
      output
        .split('\0')
        .filter(Boolean)
        .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    ),
  ];
}

function conflictEvents(outcome) {
  const file = outcome.evidence.find(({ key }) => key === 'mergeConflicts');
  return JSON.parse(readFileSync(file.path, 'utf8')).events;
}

function mergeConflictsIn(checkout, commit) {
  const trailers = git(checkout, 'show', '-s', '--format=%(trailers:key=Merge-Conflict)', commit);
  return trailers.split('\n').filter(Boolean);
}

for (const destination of ['dev', target]) {
  const delivery = destination === target ? 'batch contribution' : 'direct delivery';
  test('Boss Merge local target checks gate ' + delivery + ' for two queued conflicting candidates', async (t) => {
    const f = await fixture(t, { destination });
    const world = repositoryWorld(f.root, destination);
    sharedBase(f, world);
    const first = conflictingPR(f, world, 'first', 1);
    const second = conflictingPR(f, world, 'second', 2);
    const firstReady = Promise.withResolvers();
    const release = Promise.withResolvers();
    world.onReady(async ({ number }) => {
      if (number !== first.number) return;
      firstReady.resolve();
      await release.promise;
    });

    const events = [];
    const execute = world.execute;
    world.execute = async (input) => {
      const { args, cwd } = input;
      if (cwd === second.checkout && args[0] === 'fetch') {
        const branch = args.at(-1).match(/refs\/heads\/([^:]+)/)[1];
        const { holder } = await current(f);
        assert.equal(holder, 'second');
        events.push({ operation: 'fetch', branch, target: world.refs.get(branch), holder });
      }
      if (cwd === second.checkout && args[0] === 'merge' && args.includes('--no-edit'))
        events.push({ operation: 'merge', target: args.at(-1) });
      if (cwd === second.checkout && args[0] === 'push')
        events.push({ operation: 'push', head: pushRefspec(args).split(':')[0] });
      return execute(input);
    };
    const gh = world.provider.gh;
    world.provider.gh = function (args) {
      if (args[1].endsWith('/pulls/' + second.number) && args[3] === 'PATCH')
        events.push({ operation: 'retarget', branch: args[5].slice('base='.length) });
      return gh.call(this, args);
    };
    let paths, resolution, advancedTarget;
    const firstMerge = runMerge(f, world, first, 'first', []);
    await Promise.race([firstReady.promise, firstMerge]);
    const effectiveBranch = world.prs.get(first.number).base.ref;
    const secondMerge = runMerge(f, world, second, 'second', [], {
      repair() {
        assert.ok(
          !events.some(({ operation }) => ['retarget', 'push'].includes(operation)),
          'GitHub was updated before local conflict resolution.'
        );
        const currentTarget = git(second.checkout, 'rev-parse', 'MERGE_HEAD');
        paths = unresolvedPaths(second.checkout);
        assert.deepEqual(paths, conflictFiles);
        for (const path of paths) writeFileSync(join(second.checkout, path), 'first and second\n');
        git(second.checkout, 'add', '--', ...paths);
        git(second.checkout, 'commit', '--no-edit');
        resolution = git(second.checkout, 'rev-parse', 'HEAD');
        events.push({ operation: 'resolved', head: resolution, target: currentTarget, paths });
        return {};
      },
      verifyLocal({ base }) {
        events.push({ operation: 'check', target: base });
        if (advancedTarget) return;
        advancedTarget = git(
          f.root,
          'commit-tree',
          base + '^{tree}',
          '-p',
          base,
          '-m',
          'Effective destination advanced during checks'
        );
        world.refs.set(effectiveBranch, advancedTarget);
        events.push({ operation: 'target-advance', target: advancedTarget });
      },
    });
    await waitForQueue(f, second.issue);
    assert.equal((await current(f)).holder, 'first');
    assert.deepEqual(events, []);
    release.resolve();
    const [a, b] = await Promise.all([firstMerge, secondMerge]);
    const landedFirst = a.result.revision;
    const { intervals } = JSON.parse(readFileSync(b.evidence.find(({ key }) => key === 'mergeTiming').path));
    const queued = intervals.filter(({ phase }) => phase === 'contribution-queue');
    const admission = intervals.find(({ phase }) => phase === 'boss-slot-wait');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].attemptId, 'second');
    assert.equal(queued[0].revision, second.head);
    assert.ok(queued[0].elapsedMs > 0);
    assert.ok(Date.parse(queued[0].finishedAt) <= Date.parse(admission.finishedAt));

    assert.deepEqual(events[0], { operation: 'fetch', branch: effectiveBranch, target: landedFirst, holder: 'second' });
    const comparison = (revision) =>
      events.findIndex(({ operation, target }) => operation === 'merge' && target === revision);
    const resolved = events.findIndex(({ operation }) => operation === 'resolved');
    const advance = events.findIndex(({ operation }) => operation === 'target-advance');
    const retarget = events.findIndex(({ operation }) => operation === 'retarget');
    const push = events.findIndex(({ operation }) => operation === 'push');
    assert.ok(0 < comparison(landedFirst) && comparison(landedFirst) < resolved && resolved < advance);
    assert.ok(advance < comparison(advancedTarget) && comparison(advancedTarget) < push);
    assert.ok(
      events
        .slice(advance + 1, comparison(advancedTarget))
        .some(({ operation, target }) => operation === 'fetch' && target === advancedTarget)
    );
    assert.ok(
      events
        .slice(comparison(advancedTarget) + 1, push)
        .some(({ operation, target }) => operation === 'check' && target === advancedTarget)
    );
    if (destination === target) assert.ok(comparison(advancedTarget) < retarget && retarget < push);
    else assert.equal(retarget, -1);
    assert.equal(b.result.target, advancedTarget);
    assert.equal(git(second.checkout, 'merge-base', b.result.head, advancedTarget), advancedTarget);
    assert.deepEqual(mergeConflictsIn(second.checkout, b.result.head), []);
    const trailers = mergeConflictsIn(second.checkout, resolution);
    assert.deepEqual(trailers, ['Merge-Conflict: " shared a.txt"', 'Merge-Conflict: shared b.txt']);
    const retained = conflictEvents(b);
    assert.deepEqual(
      retained.map(({ candidate, target, paths }) => ({ candidate, target, paths })),
      [{ candidate: second.head, target: landedFirst, paths }]
    );
    t.diagnostic(JSON.stringify({ delivery, events, trailers, retained }));
  });
}

for (const outcome of ['paused', 'failed']) {
  test('Boss Merge local target records conflicts before a ' + outcome + ' repair', async (t) => {
    const f = await fixture(t);
    const world = repositoryWorld(f.root);
    sharedBase(f, world);
    const pr = conflictingPR(f, world, 'issue', 1);
    for (const path of conflictFiles) addChange(f.root, path, 'Upstream\n');
    const targetRevision = git(f.root, 'rev-parse', 'HEAD');
    world.refs.set(f.destination, targetRevision);
    let paths;
    let retained;
    const error = Error('The local repair ' + outcome + '.');
    if (outcome === 'paused') error.code = 'PROVIDER_PAUSED';
    const attempt = 'repair-' + outcome;
    await assert.rejects(
      runMerge(f, world, pr, attempt, [], {
        repair() {
          paths = unresolvedPaths(pr.checkout);
          writeFileSync(join(pr.checkout, paths[0]), 'Upstream and issue\n');
          git(pr.checkout, 'add', '--', paths[0]);
          throw error;
        },
      }),
      (failure) => {
        assert.equal(failure, error);
        assert.deepEqual(paths, conflictFiles);
        assert.deepEqual(unresolvedPaths(pr.checkout), paths.slice(1));
        retained = conflictEvents(failure);
        assert.deepEqual(
          retained.map(({ candidate, target, paths }) => ({ candidate, target, paths })),
          [{ candidate: pr.head, target: targetRevision, paths }]
        );
        assert.deepEqual(world.retargeted, []);
        assert.equal(world.prs.get(pr.number).head.sha, pr.head);
        t.diagnostic(JSON.stringify({ outcome, retained, unresolved: unresolvedPaths(pr.checkout) }));
        return true;
      }
    );
    if (outcome === 'paused') {
      const resumed = await runMerge(f, world, pr, 'resume-repair', [], {
        previous: [{ id: attempt, status: 'stopped', evidence: error.evidence }],
        repair() {
          assert.deepEqual(unresolvedPaths(pr.checkout), paths.slice(1));
          writeFileSync(join(pr.checkout, paths[1]), 'Upstream and issue\n');
          git(pr.checkout, 'add', '--', paths[1]);
          git(pr.checkout, 'commit', '--no-edit');
          return {};
        },
      });
      const resumedEvents = conflictEvents(resumed);
      assert.equal(typeof retained[0].id, 'string');
      assert.deepEqual(resumedEvents, retained);
      const trailers = mergeConflictsIn(pr.checkout, resumed.result.head);
      assert.deepEqual(trailers, ['Merge-Conflict: " shared a.txt"', 'Merge-Conflict: shared b.txt']);
      t.diagnostic(JSON.stringify({ outcome: 'resumed', resumedEvents, trailers }));
    }
  });
}

test('cutoff finishes the active contribution and retargets the same paused PR into the next batch', async (t) => {
  const f = await fixture(t);
  const world = repositoryWorld(f.root);
  const runs = [];
  const rollover = pullRequest(f, world, 'rollover', 4, published[0]);
  const active = pullRequest(f, world, 'active', 5, published[1]);
  const parked = await runMerge(f, world, rollover, 'prepare-rollover', runs, { prepareMerge: true });
  assert.equal(parked.status, 'blocked');
  const previous = world.prs.get(rollover.number).base.ref;
  await scheduleMorning(f.boss, {
    id: '5ea50ee5-1473-490e-b236-f7652eca045e',
    local: '2026-12-01T04:45',
    timeZone: 'UTC',
    fullSuite: false,
  });
  world.onReady(async ({ number }) => {
    if (number !== active.number) return;
    f.setClock('2026-12-01T04:45:00.000Z');
    await f.boss.checkpoint();
    const [batch] = (await current(f)).batches;
    assert.equal(batch.closing, 'cutoff');
    assert.equal(batch.sealedAt, undefined);
  });
  await runMerge(f, world, active, 'active-merge', runs);
  const [drained] = (await current(f)).batches;
  assert.equal(drained.sealedAt, undefined);
  assert.equal(await f.boss.admission(drained.issue, 'start-final', undefined, drained.id), true);
  const sealed = await f.boss.batch(drained.issue);
  assert.equal(sealed.reason, 'cutoff');
  assert.deepEqual(sealed.rolledOver, ['rollover']);
  await f.boss.finish('start-final', { paused: true });
  const restarted = { ...f, boss: await f.reopen() };
  world.onReady(null);
  await runMerge(restarted, world, rollover, 'rollover-merge', runs, {
    previous: [{ id: 'prepare-rollover', status: 'blocked', result: parked.result }],
  });
  const [, next] = (await current(restarted)).batches;
  assert.notEqual(next.branch, previous);
  assert.equal(next.base, null);
  assert.equal(runs.at(-1).base, world.refs.get(target));
  assert.deepEqual(
    world.retargeted.filter(({ pr }) => pr === rollover.number),
    [
      { pr: rollover.number, branch: previous },
      { pr: rollover.number, branch: next.branch },
    ]
  );
  assert.equal(runs.filter(({ issue }) => issue === rollover.issue).length, 2);
  assert.equal(next.included.rollover.pr, rollover.number);
  assert.equal((await restarted.boss.contribution(rollover.issue)).status, 'Integrated');
  t.diagnostic(
    JSON.stringify({
      sealed: sealed.issue,
      active: sealed.included,
      rollover: sealed.rolledOver,
      retargeted: world.retargeted,
      runs,
    })
  );
});

test('final Merge waits for queued and active batch Work and lets the next child Merge land first', async (t) => {
  const f = await fixture(t);
  const { boss } = f;
  assert.equal(await boss.admission('first-child', 'first-merge'), true);
  await boss.finish('first-merge', { result: { revision: 'first-revision' } });
  const [batch] = (await current(f)).batches;
  const run = bossRunQueue(boss.store);
  const request = (blockId, previous) =>
    run.request({ issueId: 'second-child', blockId, batchTarget: target }, previous);
  const finalize = () => boss.admission(batch.issue, 'final-merge', undefined, batch.id);

  const work = await request('work');
  assert.equal(await finalize(), false);
  assert.equal((await boss.batch(batch.issue)).sealedAt, undefined);
  const active = await run.grant(work, 'test-runner');
  assert.equal((await boss.reserveWorkBatch('second-child', 'work-generation')).id, batch.id);
  assert.equal(await finalize(), false);

  const merge = await request('merge', active);
  assert.equal(await finalize(), false);
  assert.equal(await boss.admission('second-child', 'second-merge'), true);
  await boss.finish('second-merge', { result: { revision: 'second-revision' } });
  await run.cancel(merge.issueId, merge.id);

  assert.equal(await finalize(), true);
  const sealed = await boss.batch(batch.issue);
  assert.equal(sealed.reason, 'drain');
  assert.deepEqual(Object.keys(sealedBatchMembership(sealed)).sort(), ['first-child', 'second-child']);
});

test('final Merge rechecks Work queued concurrently with the seal', async (t) => {
  const f = await fixture(t);
  const { boss } = f;
  assert.equal(await boss.admission('first-child', 'first-merge'), true);
  await boss.finish('first-merge', { result: { revision: 'first-revision' } });
  const [batch] = (await current(f)).batches;
  const run = bossRunQueue(boss.store);
  const commit = boss.store.commit.bind(boss.store);
  let queued;
  boss.store.commit = async (id, expected, writes) => {
    if (!queued && writes.some(({ key, value }) => key === boss.key && value.batches[0].sealedAt)) {
      queued = await run.request({ issueId: 'late-child', blockId: 'work', batchTarget: target });
    }
    return commit(id, expected, writes);
  };
  const finalize = () => boss.admission(batch.issue, 'final-merge', undefined, batch.id);

  assert.equal(await finalize(), false);
  assert.equal((await boss.batch(batch.issue)).sealedAt, undefined);
  await run.cancel(queued.issueId, queued.id);
  assert.equal(await finalize(), true);
  assert.deepEqual(Object.keys(sealedBatchMembership(await boss.batch(batch.issue))), ['first-child']);
});

test('final Merge waits for eligible Work queued before Run tickets recorded a batch target', async (t) => {
  const f = await fixture(t);
  const stores = await batchRecoveryStores(f.root, 'upgraded-runner');
  const { boss } = f;
  assert.equal(await boss.admission('first-child', 'first-merge'), true);
  await boss.finish('first-merge', { result: { revision: 'first-revision' } });
  const [batch] = (await current(f)).batches;
  const id = 'legacy-child';
  const report = `---\nid: ${id}\ntitle: Legacy queued Work\nstate: backlog\n---\n\n## Original request\n\nAdd the contribution.\n`;
  const flow = newFlow({ id, title: 'Legacy queued Work', content: report }, { remote: 'origin', branch: target });
  await stores.importIssue({ id, report, flow, storeId: 'issues', operationId: 'import-legacy-work' });
  const work = flow.blocks.find(({ kind }) => kind === 'work');
  const run = bossRunQueue(boss.store);
  const queued = await run.request({ kind: 'route', issueId: id, blockId: work.id });
  const finalize = () => boss.admission(batch.issue, 'final-merge', undefined, batch.id);

  assert.equal(await finalize(), false);
  assert.equal((await boss.batch(batch.issue)).sealedAt, undefined);
  await run.cancel(queued.issueId, queued.id);
  assert.equal(await finalize(), true);
  assert.deepEqual(Object.keys(sealedBatchMembership(await boss.batch(batch.issue))), ['first-child']);
});

for (const cutoff of [false, true]) {
  const release = cutoff ? 'morning cutoff' : 'an issue waiting for a restart';
  test('final Merge can deliver a single contribution with ' + release, async (t) => {
    const f = await fixture(t);
    const { boss } = f;
    assert.equal(await boss.admission('first-child', 'first-merge'), true);
    await boss.finish('first-merge', { result: { revision: 'first-revision' } });
    const [batch] = (await current(f)).batches;
    const run = bossRunQueue(boss.store);
    const work = await run.request({ issueId: 'waiting-child', blockId: 'work', batchTarget: target });
    const active = await run.grant(work, 'test-runner');
    assert.equal((await boss.reserveWorkBatch(work.issueId, 'work-generation')).id, batch.id);
    const finalize = () => boss.admission(batch.issue, 'final-merge', undefined, batch.id);
    assert.equal(await finalize(), false);

    if (cutoff) {
      await scheduleMorning(boss, {
        id: '5ea50ee5-1473-490e-b236-f7652eca045e',
        local: '2026-12-01T04:45',
        timeZone: 'UTC',
        fullSuite: false,
      });
      f.setClock('2026-12-01T04:45:00.000Z');
      await boss.checkpoint();
    } else await run.transition(active, 'waiting', 'Waiting for Factory to restart with its dependency.');

    assert.equal(await finalize(), true);
    const sealed = await boss.batch(batch.issue);
    assert.equal(sealed.reason, cutoff ? 'cutoff' : 'drain');
    assert.deepEqual(Object.keys(sealedBatchMembership(sealed)), ['first-child']);
    assert.notEqual((await boss.reserveWorkBatch(work.issueId, 'work-generation')).id, batch.id);
  });
}

test('a drained successor stays open during earlier final delivery and seals only on its own final slot', async (t) => {
  const f = await fixture(t);
  const { boss } = f;
  const land = async (issue) => {
    assert.equal(await boss.admission(issue, issue), true);
    await boss.finish(issue, { result: { revision: issue, batch: { proof: { requestedProof: issue } } } });
  };
  await land('first-contribution');
  const [first] = (await current(f)).batches;
  assert.equal(await boss.admission(first.issue, 'first-final', undefined, first.id), true);
  const successor = await boss.reserveWorkBatch('second-contribution', 'work');
  assert.notEqual(successor.id, first.id);
  assert.equal((await current(f)).batches[1].sealedAt, undefined);
  await boss.finish('first-final', { paused: true });
  await land('second-contribution');
  const [, drained] = (await current(f)).batches;
  assert.equal(drained.sealedAt, undefined);
  assert.equal(await boss.admission(first.issue, 'first-retry', undefined, first.id), true);
  await scheduleMorning(boss, {
    id: '5ea50ee5-1473-490e-b236-f7652eca045e',
    local: '2026-12-01T04:45',
    timeZone: 'UTC',
    fullSuite: false,
  });
  f.setClock('2026-12-01T04:45:00.000Z');
  await boss.checkpoint();
  assert.equal(await boss.admission(drained.issue, 'second-final', undefined, drained.id), false);
  const cutoff = await boss.batch(drained.issue);
  assert.equal(cutoff.closing, 'cutoff');
  assert.equal(cutoff.sealedAt, undefined);
  await boss.finish('first-retry', { paused: true });
  assert.equal((await boss.batch(drained.issue)).sealedAt, undefined);
  assert.equal(await boss.admission(drained.issue, 'second-final', undefined, drained.id), true);
  const sealed = await boss.batch(drained.issue);
  assert.ok(sealed.sealedAt);
  assert.deepEqual(sealedBatchMembership(sealed), drained.included);
  const later = await boss.reserveWorkBatch('later-contribution', 'later-work');
  assert.notEqual(later.id, sealed.id);
  await boss.finish('second-final', { paused: true });
  await land('later-contribution');
  assert.equal((await boss.batch(first.issue)).delivery, undefined);
  assert.deepEqual(await boss.batch(drained.issue), sealed);
  t.diagnostic(JSON.stringify({ drained, cutoff, sealed, later }));
});

test('GitHub workflow routing retains Verify on the final PR and on other targets', () => {
  const contribution = parse(readFileSync('.github/workflows/boss-batch-checks.yml', 'utf8'));
  const verify = parse(readFileSync('.github/workflows/test.yml', 'utf8'));
  assert.deepEqual(contribution.on.pull_request.branches, ['boss/batch/**']);
  assert.ok(contribution.on.pull_request.types.includes('edited'));
  assert.deepEqual(verify.on.pull_request['branches-ignore'], ['boss/batch/**']);
  assert.deepEqual(verify.on.push.branches, ['main', 'dev']);
  assert.equal(contribution.jobs['batch-contribution'].name, 'Batch contribution checks');
  assert.ok(verify.jobs.test.needs.includes('timey-browser'));
  assert.match(verify.jobs.early.if, /github\.base_ref != 'number_2'/);
  assert.match(verify.jobs.early.if, /startsWith\(github\.head_ref, 'boss\/batch\/'\)/);
  assert.match(verify.jobs.early.if, /startsWith\(github\.head_ref, 'boss\/final\/'\)/);
  assert.match(verify.jobs.terraform.if, /startsWith\(github\.head_ref, 'boss\/final\/'\)/);
  const gate = verify.jobs.test.steps.find(({ name }) => name === 'Require all suites to pass');
  assert.ok(gate, 'Verify needs a required suite gate.');
  assert.match(gate.env.BOSS_MERGE_REQUIRED, /!startsWith\(github\.head_ref, 'boss\/final\/'\)/);
  const master = "startsWith(github.event.pull_request.body, '<!-- timey:direct-master -->')";
  assert.ok(verify.jobs.early.if.includes(master));
  assert.ok(verify.jobs.terraform.if.includes(master));
  assert.ok(gate.env.BOSS_MERGE_REQUIRED.includes('!' + master));
  assert.match(gate.run, /BOSS_MERGE_REQUIRED[\s\S]*process\.exit\(1\)/);
});

test('protected batch branches require their intended GitHub Actions job before Merge', async () => {
  const branch = 'boss/batch/disposable';
  const base = Object.assign(Object.create(StrategyProvider.prototype), { config: { repository, target } });
  let check = { context: 'Batch contribution checks', integration_id: 15368 };
  let bypass = 'never';
  base.gh = async ([, path]) => {
    if (path.includes('/rules/branches/'))
      return JSON.stringify([
        [
          {
            type: 'required_status_checks',
            ruleset_id: 10,
            parameters: { strict_required_status_checks_policy: true, required_status_checks: [check] },
          },
        ],
      ]);
    if (path.includes('/rulesets/'))
      return JSON.stringify({ id: 10, enforcement: 'active', current_user_can_bypass: bypass });
    assert.ok(path.endsWith('/protection'));
    throw Object.assign(Error('HTTP 404'), { githubStatus: 404 });
  };
  const contribution = batchProvider(base, branch);
  await contribution.targetFreshnessProtection();
  check = { ...check, context: 'test' };
  await assert.rejects(contribution.targetFreshnessProtection(), /Require Batch contribution checks/);
  const final = batchProvider(base, target, true);
  await final.targetFreshnessProtection();
  bypass = 'always';
  await assert.rejects(final.targetFreshnessProtection(), /without bypass/);
});

test('Boss advances a stopped batch only after its target is eligible', async (t) => {
  for (const mode of ['untouched', 'uncertain write', 'shared blocker']) {
    await t.test(mode, { timeout: 60_000 }, async (t) => {
      const { root, service } = captureFixture(t);
      const head = git(root, 'rev-parse', 'HEAD');
      git(root, 'branch', target, head);
      git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
      const config = { provider: 'github', repository, target, remote: 'origin' };
      writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
      const stores = await ensureProjectStores(service, { fresh: true });
      const boss = new BossDelivery(stores.coordination, repository, target);
      await boss.enable({ batching: true });
      const first = generateBatch('first', { tip: head, included: { fixture: { pr: 1, revision: head } } });
      const dependent = generateBatch('dependent', { base: head, included: first.included });
      const next = generateBatch('next', { included: first.included });
      const batches = [first, dependent, next];
      await boss.update((state) => {
        state.batches = batches;
      });
      for (const batch of batches) git(root, 'branch', batch.branch, head);
      const world = repositoryWorld(root);
      t.mock.method(StrategyProvider.prototype, 'inspect', world.provider.inspect);
      t.mock.method(StrategyProvider.prototype, 'findIssueBranchPR', world.provider.findIssueBranchPR);
      t.mock.method(StrategyProvider.prototype, 'gh', world.provider.gh);
      const pr = world.createPR(456, first.branch, head);
      const original = Promise.withResolvers();
      const starts = [];
      const evidence = join(root, '.issues', 'merge-evidence.txt');
      const flows = createIssueFlows(service, {
        ...conversationBatchOptions({}, []),
        deliveryOptions: { provider: world.provider },
        executor: {
          async run(ctx) {
            if (ctx.block.kind === 'cleanup') return { status: 'completed', summary: 'Fixture cleanup.' };
            const { id } = ctx.issue;
            const attempt = ctx.attempt.id;
            const batch = batches.find(({ issue }) => issue === id);
            assert.equal(await boss.admission(id, attempt, undefined, batch.id), true);
            starts.push(id);
            try {
              if (id !== first.issue || starts.length > 1) return { status: 'blocked', summary: 'Fixture checkpoint.' };
              writeFileSync(evidence, 'Original Merge proof.\n');
              if (mode === 'shared blocker')
                return {
                  status: 'blocked',
                  operationalBlocker: 'GITHUB_ACTIONS_UNAVAILABLE',
                  evidence: [{ path: evidence }],
                };
              if (mode === 'uncertain write') {
                const write = { pr: pr.number, target: head, branch: target, head };
                await boss.grant(attempt, write);
                await boss.markWrite(attempt, write);
              }
              original.resolve();
              await delay(60000, undefined, { signal: ctx.signal });
            } catch (error) {
              throw Object.assign(error, { evidence: [{ path: evidence }] });
            } finally {
              await boss.finish(attempt, { paused: true, uncertain: true });
            }
          },
          close() {},
        },
      });
      t.after(() => flows.close());
      service.serverControl = serverControl(service);
      t.after(() => service.serverControl.close());
      const tick = async () => {
        const stop = startBossRuntime(service, () => flows, true);
        try {
          while (service.bossBusy()) await delay(10, undefined, { signal: t.signal });
        } finally {
          stop();
        }
      };
      const readMerge = (batch) => flows.read(flows.selected(batch.issue)).blocks.find(({ kind }) => kind === 'merge');
      await tick();
      const running = flows.active.get(first.issue)?.task;
      if (mode !== 'shared blocker') {
        await Promise.race([running, original.promise]);
        const flow = flows.read(flows.selected(first.issue));
        await flows.action({ action: 'stop', issueId: first.issue, blockId: 'merge', revision: flow.revision });
      }
      await running;
      const saved = readMerge(first).attempts[0];
      assert.equal(saved.status, mode === 'shared blocker' ? 'blocked' : 'stopped');
      assert.equal(saved.evidence[0].path, evidence);
      assert.equal(git(root, 'rev-parse', target), head);
      if (mode === 'shared blocker') {
        await tick();
        await flows.active.get(dependent.issue)?.task;
        assert.deepEqual(starts, [first.issue, dependent.issue]);
        assert.equal(readMerge(next).attempts.length, 0);
        t.diagnostic('A saved GitHub Actions blocker on an earlier batch allowed an independent attempt.');
        return;
      }
      if (mode === 'uncertain write') {
        const lookup = (await boss.store.get(boss.key)).value;
        const errors = [];
        const inspect = world.provider.gh;
        const reads = [];
        world.provider.gh = (args) => {
          reads.push(args[1]);
          return inspect.call(world.provider, args);
        };
        const reconcile = () =>
          reconcileBossQueue(boss, lookup, stores, world.provider, (error) => errors.push(error.message));
        world.refs.set(target, 'a'.repeat(40));
        await reconcile();
        assert.match(errors[0], /managed target changed/);
        assert.ok((await boss.store.get(boss.key)).value.writes[saved.id]);
        assert.deepEqual(starts, [first.issue]);
        world.refs.set(target, head);
        await reconcile();
        assert.deepEqual(reads, Array(2).fill('repos/' + repository + '/git/ref/heads/' + target));
        await tick();
        assert.deepEqual((await boss.store.get(boss.key)).value.writes, lookup.writes);
        assert.deepEqual(starts, [first.issue]);
        assert.deepEqual(readMerge(first).attempts, [saved]);
        t.diagnostic('The open PR and unchanged target did not settle the interrupted write or admit another batch.');
        return;
      }
      service.serverControl.pause();
      await tick();
      assert.equal(readMerge(next).attempts.length, 0);
      service.serverControl.play();
      await boss.update((state) => {
        state.hold = { reason: 'Shared target hold.' };
      });
      await tick();
      assert.equal(readMerge(next).attempts.length, 0);
      await boss.update((state) => {
        delete state.hold;
      });
      await tick();
      await flows.active.get(dependent.issue)?.task;
      await tick();
      await flows.active.get(next.issue)?.task;
      assert.deepEqual(starts, [first.issue, dependent.issue, next.issue]);
      assert.equal(readMerge(dependent).attempts.length, 1);
      assert.deepEqual(readMerge(first).attempts, [saved]);
      assert.equal(readFileSync(evidence, 'utf8'), 'Original Merge proof.\n');
      assert.equal(git(root, 'rev-parse', target), head);
      const resume = () =>
        flows.action({
          action: 'continue',
          issueId: first.issue,
          blockId: 'merge',
          confirmed: true,
          revision: flows.read(flows.selected(first.issue)).revision,
        });
      const reviewed = await resume();
      if (!reviewed.accepted) await resume();
      await flows.active.get(first.issue)?.task;
      assert.deepEqual(starts, [first.issue, dependent.issue, next.issue, first.issue]);
      assert.deepEqual(readMerge(first).attempts[0], saved);
      if (mode === 'untouched') {
        await tick();
        await abandonStoppedBatch(flows, boss, first.issue, t.signal);
        await tick();
        const abandoned = await boss.batch(first.issue);
        assert.equal(abandoned.closed, true);
        assert.equal(abandoned.delivery, undefined);
        t.diagnostic('Boss recorded the closed earlier batch without requiring its delivery.');
      }
      t.diagnostic(
        JSON.stringify({
          starts,
          targetBeforeAndAfter: head,
          stoppedAttempt: saved.id,
          retainedEvidence: readFileSync(evidence, 'utf8').trim(),
        })
      );
    });
  }
});

async function abandonStoppedBatch(flows, boss, issueId, signal) {
  const batch = await boss.batch(issueId);
  assert.ok(batch.stoppedAttempt);
  const queue = readQueue(flows.service.root, { issueId });
  const issue = queue.issues[0];
  const read = () => flows.read(flows.selected(issueId));
  await flows.closeWithReason({
    issueId,
    flowRevision: read().revision,
    state: issue.state,
    basis: decisionBasis(queue, issue),
    resolution: 'obsolete',
    reason: 'Abandon the stopped batch.',
    closeWithUnresolvedProof: true,
  });
  while (!read().closing.complete) await delay(10, undefined, { signal });
}

test('an open Boss batch has a numbered issue that shows its integrated contributions', async (t) => {
  const { root, service } = captureFixture(t);
  const config = { provider: 'github', repository, target, remote: 'origin' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const flows = createIssueFlows(service);
  t.after(() => flows.close());
  await ensureProjectStores(service, { fresh: true });
  const boss = new BossDelivery(service.projectStores.coordination, repository, target);
  await boss.enable({ batching: true });
  const batch = generateBatch('open', { sealedAt: null, reason: null, included: { fixture: { pr: 1 } } });
  await boss.update((state) => {
    state.batches = [batch];
  });
  await flows.prepareBossBatch(config, batch);
  await boss.noteBatchIssue(batch.issue);
  const view = await flows.view(batch.issue);
  assert.ok(Number.isSafeInteger(view.issue.issueNumber));
  assert.equal(view.issue.readOnly, true);
  assert.deepEqual(
    view.issue.includedIssues.map(({ id }) => id),
    ['fixture']
  );
  await boss.update(({ batches }) => {
    batches[0].included.later = { pr: 2 };
  });
  assert.deepEqual(
    (await flows.view(batch.issue)).issue.includedIssues.map(({ id }) => id),
    ['fixture', 'later']
  );
});

test('manual Boss batch Merge prepares its checkout while an earlier batch remains undelivered', async (t) => {
  const { root, service } = captureFixture(t);
  const head = git(root, 'rev-parse', 'HEAD');
  const config = { provider: 'github', repository, target, remote: 'origin' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  const runs = [];
  const flows = createIssueFlows(service, conversationBatchOptions({}, runs));
  t.after(() => flows.close());
  await ensureProjectStores(service, { fresh: true });
  const boss = new BossDelivery(service.projectStores.coordination, repository, target);
  await boss.enable({ batching: true });
  const earlier = generateBatch('earlier');
  const batch = generateBatch('waiting', { included: { fixture: { pr: 1, revision: head, head } } });
  await boss.update((state) => {
    state.batches = [earlier, batch];
  });
  git(root, 'branch', batch.branch, head);
  const issue = await flows.prepareBossBatch(config, batch);
  const read = () => flows.read(issue);
  const start = () =>
    flows.action({
      action: 'start',
      issueId: batch.issue,
      blockId: 'merge',
      confirmed: true,
      revision: read().revision,
    });

  assert.equal(read().workspace, null);
  assert.equal(read().blocks.find(({ kind }) => kind === 'merge').attempts.length, 0);

  await start();
  await flows.active.get(batch.issue)?.task;
  assert.equal(read().workspace.branch, batch.branch);
  assert.equal((await boss.batch(earlier.issue)).delivery, undefined);
  assert.deepEqual(runs, ['merge']);
});

function generateBatch(id, extra = {}) {
  return {
    id,
    branch: 'boss/batch/' + id,
    issue: '20261201T043000000-' + id,
    openedAt: '2026-12-01T04:30:00Z',
    sealedAt: '2026-12-01T04:40:00Z',
    reason: 'cutoff',
    included: { fixture: { pr: 1, revision: 'integrated' } },
    rolledOver: ['next-issue'],
    repairs: ['fixture'],
    ...extra,
  };
}

const conversationChild = {
  id: '20261201T115045400-6b31330214cddafb',
  title: 'Make Boss exchanges read like a conversation',
  requirements: [
    {
      command: [
        'node',
        '--test',
        '--test-name-pattern=^(?:the Boss releases a closed issue from its saved merge and posts one outcome after restart|a failed slot request write leaves the queue empty|status requests persist an addressed message, mirror its response, and replay only the same input|concurrent slot and status requests to one issue greet it once)$',
        'scripts/boss-delivery.check.mjs',
      ],
    },
    { command: ['node', 'scripts/flow-browser.mjs', '--boss-conversation'] },
  ].map(({ command }) => ({ check: command.join(' '), command })),
};

function savedSuiteFixture(t) {
  const { root: checkout } = captureFixture(t);
  const base = git(checkout, 'rev-parse', 'HEAD');
  const head = addChange(checkout, 'tested.txt');
  const workspace = { checkout, base };
  const candidate = { head, tree: git(checkout, 'rev-parse', 'HEAD^{tree}'), workspace };
  const inputs = () => bossSuiteInputs(workspace, { tree: candidate.tree, target: base }, [repository]);
  const attempt = 'suite-attempt';
  const originalInputs = inputs();
  assert.ok(originalInputs);
  const save = (amend) => {
    const evidence = passingFullSuite(candidate, amend);
    saveBossSuite(workspace, head, originalInputs, attempt, evidence);
    return evidence[0].path;
  };
  const read = (suiteInputs = originalInputs, attempts = [attempt]) =>
    readBossSuite(workspace, head, suiteInputs, attempts);
  return { checkout, attempt, originalInputs, inputs, save, read };
}

async function sharedMemberFixture(t, checks) {
  const f = await fixture(t, { destination: 'dev' });
  const world = repositoryWorld(f.root, f.destination);
  const pr = pullRequest(f, world, 'lead', 42, published[0]);
  const head = git(pr.checkout, 'rev-parse', 'HEAD');
  const tree = git(pr.checkout, 'rev-parse', 'HEAD^{tree}');
  const members = [pr.issue, 'member'];
  const group = {
    id: 'delivery',
    leader: pr.issue,
    branch: f.destination,
    repository,
    members,
    pr: { pr: pr.number, head },
    selected: members.map((issue) => ({ issue, candidate: { commit: head, tree, checks } })),
  };
  const shared = {
    group,
    async update(patch) {
      Object.assign(group, patch);
    },
  };
  return { f, world, pr, shared };
}

test('Shared Merge retains all failed member checks and reruns only those checks before push', async (t) => {
  const checks = ['first', 'passing', 'last'].map((name) => ['node', '--test', 'scripts/' + name + '.check.mjs']);
  const { f, world, pr, shared } = await sharedMemberFixture(t, checks);
  world.prs.get(pr.number).base.sha = pr.base;
  const execute = world.execute;
  const events = [];
  let repaired = false;
  world.execute = async (input) => {
    const { command, args, log } = input;
    if (command !== 'node') return execute(input);
    const file = args.at(-1);
    events.push(file);
    writeFileSync(log, file);
    if (!repaired && file !== checks[1].at(-1)) throw Object.assign(Error(file), { exitCode: 1 });
    return '';
  };
  const setup = {
    authorizeMembers() {
      throw Error('Reached push authorization');
    },
    shared,
    workResult: { focusedTests: [] },
    verifySuite: (candidate) => passingFullSuite(candidate),
    repair(_error, _round, { failedChecks }) {
      assert.deepEqual(
        failedChecks.map(({ command, exit, log }) => [command, exit, readFileSync(log, 'utf8')]),
        [checks[0], checks[2]].map((command) => [command, 1, command.at(-1)])
      );
      events.length = 0;
      repaired = true;
      addChange(pr.checkout, 'repair.txt');
      return {};
    },
  };
  const merge = runMerge(f, world, pr, 'member-repair', [], setup);
  const failed = [checks[0].at(-1), checks[2].at(-1)];
  let evidence;
  await assert.rejects(merge, (error) => {
    evidence = error.evidence;
    return /Reached push authorization/.test(error.message);
  });
  assert.deepEqual(events, failed);
  const retry = (id, previous) =>
    runMerge(f, world, pr, id, [], {
      ...setup,
      repair: undefined,
      previous,
      verifyWork() {
        throw Error('Broad preflight');
      },
      verifySuite() {
        throw Error('Broad preflight');
      },
    });
  assert.ok(evidence.some((file) => file.label === 'Merge repair index'));
  const stopped = { id: 'member-repair', status: 'stopped', evidence };
  events.length = 0;
  await assert.rejects(retry('restart', [stopped]), /Reached push authorization/);
  assert.deepEqual(events, failed);
  const index = join(f.root, '.issues/evidence/member-repair/repair-index.json');
  const history = JSON.parse(readFileSync(index));
  history.attempts.at(-1).failure.checks = [];
  writeFileSync(index, JSON.stringify(history));
  await assert.rejects(retry('changed-index', [stopped]), /Broad preflight/);
  events.length = 0;
  const interrupted = { id: 'member-repair', status: 'uncertain', evidence: [] };
  await assert.rejects(
    retry('legacy', [interrupted, { id: 'retry', status: 'stopped' }]),
    /Reached push authorization/
  );
  assert.deepEqual(events, failed);
  await assert.rejects(
    retry('invalidated', [{ ...interrupted, invalidatedAt: new Date().toISOString() }]),
    /Broad preflight/
  );
  addChange(pr.checkout, 'later.txt');
  await assert.rejects(retry('changed-head', [interrupted]), /Broad preflight/);
});

test('Shared Merge retries interrupted member checks without repeating the completed suite', async (t) => {
  const { f, world, pr, shared } = await sharedMemberFixture(t, [testCommand]);
  const runs = [];
  let checks = 0;
  const execute = world.execute;
  world.execute = (input) => {
    if (input.command !== 'node') return execute(input);
    checks++;
    throw Error('Member check interrupted');
  };
  const retry = (id, previous) =>
    runMerge(f, world, pr, id, runs, {
      shared,
      workResult: { focusedTests: [] },
      verifySuite: (candidate) => passingFullSuite(candidate),
      previous,
    });
  await assert.rejects(retry('first', []), /Member check interrupted/);
  await assert.rejects(retry('second', [{ id: 'first', status: 'stopped' }]), /Member check interrupted/);
  assert.equal(checks, 2);
  assert.deepEqual(
    runs.map((run) => run.kind),
    ['full']
  );
});

test('Shared Merge resumes a passed suite only for the same PR, candidate and member checks', (t) => {
  const { root: checkout } = captureFixture(t);
  const base = git(checkout, 'rev-parse', 'HEAD');
  const head = addChange(checkout, 'shared.txt');
  const workspace = { checkout, base };
  const candidate = { head, tree: git(checkout, 'rev-parse', 'HEAD^{tree}'), target: base };
  const group = {
    id: 'delivery',
    leader: 'a',
    repository,
    branch: 'dev',
    members: ['a', 'b'],
    pr: { pr: 42 },
    selected: ['a', 'b'].map((issue) => ({
      issue,
      candidate: { commit: head, tree: candidate.tree, checks: [testCommand] },
    })),
  };
  const inputs = (changes = {}) => sharedSuiteInputs(workspace, candidate, { ...group, ...changes });
  const evidence = passingFullSuite({ ...candidate, workspace });
  saveBossSuite(workspace, head, inputs(), 'original', evidence);
  const resume = (changes) => readBossSuite(workspace, head, inputs(changes), ['original', 'resume']);
  assert.equal(resume()?.attempt, 'original');
  assert.equal(resume({ pr: { pr: 43 } }), undefined);
  assert.equal(resume({ members: ['a', 'c'] }), undefined);
  assert.equal(resume({ leader: 'b' }), undefined);
  assert.equal(inputs({ members: ['a'] }), undefined);
  assert.equal(inputs({ pr: null }), undefined);
  group.selected[1].candidate.checks.push(['node', '--test', 'extra.mjs']);
  assert.equal(resume(), undefined);
});

test('Boss suite reuse requires a complete summary and unchanged retained files', (t) => {
  const { attempt, save, read } = savedSuiteFixture(t);
  save((report) => report.checks.pop());
  assert.equal(read(), undefined, 'Incomplete checks cannot be reused');
  save((report) => (report.invocation[2] = '--boss-compatibility'));
  assert.equal(read(), undefined, 'A different verification command cannot be reused');

  const path = save();
  const proof = read();
  assert.equal(proof?.attempt, attempt);
  assert.equal(read(undefined, ['another-attempt']), undefined);

  const summary = readFileSync(path);
  const log = JSON.parse(summary).checks.at(-1).log;
  const logBody = readFileSync(log);
  rmSync(log);
  assert.equal(read(), undefined, 'A missing check log invalidates the suite');
  writeFileSync(log, 'Changed check output');
  assert.equal(read(), undefined, 'A changed check log invalidates the suite');
  writeFileSync(log, logBody);
  assert.deepEqual(read(), proof);

  rmSync(path);
  assert.equal(read(), undefined, 'A missing summary invalidates the suite');
});

test('Boss suite reuse verifies the retained browser attachment manifest', (t) => {
  const { save, read } = savedSuiteFixture(t);
  const manifest = '{"kind":"proof-attachments","version":1,"attachments":[],"gaps":[]}';
  let path;
  save(({ checks }) => {
    const [result] = checks.find(({ name }) => name === 'browser').artifacts;
    path = join(dirname(result.path), 'results.json-attachments.json');
    writeFileSync(path, manifest);
    result.attachmentIndex = { path, sha256: digest(manifest) };
  });
  assert.ok(read());
  writeFileSync(path, 'Changed attachment manifest');
  assert.equal(read(), undefined);
  rmSync(path);
  assert.equal(read(), undefined);
});

test('Boss suite reuse follows the temporary directory when an alias changes target', (t) => {
  const { checkout, inputs, save, read } = savedSuiteFixture(t);
  const original = process.env.TMPDIR;
  const alias = join(checkout, '.issues/alias');
  symlinkSync(tmpdir(), alias, 'dir');
  save();
  try {
    process.env.TMPDIR = alias;
    assert.ok(read(inputs()));
    unlinkSync(alias);
    symlinkSync(join(checkout, '.issues'), alias, 'dir');
    assert.equal(read(inputs()), undefined);
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
  }
});

test('Boss suite reuse requires the original environment and installed dependency lock', (t) => {
  const { checkout, originalInputs, inputs, save, read } = savedSuiteFixture(t);
  save();
  assert.ok(read());

  const key = 'TIMEY_TEST_SUITE_INPUT';
  const original = process.env[key];
  try {
    process.env[key] = original === 'changed' ? 'different' : 'changed';
    const changed = inputs();
    assert.ok(changed);
    assert.notEqual(changed.environment, originalInputs.environment);
    assert.equal(read(changed), undefined);
  } finally {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  assert.ok(read(inputs()));

  const directory = join(checkout, 'node_modules/.pnpm');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'lock.yaml'), "lockfileVersion: '9.0'\n");
  const changed = inputs();
  assert.ok(changed);
  assert.notEqual(changed.environment, originalInputs.environment);
  assert.equal(read(changed), undefined);
});

test('Boss suite reuse tracks the effective browser preflight record', (t) => {
  const { root } = captureFixture(t);
  const target = git(root, 'rev-parse', 'HEAD');
  const candidate = { target, tree: git(root, 'rev-parse', 'HEAD^{tree}') };
  const inputs = () => bossSuiteInputs({ checkout: root }, candidate, [repository])?.environment;
  const installed = inputs();
  assert.ok(installed);

  const path = join(root, '.github/pr-repair-tests', bossBrowserChecks[0][1] + '.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ command: ['node', 'scripts/flow-browser.mjs', '--inbox-execution-status'] }));
  assert.notEqual(inputs(), installed);
  rmSync(path);
  assert.equal(inputs(), installed);
});

for (const coverage of ['missing', 'matching', 'reused', 'refreshed-replay']) {
  test(`Boss batch Close retains its one child with ${coverage} feature proof`, { timeout: 60_000 }, async (t) => {
    const { root, service } = captureFixture(t);
    const targetRevision = git(root, 'rev-parse', 'HEAD');
    const verificationCommit = addChange(root, 'boss-conversation.txt');
    const tree = git(root, 'rev-parse', 'HEAD^{tree}');
    const reusedSuite = ['reused', 'refreshed-replay'].includes(coverage);
    const checkoutRevision = reusedSuite
      ? git(root, 'commit-tree', tree, '-p', targetRevision, '-p', verificationCommit, '-m', 'Protected batch repair')
      : verificationCommit;
    const revision = git(
      root,
      'commit-tree',
      tree,
      '-p',
      targetRevision,
      '-p',
      checkoutRevision,
      '-m',
      'Final Boss batch merge'
    );
    git(root, 'branch', 'dev');
    git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
    const candidate = { commit: checkoutRevision, tree, ...(reusedSuite && { verificationCommit }) };
    const result = conversationDelivery(root, candidate, revision, targetRevision, coverage);
    const closureRuns = [];
    const opts = conversationBatchOptions(result, closureRuns);
    const config = { repository, target, remote: 'origin' };
    let flows = createIssueFlows(service, opts);
    await ensureProjectStores(service, { fresh: true });
    const older = generateBatch('previous', { delivery: { pr: 10 }, issueReady: true });
    const batch = generateBatch('current', {
      issueReady: true,
      included: { [conversationChild.id]: { pr: 1, revision: verificationCommit, head: verificationCommit } },
    });
    await writeConversationContribution(root, service, flows, { batch });
    git(root, 'branch', batch.branch, checkoutRevision);
    await flows.prepareBossBatch(config, older);
    await flows.prepareBossBatch(config, batch);
    const stores = service.projectStores;
    const first = await stores.readIssue(batch.issue);
    flows.close();
    flows = createIssueFlows(service, opts);
    await flows.prepareBossBatch(config, batch);
    const saved = await stores.readIssue(batch.issue);
    assert.equal(saved.number, first.number);
    assert.deepEqual(saved.flow, first.flow);
    const [contribution] = saved.flow.bossContributions;
    assert.equal(saved.flow.bossContributions.length, 1);
    assert.equal(contribution.id, conversationChild.id);
    assert.equal(contribution.title, conversationChild.title);
    assert.deepEqual(contribution.requirements, conversationChild.requirements);
    assert.deepEqual(
      saved.flow.blocks.map(({ kind }) => kind),
      ['request', 'merge', 'close']
    );
    assert.equal((await stores.listIssues()).filter(({ id }) => id === batch.issue).length, 1);
    const links = await linksFromBoss(t, [older, batch]);
    assert.deepEqual(
      links,
      [batch.issue, older.issue].map((id) => '/?issue=' + id)
    );
    const contributionLink = await verifyContributionLink(root, service, flows, batch, conversationChild.id);
    const view = await flows.view(batch.issue);
    assert.equal(view.flow.folder, 'Boss');

    const artifact = { revision, checkout: root, evidence: [] };
    const completedAutoClose = Promise.withResolvers();
    const autoClose = flows.autoClose.bind(flows);
    let render;
    flows.manualClosureArtifact = async () => {
      render = await bossCloseDialog(t, flows, batch.issue);
      return artifact;
    };
    flows.autoClose = async (id) => {
      await autoClose(id);
      completedAutoClose.resolve();
    };
    await flows.advanceBossBatch(config, batch);
    await completedAutoClose.promise;
    assertConversationPreview(render, tree, coverage);
    if (coverage === 'missing') {
      assert.equal(flows.selected(batch.issue).closed, false);
      assert.match(flows.autoplay.get(batch.issue).reason, /explicitly confirm closing/);
      const details = 'Close with the Boss conversation checks still outstanding.';
      await confirmOutstandingBossProof(t, flows, batch.issue, artifact, details);
    }
    await waitForClosure(flows, batch.issue);
    assert.equal(flows.selected(conversationChild.id).closed, false);
    assert.deepEqual(closureRuns, ['merge', 'retro', 'cleanup']);
    const closedFlow = flows.read(flows.selected(batch.issue));
    const close = closedFlow.blocks.find(({ kind }) => kind === 'close').attempts.at(-1);
    const proof = close.result.groupProof;
    assert.deepEqual(proof.candidate, { head: checkoutRevision, tree });
    assert.deepEqual(proof.children, render.proof.children);
    assert.equal(proof.proofDecision?.resolution, coverage === 'missing' ? 'fixed' : undefined);
    t.diagnostic(JSON.stringify({ coverage, links, contributionLink, rendered: render.text, savedProof: proof }));
  });
}

function conversationBatchOptions(result, closureRuns) {
  return {
    observer: {
      async observe() {
        return {};
      },
    },
    executor: {
      async run(ctx) {
        closureRuns.push(ctx.block.kind);
        if (ctx.block.kind === 'merge') {
          result.batchDelivery.mergedAt = new Date().toISOString();
          return { summary: 'Final batch delivered.', result };
        }
        if (ctx.block.kind === 'retro') {
          assert.match(ctx.issue.content, new RegExp('Integrated issues:.*' + conversationChild.id));
          assert.match(ctx.issue.content, /Rolled over at sealing:.*next-issue/);
          assert.match(ctx.issue.content, /Contribution merges that needed repair:.*fixture/);
        }
        return { summary: 'Retained batch ' + ctx.block.kind + ' fixture.' };
      },
      close() {},
    },
  };
}

test('Boss Close recovers saved checks after observing delivery of a protected repair merge', (t) => {
  const { root } = captureFixture(t);
  const target = git(root, 'rev-parse', 'HEAD');
  const prepared = addChange(root, 'verified-batch.txt');
  const tree = git(root, 'rev-parse', prepared + '^{tree}');
  const head = git(root, 'commit-tree', tree, '-p', target, '-p', prepared, '-m', 'Protected update');
  const delivered = git(root, 'commit-tree', tree, '-p', target, '-p', head, '-m', 'Final delivery');
  const candidate = { head, tree };
  const receipt = {
    candidate: { commit: head, tree, parents: [target, prepared] },
    delivered: { commit: delivered, tree },
    comparisonTarget: target,
    checks: [{ name: 'test', isRequired: true, conclusion: 'SUCCESS' }],
  };
  const commands = [
    ['node', '--test', 'scripts/first.check.mjs'],
    ['node', '--test', 'scripts/second.check.mjs'],
    ['node', 'scripts/flow-browser.mjs', '--project-issues'],
  ];
  const requirements = commands.map((command) => ({ check: command.join(' '), command }));
  const hosted = { check: 'Confirm the protected restart on the live host', source: 'hosted' };
  const caseName = flowBrowserScenarioNames['--project-issues'];
  const screenshot = retainFixture(root, 'recovery-browser.png', 'Retained browser screenshot');
  const browser = retainFixture(root, 'recovery-results.json', {
    candidate: { revision: prepared, tree, clean: true },
    command: commands[2],
    passed: true,
    results: [{ name: caseName, passed: true }],
    files: [{ name: 'recovery-browser.png', sha256: screenshot.sha256 }],
  });
  const logs = commands.map((_, index) => retainFixture(root, 'recovery-' + index + '.log', 'passed'));
  const published = { phase: 'pr-head-acknowledged', pr: 310, revision: head, tree, target };
  const focused = commands.map((command, index) => ({
    command,
    status: 'passed',
    revision: prepared,
    tree,
    target,
    phase: index === 2 ? 'focused-replay' : 'focused-command',
    evidence: index === 2 ? [logs[index], browser] : [logs[index]],
  }));
  function verdict({
    intervals = [...focused, published],
    children = [...requirements, hosted],
    delivery = receipt,
    protectOnRetry = false,
  } = {}) {
    const timing = retainFixture(root, 'recovery-timing.json', { attemptId: 'original-merge', intervals });
    const attempts = [{ id: 'original-merge', status: 'uncertain', evidence: [{ ...timing, key: 'mergeTiming' }] }];
    if (protectOnRetry) {
      const confirmed = retainFixture(root, 'confirmed-head.json', {
        attemptId: 'confirmation',
        intervals: [{ ...published, id: 'confirmation:head' }],
      });
      attempts.push({ id: 'confirmation', status: 'blocked', evidence: [{ ...confirmed, key: 'mergeTiming' }] });
    }
    const recovery = { head, pr: 310, attempts };
    const file = retainFixture(root, 'recovered-close.json', delivery);
    return bossClosureProof(root, file, candidate, [{ id: 'child', requirements: children }], recovery).children[0];
  }
  const first = verdict();
  assert.deepEqual(
    first.requirements.map(({ status }) => status),
    ['satisfied', 'satisfied', 'satisfied', 'unresolved']
  );
  assert.deepEqual(
    first.requirements.slice(0, 3).map(({ result }) => result.recoveredFrom.attemptId),
    ['original-merge', 'original-merge', 'original-merge']
  );
  assert.equal(first.outstandingProof, hosted.check);
  assert.deepEqual(verdict(), first);
  const resumed = verdict({ intervals: focused, protectOnRetry: true });
  assert.equal(resumed.outstandingProof, hosted.check);
  assert.equal(resumed.requirements[2].result.recoveredFrom.headEventId, 'confirmation:head');
  assert.equal(verdict({ children: requirements }).outstandingProof, null);
  assert.ok(verdict({ intervals: [] }).requirements.every(({ status }) => status === 'unresolved'));
  assert.ok(
    verdict({ delivery: { ...receipt, delivered: { commit: delivered, tree: 'changed-tree' } } }).requirements.every(
      ({ status }) => status === 'unresolved'
    )
  );
  assert.ok(
    verdict({ intervals: [...focused, { ...published, pr: 311 }] }).requirements.every(
      ({ status }) => status === 'unresolved'
    )
  );
  rmSync(screenshot.path);
  assert.match(verdict().requirements[2].reason, /missing/);
  writeFileSync(browser.path, 'corrupted');
  rmSync(logs[1].path);
  const gaps = verdict().requirements;
  assert.match(gaps[1].reason, /missing/);
  assert.match(gaps[2].reason, /hash does not match/);
});

test('Boss recovers named child requirements from a matching contribution receipt behind an observed merge', async (t) => {
  const { root, service } = captureFixture(t);
  await ensureProjectStores(service, { fresh: true });
  const flows = createIssueFlows(service);
  const head = git(root, 'rev-parse', 'HEAD');
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  const id = '20261201T115045406-a31330214cddafb0';
  const command = ['node', 'scripts/flow-browser.mjs', '--close-feature-proof'];
  const receipt = retainFixture(root, 'named-contribution.json', {
    candidate: { commit: head, tree },
    workProof: { requested: 'Verify the Close proof.', attempts: [{ focusedTests: [command] }] },
  });
  await writeConversationContribution(root, service, flows, {
    child: { id, title: 'Review Close proof', requirements: [] },
    deliveryReceipt: receipt,
  });
  const issueRecord = await service.projectStores.readIssue(id);
  const flow = { ...issueRecord.flow, merged: { pr: 1, revision: head, head } };
  const snapshotService = { root, projectStores: { readIssue: async () => ({ ...issueRecord, flow }) } };
  const hosted = { check: 'Observe a hosted replay', source: 'hosted' };
  const contribution = { pr: 1, revision: head, head, proof: { requirements: [hosted] } };
  const [child] = await bossContributionSnapshot(snapshotService, { included: { [id]: contribution } });
  assert.equal(child.requestedProof, 'Verify the Close proof.');
  assert.deepEqual(
    child.requirements.map(({ command }) => command),
    [undefined, command]
  );

  const final = addChange(root, 'combined.txt');
  const deliveredTree = git(root, 'rev-parse', final + '^{tree}');
  const candidate = { head: final, tree: deliveredTree };
  const log = retainFixture(root, 'named-browser.log', 'passed');
  const wanted = flowBrowserScenarioNames['--close-feature-proof'];
  const unrelated = flowBrowserScenarioNames['--project-issues'];
  function close(name) {
    const results = retainFixture(root, 'named-browser-results.json', {
      candidate: { revision: final, tree: deliveredTree, clean: true },
      command,
      passed: true,
      results: [{ name, passed: true }],
    });
    const file = retainFixture(root, 'named-final.json', {
      candidate: { commit: final, tree: deliveredTree },
      browserReplays: [{ candidate, command, log, results, exit: 0 }],
    });
    return bossClosureProof(root, file, candidate, [child]).children[0];
  }
  assert.deepEqual(
    close(wanted).requirements.map(({ status }) => status),
    ['unresolved', 'satisfied']
  );
  assert.deepEqual(
    close(unrelated).requirements.map(({ status }) => status),
    ['unresolved', 'unresolved']
  );
  assert.match(close(unrelated).requirements[1].reason, /did not cover/);
});

export async function mixedProofFixture(t, group) {
  const { root, service } = captureFixture(t);
  const targetRevision = git(root, 'rev-parse', 'HEAD');
  const head = addChange(root, 'final-batch.txt');
  const tree = git(root, 'rev-parse', 'HEAD^{tree}');
  const revision = git(root, 'commit-tree', tree, '-p', targetRevision, '-p', head, '-m', 'Final Boss batch merge');
  git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  const flows = createIssueFlows(service);
  await ensureProjectStores(service, { fresh: true });
  const children = ['Passing check', 'Failed check', 'Earlier commit', 'Earlier tree', 'Missing check'].map(
    (title, offset) => {
      const command = ['node', '--test', 'scripts/child-' + offset + '.check.mjs'];
      return {
        id: '20261201T11504540' + offset + '-a31330214cddafb0',
        title,
        requirements: [{ check: command.join(' '), command }],
      };
    }
  );
  const earlierChild = children[3];
  const earlierTree = git(root, 'rev-parse', targetRevision + '^{tree}');
  const focusedReplays = [
    {
      candidate: { head: targetRevision, tree: earlierTree },
      command: earlierChild.requirements[0].command,
      exit: 0,
      log: retainFixture(root, 'child-replay.log', 'Passed on the contribution tree'),
    },
  ];
  const included = Object.fromEntries(children.map(({ id }) => [id, { pr: 1, revision: head, head }]));
  const batch = generateBatch('mixed-proof', { included, issueReady: true });
  for (const nested of group ?? [])
    await service.projectStores.createIssue({
      issueId: nested.id,
      report: ['---', 'id: ' + nested.id, 'title: ' + nested.title, 'state: backlog', '---', 'body'].join('\n'),
      operationId: 'nested-' + nested.id,
      ...resolveIssueStorage(root),
    });
  for (const child of children) {
    const receipt = child === earlierChild && retainFixture(root, 'contribution-receipt.json', { focusedReplays });
    await writeConversationContribution(root, service, flows, {
      batch: group ? batch : undefined,
      group: child === children[0] ? group : undefined,
      child: receipt ? { ...child, requirements: [] } : child,
      deliveryReceipt: receipt || undefined,
    });
  }
  git(root, 'branch', batch.branch, head);
  await flows.prepareBossBatch({ repository, target, remote: 'origin' }, batch);
  const flow = flows.read(flows.selected(batch.issue));
  if (group) {
    const checks = children
      .slice(0, 3)
      .concat(children[4])
      .flatMap((child) => child.requirements);
    flow.bossContributions[0].children = group.map((child) => ({ ...child, requirements: checks }));
  }
  const result = mixedProofDelivery(root, { commit: head, tree }, revision, targetRevision, children);
  flow.blocks.find(({ kind }) => kind === 'merge').attempts = [{ id: 'batch-merge', status: 'completed', result }];
  await flows.store.save(flow, flow.revision);
  await retainFlowEvidence(service.projectStores, batch.issue, { evidence: [result.deliveryReceipt] }, 'batch-proof');
  const receipt = JSON.parse(readFileSync(result.deliveryReceipt.path, 'utf8'));
  for (const { path } of [result.deliveryReceipt, ...receipt.bossChecks.map(({ log }) => log)])
    rmSync(path, { force: true });

  return {
    root,
    service,
    flows,
    batch,
    result,
    children,
    head,
    tree,
    revision,
    targetRevision,
    earlierTree,
    focusedReplays,
  };
}

test('Boss batch Close shows green CI alongside five sealed contributions with mixed proof', async (t) => {
  const { root, service, flows, batch, result, children, head, tree, revision, targetRevision, earlierTree } =
    await mixedProofFixture(t);
  const { proof, panel, text } = await bossCloseDialog(t, flows, batch.issue);
  assert.deepEqual(proof.candidate, { head, tree });
  assert.deepEqual(
    proof.children.map(({ id, requirements }) => [id, requirements[0].status]),
    children.map(({ id }, index) => [id, index === 0 ? 'satisfied' : 'unresolved'])
  );
  assert.deepEqual(
    [...panel.querySelectorAll('section[aria-labelledby="closure-boss-issues"] > ul > li > details > summary')].map(
      (summary) => summary.textContent.replace(/^#\d+ /, '')
    ),
    children.map(({ title }) => title)
  );
  assert.match(proof.children[1].requirements[0].reason, /failed/);
  for (const child of proof.children.slice(2, 4)) assert.match(child.requirements[0].reason, /different candidate/);
  assert.equal(proof.children[3].requirements[0].relationship, 'different-tree');
  assert.deepEqual(proof.children[3].requirements[0].result.candidate, { commit: targetRevision, tree: earlierTree });
  assert.match(proof.children[4].requirements[0].reason, /evidence file is missing/);
  assert.deepEqual(proof.children[4].requirements[0].evidence, []);
  const [proofFile] = proof.children[0].requirements[0].result.evidence;
  assert.equal(proofFile.issueId, batch.issue);
  const links = [...panel.querySelectorAll('a[href^="/api/flow-file?"]')].map(
    (anchor) => new URL(anchor.href, 'http://localhost')
  );
  assert.ok(
    links.some(
      ({ searchParams }) =>
        searchParams.get('issue') === batch.issue &&
        searchParams.get('path') === proofFile.path &&
        searchParams.get('sha256') === proofFile.sha256
    )
  );
  assert.equal((await flows.proofFile(batch.issue, proofFile.path, proofFile.sha256)).content, '"Check 0"');
  await assert.rejects(() => flows.proofFile(batch.issue, proofFile.path, '0'.repeat(64)), /unavailable/);
  for (const child of children) assert.ok(text.includes(child.requirements[0].check));
  assert.match(text, /Different tree from delivery/);
  assert.match(text, /Outstanding proof/);
  t.diagnostic(JSON.stringify({ retainedCI: result.checks, rendered: text, proof }));
  assert.match(text, /Full suite · Passed/);
  assert.match(text, /Required CI · test · Passed/);
  await checkIndividuallyAcceptedBatch(t, service.projectStores, flows, batch.issue, children, {
    commit: revision,
    tree,
  });
});

async function checkIndividuallyAcceptedBatch(t, stores, flows, batchId, children, delivered) {
  const [reopened, accepted, differentCommit, differentTree, dismissed] = children;
  await writeContributionClosure(stores, accepted.id, delivered);
  await writeContributionClosure(stores, differentCommit.id, { ...delivered, commit: 'different-commit' });
  await writeContributionClosure(stores, differentTree.id, { ...delivered, tree: 'different-tree' });
  await writeContributionClosure(stores, dismissed.id, delivered, 'duplicate');
  await writeContributionClosure(stores, reopened.id, delivered, 'fixed', 'open');
  const partial = await bossCloseDialog(t, flows, batchId);
  assert.deepEqual(
    partial.proof.children.map(({ acceptedClosure }) => Boolean(acceptedClosure)),
    [false, true, false, false, false]
  );
  assert.ok(partial.panel.querySelector('#close-with-unresolved-proof'));

  for (const { id } of [reopened, differentCommit, differentTree, dismissed])
    await writeContributionClosure(stores, id, delivered);
  const reviewed = await bossCloseDialog(t, flows, batchId);
  assert.equal(reviewed.panel.querySelector('#close-with-unresolved-proof'), null);
  assert.match(reviewed.text, /Accepted as Fixed on this delivery/);
  assert.equal(reviewed.proof.children.at(-1).requirements[0].status, 'unresolved');
  await flows.closeWithReason(
    { ...reviewed.ui.decision(), resolution: 'fixed' },
    { revision: delivered.commit, checkout: stores.root, evidence: [] }
  );
  assert.equal(flows.selected(batchId).closed, true);
}

export async function writeContributionClosure(stores, id, delivered, reason = 'fixed', location = 'closed') {
  const { report, revision, storeId } = await stores.readIssueReport(id);
  const body = report.slice(report.indexOf('\n---', 4));
  const header = report.slice(0, -body.length).split('\nclosure:')[0];
  const state = location === 'open' ? 'backlog' : 'closed';
  const closure = `\nclosure:\n  reason: ${reason}\n  delivered: ${JSON.stringify(delivered)}`;
  await stores.issueStore(storeId).commit({
    issueId: id,
    report: header.replace(/^state: .*$/m, 'state: ' + state) + closure + body,
    location,
    expectedRevision: revision,
    operationId: `fixture-closure-${id}-${delivered.commit}-${delivered.tree}-${reason}-${location}`,
  });
}

const priorityGroup = {
  id: '20261205T190408707-96ddc364c15e12f4',
  title: 'Group: Priority',
  requirements: [],
};
const priorityCommands = {
  close: [
    'node',
    '--test',
    '--test-name-pattern=Close retains exact delivery evidence|Close delivery record opens offline|Close opens a browser attachment index|Close keeps earlier Folder Chat|Close after Boss batch delivery keeps CI and browser proof|Close retains browser proof only for the delivered repair commit and tree',
    'scripts/flow-delivery.check.mjs',
  ],
  boss: [
    'node',
    '--test',
    '--test-name-pattern=Boss Close recovers saved checks|Boss recovers named child requirements|Protected Boss Merge recovers the same checked PR|Boss batch Close retains its one child|Boss batch Close shows green CI',
    'scripts/boss-batch.check.mjs',
  ],
  retro: [
    'node',
    '--test',
    '--test-name-pattern=Retro shows the tested issue|Retro follows a Boss contribution|Retro retains both browser',
    'scripts/flow-retro.check.mjs',
  ],
  work: [
    'node',
    '--test',
    '--test-name-pattern=ordered Work replay retains focused passes|Merge reports the outstanding Folder Chat proof|Merge retains repaired check results and earlier Work proof|Retro retains historical final group proof',
    'scripts/flow-executor.check.mjs',
  ],
  browser: [
    'node',
    'scripts/flow-browser.mjs',
    '--close-feature-proof',
    '--retro-report',
    '--boss-batch-included-issues',
  ],
};
const priorityChildren = [
  ['20261204T231049453-321202db5a7930a0', 'Keep Close decision provenance consistent', ['close']],
  [
    '20261205T065657990-a4d87e791088ab9d',
    'Carry issue-specific proof through Boss batch delivery',
    ['boss', 'close', 'browser'],
  ],
  [
    '20261205T090226434-6ed3224817d07313',
    'Retain Close replay attachments before fixture cleanup',
    ['close', 'retro', 'work', 'browser'],
  ],
  [
    '20261205T112428741-9f659d12181eb35d',
    'Recover passing Boss batch proof when Merge resumes after delivery',
    ['boss'],
  ],
  [
    '20261205T175439119-8d707eca71361159',
    'Retain proof attachments before temporary verification directories',
    ['close', 'browser'],
  ],
].map(([id, title, commands]) => ({ id, title, commands: commands.map((name) => priorityCommands[name]) }));

function priorityContribution(root, work, contribution) {
  const attemptId = '0d6254b6-7230-4590-9b74-76e4e756319f';
  const verdicts = priorityChildren.map(({ id, title, commands }) => ({
    id,
    status: 'passed',
    observation: 'Observed ' + title,
    focusedTests: commands,
  }));
  const verdictFile = retainFixture(root, 'priority-sub-issue-proof.json', verdicts);
  const focusedReplays = Object.entries(priorityCommands)
    .filter(([name]) => name !== 'browser')
    .map(([name, command]) => ({
      candidate: { head: contribution.commit, tree: contribution.tree },
      command,
      exit: 0,
      log: retainFixture(root, 'priority-' + name + '.log', 'Passed on the contribution tree'),
    }));
  return {
    attemptId,
    verdictFile,
    receipt: retainFixture(root, 'priority-contribution-receipt.json', {
      candidate: contribution,
      focusedReplays,
      browserReplays: [priorityBrowser(root, 'contribution', contribution, priorityCommands.browser)],
      workProof: {
        children: [],
        attempts: [{ attemptId, ...work, focusedTests: Object.values(priorityCommands) }],
        groupAttempts: [
          {
            attemptId,
            blockStatus: 'completed',
            file: verdictFile,
            ...work,
            scope: verdicts.map(({ id }) => id),
            verdicts,
          },
        ],
        requirements: [
          {
            id: priorityChildren[3].id,
            check:
              'Observe the protected-repair Retry on the hosted runner for a disposable GitHub PR and retain its result.',
            source: 'live-github',
            status: 'unresolved',
            reason: 'no bounded authorization is recorded',
          },
        ],
      },
    }),
  };
}

function priorityBrowser(root, label, { commit: head, tree }, command) {
  const results = command.slice(2).map((flag) => ({ name: flowBrowserScenarioNames[flag], passed: true }));
  return {
    candidate: { head, tree },
    command,
    exit: 0,
    log: retainFixture(root, 'priority-' + label + '-browser.log', 'Browser passed'),
    results: retainFixture(root, 'priority-' + label + '-results.json', {
      candidate: { revision: head, tree, clean: true },
      command,
      passed: true,
      results,
    }),
  };
}

test('Close carries the five #454 Work verdicts through a repaired Boss batch and saved export', async (t) => {
  const { root, service } = captureFixture(t);
  const original = git(root, 'rev-parse', 'HEAD');
  const work = { head: original, tree: git(root, 'rev-parse', 'HEAD^{tree}') };
  const contribution = {
    commit: addChange(root, 'priority-contribution.txt'),
    tree: git(root, 'rev-parse', 'HEAD^{tree}'),
  };
  const historical = priorityContribution(root, work, contribution);
  git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  writeFileSync(
    join(root, '.issues/git-settings.json'),
    JSON.stringify({
      provider: 'github',
      repository,
      target,
      remote: 'origin',
    })
  );
  const flows = createIssueFlows(service, {
    executor: {
      async run() {
        return { summary: 'Retained Priority closure fixture.' };
      },
      close() {},
    },
  });
  await ensureProjectStores(service, { fresh: true });
  for (const { id, title } of priorityChildren) {
    await service.projectStores.createIssue({
      issueId: id,
      report: ['---', 'id: ' + id, 'title: ' + JSON.stringify(title), 'state: backlog', '---', '', title].join('\n'),
      operationId: 'fixture-priority-child-' + id,
      ...resolveIssueStorage(root),
    });
  }
  const batch = generateBatch('priority-proof', {
    included: {
      [priorityGroup.id]: {
        pr: 1,
        revision: contribution.commit,
        head: contribution.commit,
        tree: contribution.tree,
        proof: { children: [] },
      },
    },
    issueReady: true,
    repairs: ['priority-repair'],
  });
  await writeConversationContribution(root, service, flows, {
    batch,
    child: priorityGroup,
    deliveryReceipt: historical.receipt,
    group: priorityChildren,
  });
  const candidate = { commit: addChange(root, 'priority-repair.txt'), tree: git(root, 'rev-parse', 'HEAD^{tree}') };
  const delivered = {
    commit: git(
      root,
      'commit-tree',
      candidate.tree,
      '-p',
      original,
      '-p',
      candidate.commit,
      '-m',
      'Deliver priority batch'
    ),
    tree: candidate.tree,
  };
  git(root, 'branch', batch.branch, candidate.commit);
  await flows.prepareBossBatch({ repository, target, remote: 'origin' }, batch);
  const flow = flows.read(flows.selected(batch.issue));
  const [sealed] = flow.bossContributions;
  assert.equal(sealed.id, priorityGroup.id);
  assert.deepEqual(
    sealed.children.map(({ id, title }) => [id, title]),
    priorityChildren.map(({ id, title }) => [id, title])
  );
  const initial = conversationDelivery(root, candidate, delivered.commit, original, 'missing');
  const matchingLog = retainFixture(
    root,
    'priority-batch-retro.log',
    'Passed on the batch candidate and delivered tree'
  );
  const batchReceipt = retainFixture(root, 'priority-batch-receipt.json', {
    ...JSON.parse(readFileSync(initial.deliveryReceipt.path, 'utf8')),
    bossContributions: [],
    delivered,
    focusedReplays: [candidate, delivered].map(({ commit: head, tree }) => ({
      candidate: { head, tree },
      command: priorityCommands.retro,
      exit: 0,
      log: matchingLog,
    })),
    browserReplays: [
      priorityBrowser(root, 'unrelated', candidate, ['node', 'scripts/flow-browser.mjs', '--project-issues']),
    ],
  });
  const result = { ...initial, deliveryReceipt: batchReceipt };
  const repairIndex = {
    ...retainFixture(root, 'priority-repair-index.json', {
      attemptId: 'priority-batch-delivery',
      attempts: [
        {
          round: 1,
          failure: { revision: contribution },
          repairedRevision: candidate,
          conversation: { threadId: 'priority-repair-thread', turnId: 'priority-repair-turn' },
        },
      ],
    }),
    label: 'Merge repair index',
  };
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  merge.attempts = [{ id: 'priority-batch-delivery', status: 'completed', evidence: [repairIndex], result }];
  const folder = dirname(batchReceipt.path);
  await flows.store.save(flow, flow.revision);
  const { proof, text, panel } = await bossCloseDialog(t, flows, batch.issue);
  const childRows = proof.children[0].children;
  assert.deepEqual(
    childRows.map(({ id }) => id),
    priorityChildren.map(({ id }) => id)
  );
  assert.deepEqual(proof.proofRevisions.revisions.batchCandidate, candidate);
  assert.deepEqual(proof.proofRevisions.revisions.delivered, delivered);
  const master = flows.selected(priorityGroup.id);
  const masterProof = groupClosureProof(root, master, flows.read(master), root, undefined, delivered, {
    batchDelivery: initial.batchDelivery,
    bossBatchEvidence: { file: batchReceipt, receipt: JSON.parse(readFileSync(batchReceipt.path, 'utf8')) },
  });
  assert.deepEqual(reportedChildChecks(masterProof.children), reportedChildChecks(childRows));
  assert.match(text, /Required CI · test · Passed/);
  assert.match(text, /Contribution receipt/);
  assert.match(text, /Batch delivery receipt/);
  assert.match(text, /priority-batch-delivery-repair-1/);
  for (const [index, child] of childRows.entries()) {
    assert.ok(text.includes(priorityChildren[index].title));
    const focused = child.requirements.filter(({ command }) => command);
    assert.deepEqual(
      focused.map(({ command }) => command),
      priorityChildren[index].commands
    );
    for (const requirement of focused) {
      assert.equal(requirement.attemptId, historical.attemptId);
      assert.deepEqual(requirement.candidate, { commit: work.head, tree: work.tree });
      if (requirement.check === priorityCommands.retro.join(' ')) {
        assert.equal(requirement.status, 'satisfied');
        assert.deepEqual(requirement.result.candidate, candidate);
        assert.ok(text.includes('Satisfied · ' + requirement.check));
      } else {
        assert.equal(requirement.status, 'unresolved');
        assert.match(requirement.reason, /different candidate/);
        assert.deepEqual(requirement.result.candidate, contribution);
        assert.ok(text.includes('Outstanding proof · ' + requirement.check));
      }
    }
  }
  assert.ok(panel.querySelector('#close-with-unresolved-proof'));
  const savedFlow = flows.read(flows.selected(batch.issue));
  const issue = flows.selected(batch.issue);
  const artifact = await flowClosureArtifact(
    service,
    {
      issue,
      flow: savedFlow,
      block: savedFlow.blocks.find(({ kind }) => kind === 'close'),
      input: { confirmed: true },
      signal: new AbortController().signal,
    },
    { checkout: root, branch: batch.branch },
    folder,
    {
      provider: {
        config: { repository, target, remote: 'origin' },
        async inspectExternalDelivery(number) {
          return {
            number,
            branch: batch.branch,
            target,
            head: candidate.commit,
            mergeCommit: delivered.commit,
            targetRevision: original,
            mergedAt: '2026-12-05T21:57:35Z',
          };
        },
      },
    }
  );
  const reason = 'Close with the outstanding Priority checks recorded.';
  await confirmOutstandingBossProof(t, flows, batch.issue, artifact, '  ' + reason + '  ');
  await waitForClosure(flows, batch.issue);
  const closed = flows.selected(batch.issue);
  const manifest = closed.accepted_result.evidence.find(({ source }) => source === artifact.deliveryRecord.path);
  const snapshot = JSON.parse(readFileSync(manifest.path, 'utf8'));
  assert.deepEqual(snapshot.childProof.children[0].children, childRows);
  assert.deepEqual(snapshot.childProof.proofDecision, { resolution: 'fixed', reason });
  assert.equal(snapshot.closure.source, 'manual');
  for (const file of [historical.receipt, historical.verdictFile, batchReceipt, repairIndex])
    assert.ok(snapshot.attachments.some(({ sha256 }) => sha256 === file.sha256));
  await attachPriorityReplay(flows, closed, contribution, delivered, childRows);
  t.diagnostic(
    JSON.stringify({
      work,
      contribution,
      candidate,
      delivered,
      childRows,
      proofDecision: snapshot.childProof.proofDecision,
    })
  );
});

function reportedChildChecks(children) {
  return children.map(({ id, requirements }) => [id, requirements.map(({ check, status }) => [check, status])]);
}

async function attachPriorityReplay(flows, issue, contribution, delivered, before) {
  const [child, neighboringChild] = before;
  const [{ check }] = child.requirements;
  const submit = (action, proof) =>
    flows.action({
      action: 'live-proof-' + action,
      issueId: issue.id,
      revision: flows.read(issue).revision,
      proof: { ...proof, source: 'delivered-replay', confirmed: true },
    });
  const authorize = (candidate, actualCheck = check) =>
    submit('authorize', { childId: child.id, check: actualCheck, candidate });
  await assert.rejects(authorize({ head: contribution.commit, tree: contribution.tree }), /candidate|revision|tree/i);
  await assert.rejects(authorize({ head: delivered.commit, tree: contribution.tree }), /candidate|revision|tree/i);
  const candidate = { head: delivered.commit, tree: delivered.tree };
  await assert.rejects(authorize(candidate, 'Unrelated passing batch CI'), /check|requirement/i);
  const authorization = await authorize(candidate);
  const attach = (observed) =>
    submit('attach', {
      authorizationId: authorization.record.id,
      candidate: observed,
      status: 'passed',
      observations: [
        { at: '2026-12-06T14:00:00Z', observed: 'The exact requested Close check passed on the delivered tree.' },
      ],
      logs: [{ name: 'priority-delivered.log', text: '1 passed' }],
    });
  await assert.rejects(attach({ ...candidate, tree: contribution.tree }), /authorized delivered commit and tree/);
  const attachment = await attach(candidate);
  const saved = flows.read(issue).closing.groupProof;
  const updated = saved.children[0].children;
  assert.equal(updated[0].requirements[0].status, 'satisfied');
  assert.equal(updated[0].requirements[0].attachmentId, attachment.record.id);
  assert.deepEqual(updated[1], neighboringChild);
  assert.deepEqual(updated.slice(2), before.slice(2));
  assert.equal(saved.proofDecision.resolution, 'fixed');
}

const repairSettingsCommands = [
  [
    'node',
    '--test',
    '--test-name-pattern=Merge downloads failed GitHub verification evidence, repairs it, pushes and merges',
    'scripts/flow-executor.check.mjs',
  ],
  ['node', '--test', '--test-name-pattern=Merge Repairs overrides', 'scripts/project-preferences.check.mjs'],
  ['node', '--test', 'scripts/merge-repair-settings.check.mjs'],
  ['node', '--test', 'scripts/project-settings-save.check.mjs'],
  ['node', 'scripts/flow-browser.mjs', '--project-settings'],
];
const metricsCommands = [
  [
    'node',
    '--test',
    '--test-name-pattern=^Factory Metrics shows local merge conflicts alongside CI failures$',
    'scripts/factory-telemetry.check.mjs',
  ],
  [
    'node',
    '--test',
    '--test-name-pattern=^(?:Merge repairs a target conflict before requesting GitHub readiness|Merge reports a GitHub conflict immediately when the issue already contains the target|Update Branch carries its conflict decision and staged paths across Retry)$',
    'scripts/flow-executor.check.mjs',
  ],
  [
    'node',
    '--test',
    '--test-name-pattern=^unavailable conflict resolution preserves the owned merge for an explicit retry and never changes the project branch$',
    'scripts/factory-verification-recovery.check.mjs',
  ],
  [
    'node',
    '--test',
    '--test-name-pattern=^an earlier issue resumes with a shared fix from a later merged PR and preserves conflicts for the owner$',
    'scripts/factory-strategy.check.mjs',
  ],
  [
    'node',
    '--test',
    '--test-name-pattern=^Night Run repairs a target conflict and verifies the stack on the new target$',
    'scripts/flow-stacked-master.check.mjs',
  ],
];

test('Merge Repairs #267 keeps contribution-browser proof and five delivered checks outstanding', (t) => {
  const { root } = captureFixture(t);
  const contribution = {
    commit: 'd29c52a691ba4da38a48109faeeee2d5fd8450aa',
    tree: '45273d9f6eba377b1e2284f07e8b1dfc4dbeeab9',
  };
  const browser = priorityBrowser(root, 'merge-repairs', contribution, repairSettingsCommands.at(-1));
  const sealed = bossContributionProof({
    candidate: contribution,
    workProof: {
      attempts: [{ head: contribution.commit, tree: contribution.tree, focusedTests: repairSettingsCommands }],
    },
    browserReplays: [browser],
  });
  const id = '20261203T143325924-da9d95247246f4d1';
  const delivered = { commit: 'landed-repair-settings', tree: 'changed-repair-settings' };
  const tested = { head: 'tested-repair-settings', tree: delivered.tree };
  const receipt = retainFixture(root, 'batch-repair-settings.json', {
    candidate: { commit: tested.head, tree: tested.tree },
    delivered,
    checks: [{ name: 'test', isRequired: true, conclusion: 'SUCCESS' }],
  });
  const [child] = bossClosureProof(root, receipt, tested, [{ id, ...sealed }]).children;
  assert.deepEqual(
    child.requirements.map(({ status }) => status),
    Array(5).fill('unresolved')
  );
  const browserProof = child.requirements.find(({ command }) => command?.[1] === 'scripts/flow-browser.mjs');
  assert.deepEqual(browserProof.result.candidate, contribution);
  assert.equal(browserProof.relationship, 'different-tree');
  assert.ok(browserProof.evidence.some(({ sha256 }) => sha256 === browser.results.sha256));
});

test('Metrics #413 keeps five contribution passes and advances only the delivered Metrics check', (t) => {
  const { root } = captureFixture(t);
  const contribution = {
    commit: '92990f260e65d20921cf2df2f6f05d17e7876919',
    tree: '11f775ef966ea81c31128bc0f9652685f9af48d7',
  };
  const log = retainFixture(root, 'metrics-contribution.log', 'Contribution check passed');
  const sealed = bossContributionProof({
    candidate: contribution,
    workProof: { attempts: [{ head: contribution.commit, tree: contribution.tree, focusedTests: metricsCommands }] },
    focusedReplays: metricsCommands.map((command) => ({
      candidate: { head: contribution.commit, tree: contribution.tree },
      command,
      exit: 0,
      log,
    })),
  });
  const id = '20261203T115620133-b6a92b3a75b30fb3';
  const delivered = { commit: 'landed-metrics', tree: 'changed-metrics-tree' };
  const tested = { head: 'tested-metrics', tree: 'tested-metrics-tree' };
  const matching = { candidate: delivered, command: metricsCommands[0], log, exit: 0 };
  const unrelated = { candidate: delivered, command: repairSettingsCommands[0], log, exit: 0 };
  const evaluate = (replay) => {
    const receipt = retainFixture(root, 'batch-metrics.json', {
      candidate: { commit: tested.head, tree: tested.tree },
      delivered,
      checks: [{ name: 'test', isRequired: true, conclusion: 'SUCCESS' }],
      bossChecks: [unrelated, replay].filter(Boolean),
    });
    return bossClosureProof(root, receipt, tested, [{ id, ...sealed }]).children[0].requirements;
  };
  const outstanding = evaluate();
  assert.deepEqual(
    outstanding.map(({ status }) => status),
    Array(5).fill('unresolved')
  );
  assert.ok(outstanding.every(({ result }) => result.candidate.commit === contribution.commit));
  assert.deepEqual(
    evaluate({ ...matching, candidate: { ...delivered, tree: contribution.tree } }).map(({ status }) => status),
    Array(5).fill('unresolved')
  );
  const matchingDelivery = evaluate(matching);
  assert.equal(matchingDelivery[0].status, 'satisfied');
  assert.deepEqual(matchingDelivery[0].result.candidate, delivered);
  assert.deepEqual(matchingDelivery.slice(1), outstanding.slice(1));
});

for (const coverage of ['missing', 'wrong-commit', 'hash-mismatch', 'matching']) {
  test(`Boss batch Close keeps independent browser and historical proof with ${coverage} replay evidence`, async (t) => {
    const { root, service } = captureFixture(t);
    const targetRevision = git(root, 'rev-parse', 'HEAD');
    const verificationCommit = addChange(root, 'focused-repair.txt');
    const tree = git(root, 'rev-parse', 'HEAD^{tree}');
    const head = git(root, 'commit-tree', tree, '-p', verificationCommit, '-m', 'Verified batch candidate');
    const revision = git(root, 'commit-tree', tree, '-p', targetRevision, '-p', head, '-m', 'Final Boss batch merge');
    const candidate = { commit: head, tree, verificationCommit };
    git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
    const flows = createIssueFlows(service);
    await ensureProjectStores(service, { fresh: true });

    const historical = 'Use #259’s retained failure evidence as an acceptance case.';
    const behavior = 'Exercise a browser scenario that fails, fails after another repair, then passes.';
    const hosted = 'Observe the required-check gate on protected branches.';
    const id = '20261203T135331121-01b831e8dca099ae';
    const child = {
      id,
      title: 'Use focused check replays during Boss batch Merge repair',
      requestedProof: historical + ' ' + behavior,
      hostedProof: [hosted],
      requirements: [
        [
          'node',
          '--test',
          '--test-name-pattern=Final Boss publication resolves conflicts',
          'scripts/boss-batch.check.mjs',
        ],
        ['node', '--test', '--test-name-pattern=An unresolved full suite failure', 'scripts/boss-batch.check.mjs'],
        ['node', '--test', 'scripts/boss-hosted-retry.check.mjs'],
      ].map((command) => ({ command })),
    };
    await writeConversationContribution(root, service, flows, { child });
    const batch = generateBatch('focused-repair-proof', {
      included: { [id]: { pr: 1, revision: verificationCommit, head: verificationCommit } },
      issueReady: true,
    });
    git(root, 'branch', batch.branch, head);
    await flows.prepareBossBatch({ repository, target, remote: 'origin' }, batch);
    const result = conversationDelivery(root, candidate, revision, targetRevision, 'missing');
    const receipt = JSON.parse(readFileSync(result.deliveryReceipt.path, 'utf8'));
    receipt.bossChecks = child.requirements.map(({ command }, index) => ({
      candidate: { commit: verificationCommit, tree },
      command,
      exit: 0,
      log: retainFixture(root, 'focused-repair-' + index + '.log', 'Pass'),
    }));
    const flow = flows.read(flows.selected(batch.issue));
    const repairBrowserProof = focusedRepairBrowserProof(root, {
      id,
      tree,
      verificationCommit,
      head,
      coverage,
      behavior,
    });
    const deliveryReceipt = retainFixture(root, 'delivery-receipt.json', { ...receipt, repairBrowserProof });
    flow.blocks.find(({ kind }) => kind === 'merge').attempts = [
      { id: 'batch-merge', status: 'completed', result: { ...result, deliveryReceipt } },
    ];
    await flows.store.save(flow, flow.revision);

    const { proof, text } = await bossCloseDialog(t, flows, batch.issue);
    const requirements = proof.children[0].requirements;
    const byCheck = new Map(requirements.map((requirement) => [requirement.check, requirement]));
    assert.deepEqual(
      requirements.slice(0, 3).map(({ status }) => status),
      Array(3).fill('satisfied')
    );
    assert.equal(byCheck.get(historical).status, 'unresolved');
    assert.equal(byCheck.get(hosted).status, 'unresolved');
    const browser = byCheck.get(behavior);
    assert.equal(browser.status, coverage === 'matching' ? 'satisfied' : 'unresolved');
    if (coverage === 'matching') {
      assert.equal(browser.relationship, 'same-tree');
      assert.deepEqual(browser.result.candidate, { commit: verificationCommit, tree });
      assert.equal(browser.result.repairOrigin.round, 2);
      assert.match(text, /Satisfied .*Exercise a browser scenario/);
    } else {
      assert.match(text, /Outstanding proof .*Exercise a browser scenario/);
    }
    if (coverage === 'hash-mismatch') assert.match(browser.reason, /hash does not match/);
    assert.match(proof.children[0].outstandingProof, /retained failure evidence/);
    assert.match(text, /Required CI · test · Passed/);
    assert.deepEqual(proof.requiredChecksCandidate, candidate);
    t.diagnostic(
      JSON.stringify({ coverage, browser, historical: byCheck.get(historical), hosted: byCheck.get(hosted) })
    );
  });
}

function focusedRepairBrowserProof(root, { id, tree, verificationCommit, head, coverage, behavior }) {
  if (coverage === 'missing') return;
  const sourceCommit = coverage === 'wrong-commit' ? head : verificationCommit;
  const file = retainFixture(root, 'repair-replay.json', {
    sourceCommit,
    sourceTree: tree,
    sourceClean: true,
    sourceDiff: '',
    command: ['node', 'scripts/flow-browser.mjs', '--merge-repair-rounds'],
    scenarios: [{ name: 'Repair browser retry sequence', passed: true }],
    subIssueProof: [
      {
        id,
        check: behavior,
        status: 'passed',
        observation: 'Observed the browser fail twice and pass after a repair.',
      },
    ],
  });
  if (coverage === 'hash-mismatch') writeFileSync(file.path, 'Changed after recording');
  return { sourceCommit, sourceTree: tree, file, attemptId: 'batch-merge', round: 2 };
}

function mixedProofDelivery(root, candidate, revision, targetRevision, children) {
  const result = conversationDelivery(root, candidate, revision, targetRevision, 'missing');
  const receipt = JSON.parse(readFileSync(result.deliveryReceipt.path, 'utf8'));
  const identities = [candidate, candidate, { ...candidate, commit: 'earlier-commit' }];
  receipt.bossChecks = identities.map((identity, index) => ({
    candidate: identity,
    command: children[index].requirements[0].command,
    exit: index === 1 ? 1 : 0,
    log: retainFixture(root, 'boss-child-' + index + '.log', 'Check ' + index),
  }));
  receipt.bossChecks.push({
    candidate,
    command: children[4].requirements[0].command,
    exit: 0,
    log: { path: join(root, '.issues', 'evidence', 'missing-child.log'), sha256: digest('Missing proof body') },
  });
  receipt.bossContributions = [];
  return { ...result, deliveryReceipt: retainFixture(root, 'delivery-receipt.json', receipt) };
}

async function writeConversationContribution(
  root,
  service,
  flows,
  { batch, workspace, child = conversationChild, deliveryReceipt, group } = {}
) {
  const report = `---
id: ${child.id}
title: ${JSON.stringify(child.title)}
state: backlog
request_type: feature
${
  group
    ? 'issue_group:\n  children:\n' +
      group
        .map(
          ({ id, title }) =>
            '    - id: ' +
            id +
            '\n      title: ' +
            title +
            '\n      requestedProof: Demonstrate the behavior requested in the original issue.\n'
        )
        .join('')
    : ''
}
---

## Original request

Verify each greeting and retain both sides of the conversation.
`;
  await service.projectStores.createIssue({
    issueId: child.id,
    report,
    operationId: 'fixture-conversation-' + child.id,
    ...resolveIssueStorage(root),
  });
  await service.projectStores.refresh({ issueIds: [child.id] });
  const issue = flows.selected(child.id);
  const flow = flows.read(issue);
  const request = flow.blocks.find(({ kind }) => kind === 'request');
  request.data.fields = {
    ...request.data.fields,
    requestedProof: child.requestedProof ?? 'Verify the greetings and both saved transcripts.',
  };
  const work = flow.blocks.find(({ kind }) => kind === 'work');
  work.attempts = [
    {
      id: 'conversation-work',
      status: 'completed',
      result: { focusedTests: child.requirements.map(({ command }) => command), hostedProof: child.hostedProof },
    },
  ];
  if (workspace) flow.workspace = workspace;
  flow.destination = { branch: target, ...(batch && { pr: 1 }) };
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  const revision = git(workspace?.checkout ?? root, 'rev-parse', 'HEAD');
  const result = {
    pr: 1,
    revision,
    head: revision,
    deliveryReceipt,
    ...(batch && { batch: { issue: batch.issue, branch: batch.branch } }),
  };
  merge.attempts = [{ id: 'conversation-merge', status: 'completed', result }];
  await flows.store.save(flow, flow.revision);
}

function retainFixture(root, name, data) {
  const folder = join(root, '.issues', 'evidence');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  const contents = JSON.stringify(data);
  writeFileSync(path, contents);
  return { path, sha256: digest(contents) };
}

function conversationDelivery(root, candidate, revision, targetRevision, coverage) {
  const { commit: head, tree, verificationCommit = head } = candidate;
  const checks = [{ name: 'test', conclusion: 'SUCCESS', isRequired: true }];
  const batchDelivery = {
    pr: 200,
    revision,
    branch: target,
    target: targetRevision,
    tested: candidate,
    merge: { commit: revision, tree, parents: [targetRevision, head] },
  };
  const receipt = { candidate, checks, fullSuite: batchDelivery };
  if (coverage !== 'missing') {
    receipt.bossContributions = [conversationChild];
    const [{ command: focused }, { command: browser }] = conversationChild.requirements;
    receipt.bossChecks = [
      {
        candidate: { commit: verificationCommit, tree },
        command: focused,
        exit: 0,
        log: retainFixture(root, 'boss-command.log', 'Pass'),
      },
    ];
    const scenarios = [{ name: flowBrowserScenarioNames['--boss-conversation'], passed: true }];
    const replayHead = coverage === 'refreshed-replay' ? head : verificationCommit;
    receipt.browserReplays = [
      {
        candidate: { head: replayHead, tree },
        command: browser,
        exit: 0,
        scenarios,
        log: retainFixture(root, 'boss-browser.log', 'Pass'),
        results: retainFixture(root, 'boss-browser.json', {
          candidate: { revision: replayHead, tree, clean: true },
          command: browser,
          passed: true,
          results: scenarios,
        }),
      },
    ];
  }
  const deliveryReceipt = retainFixture(root, 'delivery-receipt.json', receipt);
  return { pr: batchDelivery.pr, revision, head, target: batchDelivery.target, checks, batchDelivery, deliveryReceipt };
}

async function bossCloseDialog(t, flows, id) {
  const context = await flows.reviewBossClosure(id);
  const dom = new JSDOM('<dialog><div id="panel"></div><button></button><div id="error"></div></dialog>', {
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const dialog = document.querySelector('dialog');
  dialog.showModal = () => {
    dialog.open = true;
  };
  dom.window.eval(readFileSync('scripts/factory-ui/issue-closure-ui.js', 'utf8'));
  const panel = document.querySelector('#panel');
  const error = document.querySelector('#error');
  const ui = dom.window.createIssueClosureDialog({ dialog, panel, error, approve: document.querySelector('button') });
  await ui.open(() => context);
  assert.equal(error.textContent, '');
  return { proof: context.groupProof, panel, ui, text: panel.textContent.replace(/\s+/g, ' ').trim() };
}

function assertConversationPreview({ proof, panel, text }, tree, coverage) {
  assert.equal(proof.kind, 'boss-batch');
  assert.equal(proof.children.length, 1);
  assert.equal(proof.children[0].id, conversationChild.id);
  const status = coverage === 'missing' ? 'unresolved' : 'satisfied';
  assert.deepEqual(
    proof.children[0].requirements.map((row) => row.status),
    [status, status]
  );
  assert.equal(panel.querySelector('#closure-boss-issues').textContent, 'Integrated issues');
  assert.ok(text.includes(conversationChild.title));
  assert.ok(text.includes(tree));
  assert.ok(text.includes('--boss-conversation'));
  if (coverage === 'missing') {
    assert.match(text, /Outstanding proof/i);
    assert.ok(panel.querySelector('#close-with-unresolved-proof'));
  } else {
    assert.match(text, /Satisfied/);
    assert.ok(proof.children[0].requirements.every(({ evidence }) => evidence.length));
    assert.equal(panel.querySelector('#close-with-unresolved-proof'), null);
  }
}

async function confirmOutstandingBossProof(t, flows, id, artifact, details) {
  const unconfirmed = await bossCloseDialog(t, flows, id);
  await assert.rejects(flows.closeWithReason(unconfirmed.ui.decision(), artifact), /explicitly confirm closing/);
  assert.equal(flows.selected(id).closed, false);
  const confirmed = await bossCloseDialog(t, flows, id);
  confirmed.panel.querySelector('#close-with-unresolved-proof').checked = true;
  const reason = confirmed.panel.querySelector('#reopen-reason');
  reason.value = '   ';
  await assert.rejects(flows.closeWithReason(confirmed.ui.decision(), artifact), /explain|enter a reason/i);
  assert.equal(flows.selected(id).closed, false);
  reason.value = details;
  await flows.closeWithReason(confirmed.ui.decision(), artifact);
}

async function verifyContributionLink(root, service, flows, batch, issueId) {
  const config = { provider: 'github', repository, target, remote: 'origin' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const boss = new BossDelivery(service.projectStores.coordination, repository, target);
  await boss.enable({ batching: true });
  await boss.update((record) => {
    record.batches = [batch];
  });
  const integrated = (await flows.view(issueId)).issue.bossBatch;
  assert.equal(integrated.status, 'Integrated');
  assert.equal(integrated.issue, batch.issue);
  assert.equal(integrated.issueReady, true);
  await boss.update(({ batches }) => {
    batches[0].delivery = { pr: 20, revision: 'previously-delivered-batch' };
  });
  const view = await flows.view(issueId);
  const delivered = view.issue.bossBatch;
  assert.deepEqual(delivered, { ...integrated, status: 'Delivered' });
  assert.equal(view.issues.find(({ id }) => id === issueId).status, 'resolved');
  return { issueId, batch: delivered.issue, states: [integrated.status, delivered.status] };
}

async function linksFromBoss(t, batches) {
  const dom = new JSDOM(readFileSync('scripts/factory-ui/flow.html', 'utf8'), {
    url: 'http://example.invalid/?projectTab=boss',
    runScripts: 'outside-only',
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  window.timeyView = { render() {}, read() {}, write() {} };
  window.eval(readFileSync('scripts/factory-ui/issue-chat-ui.js', 'utf8'));
  window.eval(readFileSync('scripts/factory-ui/boss-chat-ui.js', 'utf8'));
  const ready = Promise.withResolvers();
  window
    .createBossChatUI({
      async request(path) {
        if (path !== '/api/boss-chat') return { chats: [] };
        ready.resolve();
        return {
          status: 'sleeping',
          messages: [],
          targets: withBatchQueues(
            [{ repository, branch: target, active: [], queue: [], mergeOrder: [], batches }],
            []
          ),
        };
      },
    })
    .setVisible(true);
  await ready.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const error = window.document.querySelector('#boss-read-error');
  assert.ok(error.hidden, error.textContent);
  return [...window.document.querySelectorAll('#boss-batches a')].map((link) => link.getAttribute('href'));
}

async function waitForClosure(flows, id) {
  for (;;) {
    const task = flows.active.get(id)?.task ?? flows.closureTasks.get(id);
    if (!task) break;
    await task;
  }
  const issue = flows.selected(id);
  if (issue.closed && flows.read(issue).closing?.complete) return;
  assert.fail(
    'Batch closure did not complete: ' +
      JSON.stringify({
        autoplay: flows.autoplay.get(id),
        closing: flows.read(issue).closing,
        blocks: flows.read(issue).blocks.map(({ kind, attempts }) => [kind, attempts.at(-1)?.summary]),
      })
  );
}

test('preparing a deferred Boss contribution preserves its original delivery and gates dependents until it lands', async (t) => {
  const { root, service } = captureFixture(t);
  const issueId = conversationChild.id;
  const dependentId = '20261201-dependent';
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'branch', target, base);
  git(root, 'remote', 'add', 'origin', 'https://github.com/' + repository);
  const config = { provider: 'github', repository, target, remote: 'origin' };
  writeFileSync(join(root, '.issues/git-settings.json'), JSON.stringify(config));
  const checkout = join(root, '.issues', 'original');
  const branch = 'codex/original-contribution';
  git(root, 'worktree', 'add', '-b', branch, checkout, base);
  const head = addChange(checkout, 'original-contribution.txt');
  const workspace = { checkout, branch, base };
  const batch = generateBatch('original', { issueReady: true, included: {} });
  const deferralId = batch.issue + ':' + head;
  const reason = 'The combined suite passed only when the contribution was removed.';
  batch.deferrals = { [issueId]: { deferralId, reason, contribution: { pr: 1, head, revision: head } } };
  const flows = createIssueFlows(service, conversationBatchOptions({}, []));
  t.after(() => flows.close());
  const stores = await ensureProjectStores(service, { fresh: true });
  await writeConversationContribution(root, service, flows, { batch, workspace });
  await stores.createIssue({
    issueId: dependentId,
    report: `---\nid: ${dependentId}\ntitle: Dependent fixture\nstate: backlog\nrequest_type: feature\n---\n\n## Blocked by\n\n${issueId}\n`,
    operationId: 'fixture-batch-dependent',
    ...resolveIssueStorage(root),
  });
  await stores.refresh({ issueIds: [dependentId] });
  const boss = new BossDelivery(stores.coordination, repository, target);
  await boss.enable({ batching: true });
  await boss.update((record) => {
    record.batches = [batch];
  });
  const blocker = () => {
    const dependent = flows.selected(dependentId);
    return issueDependencyBlocker(flows, dependent, flows.read(dependent));
  };
  assert.match(await blocker(), /Blocked by Make Boss exchanges read like a conversation/);
  const before = await flows.view(issueId);
  assert.equal(before.issue.readOnly, true);
  assert.equal(before.issue.canReworkBossContribution, true);
  assert.equal(before.issue.readOnlyReason, reason);
  const prepare = (revision) => flows.action({ action: 'rework-boss-contribution', issueId, revision });
  const after = await prepare(before.flow.revision);
  assert.equal(after.issue.readOnly, false);
  assert.equal(after.issue.bossBatch.reason, reason);
  assert.equal(after.issue.canReworkBossContribution, false);
  assert.equal(after.flow.reopen.from, deferralId);
  assert.equal(after.flow.workspace, undefined);
  assert.deepEqual(after.flow.destination, { branch: target });
  assert.deepEqual(after.flow.pastDeliveries.at(-1).workspace, workspace);
  assert.equal(after.flow.pastDeliveries.at(-1).merged.pr, 1);
  assert.equal(after.flow.blocks.find(({ kind }) => kind === 'merge').attempts[0].result.head, head);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
  await assert.rejects(prepare(after.flow.revision), /no deferred Boss contribution to repair/);
  assert.match(await blocker(), /Blocked by Make Boss exchanges read like a conversation/);

  const next = generateBatch('replacement', { included: { [issueId]: { pr: 2, head, revision: head } } });
  const flow = flows.read(flows.selected(issueId));
  flow.blocks
    .find(({ kind }) => kind === 'merge')
    .attempts.push({
      id: 'replacement-merge',
      status: 'completed',
      reopenId: flow.reopen.id,
      result: { pr: 2, revision: head, head, batch: { issue: next.issue, branch: next.branch } },
    });
  await flows.store.save(flow, flow.revision);
  await boss.update((record) => {
    record.batches.push(next);
  });
  assert.match(await blocker(), /Blocked by Make Boss exchanges read like a conversation/);
  await boss.update((record) => {
    record.batches.at(-1).delivery = { pr: 3 };
  });
  assert.equal(await blocker(), null);
  t.diagnostic(
    JSON.stringify({
      retainedOriginal: before.flow.blocks.find(({ kind }) => kind === 'merge').attempts[0].result,
      deferralId,
      reason,
      replacement: next.issue,
    })
  );
});

function observePrivateFetches(world) {
  const branches = new Set();
  const execute = world.execute;
  world.execute = (input) => {
    const { args } = input;
    if (args[0] === 'fetch') {
      assert.ok(args.includes('--refmap='));
      assert.ok(args.includes('--no-write-fetch-head'));
      const match = args.at(-1).match(/^\+refs\/heads\/([^:]+):refs\/timey\/merge\//);
      assert.ok(match, args.at(-1));
      branches.add(match[1]);
    }
    return execute(input);
  };
  return branches;
}

function assertNoFetchRefs(root) {
  assert.equal(git(root, 'for-each-ref', 'refs/timey/merge', 'refs/remotes'), '');
}

for (const carryover of [false, true]) {
  test('missing Boss workspace restores a private ' + (carryover ? 'carryover' : 'batch') + ' tip', async (t) => {
    const { root } = await fixture(t);
    const batch = generateBatch('restored', { included: {} });
    if (carryover) batch.carriedFrom = { branch: 'boss/batch/earlier' };
    const remote = join(root, '.issues', 'source');
    git(root, 'clone', '--no-local', root, remote);
    git(remote, 'config', 'user.name', 'Source runner');
    git(remote, 'config', 'user.email', 'source@example.invalid');
    git(remote, 'switch', '-c', batch.carriedFrom?.branch ?? batch.branch);
    batch.tip = addChange(remote, 'integrated.txt');
    if (carryover) addChange(remote, 'after-seal.txt');
    const transport = join(root, '.issues', 'upload.sh');
    writeFileSync(transport, `exec git-upload-pack '${remote}'\n`);
    git(root, 'config', 'core.sshCommand', `sh '${transport}'`);
    git(root, 'config', 'ssh.variant', 'ssh');
    git(root, 'remote', 'set-url', 'origin', 'git@github.com:' + repository);
    const fetchHead = join(root, '.git', 'FETCH_HEAD');
    writeFileSync(fetchHead, 'previous fetch');
    assert.throws(() => git(root, 'cat-file', '-e', batch.tip));
    const { checkout } = await prepareBatchWorkspace({ root, guard() {} }, {}, { remote: 'origin', repository }, batch);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), batch.tip);
    assert.equal(readFileSync(fetchHead, 'utf8'), 'previous fetch');
    assertNoFetchRefs(root);
  });
}

async function waitingBatch(t) {
  const f = await fixture(t);
  const { root } = f;
  const base = git(root, 'rev-parse', 'HEAD');
  const batch = generateBatch('waiting', { base, included: {} });
  const checkout = join(root, '.issues', batch.issue);
  git(root, 'worktree', 'add', '-b', batch.branch, checkout, base);
  const remote = join(root, '.issues', 'other-runner');
  git(root, 'clone', '--no-local', '--branch', batch.branch, root, remote);
  git(remote, 'config', 'user.name', 'Second runner');
  git(remote, 'config', 'user.email', 'second@example.invalid');
  batch.tip = addChange(remote, 'late.txt');
  const advanced = addChange(remote, 'after-sealing.txt');
  batch.included.late = { pr: 1, head: batch.tip, revision: batch.tip };
  await f.boss.update((record) => {
    record.batches = [batch];
  });
  const world = repositoryWorld(root);
  world.refs.set(batch.branch, advanced);
  const execute = world.execute;
  world.execute = (input) => {
    const { cwd, args } = input;
    if (args[0] === 'fetch' && args.at(-1).startsWith('+refs/heads/' + batch.branch + ':'))
      return git(cwd, ...args.slice(0, -2), remote, args.at(-1));
    return execute(input);
  };
  observePrivateFetches(world);
  assert.throws(() => git(checkout, 'cat-file', '-e', batch.tip));
  return { f, world, batch, base, checkout };
}

test('resumed final Merge fetches a missing sealed contribution before isolating a failure', async (t) => {
  const { f, world, batch, base, checkout } = await waitingBatch(t);
  const branch = batchFinalBranch(batch.id);
  git(checkout, 'switch', '-c', branch);
  addChange(checkout, 'late.txt');
  git(checkout, 'commit', '--amend', '-m', 'Prepare isolated Boss batch ' + batch.id);
  const prepared = git(checkout, 'rev-parse', 'HEAD');
  world.refs.set(branch, prepared);
  await assert.rejects(
    runMerge(f, world, { issue: batch.issue, checkout, base: prepared, branch }, 'resume', [], {
      batch,
      verifySuite: disposableSuite(() => true),
      repair: () => ({}),
    }),
    /could not be isolated/
  );
  assertNoFetchRefs(f.root);
  assert.equal(git(checkout, 'cat-file', '-t', batch.tip), 'commit');
  assert.equal(world.refs.get(target), base);
});

test('final Merge fetches a sealed contribution that landed while the batch checkout waited', async (t) => {
  const { f, world, batch, base, checkout } = await waitingBatch(t);
  const { root } = f;
  const { result } = await runMerge(
    f,
    world,
    { issue: batch.issue, checkout, base, branch: batch.branch },
    'waiting',
    [],
    { batch }
  );
  assertNoFetchRefs(root);
  assert.equal(git(root, 'diff', '--name-only', base, result.revision), 'late.txt');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), base);
});

test('Boss projects the exact edited membership while preserving the original Git contributions', async (t) => {
  const f = await fixture(t);
  const { root } = f;
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', '-c', 'boss/batch/local');
  const removed = addChange(root, 'removed.txt');
  const retained = addChange(root, 'retained.txt');
  git(root, 'switch', '-c', 'boss/batch/original', base);
  const imported = addChange(root, 'imported.txt');
  const batch = generateBatch('local', {
    tip: retained,
    sealedAt: undefined,
    membershipEdited: true,
    included: {
      retained: { pr: 2, head: retained, revision: retained },
      imported: {
        pr: 3,
        head: imported,
        revision: imported,
        importedFrom: 'boss/batch/original',
        importedIssue: 'origin',
      },
    },
  });
  const { head, conflict } = projectBatchHead(root, batch, base);

  assert.equal(conflict, undefined);
  assert.deepEqual(git(root, 'diff', '--name-only', base, head).split('\n'), ['imported.txt', 'retained.txt']);
  assert.equal(git(root, 'show', removed + ':removed.txt'), 'removed.txt');
  assert.equal(git(root, 'rev-parse', 'boss/batch/local'), retained);
  assert.equal(git(root, 'rev-parse', 'boss/batch/original'), imported);
  const world = repositoryWorld(root);
  world.refs.set(batch.branch, retained);
  world.refs.set('boss/batch/original', imported);
  const fetched = observePrivateFetches(world);
  await f.boss.update((record) => {
    record.batches = [batch];
  });
  const checkout = join(root, '.issues', batch.issue);
  git(root, 'worktree', 'add', checkout, batch.branch);
  const result = await runMerge(
    f,
    world,
    { issue: batch.issue, checkout, base, branch: batch.branch },
    'deliver-edits',
    [],
    { batch }
  );
  assert.ok(fetched.has('boss/batch/original'));
  assertNoFetchRefs(root);
  assert.equal(git(root, 'diff', '--name-only', base, result.result.revision), 'imported.txt\nretained.txt');
  const flow = {
    target: { branch: target },
    blocks: [],
    merged: { pr: 1, revision: imported, batch: { issue: 'origin' } },
  };
  const moved = await f.boss.contribution('imported');
  assert.equal(moved.issue, batch.issue);
  assert.equal(moved.sourceIssue, 'origin');
  assert.equal(mergedIssueState(flow, { ...moved, status: 'Integrated' }).batchDeliveryPending, true);
  assert.equal(mergedIssueState(flow, moved).batchDeliveryPending, false);
  assert.equal(resolvedDelivery(flow, moved).revision, result.result.revision);
});

for (const stage of ['suite', 'compatibility']) {
  for (const cause of ['setup', 'unknown']) {
    test('Boss preserves membership during intermittent ' + stage + ' ' + cause, async (t) => {
      const f = await fixture(t);
      const world = repositoryWorld(f.root);
      const runs = [];
      const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['a', 'b', 'c'], runs);
      const initial = world.refs.get(target);
      const observed = [];
      const suite = disposableSuite(() => observed.length !== 3, cause);
      function verify(candidate) {
        if (candidate.commands) return [];
        const {
          head,
          tree,
          workspace: { base },
        } = candidate;
        observed.push({ head, tree, base });
        try {
          return suite(candidate);
        } catch (error) {
          error.message =
            cause === 'setup'
              ? "could not create a temporary worktree for base ref '" + base + "'"
              : 'Intermittent runner exit';
          if (cause === 'setup') error.verificationFailure.worktreeSetupError = error.message;
          throw error;
        }
      }
      const outcome = await runMerge(f, world, finalPR, 'intermittent-' + stage + '-' + cause, runs, {
        batch,
        prerequisites: { b: ['a'] },
        repair: () => ({}),
        verifySuite: stage === 'suite' ? verify : undefined,
        verifyCompatibility(head, workspace) {
          if (stage === 'compatibility')
            return verify({
              head,
              workspace,
              tree: git(workspace.checkout, 'rev-parse', 'HEAD^{tree}'),
              folder: join(f.root, '.issues', 'compat-' + observed.length),
            });
        },
      }).catch((error) => error);
      const stored = await (await f.reopen()).batch(batch.issue);
      t.diagnostic(
        JSON.stringify({
          observed,
          before: batch.included,
          after: stored.included,
          initial,
          target: world.refs.get(target),
          message: outcome.message,
        })
      );
      assert.deepEqual(stored.included, batch.included);
      assert.equal(stored.deferrals, undefined);
      assert.equal(stored.rebuilds, undefined);
      assert.ok(observed.length);
      assert.equal(new Set(observed.map(({ head }) => head)).size, 1);
      if (outcome instanceof Error) assert.equal(world.refs.get(target), initial);
      for (const id of ['a', 'b', 'c']) assert.ok(existsSync(join(finalPR.checkout, id + '.txt')));
    });
  }
}

for (const [phase, interruptAt] of [
  ['baseline', 2],
  ['trial', 3],
  ['post-trial', 5],
  ['recheck', 8],
]) {
  test('Boss preserves membership on isolation interruption during ' + phase, async (t) => {
    const f = await fixture(t);
    const world = repositoryWorld(f.root);
    const runs = [];
    const { batch, finalPR } = await integrateRecoveryBatch(f, world, ['fault', 'dependent', 'healthy'], runs);
    const controller = new AbortController();
    let checks = 0;
    const initial = world.refs.get(target);
    const failure = disposableSuite((checkout) => existsSync(join(checkout, 'fault.txt')));
    const options = { batch, prerequisites: { dependent: ['fault'] }, repair: () => ({}), verifySuite: failure };
    await assert.rejects(
      runMerge(f, world, finalPR, 'interrupt-' + phase, runs, {
        ...options,
        signal: controller.signal,
        verifySuite(candidate) {
          if (!candidate.commands && ++checks === interruptAt) controller.abort();
          return failure(candidate);
        },
      })
    );
    assert.equal(checks, interruptAt);
    const restarted = { ...f, boss: await f.reopen() };
    const stored = await restarted.boss.batch(batch.issue);
    assert.deepEqual(stored.included, batch.included);
    assert.equal(stored.rebuilds, undefined);
    assert.equal(world.refs.get(target), initial);
    const result = await runMerge(restarted, world, finalPR, 'resume-' + phase, runs, options);
    const delivered = await restarted.boss.batch(batch.issue);
    assert.equal(delivered.rebuilds.length, 1);
    assert.deepEqual(Object.keys(delivered.included), ['healthy']);
    assert.equal(result.result.revision, world.refs.get(target));
  });
}
export function registerBossBatchChecks(part, offset = 0, stride = 1) {
  const casesByPart = {
    delivery: cases.slice(0, deliveryCases),
    recovery: cases.slice(deliveryCases),
  };
  const selected = part ? casesByPart[part] : cases;
  for (let i = offset; i < selected.length; i += stride) nodeTest(...selected[i]);
}

if (import.meta.main) registerBossBatchChecks();
