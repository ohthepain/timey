import { existsSync, readFileSync } from 'node:fs';
import { confirmAttribution } from './delivery-recovery.mjs';
import { digest, requireThat } from './common.mjs';

export const stackedMaster = (issue) => issue.issue_group?.stacked === true;
export const stackedFactoryProtocol = 1;
const stackVerificationRequired =
  'Run Stacked Master Work to verify the current stack, target and attached sub-issues before delivery.';

export function readStackReport({ evidence = [] }) {
  const report = evidence.find(({ key }) => key === 'stackedRun');
  if (!report || !existsSync(report.path)) return null;
  const bytes = readFileSync(report.path);
  requireThat(digest(bytes) === report.sha256, 'The retained stack report changed. Reconcile it before retrying.');
  return JSON.parse(bytes);
}

export function factoryProtocolRequirement(content) {
  return content.match(/^## Requires Factory protocol[ \t]*\r?\n(?:[ \t]*\r?\n)*([^\r\n]+)/m)?.[1].trim();
}

export function stackedProtocolBlocker({ factoryRequirement }, protocol = stackedFactoryProtocol) {
  if (!factoryRequirement) return null;
  const required = Number(factoryRequirement);
  if (!/^[1-9]\d*$/.test(factoryRequirement)) return 'The required Factory protocol is invalid.';
  return required > protocol ? `Work requires Factory protocol ${required}. This run uses protocol ${protocol}.` : null;
}

function dependentIds(children, id) {
  const ids = new Set([id]);
  for (let size = 0; size !== ids.size;) {
    size = ids.size;
    for (const child of children) if (child.dependencies.some((dependency) => ids.has(dependency))) ids.add(child.id);
  }
  return ids;
}

function pending(children) {
  return children.filter(({ status }) => status === 'queued');
}

function recordedFailure(outcome) {
  return outcome.status === 'failed' || outcome.status === 'ineligible';
}

async function detach(children, child, summary, io) {
  const ids = dependentIds(children, child.id);
  const rows = children.filter(({ id, status }) => ids.has(id) && status !== 'detached');
  const reasons = rows.map(({ id }) => ({
    id,
    reason: id === child.id ? summary : `Depends on ${child.title} (${child.id}). ${summary}`,
  }));
  const startedAt = new Date().toISOString();
  await io.detach(reasons);
  const detachment = { startedAt, finishedAt: new Date().toISOString(), status: 'detached' };
  for (const row of rows)
    Object.assign(row, { status: 'detached', detachment, reason: reasons.find(({ id }) => id === row.id).reason });
  io.save();
}

async function integrateChild(child, io) {
  const first = recordedFailure(child.work) ? child.work : await io.integrate(child);
  child.firstIntegration = first;
  if (!recordedFailure(first)) return first;
  child.repair = await io.work(child, io.head(), first);
  if (recordedFailure(child.repair)) return child.repair;
  return io.integrate(child);
}

function launchWork(children, io, tasks) {
  const landed = new Set(children.filter(({ status }) => status === 'integrated').map(({ id }) => id));
  for (const child of pending(children)) {
    if (!child.dependencies.every((id) => landed.has(id))) continue;
    child.status = 'working';
    child.dispatchedAt = new Date().toISOString();
    child.base = io.head();
    tasks.set(
      child,
      io.work(child, child.base).then(
        (work) => ({ child, work }),
        (error) => ({ error })
      )
    );
  }
  io.save();
}

async function settleChild(children, result, io, tasks) {
  if (result.error) throw result.error;
  const { child, work } = result;
  tasks.delete(child);
  child.work = work;
  if (work.status === 'ineligible') return detach(children, child, work.summary, io);
  const integration = await integrateChild(child, io);
  if (recordedFailure(integration)) {
    requireThat(recordedFailure(work), integration.summary);
    return detach(children, child, integration.summary, io);
  }
  Object.assign(child, { status: 'integrated', integration });
  io.save();
}

async function assemble(children, io) {
  const tasks = new Map();
  try {
    for (;;) {
      launchWork(children, io, tasks);
      if (!tasks.size) break;
      const result = await Promise.race(tasks.values());
      await settleChild(children, result, io, tasks);
    }
  } finally {
    await Promise.all(tasks.values());
  }
  await detachCycles(children, io);
}

async function detachCycles(children, io) {
  for (const child of pending(children)) {
    if (child.status === 'queued') await detach(children, child, 'The attached dependency chain contains a cycle.', io);
  }
}

async function verifyStack(children, io) {
  const integrated = children.filter(({ status }) => status === 'integrated');
  requireThat(integrated.length, 'No eligible contribution could be integrated.');
  const initial = await io.suite();
  if (!recordedFailure(initial)) return initial;

  const outcome = await recoverStack(children, integrated, io, initial);
  if (outcome?.status === 'passed') return outcome;
  throw Object.assign(
    Error('The assembled stack still fails its full suite. Factory withheld final delivery. ' + initial.summary),
    {
      code: 'STACK_VERIFICATION_FAILED',
    }
  );
}

async function recoverStack(children, integrated, io, initial) {
  if (initial.kind !== 'source') return;
  const repair = await io.repairStack(initial);
  if ([repair, !initial.proof?.signature].some(Boolean)) return repair;
  return recoverByRemoval(children, integrated, io, initial);
}

function probeResult(original, trial) {
  const proof = trial.proof ?? {};
  if (original.proof.coverage !== proof.coverage) return { ...trial, status: 'unknown' };
  const expected = { failed: original.proof.signature }[trial.status];
  if (trial.proof.signature === expected) return trial;
  return { ...trial, status: 'unknown' };
}

async function recoverByRemoval(children, integrated, io, initial) {
  const groups = new Map();
  for (const child of integrated) {
    const ids = dependentIds(integrated, child.id);
    if (ids.size < integrated.length)
      groups.set(
        child.id,
        integrated.filter(({ id }) => ids.has(id))
      );
  }
  const probes = [];
  const culprit = await confirmAttribution({
    issues: [...groups.keys()],
    baseline: async () => probeResult(initial, await io.trialBaseline()),
    removal: async (id) => probeResult(initial, await io.tryRemoval(groups.get(id))),
    signal: io.ctx.signal,
    probes,
  });
  if (!culprit) return;
  const outcome = probes.at(-1);
  const group = groups.get(culprit);
  await io.prepareDetachment(initial, outcome, group, probes);
  await detach(
    children,
    group.find(({ id }) => id === culprit),
    'Repeated full suites isolated the failure to this contribution.',
    io
  );
  io.promote(outcome.head);
  return outcome;
}

function admissionFailure(child, protocol) {
  return stackedProtocolBlocker(child, protocol) ?? child.blockedReason;
}

export async function runStackedMaster(children, io, protocol) {
  for (const child of pending(children)) {
    if (child.status !== 'queued') continue;
    const reason = admissionFailure(child, protocol);
    if (reason) await detach(children, child, reason, io);
  }
  await assemble(children, io);
  return verifyStack(children, io);
}

export function requireStackedProof(issue, flow, head, target) {
  if (!stackedMaster(issue)) return;
  requireThat(matchesStack(stackProofForChildren(issue, flow), head, target), stackVerificationRequired);
}

export function stackedMergeBase(issue, flow) {
  if (!stackedMaster(issue)) return;
  const proof = stackProofForChildren(issue, flow);
  requireThat(proof, stackVerificationRequired);
  return proof;
}

function stackProofForChildren(issue, flow) {
  const proof = stackProof(flow);
  const attached = issue.issue_group.children.filter(({ detachedAt }) => !detachedAt).map(({ id }) => id);
  return proof && sameChildren(proof, attached) ? proof : undefined;
}

function stackProof(flow) {
  const attempts = flow.blocks.filter(({ kind }) => kind === 'work').flatMap(({ attempts }) => attempts);
  return attempts.findLast(
    (attempt) => attempt.status === 'completed' && !attempt.invalidatedAt && attempt.result?.stackedVerification
  )?.result.stackedVerification;
}

function sameChildren(proof, attached) {
  return JSON.stringify(proof.children) === JSON.stringify(attached);
}

function matchesStack(proof, head, target) {
  return proof && proof.head === head && proof.target === (target ?? proof.target);
}
