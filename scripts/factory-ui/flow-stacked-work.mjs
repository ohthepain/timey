import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './activity.mjs';
import { digest, git, requireThat, writeJson } from './common.mjs';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { assertFlowRemote, lookupFlowPR, publishFlowPR } from './flow-delivery.mjs';
import { executeCommand } from './flow-executor.mjs';
import { flowIssueDependencies } from './flow-issue-dependencies.mjs';
import { groupLiveProofSummary, liveProofRequirementKey } from './flow-live-proof.mjs';
import { runStackVerification } from './flow-verification.mjs';
import { groupChildren } from './issue-group.mjs';
import { runtimeInfo } from './runtime.mjs';
import { readStackReport, runStackedMaster, stackedFactoryProtocol } from './stacked-master.mjs';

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

function stackCheckEvidence(evidence = []) {
  return evidence.map((file) => (file.sha256 || !existsSync(file.path) ? file : { ...file, ...artifact(file.path) }));
}

function retainedStackReport(block, branch, head) {
  const matches = (report) => report?.branch === branch && report.suites[0]?.head === head;
  for (const attempt of [...block.attempts].reverse()) {
    const report = readStackReport(attempt);
    if (matches(report)) return report;
  }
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

function assertSettledChild(result, title) {
  requireThat(
    !result?.input && !['running', 'stopping', 'uncertain'].includes(result?.status),
    `${title} has an unresolved Work attempt. Inspect the saved issue before continuing.`
  );
}

function retainedChildAttempt(flow, masterId, base, title) {
  const block = flow.blocks.find(({ kind }) => kind === 'work');
  requireThat(block, `${title} has no Work block for its saved checkout.`);
  const attempt = latestCurrentAttempt(block);
  assertSettledChild(attempt, title);
  requireThat(attempt?.stackedChildOf === masterId, `${title} has a checkout without matching saved Work.`);
  requireThat(attempt.stackedWorkspace?.base === base, `${title} has a checkout from a different stack base.`);
  return attempt;
}

function failedWork(result) {
  return { status: 'failed', summary: result?.summary || 'Work did not complete.', ...childWorkEvidence(result) };
}

function childWorkEvidence(attempt = {}) {
  const { head, tree, base, threadId, turnId } = attempt.result ?? {};
  return { attempt: attempt.id, head, tree, base, threadId, turnId, evidence: attempt.evidence };
}

function checkedWork(result, checkout) {
  const head = checkoutHead(checkout);
  const { head: reported, focusedTests: commands = [] } = result.result;
  const evidence = childWorkEvidence(result);
  if (head !== reported || !commands.length || !clean(checkout))
    return {
      ...failed(Error('Work needs a clean committed candidate and at least one passing focused command.')),
      ...evidence,
    };
  return passed({ ...evidence, head, commands });
}

function mergeStackIntoChild(checkout, base) {
  requireThat(clean(checkout), 'The child checkout changed after Work.');
  try {
    git(checkout, 'merge', '--no-edit', base);
  } catch (error) {
    if (!git(checkout, 'diff', '--name-only', '--diff-filter=U')) throw error;
    return failed(Error('Resolve the child merge conflicts with the current stack before retrying.'));
  }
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

function factoryProtocolRequirement(content) {
  return content.match(/^## Requires Factory protocol[ \t]*\r?\n(?:[ \t]*\r?\n)*([^\r\n]+)/m)?.[1].trim();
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
    this.ctx = ctx;
    this.service = flows.service;
    this.root = this.service.root;
    this.options = flows.deliveryOptions;
    this.execute = this.options.execute || executeCommand;
    this.verify = this.options.verifyStack || runStackVerification;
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
    const saved = this.ctx.flow.workspace;
    if (saved) this.resumeStack(saved, base);
    else {
      this.stack = workspace(this.root, 'stack-', this.stackId, base);
      await this.ctx.onWorkspace(this.stack);
      await this.command(this.stack.checkout, 'stack-start', 'git', [
        'push',
        remote,
        `--force-with-lease=refs/heads/${this.stack.branch}:`,
        `${base}:refs/heads/${this.stack.branch}`,
      ]);
    }
    this.report.base = base;
    this.report.branch = this.stack.branch;
    this.save();
  }

  resumeStack(saved, base) {
    const origin = this.ctx.block.attempts.find(({ id }) => saved.branch === 'codex/stack-' + id);
    requireThat(this.ctx.continuing && origin, 'Retry the Work attempt that created the saved stack.');
    requireSavedCheckout(saved, saved.branch, join(this.root, namespace, 'stack-' + origin.id));
    requireThat(base === saved.base, 'The delivery target has advanced. Reconcile it before retrying Stacked Work.');
    this.stack = saved;
    this.stackId = origin.id;
    const local = checkoutHead(saved.checkout);
    const remote = remoteRevision(saved.checkout, this.target.remote, saved.branch);
    if (![local, remote].every((head) => head === base)) return this.resumeIntegratedStack(local, remote);
    for (const child of this.children) this.retainChildWork(child, base);
  }

  resumeIntegratedStack(local, remote) {
    const previous = retainedStackReport(this.ctx.block, this.stack.branch, remote);
    requireThat(previous, 'The remote stack differs from the retained assembled candidate.');
    requireThat(
      sameIntegratedChildren(previous.children, this.children),
      'The stack membership, dependencies or child proof changed.'
    );
    requireThat(git(this.stack.checkout, 'merge-base', local, remote) === remote, 'The saved stack history diverged.');
    this.children = previous.children;
    this.report.children = this.children;
    this.retainLiveProof(previous.liveProofRequirements);
  }

  retainChildWork(child, base) {
    const name = 'stack-child-' + this.stackId + '-' + child.id;
    const checkout = join(this.root, namespace, name);
    if (!existsSync(checkout)) return;
    const flow = this.flows.read(this.flows.selected(child.id));
    const attempt = retainedChildAttempt(flow, this.ctx.issue.id, base, child.title);
    this.retainLiveProof(attempt.result?.liveProofRequirements);
    const saved = attempt.stackedWorkspace;
    requireSavedCheckout(saved, 'codex/' + name, checkout);
    this.childWorkspaces.set(child.id, saved);
    if (attempt.status !== 'completed') return;
    const verified = checkedWork(attempt, checkout);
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
    const existing =
      this.flows.read(this.flows.selected(child.id)).workspace ?? this.service.lifecycleRuns?.[child.id]?.chatCheckout;
    requireThat(!existing, `${child.title} already has a checkout. Reconcile it before starting the stack.`);
    const created = workspace(this.root, 'stack-child-', this.stackId + '-' + child.id, base);
    this.childWorkspaces.set(child.id, created);
    return created;
  }

  work(child, base, failure) {
    this.ctx.signal.throwIfAborted();
    const retained = failure ? undefined : this.retainedWork.get(child.id);
    return retained ? Promise.resolve(retained) : this.runChildWork(child, base, failure);
  }

  async runChildWork(child, base, failure) {
    const checkout = { ...this.childWorkspace(child, base), base };
    const result = await this.flows.runStackChild(this.ctx.issue.id, child.id, checkout, failure, this.ctx.signal);
    this.retainAttemptLiveProof(result);
    assertSettledChild(result, child.title);
    if (result?.status !== 'completed' || !result.result) return failedWork(result);
    return checkedWork(result, checkout.checkout);
  }

  async publishChild(child, workspace) {
    const issue = this.flows.selected(child.id);
    const flow = { ...this.flows.read(issue), destination: { branch: this.stack.branch } };
    const output = await publishFlowPR(
      this.service,
      { ...this.ctx, issue, flow, input: { automaticPublication: true } },
      workspace,
      this.folder,
      { ...this.options, execute: this.execute }
    );
    requireThat(output.status !== 'blocked', output.summary);
    requireThat(output.result?.pr, output.summary);
    child.pr = { number: output.result.pr, url: output.result.url };
    this.save();
  }

  async prepareIntegration(child, workspace, base) {
    const { checkout } = workspace;
    const conflict = mergeStackIntoChild(checkout, base);
    if (conflict) return conflict;
    await this.publishChild(child, workspace);
    child.focused = await this.focus(child, checkout, base);
    return child.focused;
  }

  async focus(child, checkout, base) {
    const head = checkoutHead(checkout);
    const { commands, attempt } = child.repair || child.work;
    const folder = join(this.folder, 'focused-' + attempt);
    const check = { attempt, head, base, commands, log: join(folder, 'command.log') };
    try {
      const evidence = await this.verify(this.ctx, { checkout, base }, folder, this.execute, commands);
      requireUnchanged(checkout, head);
      return passed({ ...check, tree: tree(checkout), evidence: stackCheckEvidence(evidence) });
    } catch (error) {
      if (!error.verificationFailure) throw error;
      return { ...failed(error), ...check, evidence: stackCheckEvidence(error.evidence) };
    }
  }

  async integrate(child) {
    const workspace = this.childWorkspaces.get(child.id);
    const base = this.head();
    const candidate = await this.prepareIntegration(child, workspace, base);
    if (candidate.status === 'failed') return candidate;
    this.save();
    const { branch, checkout } = this.stack;
    const flow = { ...this.ctx.flow, destination: { branch } };
    const provider = this.flows.deliveryProvider(flow, workspace);
    const assertCurrent = async () => {
      this.ctx.signal.throwIfAborted();
      const actual = await lookupFlowPR(provider, workspace.branch, child.pr.number);
      assertStackPR(actual, candidate.head, branch);
      requireThat(
        remoteRevision(checkout, this.target.remote, branch) === base,
        'The stack changed before integration.'
      );
    };
    await assertCurrent();
    this.service.guard(
      this.root,
      { id: this.ctx.attempt.id, issues: [child.id], worker_revision: candidate.head },
      'merge',
      base
    );
    const merged = await provider.merge(child.pr.number, candidate.head, { beforeMerge: assertCurrent });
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
      const evidence = await this.verify(this.ctx, { checkout, base: this.stack.base }, folder, this.execute);
      row.evidence = stackCheckEvidence(evidence);
      requireUnchanged(checkout, head);
      return Object.assign(row, passed({ head }));
    } catch (error) {
      if (!error.verificationFailure) {
        Object.assign(row, failed(error));
        throw error;
      }
      row.evidence = stackCheckEvidence(error.evidence);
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
      this.ctx.attempt.id + '-' + this.report.suites.length,
      this.head()
    );
    const revisions = new Set(children.map(({ integration }) => integration.revision));
    const conflict = revertIntegrations(work, revisions);
    if (conflict) return conflict;
    const outcome = await this.suite(work, 'detachment-recheck');
    if (outcome.status === 'passed') this.promote(outcome.head);
    return outcome;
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
        base: this.stack.base,
        stackedVerification: {
          head: verification.head,
          target: this.stack.base,
          children: attached.map(({ id }) => id),
          contributions: Object.fromEntries(
            attached.map(({ id, integration: { base, revision } }) => [id, { base, revision }])
          ),
        },
      },
    };
  }
}
