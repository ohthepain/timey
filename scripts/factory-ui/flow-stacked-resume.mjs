import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git, requireThat } from './common.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { childWorkEvidence, readStackReport } from './stacked-master.mjs';

export const stackNamespace = '.issues/issue-work';
export const stackReportPath = (root, id) => join(root, '.issues/factory-ui/flow-evidence', id, 'stacked-run.json');

const head = (checkout) => git(checkout, 'rev-parse', 'HEAD');
const commonDir = (checkout) => realpathSync(git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir'));

const pendingGitOperations = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
];

function requireRevision(label, expected, actual) {
  requireThat(actual === expected, `${label} revision mismatch. Expected ${expected}, found ${actual || '(missing)'}.`);
}

function validateCheckout(root, work, checkout, branch) {
  requireThat(existsSync(checkout), `Retained checkout missing at ${checkout}. Expected branch ${branch}.`);
  const paths = [realpathSync(checkout), work.checkout, git(checkout, 'rev-parse', '--show-toplevel')];
  requireThat(
    paths.every((path) => path === checkout),
    `Retained checkout path mismatch. Expected ${checkout}, found ${paths[0]}; saved path ${work.checkout}; Git root ${paths[2]}.`
  );
  requireThat(
    commonDir(root) === commonDir(checkout),
    `Retained checkout ${checkout} belongs to a different repository.`
  );
  const actual = git(checkout, 'branch', '--show-current');
  requireThat(
    actual === branch && work.branch === branch,
    `Retained checkout ${checkout} branch mismatch. Expected ${branch}, found ${actual || '(detached HEAD)'}; saved branch ${work.branch}.`
  );
  const changes = git(checkout, 'status', '--porcelain', '--untracked-files=all');
  requireThat(!changes, `Retained checkout ${checkout} is dirty on ${branch}: ${changes.replaceAll('\n', ', ')}.`);
  const operation = pendingGitOperations.find((name) =>
    existsSync(resolve(checkout, git(checkout, 'rev-parse', '--git-path', name)))
  );
  requireThat(!operation, `Retained checkout ${checkout} on ${branch} has a pending Git operation (${operation}).`);
  return head(checkout);
}

function journal(root, attempt) {
  if (attempt.evidence?.some(({ key }) => key === 'stackedRun')) return readStackReport(attempt);
  const path = stackReportPath(root, attempt.id);
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
}

export function retainedInitialWorkspace(root, ctx) {
  const attempts = ctx.block.attempts.filter(({ id }) => id !== ctx.attempt.id);
  for (const attempt of attempts.toReversed()) {
    const report = journal(root, attempt);
    if (report?.initialWorkspace) return report.initialWorkspace;
  }
}

const checkpointBranch = (report) => report?.branch ?? report?.initialWorkspace?.branch;

function stackCheckpoint(root, attempts, branch) {
  for (const attempt of attempts.toReversed()) {
    const report = journal(root, attempt);
    if (checkpointBranch(report) === branch) return report;
  }
}

const activeRows = (children) => children.filter(({ status }) => status !== 'detached');
const scope = (children) => JSON.stringify(children.map(({ id, dependencies }) => [id, dependencies.toSorted()]));

function resumeChild(row, child) {
  if (row.status === 'detached') return row;
  if (row.status === 'integrated') {
    requireThat(
      !child.blockedReason && child.factoryRequirement === row.factoryRequirement,
      `${child.title} no longer satisfies the admission requirements of its retained integration.`
    );
    return row;
  }
  const { blockedReason: _blockedReason, ...checkpoint } = row;
  return { ...checkpoint, ...child };
}

function resumeRows(previous, current) {
  requireThat(
    scope(activeRows(previous.children)) === scope(current),
    'The retained stack membership or dependencies changed. Reconcile the saved stack before retrying.'
  );
  const byId = new Map(current.map((row) => [row.id, row]));
  return previous.children.map((row) => resumeChild(row, byId.get(row.id)));
}

export function requireIntegratedRevision(checkout, revision, { base, head, tree }) {
  const label = `Retained integration ${revision}`;
  requireRevision(label + ' first parent', base, git(checkout, 'rev-parse', revision + '^1'));
  requireRevision(label + ' second parent', head, git(checkout, 'rev-parse', revision + '^2'));
  requireRevision(label + ' tree', tree, git(checkout, 'rev-parse', revision + '^{tree}'));
}

function integratedRevision(checkout, { focused, integration, title }) {
  requireThat(
    [focused?.status, integration.status].every((status) => status === 'passed') && integration.head === focused.head,
    `${title} has no passing focused evidence for its retained integration ${integration.revision}.`
  );
  requireIntegratedRevision(checkout, integration.revision, { ...integration, tree: focused.tree });
  return integration.revision;
}

function assembledHead(checkout, base, children) {
  const integrated = children.filter(({ integration }) => integration);
  const integrations = new Map(integrated.map((row) => [row.integration.base, row]));
  requireThat(
    integrations.size === integrated.length,
    `Retained stack ${checkout} has overlapping recorded integrations.`
  );
  let revision = base;
  while (integrations.size) {
    const row = integrations.get(revision);
    requireThat(row, `Retained stack ${checkout} has a gap in its recorded integrations after ${revision}.`);
    integrations.delete(revision);
    revision = integratedRevision(checkout, row);
  }
  return revision;
}

function childAttempt(flows, child, masterId) {
  const flow = flows.read(flows.selected(child.id));
  const block = flow.blocks.find(({ kind }) => kind === 'work');
  requireThat(block, `${child.title} has no Work block for its retained checkout.`);
  const attempt = latestCurrentAttempt(block);
  if (!attempt) return;
  requireThat(
    !attempt.input && !['running', 'stopping', 'uncertain'].includes(attempt.status),
    `${child.title} has an unresolved Work attempt ${attempt.id}. Inspect the saved issue before continuing.`
  );
  if (attempt.stackedChildOf === masterId) return attempt;
}

const resultHead = (attempt) => attempt?.result?.head;
const recordedWork = (child) => child.repair ?? child.work;
const focusedAttempt = (child) => child.focused?.attempt ?? recordedWork(child)?.attempt;

function preparedChildHead(child, attempt) {
  const focused = { attempt: focusedAttempt(child), head: child.focused?.head };
  const outcomes = [child.prepared, focused];
  return outcomes.find((record) => record?.attempt === attempt.id && record.head)?.head;
}

function expectedChildHead(child, attempt, base) {
  if (child.integration) return child.integration.head;
  return attempt ? startedChildHead(child, attempt, base) : base;
}

function startedChildHead(child, attempt, base) {
  return preparedChildHead(child, attempt) ?? resultHead(attempt) ?? base;
}

const isRepairAttempt = (attempt) => attempt?.details?.some(({ key }) => key === 'stackedRepair');

function plannedChildWorkspace(path, exists, base) {
  if (exists && base) return { ...path, base };
}

function inspectChildWorkspace(child, path, attempt, exists) {
  const base = isRepairAttempt(attempt) ? child.repairBase : child.base;
  const workspace = attempt?.stackedWorkspace ?? plannedChildWorkspace(path, exists, base);
  return { workspace, base };
}

function validatedChildHead(root, path, child, metadata, attempt) {
  const { workspace, base } = metadata;
  const { checkout, branch } = path;
  requireThat(workspace, `${child.title} has no saved workspace for retained checkout ${checkout} on ${branch}.`);
  const local = validateCheckout(root, workspace, checkout, branch);
  if (base) requireRevision(`${child.title} saved Work base at ${checkout}`, base, workspace.base);
  const expected = expectedChildHead(child, attempt, workspace.base);
  requireRevision(`${child.title} checkout ${checkout} on ${branch}`, expected, local);
}

function verifyIntegratedWork(child, attempt = {}, workspace) {
  const expected = recordedWork(child)?.attempt;
  requireThat(
    attempt.status === 'completed' && attempt.id === expected,
    `${child.title} Work attempt mismatch at ${workspace.checkout}. Expected completed attempt ${expected}, found ${attempt.id}.`
  );
}

function retainedChildWork(child, attempt, workspace) {
  if (child.integration) verifyIntegratedWork(child, attempt, workspace);
  if (attempt?.status === 'completed') return retainedChildProof(child.title, attempt);
}

function retainedChildProof(title, attempt) {
  const { focusedTests: commands = [] } = attempt.result ?? {};
  const evidence = childWorkEvidence(attempt);
  requireThat(
    evidence.head && commands.length,
    `${title} retained Work needs a committed revision and a passing focused command.`
  );
  return { status: 'passed', ...evidence, commands };
}

const recordedRepair = (child, attempt) => isRepairAttempt(attempt) || child.repair?.attempt === attempt?.id;

function restoreRetainedRepair(child, work, attempt) {
  if (child.status === 'queued') child.repair = recordedRepair(child, attempt) ? work : undefined;
}

function retainedChild(flows, ctx, child, basis, refs) {
  const { root, stackId } = basis;
  const name = 'stack-child-' + stackId + '-' + child.id;
  const checkout = join(root, stackNamespace, name);
  const branch = 'codex/' + name;
  const exists = existsSync(checkout);
  const attempt = childAttempt(flows, child, ctx.issue.id);
  const path = { checkout, branch };
  const metadata = inspectChildWorkspace(child, path, attempt, exists);
  if (![metadata.workspace, exists, refs.has(branch), child.integration].some(Boolean)) return;
  validatedChildHead(root, path, child, metadata, attempt);
  const work = retainedChildWork(child, attempt, metadata.workspace);
  restoreRetainedRepair(child, work, attempt);
  return {
    workspace: metadata.workspace,
    liveProofRequirements: attempt?.result?.liveProofRequirements,
    work,
  };
}

function recoveryChild({ focused, pr, integration }, expected) {
  return [!integration, pr, focused?.status === 'passed', focused?.base === expected].every(Boolean);
}

function matchesMerge(pr, candidate, branch, revision) {
  if (!pr?.merged_at) return false;
  return [pr.merge_commit_sha === revision, pr.base.ref === branch, pr.head.sha === candidate.head].every(Boolean);
}

async function reconcileRemoteMerge(flows, ctx, basis, remoteHead, io) {
  const { stack, expected, children, retained } = basis;
  const child = children.find((row) => recoveryChild(row, expected));
  if (!child) return;
  const record = retained.get(child.id);
  if (!record) return;
  const provider = flows.deliveryProvider({ ...ctx.flow, destination: { branch: stack.branch } }, record.workspace);
  const pr = await lookupFlowPR(provider, record.workspace.branch, child.pr.number);
  if (!matchesMerge(pr, child.focused, stack.branch, remoteHead)) return;
  const { checkout } = stack;
  const fetched = await io.fetchBranch(checkout, io.target.remote, stack.branch);
  requireRevision(`Remote stack ${stack.branch}`, remoteHead, fetched);
  requireIntegratedRevision(checkout, remoteHead, child.focused);
  child.status = 'integrated';
  child.integration = { status: 'passed', revision: remoteHead, base: expected, head: child.focused.head };
  return remoteHead;
}

function originOf(ctx, stack, attempts) {
  const origin = attempts.find(({ id }) => stack.branch === 'codex/stack-' + id);
  requireThat(
    ctx.continuing && origin,
    `Retry the Work attempt that created retained stack branch ${stack.branch} at ${stack.checkout}.`
  );
  return origin.id;
}

function verifyPrevious({ stack, previous }, target) {
  if (!previous) return;
  requireRevision(`Retained stack ${stack.branch} base`, stack.base, previous.base ?? previous.initialWorkspace?.base);
  requireThat(
    previous.target === target.branch,
    `Retained stack delivery target mismatch. Expected ${previous.target}, found ${target.branch}.`
  );
}

function stackBasis(flows, ctx, base, target, stack) {
  const root = realpathSync(flows.service.root);
  const attempts = ctx.block.attempts.filter(({ id }) => id !== ctx.attempt.id);
  const stackId = originOf(ctx, stack, attempts);
  const checkout = join(root, stackNamespace, 'stack-' + stackId);
  const previous = stackCheckpoint(root, attempts, stack.branch);
  const create = !ctx.flow.workspace && !existsSync(checkout);
  if (create) requireUncreatedCheckout(root, checkout, stack, previous);
  const local = create ? base : validateCheckout(root, stack, checkout, 'codex/stack-' + stackId);
  requireRevision(`Delivery target ${target.branch}`, stack.base, base);
  const basis = { root, stackId, stack, previous, local, create };
  verifyPrevious(basis, target);
  return basis;
}

function requireUncreatedCheckout(root, checkout, stack, previous) {
  requireThat(
    stack.checkout === checkout && unpublished(previous),
    `Retained checkout missing at ${checkout}. Expected branch ${stack.branch}.`
  );
  const branches = git(root, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + stack.branch).split('\n');
  requireThat(
    !branches.includes('refs/heads/' + stack.branch),
    `Retained branch ${stack.branch} exists without its checkout at ${checkout}.`
  );
}

function retainedChildren(flows, ctx, basis, children) {
  const pattern = 'refs/heads/codex/stack-child-' + basis.stackId + '-*';
  const refs = new Set(git(basis.root, 'for-each-ref', '--format=%(refname:short)', pattern).split('\n'));
  return new Map(
    children.flatMap((child) => {
      const record = retainedChild(flows, ctx, child, basis, refs);
      return record ? [[child.id, record]] : [];
    })
  );
}

async function remoteState(flows, ctx, basis, io) {
  const { stack, previous, expected } = basis;
  const remote = await checkedRemoteRevision(basis, io);
  if (remote === expected) return { expected };
  if (!remote && unpublished(previous)) {
    requireRevision(`Unpublished stack ${stack.branch}`, stack.base, expected);
    return { expected, bootstrap: true };
  }
  return mergeState(flows, ctx, basis, remote, io);
}

async function checkedRemoteRevision({ root, stack, create }, io) {
  const remote = await io.remoteRevision(create ? root : stack.checkout, io.target.remote, stack.branch);
  if (create) requireRevision(`Uncreated remote stack ${stack.branch}`, '', remote);
  return remote;
}

function unpublished(previous) {
  if (!previous) return false;
  const ready = previous.remoteReady ?? Boolean(previous.branch);
  return !ready && !recordedBasePush(previous);
}

function recordedBasePush(report) {
  const lease = `--force-with-lease=refs/heads/${checkpointBranch(report)}:`;
  return report.gitOperations?.some(
    ({ operation, args, exitStatus }) => operation === 'push' && args.includes(lease) && exitStatus === 0
  );
}

async function mergeState(flows, ctx, basis, remote, io) {
  const recovered = remote ? await reconcileRemoteMerge(flows, ctx, basis, remote, io) : undefined;
  requireRevision(`Remote stack ${basis.stack.branch}`, recovered ?? basis.expected, remote);
  return { expected: recovered, fastForward: basis.local === basis.expected ? recovered : undefined };
}

function suiteBase({ previous, expected, children }) {
  if (!previous) return;
  if (activeRows(children).some(({ status }) => status !== 'integrated')) return;
  const suiteHeads = [previous.suiteBase, ...previous.suites.map(({ head }) => head)];
  if (suiteHeads.includes(expected)) return expected;
}

function isAncestor(checkout, ancestor, revision) {
  try {
    return git(checkout, 'merge-base', '--is-ancestor', ancestor, revision) === '';
  } catch (error) {
    if (error.status !== 1) throw error;
    return false;
  }
}

function verifyLocalRevision({ stack, local }, remote, repairBase) {
  if (remote.fastForward) return;
  if (repairBase && isAncestor(stack.checkout, repairBase, local)) return;
  requireRevision(`Retained stack checkout ${stack.checkout} on ${stack.branch}`, remote.expected, local);
}

export async function reconcileStack(flows, ctx, current, base, workspace, io) {
  const basis = stackBasis(flows, ctx, base, io.target, workspace);
  const { stack, stackId, previous } = basis;
  const children = previous ? resumeRows(previous, current) : current;
  const expected = assembledHead(stack.checkout, base, children);
  const retained = retainedChildren(flows, ctx, basis, children);
  const checkpoint = { ...basis, children, expected, retained };
  const remote = await remoteState(flows, ctx, checkpoint, io);
  const repairBase = suiteBase(checkpoint);
  verifyLocalRevision(basis, remote, repairBase);
  return {
    stack,
    create: basis.create,
    children,
    retained,
    stackId,
    fastForward: remote.fastForward,
    bootstrap: remote.bootstrap,
    suiteBase: repairBase,
    liveProofRequirements: previous?.liveProofRequirements,
    finalDraft: previous?.finalDraft,
  };
}
