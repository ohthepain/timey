import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { latestCurrentAttempt } from './factory-ui/flow-block-data.mjs';
import { createFlowExecutor, executeCommand } from './factory-ui/flow-executor.mjs';
import { reportedLiveProofRequirements } from './factory-ui/flow-live-proof.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { issueAnnotations } from './factory-ui/issue-annotations.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { git } from './factory-ui/common.mjs';
import { gitFixture } from './git-fixture.mjs';

const suiteSource = `
  import assert from 'node:assert/strict';
  import { existsSync } from 'node:fs';
  assert.ok(!existsSync('unrepairable'), 'A project-wide check failed');
  assert.ok(!(existsSync('regression') && existsSync('sibling')), 'These contributions conflict');
`;
const focusedSource = `
  import assert from 'node:assert/strict';
  import { existsSync } from 'node:fs';
  assert.ok(existsSync(process.argv[2]));
`;

function transport(t, fixture, events, afterMerge) {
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
      if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pullRequest: {} } } });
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
      await afterMerge?.(pr);
      return { url: pr.html_url, revision };
    },
  };
  const refs = () => remote.git('for-each-ref', '--format=%(refname)', 'refs/heads');
  return { provider, prs, read, refs };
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
    return { workspace: flow.workspace, result: { head, focusedTests: [commands(name)] } };
  };
}

async function project(
  t,
  { work = async () => {}, policy = 'automatic', suite = suiteSource, shared = false, beforeFocused, afterMerge } = {}
) {
  const f = gitFixture(t, 'stack-project-');
  f.root = f.git('rev-parse', '--show-toplevel');
  mkdirSync(join(f.root, '.issues'));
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
  const remote = transport(t, f, events, afterMerge);
  writeFileSync(
    join(f.root, '.issues', 'issue-delivery-config.json'),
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
  const verifyStack = async (ctx, { checkout, base }, folder, run, commands) => {
    const log = join(folder, 'command.log');
    mkdirSync(folder, { recursive: true });
    const head = git(checkout, 'rev-parse', 'HEAD');
    const kind = commands ? 'focused' : 'suite';
    const event = { event: kind, head, base, commands };
    events.push(event);
    if (commands) await beforeFocused?.();
    try {
      for (const [command, ...args] of commands ?? [['node', 'fixture/suite.mjs']])
        await run({ command, args, cwd: checkout, log, onProgress() {}, signal: ctx.signal });
      event.status = 'passed';
    } catch (error) {
      event.status = 'failed';
      event.diagnostic = error.commandOutput;
      throw Object.assign(error, { verificationFailure: {} });
    }
  };
  const options = { provider: remote.provider, verifyStack, verifyWork: async () => ({ evidence: [] }) };
  const commands = (name) => ['node', 'fixture/focus.mjs', name];
  const executor = createFlowExecutor(service, options);
  const childWork = workExecutor('work', commands, work, events);
  const stackRepair = workExecutor('stack-repair', commands, work, events);
  if (shared) {
    await ensureProjectStores(service, { fresh: true });
    t.after(() => closeProjectStores(service));
  }
  const flows = createIssueFlows(service, {
    deliveryOptions: options,
    observer: {
      async observe() {
        return {};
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
  const runNight = async (id) => {
    const draft = await action('project-night-save', { issueIds: [id], strategy: 'different-blast-radii' });
    const run = await action('project-night-start', { runId: draft.id, revision: draft.revision });
    for (let poll = 0; poll < 1000 && flows.overnight.running.has(run.id); poll++) await delay(10);
    assert.ok(!flows.overnight.running.has(run.id), 'The overnight run did not finish.');
    return flows.overnight.projectRun(run.id);
  };
  const readWork = (id) => {
    const issue = flows.selected(id);
    const flow = flows.read(issue);
    const attempt = latestCurrentAttempt(flow.blocks.find(({ kind }) => kind === 'work'));
    const result = attempt.evidence.find(({ key }) => key === 'stackedRun');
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
    async work(name) {
      if (name === 'retry' && !retry) {
        retry = true;
        return { status: 'failed', summary: 'Fixture failed before committing.' };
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
  const paused = await f.runNight(retryId);
  const retried = await f.runNight(retryId);
  const { projectNightRuns, nightTiming } = f.flows.overnight.workspaceView(false);
  const rows = [standalone, sequenced, stacked, paused, retried].map(({ id }) => {
    const run = projectNightRuns.find((entry) => entry.id === id);
    const [row] = run.issues;
    return { runId: id, runStartedAt: run.startedAt, ...row };
  });
  const [single, sequentialRow, stack, failed, recovered] = rows;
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
  assert.equal(failed.status, 'paused');
  assert.equal(failed.timing.elapsedMs, null);
  assert.ok(failed.timing.phases.some(({ phase, status }) => phase === 'work' && status === 'failed'));
  assert.ok(recovered.timing.phases.some(({ phase, status }) => phase === 'work-retry' && status === 'completed'));
  assert.equal(recovered.timing.resumed, true);
  const attemptIds = [failed, recovered].flatMap(({ timing }) =>
    timing.phases.filter(({ worker }) => worker).map(({ id }) => id)
  );
  assert.equal(new Set(attemptIds).size, attemptIds.length);
  assert.deepEqual(f.flows.overnight.workspaceView(false).nightTiming, nightTiming);
  proof.push({
    fixture: 'Night Run grouping timing',
    overlappingWorkerMs: intersection,
    rows,
    groups: nightTiming.groups,
  });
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

test('Work All Night detaches both failed and runtime-incompatible prerequisite chains and holds final review only', async (t) => {
  const f = await project(t, {
    policy: 'human-first',
    shared: true,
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
    ['failure', 'failure', 'sibling']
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
  const { timing } = run.issues[0];
  assert.ok(timing.phases.some(({ phase, status }) => phase === 'stack-repair' && status === 'blocked'));
  assert.ok(timing.phases.some(({ phase, status }) => phase === 'detachment-recheck' && status === 'passed'));
  proof.push({ fixture: 'Repair and detachment recheck', timing });
  assert.equal(report.suites[0].status, 'failed');
  assert.equal(report.suites.at(-1).status, 'passed');
  assert.notEqual(report.suites[0].head, report.suites.at(-1).head);
  assert.ok(issue.issue_group.children[0].detachedAt && issue.issue_group.children[1].detachedAt);
  assert.equal(issue.issue_group.children[2].detachedAt, undefined);
  assert.equal(
    recovered.remote.read('dev^{tree}'),
    git(recovered.flows.service.root, 'rev-parse', report.suites.at(-1).head + '^{tree}')
  );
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
    shared: true,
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
  const f = await project(t, { shared: true });
  const regression = await f.capture('regression');
  const sibling = await f.capture('sibling');
  const dependent = await f.capture('after-detachment');
  await f.dependsOn(dependent, regression);
  const master = await f.group([regression, sibling], 'stacked');
  const run = await f.runNight(master.id);
  assert.equal(run.issues[0].status, 'merged', run.issues[0].summary);
  const { report } = f.readWork(master.id);
  const detached = report.children.find(({ id }) => id === regression);
  assert.equal(detached.status, 'detached');
  const waiting = (await f.runNight(dependent)).issues[0];
  assert.equal(waiting.status, 'paused');
  assert.match(waiting.summary, /Blocked by regression/);
  assert.ok(!f.events.some(({ name }) => name === 'after-detachment'));

  const delivered = (await f.runNight(regression)).issues[0];
  assert.equal(delivered.status, 'merged', delivered.summary);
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
  const f = await project(t, { shared: true });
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

async function retryStack(f, saved) {
  const block = saved.flow.blocks.find(({ kind }) => kind === 'work');
  await f.action('continue', { issueId: saved.issue.id, blockId: block.id, revision: saved.flow.revision });
  await f.flows.active.get(saved.issue.id)?.task;
  return f.readWork(saved.issue.id);
}

test('Retry preserves original Work and repair evidence after an interrupted focused check', async (t) => {
  const workAttempts = [];
  let focused = 0;
  const f = await project(t, {
    async work(name, checkout, ctx) {
      if (name === 'sibling') return;
      const repair = Boolean(ctx.details.stackedRepair);
      writeFileSync(join(checkout, name), repair ? 'Repaired\n' : 'Original\n');
      git(checkout, 'add', '--', name);
      git(checkout, 'commit', '-qm', repair ? 'Repair' : 'Original Work');
      const result = {
        base: ctx.flow.workspace.base,
        head: git(checkout, 'rev-parse', 'HEAD'),
        tree: git(checkout, 'rev-parse', 'HEAD^{tree}'),
        threadId: 'child-thread',
        turnId: repair ? 'repair-turn' : 'original-turn',
        focusedTests: [['node', 'fixture/focus.mjs', repair ? name : 'missing-file']],
      };
      workAttempts.push({ id: ctx.attempt.id, result });
      return { workspace: ctx.flow.workspace, result };
    },
    beforeFocused() {
      focused++;
      if (focused === 1) f.remote.provider.config.target = f.remote.prs[0].target;
      if (focused === 2) throw Error('The repaired child focused runner was interrupted.');
    },
  });
  const childId = await f.capture('repairable');
  const sibling = await f.capture('sibling', dependency(childId));
  const master = await f.group([childId, sibling], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.match(saved.attempt.summary, /repaired child focused runner was interrupted/);
  const [original, repair] = workAttempts;
  const resumed = await retryStack(f, saved);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(workAttempts.length, 2);
  const child = resumed.report.children.find(({ id }) => id === childId);
  assert.equal(child.work.attempt, original.id);
  assert.equal(child.work.head, original.result.head);
  assert.equal(child.firstIntegration.status, 'failed');
  assert.equal(child.firstIntegration.head, original.result.head);
  assert.match(readFileSync(child.firstIntegration.log, 'utf8'), /AssertionError/);
  assert.equal(child.repair.attempt, repair.id);
  assert.equal(child.repair.turnId, repair.result.turnId);
  assert.equal(child.focused.attempt, repair.id);
  assert.equal(child.focused.tree, repair.result.tree);
  assert.equal(child.integration.head, child.focused.head);
});

test('Retry preserves mismatched checkouts and resumes the remaining integrations', async (t) => {
  let focused = 0;
  const f = await project(t, {
    beforeFocused() {
      if (++focused === 2) throw Error('Interrupted after the first integration.');
    },
  });
  const first = await f.capture('first');
  const second = await f.capture('second', dependency(first));
  const third = await f.capture('third', dependency(second));
  const master = await f.group([first, second, third], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.match(saved.attempt.summary, /Interrupted after the first integration/);
  const landed = saved.report.children.find(({ id }) => id === first);
  assert.equal(landed.status, 'integrated');
  const { checkout, branch } = saved.flow.workspace;
  const head = landed.integration.revision;
  const events = f.events.slice();
  const refs = f.remote.refs();
  const localRefs = () => git(checkout, 'for-each-ref', '--format=%(refname)', 'refs/heads');
  const branches = localRefs();
  const prs = structuredClone(f.remote.prs);

  const dirtyFile = join(checkout, 'retain-me');
  writeFileSync(dirtyFile, 'untracked work\n');
  const dirty = await retryStack(f, saved);
  assert.match(dirty.attempt.summary, /dirty|uncommitted/i);
  assert.ok(dirty.attempt.summary.includes(checkout));
  assert.ok(dirty.attempt.summary.includes('retain-me'));
  assert.equal(readFileSync(dirtyFile, 'utf8'), 'untracked work\n');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
  proof.push({
    retry: 'dirty stack',
    summary: dirty.attempt.summary,
    preservedHead: head,
    preservedStatus: git(checkout, 'status', '--porcelain'),
  });
  rmSync(dirtyFile);

  const childBranch = f.remote.prs[0].branch;
  const childCheckout = join(checkout, '..', childBranch.slice('codex/'.length));
  const childHead = git(childCheckout, 'rev-parse', 'HEAD');
  git(childCheckout, 'commit', '--allow-empty', '-qm', 'Unexpected child revision');
  const unexpected = git(childCheckout, 'rev-parse', 'HEAD');
  const divergent = await retryStack(f, dirty);
  for (const value of [childCheckout, childHead, unexpected])
    assert.ok(divergent.attempt.summary.includes(value), divergent.attempt.summary);
  assert.equal(git(childCheckout, 'rev-parse', 'HEAD'), unexpected);
  assert.equal(git(childCheckout, 'branch', '--show-current'), childBranch);
  assert.equal(f.remote.read(branch), head);
  assert.deepEqual(f.events, events);
  assert.deepEqual(f.remote.refs(), refs);
  assert.deepEqual(localRefs(), branches);
  assert.deepEqual(f.remote.prs, prs);
  proof.push({ retry: 'divergent integrated child', summary: divergent.attempt.summary, preservedHead: unexpected });
  git(childCheckout, 'reset', '--keep', childHead);

  const resumed = await retryStack(f, divergent);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.report.branch, branch);
  assert.deepEqual(
    resumed.report.children.find(({ id }) => id === first),
    landed
  );
  assert.ok(resumed.report.children.every(({ status }) => status === 'integrated'));
  assert.deepEqual(
    f.events.filter(({ event }) => event === 'work').map(({ name }) => name),
    ['first', 'second', 'third']
  );
  assert.deepEqual(
    f.events.filter(({ event }) => event === 'merge').map(({ title }) => title),
    ['first', 'second', 'third']
  );
  assert.deepEqual(
    f.remote.prs.map(({ number }) => number),
    [1, 2, 3]
  );
  const newBranch = f.remote.prs[2].branch;
  assert.equal(f.remote.refs(), [refs, 'refs/heads/' + newBranch].join('\n').split('\n').sort().join('\n'));
  assert.equal(localRefs(), [branches, 'refs/heads/' + newBranch].join('\n').split('\n').sort().join('\n'));
  proof.push({
    retry: 'partial integration',
    before: saved.report,
    after: resumed.report,
    events: f.events,
    refs: f.remote.refs(),
    prs: f.remote.prs,
  });
});

test('Retry reconciles a child merge completed before the local checkpoint', async (t) => {
  const f = await project(t, {
    afterMerge({ title }) {
      if (title === 'second') throw Error('Interrupted after the provider merged the second child.');
    },
  });
  const first = await f.capture('first');
  const second = await f.capture('second', dependency(first));
  const third = await f.capture('third', dependency(second));
  const master = await f.group([first, second, third], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.match(saved.attempt.summary, /provider merged the second child/);
  const { checkout, branch } = saved.flow.workspace;
  const local = git(checkout, 'rev-parse', 'HEAD');
  const remote = f.remote.read(branch);
  assert.equal(local, saved.report.children.find(({ id }) => id === first).integration.revision);
  assert.equal(remote, f.remote.prs[1].merge_commit_sha);
  assert.notEqual(local, remote);
  const events = f.events.length;
  const block = saved.flow.blocks.find(({ kind }) => kind === 'work');
  f.flows.changeAttempt(saved.issue, block.id, saved.attempt.id, (attempt) => {
    attempt.status = 'uncertain';
    attempt.evidence = [];
  });
  const resumed = await retryStack(f, { ...saved, flow: f.flows.read(saved.issue) });
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.report.branch, branch);
  const attempts = resumed.flow.blocks.find(({ id }) => id === block.id).attempts;
  const reconciled = attempts.find(({ id }) => id === saved.attempt.id);
  assert.ok(reconciled.reconciledAt);
  assert.equal(resumed.report.children.find(({ id }) => id === second).integration.revision, remote);
  assert.deepEqual(
    f.events.slice(events).map(({ event }) => event),
    ['work', 'publish', 'focused', 'merge', 'suite']
  );
  assert.equal(f.remote.prs.length, 3);
  proof.push({
    retry: 'remote merge before checkpoint',
    local,
    remote,
    reconciledAt: reconciled.reconciledAt,
    before: saved.report,
    after: resumed.report,
    events: f.events,
  });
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
  const refs = f.remote.refs();
  const prs = structuredClone(f.remote.prs);
  const events = f.events.length;
  const resumed = await retryStack(f, saved);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.attempt.result.stackedVerification.head, head);
  assert.deepEqual(resumed.report.children, saved.report.children);
  assert.equal(f.events.filter(({ event }) => event === 'work').length, 2);
  assert.equal(f.events.filter(({ event }) => event === 'merge').length, 2);
  assert.deepEqual(
    f.events.slice(events).map(({ event }) => event),
    ['suite']
  );
  assert.equal(f.remote.refs(), refs);
  assert.deepEqual(f.remote.prs, prs);
  proof.push({ retry: 'suite verification', before: saved.report, after: resumed.report, events: f.events, refs, prs });
});

test('Retry reruns a failed suite on the same assembled revision', async (t) => {
  const suite = `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    assert.equal(execFileSync('git', ['config', 'fixture.suite-ready'], { encoding: 'utf8' }).trim(), 'true');
  `;
  const f = await project(t, { suite });
  git(f.flows.service.root, 'config', 'fixture.suite-ready', 'false');
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.equal(saved.attempt.status, 'blocked');
  assert.equal(saved.report.suites[0].status, 'failed');
  const head = saved.report.suites[0].head;
  const refs = f.remote.refs();
  const prs = structuredClone(f.remote.prs);
  const events = f.events.length;

  git(f.flows.service.root, 'config', 'fixture.suite-ready', 'true');
  const resumed = await retryStack(f, saved);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.attempt.result.stackedVerification.head, head);
  assert.deepEqual(resumed.report.children, saved.report.children);
  assert.deepEqual(
    f.events.slice(events).map(({ event, head, status }) => ({ event, head, status })),
    [{ event: 'suite', head, status: 'passed' }]
  );
  assert.equal(f.remote.refs(), refs);
  assert.deepEqual(f.remote.prs, prs);
  proof.push({
    retry: 'suite failure at the same revision',
    before: saved.report,
    after: resumed.report,
    events: f.events,
    refs,
    prs,
  });
});

const verboseGitBytes = 3 * 1024 * 1024;

function verboseCheckoutHook(root, exitStatus) {
  const hooks = join(root, '.issues', 'hooks');
  mkdirSync(hooks);
  git(root, 'config', 'core.hooksPath', hooks);
  const stream = exitStatus ? 'stderr' : 'stdout';
  const message = exitStatus ? 'fixture checkout failed after creating the branch' : 'fixture checkout completed';
  const source = `
    const stream = process.${stream};
    stream.write('x'.repeat(${verboseGitBytes}) + '\\n${message}\\n', () => { process.exitCode = ${exitStatus}; });
  `;
  writeFileSync(
    join(hooks, 'post-checkout'),
    `#!/bin/sh
case "$PWD" in
  */stack-child-*|*/stack-repair-*|*/stack-trial-*) exit 0 ;;
  */stack-*) exec node -e "${source}" ;;
esac
`,
    { mode: 0o700 }
  );
  return message;
}

test('Stacked Work retains successful verbose Git output in a bounded diagnostic', async (t) => {
  const f = await project(t);
  const message = verboseCheckoutHook(f.flows.service.root, 0);
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const { attempt, report } = f.readWork(master.id);
  assert.equal(attempt.status, 'completed', attempt.summary);
  const operation = report.gitOperations.find(({ operation }) => operation === 'worktree');
  assert.equal(operation.exitStatus, 0);
  assert.ok(operation.stdoutBytes + operation.stderrBytes > verboseGitBytes);
  assert.ok(operation.diagnostic.includes(message));
  assert.ok(Buffer.byteLength(operation.diagnostic) <= 8192);
  assert.equal(report.suites[0].status, 'passed');
  proof.push({
    fixture: 'Verbose successful worktree add',
    operation,
    attemptStatus: attempt.status,
    suites: report.suites,
  });
});

test('Stacked Work retains failed verbose Git output and reconciles the checkout before Retry', async (t) => {
  const f = await project(t);
  const message = verboseCheckoutHook(f.flows.service.root, 1);
  const master = await f.group([await f.capture('first'), await f.capture('second')], 'stacked');
  await f.runNight(master.id);
  const saved = f.readWork(master.id);
  assert.equal(saved.attempt.status, 'blocked');
  const operation = saved.report.gitOperations.find(({ operation }) => operation === 'worktree');
  assert.equal(operation.exitStatus, 1);
  assert.ok(operation.stderrBytes > verboseGitBytes);
  assert.ok(operation.diagnostic.includes(message));
  assert.ok(Buffer.byteLength(operation.diagnostic) <= 8192);
  const { checkout, branch, base } = saved.report.initialWorkspace;
  assert.deepEqual([git(checkout, 'branch', '--show-current'), git(checkout, 'rev-parse', 'HEAD')], [branch, base]);
  assert.deepEqual([operation.state.checkout, operation.state.branch, operation.state.head], [checkout, branch, base]);
  assert.throws(() => f.remote.read(branch), 'The remote stack branch was never pushed.');

  const block = saved.flow.blocks.find(({ kind }) => kind === 'work');
  const marker = join(checkout, 'uncommitted-reconciliation-marker');
  writeFileSync(marker, 'leave this change in place\n');
  await f.action('continue', { issueId: master.id, blockId: block.id, revision: saved.flow.revision });
  await f.flows.active.get(master.id)?.task;
  const dirty = f.readWork(master.id);
  assert.equal(dirty.attempt.status, 'blocked');
  assert.match(dirty.attempt.summary, /dirty/);
  assert.equal(readFileSync(marker, 'utf8'), 'leave this change in place\n');
  assert.throws(() => f.remote.read(branch), 'Retry cannot push a dirty retained checkout.');

  unlinkSync(marker);
  await f.action('continue', { issueId: master.id, blockId: block.id, revision: dirty.flow.revision });
  await f.flows.active.get(master.id)?.task;
  const resumed = f.readWork(master.id);
  assert.equal(resumed.attempt.status, 'completed', resumed.attempt.summary);
  assert.equal(resumed.flow.workspace.checkout, checkout);
  assert.equal(resumed.report.branch, branch);
  assert.ok(
    !resumed.report.gitOperations.some((entry) => entry.operation === 'worktree' && entry.args.includes(branch))
  );
  assert.ok(resumed.report.gitOperations.some(({ operation, exitStatus }) => operation === 'push' && exitStatus === 0));
  assert.equal(resumed.report.suites[0].status, 'passed');
  proof.push({
    fixture: 'Verbose failed worktree add and explicit Retry',
    operation,
    attemptStatus: saved.attempt.status,
    observedCheckout: { checkout, branch, head: base, remoteBranchBeforeRetry: null },
    dirtyRetry: { status: dirty.attempt.status, summary: dirty.attempt.summary },
    cleanRetry: { status: resumed.attempt.status, branch: resumed.report.branch, suites: resumed.report.suites },
  });
});

test.after(() => {
  if (proof.length) {
    mkdirSync('.issues/evidence', { recursive: true });
    const candidate = git(process.cwd(), 'rev-parse', 'HEAD');
    writeFileSync(
      '.issues/evidence/stacked-master-proof.json',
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
