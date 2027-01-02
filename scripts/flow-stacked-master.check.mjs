import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test as nodeTest } from 'node:test';
import { BossDelivery } from './factory-ui/boss-delivery.mjs';
import { flowPullRequestNumber, latestCurrentAttempt } from './factory-ui/flow-block-data.mjs';
import { flowPRLink } from './factory-ui/flow-delivery.mjs';
import { fixtureFlowExecutor } from './project-flow-fixture.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { groupProofRows } from './factory-ui/flow-group-proof.mjs';
import { issueContribution } from './factory-ui/flow-issue-contribution.mjs';
import { reportedLiveProofRequirements } from './factory-ui/flow-live-proof.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { digest, git } from './factory-ui/common.mjs';
import { gitFixture } from './git-fixture.mjs';
import { repairableBlocker } from './factory-ui/strategy-repair.mjs';

let proofFile = 'stacked-master-proof.json';
const cases = [];
const test = import.meta.main ? nodeTest : (...args) => cases.push(args);

export function registerStackedChecks(part) {
  proofFile = 'stacked-master-proof-' + part + '.json';
  // Spread the long delivery cases across workers. Later cases rotate evenly.
  const delivery = [0, 1, 2, 2, 1, 1, 2, 1, 0, 2, 1, 0, 2, 0, 1];
  for (const [index, args] of cases.entries()) {
    if ((delivery[index] ?? index % 3) === part) nodeTest(...args);
  }
}

const suiteSource = `
  import assert from 'node:assert/strict';
  import { existsSync } from 'node:fs';
  assert.ok(!existsSync('unrepairable'), 'A project-wide check failed');
  assert.ok(!existsSync('regression'), 'Regression assertion');
`;
const focusedSource = `
  import assert from 'node:assert/strict';
  import { existsSync } from 'node:fs';
  assert.ok(existsSync(process.argv[2]));
`;

function transport(t, fixture, events, beforeReady) {
  const { root, git: source } = fixture;
  const remote = gitFixture(t, 'stack-remote-');
  remote.git('config', 'core.bare', 'true');
  const repository = 'factory/fixture';
  const ssh = join(root, '.issues', 'ssh');
  writeFileSync(
    ssh,
    `#!/bin/sh\ncase "$*" in\n *git-receive-pack*) exec git-receive-pack "${remote.root}/.git";;\n *git-upload-pack*) exec git-upload-pack "${remote.root}/.git";;\nesac\nexit 1\n`,
    { mode: 0o700 }
  );
  source('config', 'core.sshCommand', ssh);
  source('remote', 'add', 'origin', 'git@github.com:' + repository + '.git');
  source('push', 'origin', 'HEAD:refs/heads/dev');
  const prs = [];
  const read = (ref) => remote.git('rev-parse', ref);
  const describe = (pr) => ({
    ...pr,
    base: { ref: pr.target, repo: { full_name: repository } },
    head: { ref: pr.branch, sha: read(pr.branch), repo: { full_name: repository } },
  });
  const provider = {
    config: { repository, target: 'dev' },
    credentials: {
      async session() {
        return { slug: 'factory' };
      },
    },
    async findIssueBranchPR(branch) {
      const found = prs.find((pr) => pr.branch === branch);
      return found ? describe(found) : null;
    },
    async inspect(number) {
      return describe(prs[number - 1]);
    },
    async gh(args) {
      if (args[1].includes('/branches?'))
        return remote.git('for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads');
      if (args[1] === 'graphql')
        return JSON.stringify({
          data: { repository: { pullRequest: { autoMergeRequest: null, mergeQueueEntry: null } } },
        });
      if (args[1].includes('/git/commits/')) {
        const sha = args[1].split('/').at(-1);
        const [tree, ...parents] = remote.git('show', '-s', '--format=%T %P', sha).split(' ');
        return JSON.stringify({ sha, tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) });
      }
      assert.fail('Unexpected GitHub request ' + args.join(' '));
    },
    async publish({ branch }, head, { title, draft = false }) {
      const refs = remote.git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
      const target = branch.startsWith('codex/stack-child-')
        ? refs.find((ref) => /^codex\/stack-[a-f0-9]{8}-/.test(ref))
        : 'dev';
      assert.ok(target);
      assert.equal(read(branch), head);
      const number = prs.length + 1;
      const pr = {
        number,
        title,
        target,
        branch,
        state: 'open',
        draft,
        html_url: 'https://example.invalid/pr/' + number,
        user: { login: 'factory[bot]' },
      };
      prs.push(pr);
      events.push({ event: 'publish', title, target, number, head });
      return describe(pr);
    },
    async ready(pr) {
      assert.equal(pr.target, 'dev', 'Child PRs should not enter final review.');
      await beforeReady?.(pr);
      return { head: pr.head.sha, target: read(pr.target), checks: [] };
    },
    async merge(number, head, { beforeMerge, requireFreshTarget }) {
      const pr = prs[number - 1];
      await beforeMerge();
      assert.equal(read(pr.branch), head);
      const base = read(pr.target);
      assert.equal(remote.git('merge-base', pr.target, head), base);
      const tree = read(head + '^{tree}');
      const revision = remote.git('commit-tree', tree, '-p', base, '-p', head, '-m', 'Merge PR #' + number);
      remote.git('update-ref', 'refs/heads/' + pr.target, revision, base);
      Object.assign(pr, { state: 'closed', merged_at: new Date().toISOString(), merge_commit_sha: revision });
      events.push({
        event: 'merge',
        title: pr.title,
        target: pr.target,
        number,
        base,
        head,
        revision,
        requireFreshTarget,
      });
      return { url: pr.html_url, revision };
    },
  };
  return { provider, prs, read };
}

function workExecutor(event, commands, work, events) {
  return async (ctx) => {
    const { issue, flow, onWorkspace } = ctx;
    const { checkout, base } = flow.workspace;
    await onWorkspace(flow.workspace);
    const name = ctx.attempt.sequentialChild?.title ?? issue.title;
    if (ctx.attempt.sequentialVerification) {
      assert.equal(ctx.attempt.sequentialVerification.length, 2);
      return { summary: 'Shared verification passed.' };
    }
    events.push({ event, name, base, repair: Boolean(ctx.details.stackedRepair) });
    if (ctx.details.stackedRepair && event === 'stack-repair') {
      const enclosingAttempt = ctx.attempt.id.replace(/-repair$/, '');
      assert.ok(!ctx.block.attempts.some(({ id }) => id === enclosingAttempt));
      return { status: 'blocked', summary: 'No repair found' };
    }
    const outcome = await work(name, checkout, ctx);
    if (outcome) return outcome;
    writeFileSync(join(checkout, name), name + '\n');
    git(checkout, 'add', '--', name);
    git(checkout, 'commit', '-qm', name);
    const head = git(checkout, 'rev-parse', 'HEAD');
    const tree = git(checkout, 'rev-parse', head + '^{tree}');
    return { workspace: flow.workspace, result: { base, head, tree, focusedTests: [commands(name)] } };
  };
}

async function project(
  t,
  { work = async () => {}, policy = 'automatic', suite = suiteSource, outage, beforeFocused, beforeReady, repair } = {}
) {
  const f = gitFixture(t, 'stack-project-');
  f.root = f.git('rev-parse', '--show-toplevel');
  mkdirSync(join(f.root, '.issues'));
  writeFileSync(join(f.root, '.gitignore'), '.issues/\n');
  mkdirSync(join(f.root, 'fixture'));
  writeFileSync(join(f.root, 'fixture', 'focus.mjs'), focusedSource);
  writeFileSync(join(f.root, 'fixture', 'suite.mjs'), suite);
  f.git('add', '.');
  f.git('commit', '-qm', 'base');
  f.git('branch', 'dev');
  const blocks = join(f.root, 'user/flow/overrides/blocks');
  mkdirSync(blocks, { recursive: true });
  writeFileSync(
    join(blocks, 'merge.md'),
    '# Merge workflow\n\n```json\n' +
      JSON.stringify({ policy, pollSeconds: 5, checkTimeoutSeconds: 900, repairAttempts: 3 }) +
      '\n```\n'
  );
  const events = [];
  const remote = transport(t, f, events, beforeReady);
  writeFileSync(
    join(f.root, '.issues', 'git-settings.json'),
    JSON.stringify({
      provider: 'github',
      remote: 'origin',
      target: 'dev',
      repository: remote.provider.config.repository,
    })
  );
  const service = {
    root: f.root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
    guard() {},
  };
  function reportSuite({ head, base, status }, checkout, log) {
    const path = log + '.json';
    const check = { name: 'fixture', passed: status === 'passed', command: ['node', 'fixture/suite.mjs'], log };
    writeFileSync(
      path,
      JSON.stringify({
        revision: head,
        snapshot_tree: git(checkout, 'rev-parse', 'HEAD^{tree}'),
        base,
        checks: [check],
      })
    );
    return [{ key: 'report', path }];
  }
  const verifyStack = async (ctx, { checkout, base, branch }, folder, run, commands) => {
    const log = join(folder, 'command.log');
    mkdirSync(folder, { recursive: true });
    const head = git(checkout, 'rev-parse', 'HEAD');
    const kind = commands ? 'focused' : 'suite';
    const event = { event: kind, head, base, commands };
    if (ctx.block.kind === 'merge') event.remoteHead = remote.read(branch);
    events.push(event);
    if (commands) await beforeFocused?.();
    try {
      if (outage?.(kind, commands)) {
        const message = `could not create a temporary worktree for base ref '${base}'`;
        writeFileSync(log, message);
        throw Object.assign(Error(message), { verificationFailure: { worktreeSetupError: message } });
      }
      for (const [command, ...args] of commands ?? [['node', 'fixture/suite.mjs']])
        await run({ command, args, cwd: checkout, log, onProgress() {}, signal: ctx.signal });
      event.status = 'passed';
      if (!commands && ctx.block.kind === 'work') return reportSuite(event, checkout, log);
    } catch (error) {
      event.status = 'failed';
      event.diagnostic = error.commandOutput;
      if (!commands && !error.verificationFailure) {
        error.evidence = reportSuite(event, checkout, log);
        error.verificationFailure = { summaries: [error.evidence[0].path] };
      }
      throw Object.assign(error, { verificationFailure: error.verificationFailure ?? {} });
    }
  };
  const options = {
    provider: remote.provider,
    verifyStack,
    verifyWork: async () => ({ evidence: [] }),
    mergeDelay: async () => {},
    repair,
  };
  const commands = (name) => ['node', 'fixture/focus.mjs', name];
  const executor = fixtureFlowExecutor(service, options);
  const childWork = workExecutor('work', commands, work, events);
  const stackRepair = workExecutor('stack-repair', commands, work, events);
  await ensureProjectStores(service, { fresh: true });
  t.after(() => closeProjectStores(service));
  const { repository, target } = remote.provider.config;
  await new BossDelivery(service.projectStores.coordination, repository, target).setMaxIssuesPerPr(1);
  const flows = createIssueFlows(service, {
    deliveryOptions: options,
    observer: {
      async observe(flow) {
        const number = flowPullRequestNumber(flow, flow.workspace);
        if (!number) return {};
        const pr = await remote.provider.inspect(number);
        return { pr: { ...flowPRLink(pr), head: pr.head.sha, revision: pr.merge_commit_sha } };
      },
    },
    clarify: async (_root, _def, attempt, _signal, _options, _tools) => ({
      artifacts: {
        files: {},
        values: {
          type: attempt.details.find(({ key }) => key === 'type')?.value || 'feature',
          goal: 'Fixture',
          requestedProof: 'Run the fixture check.',
        },
      },
    }),
    executor: {
      close: () => executor.close(),
      async run(ctx) {
        if (ctx.block.kind === 'work') {
          if (ctx.details.stackedRepair && ctx.issue.issue_group?.stacked) return stackRepair(ctx);
          if (!ctx.flow.workspace) {
            const branch = 'codex/fixture-' + ctx.issue.id;
            const checkout = join(f.root, '.issues', ctx.issue.id);
            const base = remote.read('dev');
            f.git('fetch', 'origin', 'dev');
            f.git('worktree', 'add', '-b', branch, checkout, base);
            ctx = { ...ctx, flow: { ...ctx.flow, workspace: { branch, checkout, base } } };
          }
          return childWork(ctx);
        }
        return executor.run(ctx);
      },
    },
  });
  t.after(() => flows.close());
  const folder = 'Overnight fixture';
  await flows.action({ action: 'create-folder', name: folder });
  const action = (name, payload) => flows.action({ action: name, ...payload });
  const capture = async (name, content = '', type = 'feature') => {
    const view = await action('capture', {
      requestId: randomUUID(),
      folder,
      type,
      description: `# ${name}\n\nDo ${name}.\n\n${content}`,
      storageProfile: 'files',
    });
    return view.issue.id;
  };
  const group = async (issueIds, mode, strategy) => {
    const preview = await action('folder-group-preview', { folder, issueIds, strategy });
    const { issue, grouping } = await action('folder-group-create', {
      previewId: preview.id,
      requestId: randomUUID(),
      wording: preview.wording,
      mode,
    });
    return { id: issue.id, grouping };
  };
  const nightRun = t.mock.method(flows.overnight, 'run');
  const runNight = async (id, executionSkillId) => {
    const draft = await action('project-night-save', {
      issueIds: Array.isArray(id) ? id : [id],
      strategy: 'different-blast-radii',
      executionSkillId,
    });
    const run = await action('project-night-start', { runId: draft.id, revision: draft.revision });
    const watchdog = new AbortController();
    try {
      await Promise.race([nightRun.mock.calls.at(-1).result, delay(240_000, undefined, { signal: watchdog.signal })]);
    } finally {
      watchdog.abort();
    }
    assert.ok(!flows.overnight.running.has(run.id), 'The overnight run did not finish.');
    return flows.overnight.projectRun(run.id);
  };
  const readWork = (id) => {
    const issue = flows.selected(id);
    const flow = flows.read(issue);
    const attempt = latestCurrentAttempt(flow.blocks.find(({ kind }) => kind === 'work'));
    const result = attempt.evidence.find(({ key }) => key === 'stackedRun');
    assert.ok(result, attempt.summary);
    return { issue, flow, attempt, report: JSON.parse(readFileSync(result.path, 'utf8')) };
  };
  const dependsOn = async (issueId, targetIssueId) =>
    issueAnnotations(service).mutate(
      { action: 'add', type: 'dependency', annotationId: randomUUID(), issueId, targetIssueId },
      { kind: 'user', id: 'fixture' }
    );
  return { action, capture, dependsOn, events, flows, group, remote, runNight, readWork };
}

const dependency = (id) => '## Blocked by\n\n' + id + '\n';
const proof = [];
const checked = (fixture, run, report) => proof.push({ status: run.issues[0].status, events: fixture.events, report });

test('Night Run measures standalone and master delivery, worker overlap, and retry costs', async (t) => {
  const parallel = new Set();
  const siblings = Promise.withResolvers();
  let retry = false;
  const f = await project(t, {
    async work(name, checkout, ctx) {
      if (name === 'retry') {
        const marker = join(checkout, 'failed.txt');
        if (!retry) {
          retry = true;
          writeFileSync(marker, 'Saved failing work.\n');
          return { status: 'failed', summary: 'Fixture failed before committing.', workspace: ctx.flow.workspace };
        }
        assert.equal(ctx.attempt.nightRetry, true);
        assert.equal(readFileSync(marker, 'utf8'), 'Saved failing work.\n');
        rmSync(marker);
      }
      if (['parallel-left', 'parallel-right'].includes(name)) {
        parallel.add(name);
        if (parallel.size === 2) siblings.resolve();
        await siblings.promise;
        await delay(40);
      }
    },
  });
  const standalone = await f.runNight(await f.capture('standalone'));
  const sequential = await f.group([await f.capture('first'), await f.capture('second')], 'master', 'sequential');
  const sequenced = await f.runNight(sequential.id);
  const left = await f.capture('parallel-left', '', 'bug');
  const right = await f.capture('parallel-right');
  const dependent = await f.capture('dependent', dependency(left));
  const master = await f.group([left, right, dependent], 'stacked');
  const stacked = await f.runNight(master.id);
  const retryId = await f.capture('retry');
  const retried = await f.runNight(retryId);
  const { projectNightRuns, nightTiming } = f.flows.overnight.workspaceView(false);
  const rows = [standalone, sequenced, stacked, retried].map(({ id }) => {
    const run = projectNightRuns.find((entry) => entry.id === id);
    const [row] = run.issues;
    return { runId: id, runStartedAt: run.startedAt, ...row };
  });
  const [single, sequentialRow, stack, recovered] = rows;
  for (const row of [single, sequentialRow, stack, recovered]) {
    assert.equal(row.status, 'merged', row.summary);
    assert.equal(row.timing.finishCondition, 'merged');
    assert.equal(row.timing.runElapsedMs, Date.parse(row.timing.finishedAt) - Date.parse(row.runStartedAt));
    assert.ok(row.timing.elapsedMs >= 0);
    assert.ok(row.timing.workerMs >= 0 && row.timing.workerMs !== null);
  }
  assert.equal(single.timing.mode, 'standalone');
  assert.equal(sequentialRow.timing.mode, 'sequential');
  assert.equal(sequentialRow.timing.originalChildCount, 2);
  assert.ok(sequentialRow.timing.phases.some(({ phase }) => phase === 'shared-verification'));
  assert.deepEqual(sequentialRow.timing.baseline, {
    samples: 1,
    elapsedSavingsMs: single.timing.elapsedMs * 2 - sequentialRow.timing.elapsedMs,
    workerSavingsMs: single.timing.workerMs * 2 - sequentialRow.timing.workerMs,
  });
  assert.equal(stack.timing.mode, 'stacked');
  assert.equal(stack.timing.originalChildCount, 3);
  assert.equal(stack.timing.dependencyDepth, 1);
  assert.equal(stack.timing.baseline, null, 'No comparable standalone bug run was observed');
  const parallelWork = stack.timing.phases.filter(
    ({ phase, issueId }) => phase === 'work' && [left, right].includes(issueId)
  );
  assert.equal(parallelWork.length, 2);
  const intersection =
    Math.min(...parallelWork.map((phase) => Date.parse(phase.finishedAt))) -
    Math.max(...parallelWork.map((phase) => Date.parse(phase.startedAt)));
  assert.ok(intersection > 0);
  assert.equal(
    stack.timing.workerMs,
    stack.timing.phases.reduce((sum, phase) => (phase.worker ? sum + phase.elapsedMs : sum), 0)
  );
  assert.equal(retried.executionSkill.id, 'delivery');
  assert.ok(recovered.timing.phases.some(({ phase, status }) => phase === 'work' && status === 'failed'));
  assert.ok(recovered.timing.phases.some(({ phase, status }) => phase === 'work-retry' && status === 'completed'));
  assert.equal(recovered.timing.resumed, true);
  const attemptIds = recovered.timing.phases.filter(({ worker }) => worker).map(({ id }) => id);
  assert.equal(new Set(attemptIds).size, attemptIds.length);
  assert.deepEqual(f.flows.overnight.workspaceView(false).nightTiming, nightTiming);
  proof.push({
    fixture: 'Night Run grouping timing',
    overlappingWorkerMs: intersection,
    rows,
    groups: nightTiming.groups,
  });
});

test('Night Run executes the chosen skill and retains its exact Markdown after edits', async (t) => {
  const seen = [];
  const f = await project(t, {
    async work(name, _checkout, ctx) {
      seen.push({ name, skill: ctx.nightExecutionSkill });
    },
  });
  const markdown = '# Project delivery\n\nVerify the selected workflow.\n';
  const skill = await f.action('project-night-create-skill', { name: 'project-delivery', markdown });
  await f.action('project-night-default-skill', { skill: skill.id });
  const { issue: awaiting } = await f.action('capture', {
    requestId: randomUUID(),
    description: 'Wait for explicit approval.',
    storageProfile: 'files',
    needsApproval: true,
  });
  const inherited = await f.runNight([awaiting.id, await f.capture('inherit-skill')]);
  const overridden = await f.runNight(await f.capture('override-skill'), 'poteto-mode');
  assert.deepEqual(
    seen.map(({ skill }) => skill.id),
    ['project:project-delivery', 'poteto-mode']
  );
  assert.equal(inherited.issues[0].status, 'paused');
  assert.match(inherited.issues[0].summary, /Approve this issue/);
  assert.equal(inherited.issues[1].status, 'merged');
  assert.equal(overridden.issues[0].status, 'merged');
  writeFileSync(join(f.flows.service.root, skill.sourcePath), '# Changed\n');
  const stored = f.flows.overnight.projectRun(inherited.id).executionSkill;
  assert.equal(stored.markdown, markdown);
  assert.equal(stored.sha256, skill.sha256);
  assert.notEqual(f.flows.overnight.skills.read(skill.id).sha256, skill.sha256);
});

test('Work All Night integrates parallel child Work serially before the protected target merge', async (t) => {
  const liveCheck = 'Dictate using the live microphone.';
  let release;
  const parallel = new Set();
  const siblingsStarted = new Promise((resolve) => {
    release = resolve;
  });
  const f = await project(t, {
    async work(name, checkout, ctx) {
      if (name === 'source' || name === 'sibling') {
        parallel.add(name);
        if (parallel.size === 2) release();
        await siblingsStarted;
      }
      if (name === 'dependent') assert.ok(existsSync(join(checkout, 'source')));
      if (name === 'source') {
        const { proofChild } = ctx.input.stacked;
        assert.equal(proofChild.id, ctx.issue.id);
        const liveProofRequirements = reportedLiveProofRequirements(
          { ...ctx, proofChildren: [proofChild] },
          { liveProofRequirements: [{ id: proofChild.id, check: liveCheck, source: 'live-observation' }] }
        );
        writeFileSync(join(checkout, name), name + '\n');
        git(checkout, 'add', '--', name);
        git(checkout, 'commit', '-qm', name);
        return {
          workspace: ctx.flow.workspace,
          result: {
            head: git(checkout, 'rev-parse', 'HEAD'),
            focusedTests: [['node', 'fixture/focus.mjs', name]],
            liveProofRequirements,
          },
        };
      }
    },
  });
  const source = await f.capture('source', '', 'bug');
  const sibling = await f.capture('sibling');
  const dependent = await f.capture('dependent', dependency(source));
  const master = await f.group([source, sibling, dependent], 'stacked');
  assert.equal(master.grouping.stacked, true);
  const run = await f.runNight(master.id);
  const { attempt, report } = f.readWork(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  assert.equal(attempt.status, 'completed');
  assert.equal(report.suites.length, 1);
  assert.equal(report.suites[0].status, 'passed');
  assert.deepEqual(
    report.liveProof.map(({ id, check, status }) => ({ id, check, status })),
    [{ id: source, check: liveCheck, status: 'unresolved' }]
  );
  assert.deepEqual(attempt.result.liveProofRequirements, report.liveProofRequirements);
  const names = f.events.filter(({ event }) => event === 'work').map(({ name }) => name);
  assert.deepEqual(names.slice(0, 2).sort(), ['sibling', 'source']);
  assert.equal(names.at(-1), 'dependent');
  const sourceLanded = f.events.findIndex(({ event, title }) => event === 'merge' && title === 'source');
  const dependentStarted = f.events.findIndex(({ event, name }) => event === 'work' && name === 'dependent');
  assert.ok(sourceLanded < dependentStarted);
  const [first, second, third, final] = f.events.filter(({ event }) => event === 'merge');
  assert.equal(second.base, first.revision);
  assert.equal(third.base, second.revision);
  assert.equal(report.children.find(({ id }) => id === dependent).base, report.children[0].integration.revision);
  assert.equal(final.target, 'dev');
  assert.equal(final.requireFreshTarget, true);
  assert.ok(report.children.every(({ pr, focused, integration }) => pr.url && focused.base === integration.base));
  const suite = f.events.findIndex(({ event }) => event === 'suite');
  assert.ok(f.events.indexOf(third) < suite && suite < f.events.indexOf(final));
  checked(f, run, report);
});

test('Night Run repairs a stacked CI failure and verifies the repaired commit before pushing it', async (t) => {
  let failedHead;
  let repairedHead;
  const f = await project(t, {
    beforeReady(pr) {
      if (pr.head.sha === repairedHead) return;
      failedHead = pr.head.sha;
      throw repairableBlocker('ci-failure', 'The required browser check failed.');
    },
    repair(error) {
      assert.equal(error.code, 'ci-failure');
      const { checkout } = f.flows.read(f.flows.selected(master.id)).workspace;
      assert.equal(git(checkout, 'rev-parse', 'HEAD'), failedHead);
      writeFileSync(join(checkout, 'fix'), 'Repair the browser failure\n');
      git(checkout, 'add', 'fix');
      git(checkout, 'commit', '-qm', 'Repair the browser failure');
      repairedHead = git(checkout, 'rev-parse', 'HEAD');
      return { status: 'completed' };
    },
  });
  const children = [await f.capture('first'), await f.capture('second')];
  const master = await f.group(children, 'stacked');
  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const { flow, attempt, report } = f.readWork(master.id);
  assert.equal(attempt.result.head, failedHead);
  const merge = latestCurrentAttempt(flow.blocks.find(({ kind }) => kind === 'merge'));
  assert.deepEqual(merge.result.stackedVerification, {
    head: repairedHead,
    target: attempt.result.base,
    children,
    sourceHead: failedHead,
  });
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
  assert.deepEqual(
    f.events.filter(({ event, status }) => event === 'suite' && status === 'passed').map(({ head }) => head),
    [failedHead, repairedHead]
  );
  assert.equal(f.events.filter(({ event }) => event === 'merge').at(-1).head, repairedHead);
  assert.equal(f.events.findLast(({ event }) => event === 'suite').remoteHead, failedHead);
  const proof = groupProofRows(flow, merge.result.tree, {}, f.flows.service.root);
  for (const id of children) {
    assert.equal(proof.get(id)?.status, 'passed');
    const { base, revision } = report.children.find((child) => child.id === id).integration;
    assert.deepEqual(await issueContribution(f.flows, f.flows.selected(id)), {
      base,
      revision,
      deliveryRevision: merge.result.revision,
    });
  }
});

test('Night Run repairs a target conflict and verifies the stack on the new target', async (t) => {
  let target;
  const f = await project(t, {
    beforeReady() {
      if (target) return;
      const root = f.flows.service.root;
      writeFileSync(join(root, 'first'), 'An independent destination change\n');
      git(root, 'add', 'first');
      git(root, 'commit', '-qm', 'Advance target with a conflict');
      target = git(root, 'rev-parse', 'HEAD');
      git(root, 'push', 'origin', 'HEAD:refs/heads/dev');
    },
    repair(error) {
      assert.equal(error.code, 'target-conflict');
      const { checkout } = f.flows.read(f.flows.selected(master.id)).workspace;
      assert.equal(git(checkout, 'rev-parse', 'MERGE_HEAD'), target);
      writeFileSync(join(checkout, 'first'), 'first\nAn independent destination change\n');
      git(checkout, 'add', 'first');
      git(checkout, 'commit', '-q', '--no-edit');
      return { status: 'completed' };
    },
  });
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const suite = f.events.findLast(({ event }) => event === 'suite');
  const merged = f.events.findLast(({ event }) => event === 'merge');
  assert.equal(suite.base, target);
  assert.equal(suite.head, merged.head);
  assert.notEqual(suite.remoteHead, merged.head);
  assert.equal(merged.base, target);
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
});

test('Work All Night detaches both failed and runtime-incompatible prerequisite chains and holds final review only', async (t) => {
  const f = await project(t, {
    policy: 'human-first',
    async work(name) {
      if (name === 'failure') return { status: 'blocked', summary: 'Fixture repair still fails.' };
    },
  });
  const failure = await f.capture('failure');
  const fromFailure = await f.capture('from-failure', dependency(failure));
  const indirectlyFailed = await f.capture('indirect', dependency(fromFailure));
  const newer = await f.capture('newer', '## Requires Factory protocol\n\n2\n');
  const fromNewer = await f.capture('from-newer', dependency(newer));
  const indirectlyNewer = await f.capture('indirect-newer', dependency(fromNewer));
  const sibling = await f.capture('sibling');
  const master = await f.group(
    [failure, fromFailure, indirectlyFailed, newer, fromNewer, indirectlyNewer, sibling],
    'stacked'
  );
  const run = await f.runNight(master.id);
  const { issue, flow, report } = f.readWork(master.id);
  assert.equal(run.issues[0].status, 'ready', run.issues[0].summary);
  assert.deepEqual(
    f.events
      .filter(({ event }) => event === 'work')
      .map(({ name }) => name)
      .toSorted(),
    ['failure', 'failure', 'failure', 'sibling']
  );
  for (const child of issue.issue_group.children.slice(0, -1)) {
    assert.ok(child.detachedAt && child.detach.reason);
    assert.equal(f.flows.selected(child.id).closed, false);
  }
  assert.match(f.flows.selected(indirectlyFailed).content, new RegExp(fromFailure));
  const protocol = report.children.find(({ id }) => id === newer);
  assert.equal(protocol.factoryRequirement, '2');
  assert.match(protocol.reason, /Work requires Factory protocol 2. This run uses protocol 1./);
  assert.match(f.flows.selected(fromNewer).content, new RegExp(newer));
  assert.match(f.flows.selected(indirectlyNewer).content, new RegExp(fromNewer));
  assert.equal(report.children.at(-1).status, 'integrated');
  assert.equal(f.remote.prs.length, 2);
  assert.equal(f.remote.prs[0].state, 'closed');
  assert.equal(f.remote.prs[1].state, 'open');
  const merge = flow.blocks.find(({ kind }) => kind === 'merge');
  const approvalAttempt = latestCurrentAttempt(merge);
  const { mergeConfirmation } = approvalAttempt.result;
  const { timing } = run.issues[0];
  assert.equal(timing.finishCondition, 'merge-ready');
  assert.equal(timing.finishedAt, approvalAttempt.endedAt);
  assert.equal(timing.runElapsedMs, Date.parse(approvalAttempt.endedAt) - Date.parse(run.startedAt));
  assert.equal(timing.originalChildCount, 7);
  assert.equal(timing.phases.filter(({ phase }) => phase === 'detachment').length, 6);
  await f.action('continue', {
    issueId: master.id,
    blockId: merge.id,
    revision: flow.revision,
    confirmed: true,
    mergeToken: mergeConfirmation.token,
  });
  await f.flows.active.get(master.id)?.task;
  assert.equal(f.remote.prs[1].state, 'closed');
  assert.deepEqual(f.flows.overnight.projectRun(run.id).issues[0].timing, timing);
  proof.push({ fixture: 'Human-first delivery finish', timing });
  checked(f, run, report);
});

test('Work All Night verifies an attributable reversion and withholds a stack that cannot pass', async (t) => {
  const recovered = await project(t);
  const sibling = await recovered.capture('sibling');
  const regression = await recovered.capture('regression');
  const dependent = await recovered.capture('dependent', dependency(regression));
  const group = await recovered.group([regression, dependent, sibling], 'stacked');
  const run = await recovered.runNight(group.id);
  const { issue, report } = recovered.readWork(group.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  assert.equal(report.repair.status, 'blocked');
  assert.deepEqual(report.decision.removed, [regression, dependent]);
  assert.deepEqual(
    report.decision.probes.map(({ status }) => status),
    ['failed', 'passed', 'failed', 'failed', 'failed', 'passed']
  );
  assert.equal(report.decision.probes.at(-1).tree, report.decision.probes[1].tree);
  const { timing } = run.issues[0];
  assert.ok(timing.phases.some(({ phase, status }) => phase === 'stack-repair' && status === 'blocked'));
  assert.ok(timing.phases.some(({ phase, status }) => phase === 'detachment-recheck' && status === 'passed'));
  proof.push({ fixture: 'Repair and detachment recheck', timing });
  assert.equal(report.suites[0].status, 'failed');
  assert.equal(report.suites.at(-1).status, 'passed');
  assert.notEqual(report.suites[0].head, report.suites.at(-1).head);
  assert.ok(issue.issue_group.children[0].detachedAt && issue.issue_group.children[1].detachedAt);
  assert.equal(issue.issue_group.children[2].detachedAt, undefined);
  const flow = recovered.flows.read(recovered.flows.selected(group.id));
  const masterHead = latestCurrentAttempt(flow.blocks.find(({ kind }) => kind === 'merge')).result.revision;
  assert.equal(
    recovered.remote.read(masterHead + '^{tree}'),
    git(recovered.flows.service.root, 'rev-parse', report.suites.at(-1).head + '^{tree}')
  );
  assert.equal(run.issues.find(({ id }) => id === regression).status, 'merged');
  checked(recovered, run, report);

  const stalled = await project(t, { suite: "throw Error('A failure unrelated to any individual contribution');" });
  const publish = stalled.remote.provider.publish;
  let draftWrites = 0;
  stalled.remote.provider.publish = async (workspace, head, publication) => {
    const result = await publish(workspace, head, publication);
    if (publication.draft && ++draftWrites === 1)
      throw Object.assign(Error('GitHub connection closed after creating the draft'), { transient: true });
    return result;
  };
  const children = [await stalled.capture('one'), await stalled.capture('two')];
  const stopped = await stalled.group(children, 'stacked');
  const failed = await stalled.runNight(stopped.id);
  const saved = stalled.readWork(stopped.id);
  assert.equal(failed.issues[0].status, 'paused');
  assert.match(saved.attempt.summary, /withheld final delivery/);
  assert.ok(saved.report.suites.every(({ status }) => status === 'failed'));
  assert.equal(stalled.remote.read('dev'), saved.report.base);
  const final = stalled.remote.prs.find(({ target }) => target === 'dev');
  assert.ok(final?.draft);
  assert.equal(draftWrites, 1);
  assert.equal(final.state, 'open');
  assert.equal(saved.report.finalDraft.pr, final.number);
  assert.equal(failed.issues[0].url, final.html_url);
  await assert.rejects(
    stalled.action('start', {
      issueId: stopped.id,
      revision: saved.flow.revision,
      blockId: saved.flow.blocks.find(({ kind }) => kind === 'merge').id,
    }),
    /verify the current stack/
  );
  assert.equal(final.state, 'open');
  checked(stalled, failed, saved.report);
});

test('Typed Night Run dependencies order Stacked Work and check the current destination before acceptance', async (t) => {
  const f = await project(t, {
    async work(name, checkout) {
      if (name.startsWith('dependent')) assert.ok(existsSync(join(checkout, 'prerequisite')));
    },
  });
  const prerequisite = await f.capture('prerequisite');
  const child = await f.capture('dependent-child');
  const downstream = await f.capture('dependent-downstream');
  const afterRevert = await f.capture('dependent-after-revert');
  const otherBranch = await f.capture('dependent-other-branch');
  for (const id of [child, downstream, afterRevert, otherBranch]) await f.dependsOn(id, prerequisite);
  const root = f.flows.service.root;
  git(root, 'push', 'origin', 'dev:refs/heads/other');
  await f.action('destination', {
    issueId: otherBranch,
    revision: f.flows.read(f.flows.selected(otherBranch)).revision,
    branch: 'other',
  });
  const master = await f.group([child, prerequisite], 'stacked');
  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const { report } = f.readWork(master.id);
  const childStart = f.events.find(({ event, name }) => event === 'work' && name === 'dependent-child');
  const integration = report.children.find(({ id }) => id === prerequisite).integration.revision;
  assert.equal(childStart.base, integration);
  assert.equal(f.flows.selected(prerequisite).closed, false);
  assert.equal(f.flows.selected(master.id).closed, false);
  const eligible = (await f.runNight(downstream)).issues[0];
  assert.equal(eligible.status, 'merged', eligible.summary);
  const elsewhere = (await f.runNight(otherBranch)).issues[0];
  assert.equal(elsewhere.status, 'paused');
  assert.match(elsewhere.summary, /Blocked by prerequisite/);
  assert.ok(!f.events.some(({ name }) => name === 'dependent-other-branch'));

  const target = f.remote.read('dev');
  git(root, 'fetch', 'origin', 'dev');
  git(root, 'checkout', '--detach', target);
  git(root, 'revert', '--no-edit', '-m', '1', integration);
  git(root, 'push', 'origin', 'HEAD:refs/heads/dev');
  const reverted = f.remote.read('dev');
  assert.equal(git(root, 'merge-base', reverted, integration), integration);
  const waiting = (await f.runNight(afterRevert)).issues[0];
  assert.equal(waiting.status, 'paused');
  assert.match(waiting.summary, /Blocked by prerequisite/);
  assert.ok(!f.events.some(({ name }) => name === 'dependent-after-revert'));

  git(root, 'revert', '--no-edit', reverted);
  git(root, 'push', 'origin', 'HEAD:refs/heads/dev');
  const restored = (await f.runNight(afterRevert)).issues[0];
  assert.equal(restored.status, 'merged', restored.summary);
  proof.push({
    fixture: 'Typed dependency delivery before acceptance and after reversion',
    childStart,
    integration,
    beforeAcceptance: eligible.status,
    onOtherDestination: elsewhere.summary,
    reverted,
    whileReverted: waiting.summary,
    restored: restored.status,
  });
});

test('Typed Night Run dependencies wait after stack detachment until independent delivery', async (t) => {
  const f = await project(t);
  const regression = await f.capture('regression');
  const sibling = await f.capture('sibling');
  const dependent = await f.capture('after-detachment');
  await f.dependsOn(dependent, regression);
  const master = await f.group([regression, sibling], 'stacked');
  const run = await f.runNight([master.id, dependent]);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const { report } = f.readWork(master.id);
  const detached = report.children.find(({ id }) => id === regression);
  assert.equal(detached.status, 'detached');
  const waiting = run.issues.find(({ id }) => id === dependent);
  assert.equal(waiting.status, 'paused');
  assert.match(waiting.summary, /Blocked by regression/);
  assert.ok(!f.events.some(({ name }) => name === 'after-detachment'));
  const delivered = run.issues.find(({ id }) => id === regression);
  assert.equal(delivered.status, 'merged', delivered.summary);
  assert.equal(delivered.detachedFrom, master.id);
  const eligible = (await f.runNight(dependent)).issues[0];
  assert.equal(eligible.status, 'merged', eligible.summary);
  proof.push({
    fixture: 'Typed dependency after stack detachment',
    detached: detached.reason,
    waiting: waiting.summary,
    separatelyDelivered: delivered.status,
    dependent: eligible.status,
  });
});

test('Typed Night Run dependencies identify cycles before affected Work starts', async (t) => {
  const f = await project(t);
  const first = await f.capture('cycle-first');
  const second = await f.capture('cycle-second', dependency(first));
  await f.dependsOn(first, second);
  const standalone = (await f.runNight(first)).issues[0];
  assert.equal(standalone.status, 'paused');
  assert.match(standalone.summary, /Dependency cycle/);
  const unrelated = await f.capture('unrelated');
  const master = await f.group([first, second, unrelated], 'stacked');
  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const { report } = f.readWork(master.id);
  const names = f.events.filter(({ event }) => event === 'work').map(({ name }) => name);
  assert.deepEqual(names, ['unrelated']);
  assert.ok(
    report.children
      .filter(({ status }) => status === 'detached')
      .every(({ reason }) => reason.includes('Dependency cycle'))
  );
  proof.push({ fixture: 'Mixed annotation and report dependency cycle', standalone: standalone.summary, names });
});

test('Master creation defaults to the existing flow', async (t) => {
  const f = await project(t);
  const children = [await f.capture('bug', '', 'bug'), await f.capture('feature')];
  const master = await f.group(children);
  assert.equal(master.grouping.stacked, false);
  assert.deepEqual(
    master.grouping.children.map(({ id }) => id),
    children
  );
});

test('Stacked Work detaches a child with its own checkout and preserves its committed work', async (t) => {
  const f = await project(t, { policy: 'human-first' });
  const child = await f.capture('already-started');
  const dependent = await f.capture('dependent', dependency(child));
  const sibling = await f.capture('independent');
  const master = await f.group([child, dependent, sibling], 'stacked');
  const issue = f.flows.selected(child);
  const flow = f.flows.read(issue);
  const root = f.flows.service.root;
  const checkout = join(root, '.issues', 'issue-work', child);
  const base = git(root, 'rev-parse', 'HEAD');
  const branch = 'codex/issue-' + child;
  mkdirSync(join(root, '.issues', 'issue-work'), { recursive: true });
  git(root, 'worktree', 'add', '-b', branch, checkout, base);
  writeFileSync(join(checkout, 'saved.txt'), 'Independent work\n');
  git(checkout, 'add', 'saved.txt');
  git(checkout, 'commit', '-qm', 'Keep standalone work');
  const head = git(checkout, 'rev-parse', 'HEAD');
  flow.workspace = { checkout, branch, base };
  const saved = await f.flows.store.save(flow, flow.revision);

  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'ready', run.issues[0].summary);
  const outcome = f.readWork(master.id);
  assert.deepEqual(
    outcome.report.children.map(({ status }) => status),
    ['detached', 'detached', 'integrated']
  );
  assert.match(outcome.report.children[0].reason, /standalone checkout/);
  assert.match(outcome.report.children[1].reason, /Depends on already-started/);
  assert.deepEqual(
    f.events.filter(({ event }) => event === 'work').map(({ name }) => name),
    ['independent', 'already-started']
  );
  assert.equal(run.issues.find(({ id }) => id === child).status, 'ready');
  assert.equal(run.issues.find(({ id }) => id === dependent).status, 'paused');
  assert.equal(git(checkout, 'merge-base', 'HEAD', head), head);
  assert.equal(readFileSync(join(checkout, 'saved.txt'), 'utf8'), 'Independent work\n');
  const { pr, ...continuedWorkspace } = f.flows.read(f.flows.selected(child)).workspace;
  assert.ok(pr);
  assert.deepEqual(continuedWorkspace, saved.workspace);
  assert.equal(f.flows.selected(child).closed, false);
});

async function independentNightWork(checkout, { flow, signal }) {
  const test = 'fixture/independent.check.mjs';
  const marker = 'recover-independently';
  const log = join(checkout, '.issues', 'independent-check.log');
  writeFileSync(join(checkout, marker), 'Recovered independent issue.\n');
  writeFileSync(
    join(checkout, test),
    `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { test } from 'node:test';
    test('retains the independent repair', () =>
      assert.equal(readFileSync('${marker}', 'utf8').trim(), 'Recovered independent issue.'));
  `
  );
  git(checkout, 'add', '--', marker, test);
  git(checkout, 'commit', '-qm', 'Recover independent issue');
  mkdirSync(join(checkout, '.issues'), { recursive: true });
  await executeCommand({ command: 'node', args: ['--test', test], cwd: checkout, log, signal, onProgress() {} });
  return {
    workspace: flow.workspace,
    result: {
      head: git(checkout, 'rev-parse', 'HEAD'),
      tree: git(checkout, 'rev-parse', 'HEAD^{tree}'),
      focusedTests: [['node', '--test', test]],
    },
    artifacts: { files: { proof: { path: log, sha256: digest(readFileSync(log)) } }, values: {} },
  };
}

test('Night Run leaves child input for separate work and retries a temporary focused check', async (t) => {
  let checks = 0;
  const f = await project(t, {
    beforeFocused() {
      if (++checks === 1) throw Object.assign(Error('Fixture connection timed out.'), { code: 'ETIMEDOUT' });
    },
    async work(name, checkout, ctx) {
      if (name === 'recover-independently') {
        if (ctx.attempt.stackedChildOf) return { status: 'failed', summary: 'Fixture cannot use the shared stack.' };
        return independentNightWork(checkout, ctx);
      }
      if (name === 'needs-input')
        return { status: 'blocked', summary: 'A child decision is needed.', input: { message: 'Choose an option.' } };
    },
  });
  const blocked = await f.capture('needs-input');
  const dependent = await f.capture('dependent', dependency(blocked));
  const sibling = await f.capture('sibling');
  const independent = await f.capture('recover-independently');
  const master = await f.group([blocked, dependent, sibling, independent], 'stacked');
  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const outcome = f.readWork(master.id);
  assert.deepEqual(
    outcome.report.children.map(({ status }) => status),
    ['detached', 'detached', 'integrated', 'detached']
  );
  assert.match(outcome.report.children[0].reason, /needs human input/);
  const child = f.flows.read(f.flows.selected(blocked));
  const attempt = child.blocks.find(({ kind }) => kind === 'work').attempts.at(-1);
  assert.equal(attempt.input.message, 'Choose an option.');
  assert.ok(existsSync(attempt.stackedWorkspace.checkout));
  assert.match(run.issues.find(({ id }) => id === blocked).summary, /Choose an option/);
  assert.match(run.issues.find(({ id }) => id === dependent).summary, /Blocked by needs-input/);
  assert.equal(checks, 2);
  assert.equal(f.events.filter(({ event, name }) => event === 'work' && name === 'sibling').length, 1);
  const recovered = run.issues.find(({ id }) => id === independent);
  assert.equal(recovered.detachedFrom, master.id);
  assert.equal(recovered.status, 'merged', recovered.summary);
  assert.doesNotMatch(recovered.summary, /Delivery verification pending/);
  assert.equal(f.remote.prs.length, 3);
  t.diagnostic(
    JSON.stringify({
      run: run.id,
      issues: run.issues.map(({ title, status, summary, detachedFrom }) => ({ title, status, summary, detachedFrom })),
      checks,
    })
  );
});

test('Retry reuses the saved stack and child commits after a focused runner error', async (t) => {
  const firstCanFinish = Promise.withResolvers();
  let interrupt = true;
  const f = await project(t, {
    async work(name) {
      if (name === 'first') await firstCanFinish.promise;
    },
    beforeFocused() {
      if (!interrupt) return;
      interrupt = false;
      firstCanFinish.resolve();
      throw Error('The focused runner rejected a new scenario.');
    },
  });
  const first = await f.capture('first');
  const second = await f.capture('second');
  const master = await f.group([first, second], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.match(saved.attempt.summary, /rejected a new scenario/);
  const initialPR = f.remote.prs[0];
  assert.ok(initialPR.branch.endsWith(second));
  const initialHead = f.remote.read(initialPR.branch);
  f.remote.provider.config.target = saved.report.branch;
  const block = saved.flow.blocks.find(({ kind }) => kind === 'work');
  await f.action('continue', { issueId: master.id, blockId: block.id, revision: saved.flow.revision });
  await f.flows.active.get(master.id)?.task;
  const resumed = f.readWork(master.id);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.report.branch, saved.report.branch);
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
  assert.equal(f.remote.prs.length, 2);
  assert.equal(initialPR.state, 'closed');
  assert.notEqual(f.remote.read(initialPR.branch), initialHead, 'Retry updates the retained child PR head.');
  assert.ok(resumed.report.children.every(({ status }) => status === 'integrated'));
});

test('Retry resumes a partially integrated stack without repeating completed child work', async (t) => {
  let checks = 0;
  const f = await project(t, {
    beforeFocused() {
      if (++checks === 2) throw Error('The second child check was interrupted.');
    },
  });
  const hooks = join(f.flows.service.root, '.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'pre-merge-commit'), '#!/bin/sh\nnode -e "process.stdout.write(\'x\'.repeat(1100000))"\n', {
    mode: 0o700,
  });
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.match(saved.attempt.summary, /second child check was interrupted/);
  assert.equal(saved.report.children.filter(({ status }) => status === 'integrated').length, 1);
  const initialIntegration = f.events.find(({ event }) => event === 'merge');
  const resumedRun = await f.runNight(master.id);
  assert.equal(resumedRun.issues[0].status, 'merged', resumedRun.issues[0].summary);
  const resumed = f.readWork(master.id);
  assert.equal(resumed.report.branch, saved.report.branch);
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
  assert.equal(
    f.events.filter(({ event, number }) => event === 'merge' && number === initialIntegration.number).length,
    1
  );
  assert.ok(resumed.report.children.every(({ status }) => status === 'integrated'));
});

test('Retry verifies a committed repair above the retained integrated children', async (t) => {
  const f = await project(t, {
    suite:
      "import assert from 'node:assert/strict'; import { existsSync } from 'node:fs'; assert.ok(existsSync('repair'));",
  });
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.equal(saved.report.suites[0].status, 'failed');
  assert.equal(saved.attempt.status, 'blocked');
  const { checkout } = saved.flow.workspace;
  writeFileSync(join(checkout, 'repair'), 'repair\n');
  git(checkout, 'add', 'repair');
  git(checkout, 'commit', '-qm', 'Repair the assembled candidate');
  const head = git(checkout, 'rev-parse', 'HEAD');
  const block = saved.flow.blocks.find(({ kind }) => kind === 'work');
  await f.action('continue', { issueId: master.id, blockId: block.id, revision: saved.flow.revision });
  await f.flows.active.get(master.id)?.task;
  const resumed = f.readWork(master.id);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.attempt.result.stackedVerification.head, head);
  assert.deepEqual(resumed.report.children, saved.report.children);
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
  assert.equal(f.events.filter(({ event }) => event === 'merge').length, 2);
});

test('A conflicting stack reversion leaves the next removal trial available', async (t) => {
  const f = await project(t, { suite: "import assert from 'node:assert/strict'; assert.fail('Unrepairable stack');" });
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  const { checkout } = saved.flow.workspace;
  writeFileSync(join(checkout, 'first'), 'Changed after integration\n');
  git(checkout, 'add', 'first');
  git(checkout, 'commit', '-qm', 'Modify the integrated first contribution');
  const block = saved.flow.blocks.find(({ kind }) => kind === 'work');
  await f.action('continue', {
    issueId: master.id,
    blockId: block.id,
    revision: saved.flow.revision,
  });
  await f.flows.active.get(master.id)?.task;
  const resumed = f.readWork(master.id);
  assert.match(resumed.attempt.summary, /withheld final delivery/);
  assert.match(resumed.report.removals[0].summary, /could not revert/);
  assert.equal(resumed.report.removals[1].phase, 'detachment-recheck');
});

test('Retry verifies retained integrations after Fix Branch with an unintegrated child already detached', async (t) => {
  const f = await project(t, {
    suite:
      "import assert from 'node:assert/strict'; import { existsSync } from 'node:fs'; assert.ok(existsSync('next-target'));",
  });
  const detached = await f.capture('newer', '## Requires Factory protocol\n\n2\n');
  const master = await f.group([await f.capture('first'), detached, await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.equal(saved.attempt.status, 'blocked');
  assert.equal(saved.report.children.find(({ id }) => id === detached)?.status, 'detached');
  const { checkout, base } = saved.flow.workspace;
  const root = f.flows.service.root;
  writeFileSync(join(root, 'next-target'), 'New target change\n');
  git(root, 'add', 'next-target');
  git(root, 'commit', '-qm', 'Advance the delivery target');
  const target = git(root, 'rev-parse', 'HEAD');
  git(root, 'push', 'origin', 'HEAD:refs/heads/dev');

  const retry = async () => {
    const { flow } = f.readWork(master.id);
    const block = flow.blocks.find(({ kind }) => kind === 'work');
    await f.action('continue', { issueId: master.id, blockId: block.id, revision: flow.revision });
    await f.flows.active.get(master.id)?.task;
    return f.readWork(master.id);
  };
  const unreconciled = await retry();
  assert.equal(unreconciled.attempt.status, 'blocked');
  assert.match(unreconciled.attempt.summary, /delivery target has advanced/i);

  git(checkout, 'merge', '--no-edit', target);
  const head = git(checkout, 'rev-parse', 'HEAD');
  const resumed = await retry();
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.flow.workspace.base, base);
  assert.equal(resumed.attempt.result.stackedVerification.target, target);
  assert.equal(resumed.attempt.result.stackedVerification.head, head);
  assert.deepEqual(resumed.report.children, saved.report.children);
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
  assert.equal(f.events.filter(({ event }) => event === 'merge').length, 2);
  assert.deepEqual(f.events.filter(({ event }) => event === 'suite').at(-1), {
    event: 'suite',
    head,
    base: target,
    commands: undefined,
    status: 'passed',
  });
});

nodeTest.after(() => {
  if (proof.length) {
    mkdirSync('.issues/evidence', { recursive: true });
    const candidate = git(process.cwd(), 'rev-parse', 'HEAD');
    writeFileSync(
      join('.issues/evidence', proofFile),
      JSON.stringify(
        {
          candidate,
          fixture: 'Real Git commits and refs, local fixture checks, simulated GitHub API and Work provider',
          runs: proof,
        },
        null,
        2
      ) + '\n'
    );
  }
});

for (const phase of ['suite', 'focused']) {
  test('Stacked recovery preserves A+B+C during a temporary ' + phase + ' outage', async (t) => {
    let calls = 0;
    const f = await project(t, {
      outage(kind) {
        return kind === phase && ++calls <= (phase === 'suite' ? 1 : 2);
      },
    });
    const a = await f.capture('A');
    const b = await f.capture('B', dependency(a));
    const c = await f.capture('C');
    const master = await f.group([a, b, c], 'stacked');
    const before = f.flows.selected(master.id).issue_group.children;
    const run = await f.runNight(master.id);
    const { issue, report, flow } = f.readWork(master.id);
    const after = issue.issue_group.children;
    t.diagnostic(JSON.stringify({ before, after, events: f.events, removals: report.removals }));
    assert.deepEqual(
      after.map(({ id, detachedAt }) => [id, detachedAt]),
      before.map(({ id }) => [id, undefined])
    );
    assert.equal(report.removals.length, 0);
    assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
    assert.equal(f.events.filter(({ event }) => event === 'work').length, 3);
    assert.equal(f.remote.prs.length, 4);
    assert.ok(report.children.every(({ status }) => status === 'integrated'));
    for (const name of ['A', 'B', 'C']) assert.equal(git(flow.workspace.checkout, 'show', 'HEAD:' + name), name);
  });
}

test('Stacked attribution holds a joint assertion when either removal passes', async (t) => {
  const f = await project(t, {
    suite: suiteSource.replace("!existsSync('regression')", "!(existsSync('regression') && existsSync('sibling'))"),
  });
  const a = await f.capture('regression');
  const c = await f.capture('sibling');
  const master = await f.group([a, c], 'stacked');
  await f.runNight(master.id);
  const { issue, report, flow, attempt } = f.readWork(master.id);
  assert.equal(attempt.status, 'blocked');
  assert.deepEqual(
    report.removals.map(({ status }) => status),
    ['passed', 'passed']
  );
  assert.ok(issue.issue_group.children.every((child) => !child.detachedAt));
  assert.equal(git(flow.workspace.checkout, 'rev-parse', 'HEAD'), report.suites[0].head);
  assert.equal(f.remote.read('dev'), report.base);
});

test('Stacked recovery retries the focused repair on its original commit after setup fails', async (t) => {
  let checks = 0;
  const f = await project(t, {
    outage(kind, commands) {
      if (kind !== 'focused' || commands[0].at(-1) !== 'A') return false;
      checks++;
      if (checks === 1) assert.fail('A failed its focused assertion');
      return checks === 2;
    },
    work(name, checkout, ctx) {
      if (!ctx.details.stackedRepair) return;
      writeFileSync(join(checkout, 'repair'), 'repair');
      git(checkout, 'add', 'repair');
    },
  });
  const a = await f.capture('A');
  const b = await f.capture('B', dependency(a));
  const c = await f.capture('C');
  const master = await f.group([a, b, c], 'stacked');
  const run = await f.runNight(master.id);
  const { issue, report, flow } = f.readWork(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  assert.ok(issue.issue_group.children.every((child) => !child.detachedAt));
  assert.equal(report.removals.length, 0);
  assert.equal(git(flow.workspace.checkout, 'show', 'HEAD:repair'), 'repair');
  const focused = f.events.filter(({ event, commands }) => event === 'focused' && commands[0].at(-1) === 'A');
  assert.equal(focused.length, 3);
  assert.notEqual(focused[0].head, focused[1].head);
  assert.equal(focused[1].head, focused[2].head);
  assert.equal(f.remote.prs.length, 4);
});
