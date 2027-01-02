import { requireStackDecision } from './flow-decisions.mjs';
import { BossDelivery, waitForBoss } from './boss-delivery.mjs';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { attributionEvidence } from './delivery-attribution.mjs';
import { failureKind, recoverVerification } from './delivery-recovery.mjs';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { assertFlowRemote, lookupFlowPR, publishFlowPR, requireOpenDeliveryIssues } from './flow-delivery.mjs';
import { executeCommand } from './flow-executor.mjs';
import { flowIssueDependencies } from './flow-issue-dependencies.mjs';
import { recordLocalMergeConflict, unresolvedMergePaths } from './flow-merge-state.mjs';
import { groupLiveProofSummary, liveProofRequirementKey } from './flow-live-proof.mjs';
import { runStackVerification } from './flow-verification.mjs';
import { groupChildren } from './issue-group.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { runtimeInfo } from './runtime.mjs';
import {
  factoryProtocolRequirement,
  readStackReport,
  runStackedMaster,
  stackedFactoryProtocol,
} from './stacked-master.mjs';

const checkoutHead = (checkout) => git(checkout, 'rev-parse', 'HEAD');
const tree = (checkout) => git(checkout, 'rev-parse', 'HEAD^{tree}');
const clean = (checkout) => !git(checkout, 'status', '--porcelain', '--untracked-files=all');
const passed = (fields) => ({ status: 'passed', ...fields });
const failed = (error) => ({ status: 'failed', summary: redactValue(error.message) });
const namespace = '.issues/issue-work';
const attemptDirectory = '.issues/factory-ui/flow-evidence';

function remoteRevision(checkout, remote, branch) {
  const ref = 'refs/heads/' + branch;
  return git(checkout, 'ls-remote', '--refs', remote, ref).split('\t')[0];
}

function fetchBranch(checkout, remote, branch) {
  const ref = 'refs/heads/' + branch;
  git(checkout, 'fetch', '--no-tags', remote, ref);
  return git(checkout, 'rev-parse', 'FETCH_HEAD');
}

function workspace(root, prefix, id, base) {
  const branch = 'codex/' + prefix + id;
  const checkout = join(root, namespace, prefix + id);
  requireThat(!existsSync(checkout), 'The stacked checkout already exists. Inspect the retained run before retrying.');
  mkdirSync(join(root, namespace), { recursive: true });
  git(root, 'worktree', 'add', '-b', branch, checkout, base);
  return { checkout: realpathSync(checkout), branch, base };
}

function requireSavedCheckout(work, branch, checkout) {
  requireThat(
    work.branch === branch && existsSync(checkout) && work.checkout === realpathSync(checkout),
    'The saved stack checkout differs from the original workspace. Inspect the retained run before retrying.'
  );
  requireThat(
    clean(checkout) && git(checkout, 'branch', '--show-current') === branch,
    'The saved stack checkout must be clean and on its original branch before retrying.'
  );
}

async function stackChildren(flows, issue, flow, targetRevision) {
  const children = groupChildren(issue);
  const internal = new Set(children.map(({ id }) => id));
  const graph = flowIssueDependencies(flows);
  return Promise.all(
    children.map(async ({ id, title }) => {
      const report = flows.selected(id);
      const references = await graph.references(report);
      const blockedReason = await graph.blocker(report, flow, { internal, targetRevision });
      return {
        id,
        title,
        status: 'queued',
        dependencies: [...references.keys()].filter((ref) => internal.has(ref)),
        factoryRequirement: factoryProtocolRequirement(report.content),
        ...(blockedReason && { blockedReason }),
      };
    })
  );
}

function artifact(path) {
  return { path, sha256: digest(readFileSync(path)) };
}

function retainedStackReport(block, branch, head) {
  const matches = ({ branch: savedBranch, suites, decision }) =>
    savedBranch === branch && [suites[0]?.head, decision?.original].includes(head);
  for (const attempt of [...block.attempts].reverse()) {
    const report = readStackReport(attempt);
    if (report && matches(report)) return report;
  }
}

function partialReport(report, branch, base) {
  if (report?.branch !== branch) return false;
  if (report.base !== base) return false;
  return !report.suites.length;
}

function retainedPartial(checkout, base, revisions, report, branch) {
  if (!partialReport(report, branch, base)) return null;
  if (!matchesRetainedIntegrations(checkout, base, revisions, report.children)) return null;
  return report;
}

function partialStackReport(block, branch, checkout, base, local, remote) {
  if (local !== remote) return;
  const revisions = git(checkout, 'rev-list', '--first-parent', '--reverse', `${base}..${remote}`).split('\n');
  for (const attempt of [...block.attempts].reverse()) {
    const report = retainedPartial(checkout, base, revisions, readStackReport(attempt), branch);
    if (report) return report;
  }
}

function matchesRetainedIntegrations(checkout, base, revisions, children) {
  const integrated = children.filter(({ status }) => status === 'integrated');
  const byRevision = new Map(integrated.map((child) => [child.integration?.revision, child]));
  if (byRevision.size !== revisions.length || integrated.length !== revisions.length) return false;
  return revisions.every((revision, index) => {
    const child = byRevision.get(revision);
    const parent = index ? revisions[index - 1] : base;
    return matchesRetainedIntegration(checkout, revision, parent, child);
  });
}

function passedOutcome(outcome) {
  return outcome?.status === 'passed';
}

function passedIntegration(child) {
  return passedOutcome(child?.focused) && passedOutcome(child?.integration);
}

function integrationCommit(checkout, revision) {
  return git(checkout, 'show', '-s', '--format=%P %T', revision);
}

function sameIntegrationCommit(checkout, revision, parent, child) {
  const { head, base } = child.integration;
  return (
    base === parent &&
    head === child.focused.head &&
    integrationCommit(checkout, revision) === `${parent} ${head} ${child.focused.tree}`
  );
}

function matchesRetainedIntegration(checkout, revision, parent, child) {
  if (!passedIntegration(child)) return false;
  return sameIntegrationCommit(checkout, revision, parent, child);
}

function sameIntegratedChildren(saved, current) {
  const scope = (children) => JSON.stringify(children.map(({ id, dependencies }) => [id, dependencies.toSorted()]));
  return (
    scope(saved) === scope(current) &&
    current.every(({ blockedReason }) => !blockedReason) &&
    saved.every(
      ({ status, focused, integration }) =>
        status === 'integrated' && [focused, integration].every((outcome) => outcome?.status === 'passed')
    )
  );
}

function childNeedsInput(result) {
  return result?.input || result?.result?.humanInput;
}

function childStillPrompting(result, leaveInput) {
  if (leaveInput) return false;
  return Boolean(result?.input);
}

function childStillRunning(result) {
  return ['running', 'stopping', 'uncertain'].includes(result?.status);
}

function assertSettledChild(result, title, leaveInput = false) {
  requireThat(
    !childStillPrompting(result, leaveInput) && !childStillRunning(result),
    `${title} has an unresolved Work attempt. Inspect the saved issue before continuing.`
  );
}

function retainedChildAttempt(flow, masterId, base, title, leaveInput) {
  const block = flow.blocks.find(({ kind }) => kind === 'work');
  requireThat(block, `${title} has no Work block for its saved checkout.`);
  const attempt = latestCurrentAttempt(block);
  assertSettledChild(attempt, title, leaveInput);
  requireThat(attempt?.stackedChildOf === masterId, `${title} has a checkout without matching saved Work.`);
  requireThat(attempt.stackedWorkspace?.base === base, `${title} has a checkout from a different stack base.`);
  return attempt;
}

function failedWork(result) {
  return { status: 'failed', summary: result?.summary || 'Work did not complete.', attempt: result?.id };
}

function deferChildInput(child, attempt) {
  return {
    status: 'ineligible',
    summary: `${child.title} needs human input. Review the saved request on the child issue.`,
    attempt: attempt.id,
  };
}

function ineligibleCheckout(child) {
  return {
    status: 'ineligible',
    summary: `${child.title} already has a standalone checkout. Continue that work on the child issue.`,
  };
}

function incompleteWork(result) {
  return result?.status !== 'completed' || !result.result;
}

function nightInput(nightRun, child, result) {
  if (!nightRun || !childNeedsInput(result)) return null;
  return deferChildInput(child, result);
}

function interruptSuite(error, kind) {
  return error.deliveryRecovery || !['unknown', 'source'].includes(kind) || !error.verificationFailure;
}

function rethrowVerification(error) {
  if (error.deliveryRecovery || failureKind(error) !== 'source') throw error;
}

function stackedParentCommit(checkout, head, reported, stackParent) {
  if (!stackParent) return false;
  return git(checkout, 'show', '-s', '--format=%P', head) === `${reported} ${stackParent}`;
}

function acceptedHead(checkout, head, reported, stackParent) {
  return head === reported || stackedParentCommit(checkout, head, reported, stackParent);
}

function checkedWork(result, checkout, stackParent) {
  const head = checkoutHead(checkout);
  const { head: reported, focusedTests: commands = [] } = result.result;
  if (!acceptedHead(checkout, head, reported, stackParent) || !commands.length || !clean(checkout))
    return failed(Error('Work needs a clean committed candidate and at least one passing focused command.'));
  return passed({ head: reported, attempt: result.id, commands });
}

async function mergeStackIntoChild(checkout, merge, telemetry) {
  requireThat(clean(checkout), 'The child checkout changed after Work.');
  try {
    await merge();
  } catch (error) {
    if (!unresolvedMergePaths(checkout).length) throw error;
    await recordLocalMergeConflict(telemetry, checkout);
    return failed(Error('Resolve the child merge conflicts with the current stack before retrying.'));
  }
}

async function mergeStackWithGrant(provider, pr, candidate, target, assertCurrent, owner) {
  const { boss, attempt } = owner;
  const { head, tree } = candidate;
  const identity = { pr, head, tree, target };
  const grant = await boss.grant(attempt, identity);
  return provider.merge(pr, head, {
    requireFreshTarget: Boolean(grant),
    onConfirming: () => owner.onPhase?.('confirmation', { pr, trackingIssueId: owner.childId }),
    beforeMerge: async () => {
      await assertCurrent();
      await boss.markWrite(attempt, identity);
      owner.onPhase?.('merging', { pr, trackingIssueId: owner.childId });
    },
  });
}

function assertStackPR(pr, head, branch) {
  requireThat(pr, 'The child PR is no longer available.');
  requireThat(
    pr.state === 'open' && !pr.draft && !pr.auto_merge,
    'The child PR must be open and ready for integration.'
  );
  requireThat(pr.head.sha === head && pr.base.ref === branch, 'The checked child PR changed before integration.');
}

function requireUnchanged(checkout, head) {
  requireThat(checkoutHead(checkout) === head && clean(checkout), 'Verification changed the tested checkout.');
}

function changed({ checkout, base }) {
  return checkoutHead(checkout) !== base && clean(checkout);
}

function repairOutcome({ status = 'completed', summary } = {}) {
  return { status, summary };
}

function revertIntegrations({ checkout, base }, revisions) {
  try {
    for (let revision = base; revisions.size; revision = git(checkout, 'rev-parse', revision + '^1')) {
      if (revisions.delete(revision)) git(checkout, 'revert', '--no-edit', '-m', '1', revision);
    }
  } catch (error) {
    return failed(error);
  }
}

function stackFactoryIdentity(service) {
  return {
    revision: service.runtimeIdentity?.revision ?? runtimeInfo(service).revision,
    protocol: stackedFactoryProtocol,
  };
}

export async function executeStackedWork(flows, ctx, detach) {
  const run = new StackedWork(flows, ctx, detach);
  try {
    await run.initialize();
    const verification = await runStackedMaster(run.children, run, stackedFactoryProtocol);
    return run.complete(verification);
  } catch (error) {
    run.retainLiveProof(error.liveProofRequirements);
    run.report.failure = redactValue(error.message);
    if (error.code === 'STACK_VERIFICATION_FAILED') return run.withhold();
    run.save();
    error.evidence = [...(error.evidence ?? []), ...run.evidenceFiles()];
    error.liveProofRequirements = run.report.liveProofRequirements;
    throw error;
  }
}

class StackedWork {
  constructor(flows, ctx, detach) {
    this.flows = flows;
    this.detach = detach;
    this.ctx = { ...ctx, onPhase: ctx.onPhase ?? (() => {}) };
    this.service = flows.service;
    this.root = this.service.root;
    this.options = flows.deliveryOptions;
    this.execute = this.options.execute || executeCommand;
    this.verify = this.options.verifyStack || runStackVerification;
    this.nightRun = Boolean(ctx.attempt.nightRunId);
    this.target = deliveryTarget(ctx.flow);
    this.folder = join(this.root, attemptDirectory, ctx.attempt.id);
    this.path = join(this.folder, 'stacked-run.json');
    this.children = [];
    this.report = {
      factory: stackFactoryIdentity(this.service),
      target: this.target.branch,
      children: this.children,
      suites: [],
      removals: [],
    };
    this.childWorkspaces = new Map();
    this.retainedWork = new Map();
    this.liveProofRequirements = new Map();
    this.stackId = ctx.attempt.id;
    mkdirSync(this.folder, { recursive: true });
  }

  async initialize() {
    requireThat(this.target.branch, 'Stacked Work needs a selected delivery target.');
    const { branch, remote } = this.target;
    const provider = this.flows.deliveryProvider(this.ctx.flow);
    assertFlowRemote({ checkout: this.root }, remote, provider.config.repository);
    assertFlowRemote({ checkout: this.root }, remote, provider.config.repository, 'fetch');
    requireThat(provider.credentials, 'Stacked Master delivery requires configured GitHub App credentials.');
    await provider.credentials.session();
    const base = fetchBranch(this.root, remote, branch);
    this.children = await stackChildren(this.flows, this.ctx.issue, this.ctx.flow, base);
    this.report.children = this.children;
    this.service.guard(this.root, { id: this.ctx.attempt.id, issues: [this.ctx.issue.id] }, 'implement', base);
    this.comparisonTarget = base;
    const saved = this.ctx.flow.workspace;
    if (saved) this.resumeStack(saved, base);
    else {
      this.stack = workspace(this.root, 'stack-', this.stackId, base);
      await this.ctx.onWorkspace(this.stack);
      await requireOpenDeliveryIssues(this.service, this.ctx);
      await this.command(this.stack.checkout, 'stack-start', 'git', [
        'push',
        remote,
        `--force-with-lease=refs/heads/${this.stack.branch}:`,
        `${base}:refs/heads/${this.stack.branch}`,
      ]);
    }
    this.report.base = this.stack.base;
    this.report.comparisonTarget = base;
    this.report.branch = this.stack.branch;
    this.save();
  }

  resumeStack(saved, base) {
    const origin = this.ctx.block.attempts.find(({ id }) => saved.branch === 'codex/stack-' + id);
    requireThat(this.ctx.continuing && origin, 'Retry the Work attempt that created the saved stack.');
    requireSavedCheckout(saved, saved.branch, join(this.root, namespace, 'stack-' + origin.id));
    this.stack = saved;
    this.stackId = origin.id;
    this.resumeStackHistory(base);
  }

  resumeStackHistory(base) {
    const saved = this.stack;
    const local = checkoutHead(saved.checkout);
    const remote = remoteRevision(saved.checkout, this.target.remote, saved.branch);
    if (base !== saved.base) return this.resumeAgainstAdvancedTarget(local, remote, base);
    if (![local, remote].every((head) => head === base)) return this.resumeIntegratedStack(local, remote);
    for (const child of this.children) this.retainChildWork(child, base);
  }

  resumeAgainstAdvancedTarget(local, remote, target) {
    const { base, branch, checkout } = this.stack;
    const previous = retainedStackReport(this.ctx.block, branch, remote);
    requireThat(previous, 'The delivery target has advanced. Only a fully integrated saved stack can be reconciled.');
    requireThat(
      git(checkout, 'merge-base', target, base) === base && git(checkout, 'merge-base', target, local) === target,
      'The delivery target has advanced. Merge the current delivery target into the saved stack before retrying.'
    );
    this.retainIntegratedStack(local, remote, previous);
  }

  resumeIntegratedStack(local, remote) {
    const previous = retainedStackReport(this.ctx.block, this.stack.branch, remote);
    if (!previous) return this.resumePartialStack(local, remote);
    this.retainIntegratedStack(local, remote, previous);
  }

  retainIntegratedStack(local, remote, previous) {
    if (previous.decision && this.resumeDecision(local, remote, previous)) return;
    const retained = previous.children.filter((child) => child.status !== 'detached' || child.integration);
    requireThat(
      sameIntegratedChildren(retained, this.children),
      'The stack membership, dependencies or child proof changed.'
    );
    requireThat(git(this.stack.checkout, 'merge-base', local, remote) === remote, 'The saved stack history diverged.');
    this.children = previous.children;
    this.report.children = this.children;
    this.retainLiveProof(previous.liveProofRequirements);
  }

  resumeDecision(local, remote, previous) {
    const { original, head, removed, probes } = previous.decision;
    const retained = previous.children.filter((child) => child.integration && !removed.includes(child.id));
    if (!sameIntegratedChildren(retained, this.children)) return false;
    requireThat(
      original === remote && [original, head].includes(local),
      'The saved detachment decision no longer matches the stack.'
    );
    const winner = probes.at(-1);
    requireThat(
      [
        winner.status === 'passed',
        winner.head === head,
        git(this.stack.checkout, 'rev-parse', head + '^{tree}') === winner.tree,
      ].every(Boolean),
      'The retained removal candidate changed.'
    );
    this.report.decision = previous.decision;
    this.children = retained;
    this.report.children = retained;
    this.retainLiveProof(previous.liveProofRequirements);
    this.save();
    if (local === original) this.promote(head);
    return true;
  }

  resumePartialStack(local, remote) {
    const { checkout, branch, base } = this.stack;
    const previous = partialStackReport(this.ctx.block, branch, checkout, base, local, remote);
    requireThat(previous, 'The remote stack differs from the retained assembled candidate.');
    const attached = previous.children.filter(({ status }) => status !== 'detached').map(({ id }) => id);
    requireThat(
      JSON.stringify(attached) === JSON.stringify(this.children.map(({ id }) => id)),
      'The stack membership changed before the partial stack could resume.'
    );
    const integrated = new Map(
      previous.children.filter(({ status }) => status === 'integrated').map((child) => [child.id, child])
    );
    this.children = this.children.map((child) => integrated.get(child.id) ?? child);
    this.report.children = this.children;
    this.retainLiveProof(previous.liveProofRequirements);
    for (const child of this.children) {
      if (child.status === 'queued') this.retainChildWork(child, base, remote);
    }
  }

  retainChildWork(child, base, stackParent) {
    const name = 'stack-child-' + this.stackId + '-' + child.id;
    const checkout = join(this.root, namespace, name);
    if (!existsSync(checkout)) return;
    const flow = this.flows.read(this.flows.selected(child.id));
    const attempt = retainedChildAttempt(flow, this.ctx.issue.id, base, child.title, this.nightRun);
    this.retainLiveProof(attempt.result?.liveProofRequirements);
    if (this.rememberDeferredInput(child, attempt)) return;
    const saved = attempt.stackedWorkspace;
    requireSavedCheckout(saved, 'codex/' + name, checkout);
    this.childWorkspaces.set(child.id, saved);
    this.keepCompletedWork(child, attempt, checkout, stackParent);
  }

  rememberDeferredInput(child, attempt) {
    if (!this.nightRun || !childNeedsInput(attempt)) return false;
    this.retainedWork.set(child.id, deferChildInput(child, attempt));
    return true;
  }

  keepCompletedWork(child, attempt, checkout, stackParent) {
    if (attempt.status !== 'completed') return;
    const verified = checkedWork(attempt, checkout, stackParent);
    requireThat(verified.status === 'passed', `${child.title}: ${verified.summary}`);
    this.retainedWork.set(child.id, verified);
  }

  save() {
    writeJson(this.path, this.report);
  }

  retainLiveProof(requirements = []) {
    if (!requirements.length) return;
    for (const requirement of requirements)
      this.liveProofRequirements.set(liveProofRequirementKey(requirement), requirement);
    this.report.liveProofRequirements = [...this.liveProofRequirements.values()];
  }

  retainAttemptLiveProof(attempt) {
    this.retainLiveProof(attempt?.result?.liveProofRequirements);
  }

  liveProof() {
    const { liveProofRequirements } = this.report;
    const { checkout } = this.stack;
    const candidate = { head: checkoutHead(checkout), tree: tree(checkout) };
    const statuses = groupLiveProofSummary(
      this.flows.selected(this.ctx.issue.id),
      this.ctx.flow,
      candidate,
      this.root,
      liveProofRequirements
    );
    if (statuses.length) this.report.liveProof = statuses;
    return liveProofRequirements ? { liveProofRequirements } : {};
  }

  evidenceFiles() {
    const result = { key: 'stackedRun', label: 'Stacked Master run', ...artifact(this.path) };
    const outcomes = this.children.flatMap(({ firstIntegration, focused }) => [firstIntegration, focused]);
    const paths = new Set([...outcomes, ...this.report.suites].map((outcome) => outcome?.log).filter(Boolean));
    return [
      result,
      ...[...paths].filter(existsSync).map((path) => ({
        ...artifact(path),
        label: 'Stack verification log',
      })),
    ];
  }

  head() {
    this.ctx.signal.throwIfAborted();
    return checkoutHead(this.stack.checkout);
  }

  command(checkout, label, command, args) {
    return this.execute({
      command,
      args,
      cwd: checkout,
      log: join(this.folder, label + '.log'),
      signal: this.ctx.signal,
      onProgress: this.ctx.onProgress,
    });
  }

  childWorkspace(child, base) {
    const saved = this.childWorkspaces.get(child.id);
    if (saved) return saved;
    if (flowWorkspace(this.service, this.flows.read(this.flows.selected(child.id)))) return null;
    const created = workspace(this.root, 'stack-child-', this.stackId + '-' + child.id, base);
    this.childWorkspaces.set(child.id, created);
    return created;
  }

  work(child, base, failure) {
    this.ctx.signal.throwIfAborted();
    const retained = failure ? undefined : this.retainedWork.get(child.id);
    return retained ? Promise.resolve(retained) : this.runChildWork(child, base, failure);
  }

  reportChildWork(child, failure) {
    this.ctx.onPhase(failure ? 'repair' : 'implementation', { trackingIssueId: child.id });
  }

  async runChildWork(child, base, failure) {
    const workspace = this.childWorkspace(child, base);
    if (!workspace) return ineligibleCheckout(child);
    const checkout = { ...workspace, base };
    this.reportChildWork(child, failure);
    const result = await this.flows.runStackChild(this.ctx.issue.id, child.id, checkout, failure, this.ctx.signal);
    this.retainAttemptLiveProof(result);
    requireStackDecision(child, result, this.ctx.issue);
    assertSettledChild(result, child.title, this.nightRun);
    const deferred = nightInput(this.nightRun, child, result);
    if (deferred) return deferred;
    if (incompleteWork(result)) return failedWork(result);
    return checkedWork(result, checkout.checkout);
  }

  async publishChild(child, workspace) {
    const issue = this.flows.selected(child.id);
    const flow = { ...this.flows.read(issue), destination: { branch: this.stack.branch } };
    const output = await publishFlowPR(
      this.service,
      {
        ...this.ctx,
        issue,
        flow,
        input: { automaticPublication: true },
        onPhase: (code, details) => this.ctx.onPhase(code, { ...details, trackingIssueId: child.id }),
      },
      workspace,
      this.folder,
      { ...this.options, execute: this.execute, relatedIssues: [this.ctx.issue.id] }
    );
    requireThat(output.status !== 'blocked', output.summary);
    requireThat(output.result?.pr, output.summary);
    child.pr = { number: output.result.pr, url: output.result.url };
    this.save();
  }

  async prepareIntegration(child, workspace, base) {
    const { checkout } = workspace;
    const conflict = await mergeStackIntoChild(
      checkout,
      () => this.command(checkout, 'merge-child-' + child.id, 'git', ['merge', '--no-edit', base]),
      this.service.telemetry
    );
    if (conflict) return conflict;
    await this.publishChild(child, workspace);
    return this.focus(child, checkout, base);
  }

  async focus(child, checkout, base) {
    const head = checkoutHead(checkout);
    const { commands, attempt } = child.repair || child.work;
    const folder = join(this.folder, 'focused-' + attempt);
    const evidence = { head, base, commands, log: join(folder, 'command.log') };
    try {
      await this.verifyCandidate({ checkout, base }, folder, commands);
    } catch (error) {
      rethrowVerification(error);
      return { ...failed(error), ...evidence };
    }
    requireUnchanged(checkout, head);
    return passed({ ...evidence, tree: tree(checkout) });
  }

  verifyCandidate(workspace, folder, commands) {
    this.ctx.onPhase('verification');
    const head = checkoutHead(workspace.checkout);
    return recoverVerification({
      ctx: this.ctx,
      workspace,
      folder,
      verify: (directory, verificationRetry) => {
        requireUnchanged(workspace.checkout, head);
        return this.verify({ ...this.ctx, verificationRetry }, workspace, directory, this.execute, commands);
      },
    });
  }

  async integrate(child) {
    const workspace = this.childWorkspaces.get(child.id);
    const { branch } = this.stack;
    const flow = { ...this.ctx.flow, destination: { branch } };
    const provider = this.flows.deliveryProvider(flow, workspace);
    const store = this.service.projectStores?.coordination;
    requireThat(store, 'Stack integration requires a Coordination store.');
    const boss = new BossDelivery(store, provider.config.repository, branch);
    return this.integrateWithBoss(child, workspace, provider, boss);
  }

  async integrateWithBoss(child, workspace, provider, boss) {
    const attempt = this.stackId + ':' + child.id;
    const { signal, onProgress } = this.ctx;
    let recovered;
    await boss.recover(attempt, async (identity) => {
      const pr = await lookupFlowPR(provider, workspace.branch, identity.pr);
      if (!pr?.merged_at) {
        assertStackPR(pr, identity.head, this.stack.branch);
        return 'unknown';
      }
      requireThat(pr.base.ref === this.stack.branch, 'The interrupted child PR target changed.');
      const { merge } = await provider.ready(pr, workspace.branch, identity.head);
      recovered = { merge, identity };
      return 'merged';
    });
    let outcome;
    try {
      const request = {
        issueId: child.id,
        issueNumber: child.issueNumber,
        blockId: 'merge',
        attempt,
        nightRunId: this.ctx.attempt.nightRunId,
      };
      await waitForBoss(
        boss,
        request,
        signal,
        (...args) => {
          this.ctx.onPhase('merge-capacity', { trackingIssueId: child.id });
          onProgress(...args);
        },
        this.ctx.waitAtCheckpoint
      );
      await boss.assertOwner(attempt, { operation: 'stack-integration', pr: child.pr?.number });
      outcome = recovered
        ? this.finishIntegration(recovered.merge, recovered.identity.target, recovered.identity)
        : await this.integrateAdmitted(child, workspace, provider, {
            boss,
            attempt,
            onPhase: this.ctx.onPhase,
            childId: child.id,
          });
      return outcome;
    } finally {
      await boss.finish(attempt, { paused: !outcome, uncertain: !outcome, result: outcome });
    }
  }

  async integrateAdmitted(child, workspace, provider, owner) {
    const base = this.head();
    const candidate = await this.prepareIntegration(child, workspace, base);
    if (candidate.status === 'failed') return candidate;
    child.focused = candidate;
    this.save();
    const { branch, checkout } = this.stack;
    const assertCurrent = async () => {
      this.ctx.signal.throwIfAborted();
      const actual = await lookupFlowPR(provider, workspace.branch, child.pr.number);
      assertStackPR(actual, candidate.head, branch);
      requireThat(
        remoteRevision(checkout, this.target.remote, branch) === base,
        'The stack changed before integration.'
      );
      await requireOpenDeliveryIssues(this.service, this.ctx, [child.id]);
    };
    await assertCurrent();
    this.service.guard(
      this.root,
      { id: this.ctx.attempt.id, issues: [child.id], worker_revision: candidate.head },
      'merge',
      base
    );
    this.ctx.onPhase('github', { pr: child.pr.number, trackingIssueId: child.id });
    const merged = await mergeStackWithGrant(provider, child.pr.number, candidate, base, assertCurrent, owner);
    return this.finishIntegration(merged, base, candidate);
  }

  finishIntegration(merged, base, candidate) {
    const { branch, checkout } = this.stack;
    const revision = fetchBranch(checkout, this.target.remote, branch);
    requireThat(
      revision === merged.revision &&
        git(checkout, 'rev-parse', revision + '^1') === base &&
        git(checkout, 'rev-parse', revision + '^{tree}') === candidate.tree,
      'The remote stack differs from the checked child integration. Final delivery is paused.'
    );
    requireThat(
      git(checkout, 'rev-parse', revision + '^2') === candidate.head,
      'The merged child head differs from the checked PR head.'
    );
    git(checkout, 'merge', '--ff-only', revision);
    return passed({ revision, base, head: candidate.head });
  }

  async suite(work = this.stack, phase = 'stack-verification') {
    const { checkout } = work;
    const head = checkoutHead(checkout);
    const folder = join(this.folder, 'suite-' + this.report.suites.length);
    const row = {
      head,
      phase,
      startedAt: new Date().toISOString(),
      status: 'running',
      log: join(folder, 'command.log'),
    };
    this.report.suites.push(row);
    this.save();
    try {
      row.tree = tree(checkout);
      row.target = this.comparisonTarget;
      const evidence = await this.verifyCandidate({ checkout, base: this.comparisonTarget }, folder);
      row.proof = attributionEvidence(row, evidence);
      requireUnchanged(checkout, head);
      return Object.assign(row, passed({ head }));
    } catch (error) {
      row.kind = failureKind(error);
      if (interruptSuite(error, row.kind)) {
        Object.assign(row, failed(error));
        throw error;
      }
      requireUnchanged(checkout, head);
      row.proof = attributionEvidence(row, error.evidence);
      return Object.assign(row, failed(error));
    } finally {
      row.finishedAt = new Date().toISOString();
      this.save();
    }
  }

  async withhold() {
    await this.publishFailedDraft();
    const liveProof = this.liveProof();
    this.save();
    return {
      status: 'blocked',
      summary: this.report.failure,
      result: { stackedDraft: this.report.finalDraft, ...liveProof },
      evidence: this.evidenceFiles(),
      artifacts: { values: {}, files: { proof: artifact(this.path) } },
    };
  }

  async publishFailedDraft() {
    try {
      const output = await publishFlowPR(
        this.service,
        { ...this.ctx, input: { automaticPublication: true } },
        this.stack,
        this.folder,
        { ...this.options, execute: this.execute, stackedDraft: true }
      );
      requireThat(output.result?.pr, output.summary);
      this.report.finalDraft = output.result;
      await this.ctx.onWorkspace(output.workspace);
    } catch (error) {
      this.report.finalDraftFailure = redactValue(error.message);
    }
  }

  async repairStack(failure) {
    const work = workspace(this.root, 'stack-repair-', this.ctx.attempt.id, this.head());
    const evidence = join(work.checkout, '.issues/evidence');
    mkdirSync(evidence, { recursive: true });
    const log = join(evidence, 'stack-suite.log');
    copyFileSync(failure.log, log);
    const repair = await this.runRepair(work, failure.summary, log);
    if (repair.status !== 'completed' || !changed(work)) return;
    const outcome = await this.suite(work, 'stack-repair-recheck');
    if (outcome.status === 'passed') this.promote(outcome.head);
    return outcome;
  }

  async runRepair(work, summary, log) {
    this.ctx.onPhase('repair');
    const repair = { checkout: work.checkout, startedAt: new Date().toISOString(), status: 'running' };
    this.report.repair = repair;
    this.save();
    try {
      const result = await this.flows.repairStackWork(this.ctx, work, { summary, log });
      this.retainAttemptLiveProof(result);
      return Object.assign(repair, repairOutcome(result));
    } catch (error) {
      Object.assign(repair, failed(error));
      throw error;
    } finally {
      repair.finishedAt = new Date().toISOString();
      this.save();
    }
  }

  trialBaseline() {
    const name = this.ctx.attempt.id + '-' + this.report.suites.length;
    return this.suite(workspace(this.root, 'stack-baseline-', name, this.head()), 'stack-baseline');
  }

  async prepareDetachment(initial, outcome, group, probes) {
    const master = this.flows.selected(this.ctx.issue.id);
    const current = await stackChildren(this.flows, master, this.ctx.flow, this.comparisonTarget);
    const integrated = this.children.filter(({ status }) => status === 'integrated');
    requireThat(
      sameIntegratedChildren(integrated, current),
      'Stack membership or dependencies changed during attribution.'
    );
    const { checkout, branch } = this.stack;
    const { remote } = this.target;
    requireThat(
      remoteRevision(checkout, remote, branch) === initial.head,
      'The remote stack moved during attribution.'
    );
    requireThat(
      remoteRevision(checkout, remote, this.target.branch) === this.comparisonTarget,
      'The delivery target moved during attribution.'
    );
    await requireOpenDeliveryIssues(
      this.service,
      this.ctx,
      integrated.map(({ id }) => id)
    );
    this.ctx.signal.throwIfAborted();
    requireUnchanged(checkout, initial.head);
    this.report.decision = { original: initial.head, head: outcome.head, removed: group.map(({ id }) => id), probes };
    this.save();
  }

  async tryRemoval(children) {
    const record = { children: children.map(({ id }) => id) };
    this.report.removals.push(record);
    const outcome = await this.verifyRemoval(children);
    Object.assign(record, outcome);
    this.save();
    return outcome;
  }

  async verifyRemoval(children) {
    const work = workspace(
      this.root,
      'stack-trial-',
      this.ctx.attempt.id + '-' + this.report.removals.length,
      this.head()
    );
    const revisions = new Set(children.map(({ integration }) => integration.revision));
    const conflict = revertIntegrations(work, revisions);
    if (conflict) return conflict;
    return this.suite(work, 'detachment-recheck');
  }

  promote(head) {
    git(this.stack.checkout, 'merge', '--ff-only', head);
  }

  complete(verification) {
    requireThat(verification.head === this.head(), 'The stack changed after the full suite.');
    const attached = this.children.filter(({ status }) => status === 'integrated');
    const path = join(this.folder, 'sub-issue-proof.json');
    writeJson(
      path,
      attached.map(({ id, focused, pr }) => ({
        id,
        status: 'passed',
        observation: `PR #${pr.number} (${pr.url}) passed focused checks against ${focused.base}. The assembled stack passed its full suite.`,
      }))
    );
    const liveProof = this.liveProof();
    this.save();
    return {
      summary: 'The assembled stack passed its full suite.',
      workspace: this.stack,
      evidence: [
        ...this.evidenceFiles(),
        { ...artifact(path), key: 'subIssueProof', label: 'Stacked sub-issue proof' },
      ],
      artifacts: { values: {}, files: { subIssueProof: artifact(path), proof: artifact(this.path) } },
      result: {
        ...liveProof,
        head: verification.head,
        tree: tree(this.stack.checkout),
        base: this.comparisonTarget,
        stackedVerification: {
          head: verification.head,
          target: this.comparisonTarget,
          children: attached.map(({ id }) => id),
          contributions: Object.fromEntries(
            attached.map(({ id, integration: { base, revision } }) => [id, { base, revision }])
          ),
        },
      },
    };
  }
}
