import { isDeepStrictEqual } from 'node:util';
import { reportMetadata } from './issue-report-storage.mjs';
import { sameOwner } from './stores/coordination.mjs';
import { confirmedCleanup, confirmedLegacyCleanup } from './issue-cleanup.mjs';
import { confirmedRetro } from './flow-retro.mjs';
import { InvestigationOutputs } from './investigation-outputs.mjs';
import { digest, requireThat } from './common.mjs';
import { currentTicketChecks } from './route-playback.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';

const keyFor = (attemptId) => 'attempt-effects/' + encodeURIComponent(attemptId);
const condition = ({ key, revision }) => ({ key, revision });
function binding(owner, block) {
  return digest(JSON.stringify([owner.issueId, owner.runnerId, owner.attemptId, owner.token, block.id, block.kind]));
}

export async function retainEffect(stores, owner, block, intent) {
  const store = stores.coordination;
  const key = keyFor(owner.attemptId);
  const claim = await store.owned(owner);
  requireThat(!claim.value.stopRequested, 'Stop requested before dispatch.');
  const existing = await store.get(key);
  const identity = binding(owner, block);
  requireThat(!existing || existing.value.identity === identity, 'The original operation owner changed.');
  const report = await stores.readIssueReport(owner.issueId);
  const value = { identity, intent, reportRevision: report.revision, storeId: report.storeId };
  const revision = existing?.revision ?? null;
  await store.commit(
    'effect-' + digest(JSON.stringify([key, revision, value])),
    [condition(claim), { key, revision }],
    [{ key, value }]
  );
}

async function delivery(flows, flow, block, intent) {
  const provider = flows.deliveryProvider(flow);
  if (!intent.repository || provider.config.repository !== intent.repository) return;
  const pr = await lookupFlowPR(provider, intent.branch, intent.number);
  if (!pr) return;
  return confirmedPR(pr, block, intent);
}
function confirmedPR(pr, block, intent) {
  if (
    [
      !Number.isSafeInteger(pr.number),
      !intent.head,
      pr.head.sha !== intent.head,
      pr.base.ref !== intent.base,
      !pr.html_url,
    ].some(Boolean)
  )
    return;
  if (block.kind === 'merge') return confirmedMerge(pr, intent);
  return confirmedPublication(pr, block, intent);
}
function confirmedPublication(pr, block, intent) {
  if (
    [
      block.kind === 'publish',
      pr.state === 'open',
      !pr.draft,
      !pr.merged,
      !pr.merged_at,
      intent.author,
      pr.title === intent.title,
      pr.user?.login === intent.author,
    ].every(Boolean)
  ) {
    return {
      summary: 'Confirmed the published PR.',
      result: { pr: pr.number, url: pr.html_url, title: pr.title, head: pr.head.sha, target: pr.base.ref },
    };
  }
}

function confirmedMerge(pr, intent) {
  if (
    ![
      pr.number === intent.number,
      pr.html_url === intent.url,
      pr.merged_at,
      pr.merged === true,
      pr.merge_commit_sha,
      pr.state === 'closed',
    ].every(Boolean)
  )
    return;
  return {
    summary: 'Confirmed the merged PR.',
    result: {
      pr: pr.number,
      url: pr.html_url,
      head: pr.head.sha,
      target: intent.target,
      branch: pr.base.ref,
      revision: pr.merge_commit_sha,
      mergedAt: pr.merged_at,
      mergeOrigin: 'observed-merged',
    },
  };
}

async function readEffect(flows, observed, current, saved) {
  const { block } = current;
  if (block.kind === 'cleanup') return cleanupOutcome(flows.service, observed, current.attempt, saved);
  const { intent } = saved.value;
  if (block.kind === 'retro') return confirmedRetro(flows.service, intent);
  if (block.kind === 'create-issues') return confirmedFindings(flows, current.attempt, intent, observed.stores);
  return delivery(flows, observed.flow, block, intent);
}
function cleanupOutcome(service, { issue, flow }, attempt, saved) {
  if (saved) return confirmedCleanup(service, issue, attempt, saved.value.intent);
  return confirmedLegacyCleanup(service, issue, flow, attempt);
}

function confirmedFindings(flows, attempt, { source, requests }, stores) {
  const original = attempt.investigationSource;
  if (
    original.issueId !== source.issueId ||
    original.attemptId !== source.attemptId ||
    original.revision !== source.revision
  )
    return;
  return new InvestigationOutputs(flows).confirmedIssues(source, requests, stores);
}

function eligible({ issue, flow, claim }, { block, attempt }) {
  const { result = {} } = attempt;
  if (
    [
      claim.issueId !== issue.id,
      claim.attemptId !== attempt.id,
      claim.stopRequested,
      issue.state === 'needs-approval',
      attempt.factoryBlocker,
      result.humanInput,
      result.mergeConfirmation,
      attempt.invalidatedAt,
    ].some(Boolean)
  )
    return false;
  if (['retro', 'cleanup'].includes(block.kind)) {
    const closing = flow.closing ?? {};
    return [issue.closed, closing.id === attempt.closureId, attempt.closureId, !closing.complete, !closing.error].every(
      Boolean
    );
  }
  return ![issue.closed, flow.bossBatch, flow.bossContribution].some(Boolean);
}

function decisionChecks(issue, attempt) {
  return (
    attempt.playbackChecks ?? [{ key: 'route-playback/' + issue.id, generation: attempt.playbackGeneration ?? null }]
  );
}

function sameCleanupPlan({ preparedFlow }, flow) {
  if (!preparedFlow) return true;
  const { workspace: original = {} } = preparedFlow;
  const { workspace: current = {} } = flow;
  return [
    isDeepStrictEqual(preparedFlow.closing, flow.closing),
    original.checkout === current.checkout,
    original.branch === current.branch,
  ].every(Boolean);
}

async function legacyAdmission({ stores, claim, issue, flow }, { block, attempt }, report) {
  if (block.kind !== 'cleanup') return;
  const admission = await stores.coordination.get('operations/attempt-' + attempt.id);
  const metadata = reportMetadata(report.report);
  if (![admission, metadata].every(Boolean)) return;
  const { owner = {}, status, kind, input } = admission.value;
  if (
    ![
      kind === 'begin-attempt',
      status === 'confirmed',
      sameOwner(owner, claim),
      owner.issueId === issue.id,
      input.issueId === issue.id,
      input.purpose === 'closure',
      sameCleanupPlan(input, flow),
      input.blockId === block.id,
      input.attempt.id === attempt.id,
      input.attempt.startedAt === attempt.startedAt,
      input.attempt.closureId === attempt.closureId,
      input.attempt.cleanupGeneration === attempt.cleanupGeneration,
      [undefined, claim.runnerId].includes(flow.closing.runnerId),
      metadata.id === issue.id,
      metadata.state === issue.state,
      isDeepStrictEqual(metadata.closure, issue.closure),
    ].every(Boolean)
  )
    return;
  return [condition(admission), { key: keyFor(attempt.id), revision: null }];
}

async function recoveryBasis(observed, current) {
  const { stores, claim, issue } = observed;
  const { block, attempt } = current;
  const store = stores.coordination;
  const saved = await store.get(keyFor(attempt.id));
  const catalog = await stores.catalog(issue.id);
  const report = await stores.readIssueReport(issue.id);
  const guards = saved ? retainedChecks(saved, claim, block, report) : await legacyAdmission(observed, current, report);
  if (!guards) return;
  const checks = await currentTicketChecks(store, decisionChecks(issue, attempt));
  if (!checks) return;
  checks.push(...reportConditions(stores, report));
  return { saved, checks: [...checks, condition(catalog), ...guards] };
}

function reportConditions(stores, report) {
  if (report.storeId !== stores.records.id) return [];
  return [{ key: 'issues/' + report.id + '/head', revision: report.revision }];
}

function retainedChecks(saved, claim, block, report) {
  if (saved.value.identity !== binding(claim, block)) return;
  if (report.revision !== saved.value.reportRevision || report.storeId !== saved.value.storeId) return;
  return [condition(saved)];
}

export async function inspectEffect(flows, observed, current) {
  const { flow, basis, issue } = observed;
  const { block, attempt } = current;
  if (!eligible(observed, current)) return;
  const proof = await recoveryBasis(observed, current);
  if (!proof) return;
  const { saved, checks } = proof;
  const evidence = await readEffect(flows, observed, current, saved);
  if ([!evidence, flows.active.has(issue.id), flows.service.fixer.isIssueHeld(issue.id)].some(Boolean)) return;
  const { childChecks = [], ...outcome } = evidence;
  const recoveryChecks = [...checks, ...childChecks, { key: 'claims/' + issue.id, revision: basis.claimRevision }];
  const effect = digest(JSON.stringify([recoveryChecks, outcome]));
  const result = { ...attempt, ...outcome, id: attempt.id, status: 'completed', endedAt: new Date().toISOString() };
  return { block, result, effect, recoveryChecks, recoveryRevision: flow.revision };
}
