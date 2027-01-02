import { confirmedCleanup } from './issue-cleanup.mjs';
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

async function readEffect(flows, observed, current, intent) {
  const { block } = current;
  if (block.kind === 'cleanup') return confirmedCleanup(flows.service, observed.issue, current.attempt, intent);
  if (block.kind === 'retro') return confirmedRetro(flows.service, intent);
  if (block.kind === 'create-issues') return confirmedFindings(flows, current.attempt, intent);
  return delivery(flows, observed.flow, block, intent);
}
function confirmedFindings(flows, attempt, { source, requests }) {
  const original = attempt.investigationSource;
  if (
    original.issueId !== source.issueId ||
    original.attemptId !== source.attemptId ||
    original.revision !== source.revision
  )
    return;
  return new InvestigationOutputs(flows).confirmedIssues(source, requests);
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
async function recoveryBasis({ stores, claim, issue }, { block, attempt }) {
  const store = stores.coordination;
  const saved = await store.get(keyFor(attempt.id));
  if (saved?.value.identity !== binding(claim, block)) return;
  const catalog = await stores.catalog(issue.id);
  const reportCheck = await checkReport(stores, issue.id, saved.value);
  if (!reportCheck) return;
  const checks = await currentTicketChecks(store, decisionChecks(issue, attempt));
  if (checks) return { saved, catalog, checks: [...checks, ...reportCheck] };
}
async function checkReport(stores, id, saved) {
  const report = await stores.readIssueReport(id);
  if (report.revision !== saved.reportRevision || report.storeId !== saved.storeId) return;
  if (report.storeId !== stores.records.id) return [];
  return [{ key: 'issues/' + id + '/head', revision: report.revision }];
}

export async function inspectEffect(flows, observed, current) {
  const { flow, basis, issue } = observed;
  const { block, attempt } = current;
  if (!eligible(observed, current)) return;
  const proof = await recoveryBasis(observed, current);
  if (!proof) return;
  const { saved, catalog, checks } = proof;
  const outcome = await readEffect(flows, observed, current, saved.value.intent);
  if ([!outcome, flows.active.has(issue.id), flows.service.fixer.isIssueHeld(issue.id)].some(Boolean)) return;
  const recoveryChecks = [
    ...checks,
    condition(catalog),
    condition(saved),
    { key: 'claims/' + issue.id, revision: basis.claimRevision },
  ];
  const effect = digest(JSON.stringify([recoveryChecks, outcome]));
  const result = { ...attempt, ...outcome, id: attempt.id, status: 'completed', endedAt: new Date().toISOString() };
  return { block, result, effect, recoveryChecks, recoveryRevision: flow.revision };
}
