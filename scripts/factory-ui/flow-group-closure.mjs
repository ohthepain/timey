import { deliveryProofRevisions, proofJson, readProofAttachment } from './delivery-proof-revisions.mjs';
import { bossClosureProof, bossContributionClosureProof, bossContributionProof } from './boss-batch-proof.mjs';
import { bossCloseRecovery } from './boss-recovered-proof.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { digest, git } from './common.mjs';
import { retainedGroupAttempt } from './flow-group-proof.mjs';
import { closureRepairRevisions, deliveryWorkProof } from './flow-delivery.mjs';
import {
  deliveryReplayCandidate,
  localDeliveryIdentity,
  exactDeliveryReceipt,
  focusedRepairChildren,
  needsChildBrowserProof,
  receiptBrowserReplay,
  receiptFeatureProof,
  receiptRepairBrowserProof,
  repairChildObservations,
  savedDeliveryIdentity,
} from './flow-repair-evidence.mjs';
import { coversFocusedCommands } from './flow-browser-evidence.mjs';
import { applyDeliveredReplays, groupLiveProofSummary } from './flow-live-proof.mjs';
import { groupChildren, singleRunMaster } from './issue-group.mjs';
import { individualBossContribution, mergedDelivery } from './merged-issue.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { reportMetadata } from './issue-report-storage.mjs';

function verifiedReceipt(root, { path, sha256 }) {
  const bytes = readFileSync(retainedEvidencePath(root, path, sha256));
  return digest(bytes) === sha256 ? JSON.parse(bytes) : {};
}

function receiptCandidate(root, receipt, head) {
  try {
    const { candidate = {} } = verifiedReceipt(root, receipt);
    if (candidate.commit === head && candidate.tree) return { head, tree: candidate.tree };
  } catch {
    // Older or unavailable receipts can still be resolved against local Git objects.
  }
}

function commitCandidate(root, head) {
  if (!head) return { head: null, tree: null };
  try {
    return { head, tree: git(root, 'rev-parse', '--verify', head + '^{tree}') };
  } catch {
    return { head, tree: null };
  }
}

function checkoutHead(checkout) {
  if (!checkout) return null;
  try {
    return git(checkout, 'rev-parse', 'HEAD');
  } catch {
    return null;
  }
}

function closureCandidate(root, { head, deliveryReceipt }, checkout, acceptedHead) {
  const revision = acceptedHead ?? head ?? checkoutHead(checkout);
  return verifiedCandidate(root, revision, deliveryReceipt);
}

function verifiedCandidate(root, revision, receipt) {
  const candidate = commitCandidate(root, revision);
  if (candidate.tree) return candidate;
  return receiptCandidate(root, receipt, revision) ?? candidate;
}

const proofTime = ({ endedAt, startedAt }) => endedAt ?? startedAt ?? '';

function attemptVerdicts(root, { attempt, block }, flow) {
  const { verdicts, ...provenance } = retainedGroupAttempt(root, attempt, { block, flow });
  return verdicts
    .filter(({ id }) => provenance.scope.includes(id))
    .map((verdict) => [verdict.id, { ...verdict, ...provenance }]);
}

function workVerdicts(root, flow) {
  const attempts = [...flow.blocks, ...(flow.retiredBlocks ?? [])]
    .flatMap((block) => block.attempts.map((attempt) => ({ attempt, block })))
    .filter(({ attempt }) => !attempt.cancelledByEdit)
    .sort((a, b) => proofTime(a.attempt).localeCompare(proofTime(b.attempt)));
  return new Map(attempts.flatMap((entry) => attemptVerdicts(root, entry, flow)));
}

function liveClosureProof(requirements, candidate) {
  const missing = requirements.filter(({ status }) => status === 'unresolved');
  return {
    requirements,
    verdict: missing.length ? null : { status: 'passed', ...candidate },
    applicability: missing.length
      ? missing.map(({ reason }) => reason).join('; ')
      : 'Live proof matches the current candidate.',
    outstandingProof: missing.map(({ check }) => check).join('\n') || null,
  };
}

const gaps = [
  [(verdict) => !verdict, 'No retained verdict.'],
  [(verdict) => verdict.invalidatedAt, 'The proof was invalidated by a later edit.'],
  [(verdict, candidate) => !verdict.tree || !candidate.tree, 'The candidate tree could not be matched.'],
  [(verdict) => verdict.uncommitted, 'The check ran with uncommitted changes in its parent checkout.'],
  [
    (verdict, candidate) => verdict.tree !== candidate.tree,
    'Proof from an earlier tree needs a check on the current candidate.',
  ],
  [(verdict) => verdict.status === 'failed', 'The check failed on the current tree.'],
  [(verdict) => verdict.blockStatus !== 'completed', 'The attempt did not complete.'],
];

function workClosureProof(child, verdict, candidate) {
  const gap = gaps.find(([matches]) => matches(verdict, candidate));
  if (gap) return { verdict, applicability: gap[1], outstandingProof: child.requestedProof };
  const applicability =
    verdict.head && verdict.head !== candidate.head
      ? 'The commit changed and its source tree is identical.'
      : 'The proof matches the current candidate tree.';
  return { verdict, applicability, outstandingProof: null };
}

function childClosureProof(child, work, live, candidate, browserReplay, repairObservation) {
  const verdict = work.get(child.id) ?? null;
  const requirements = live.filter(({ id }) => id === child.id);
  const replay = qualifyReplay(browserReplay, verdict);
  const proof = requirements.length
    ? liveClosureProof(requirements, candidate)
    : replayClosureProof(child, verdict, candidate, replay, repairObservation);
  return {
    id: child.id,
    title: child.title,
    ...proof,
    verdict: verdict ?? proof.verdict,
    browserReplay: replay,
    repairObservation,
  };
}

function replayClosureProof(child, verdict, candidate, replay = {}, repair) {
  const work = workClosureProof(child, verdict, candidate);
  if (!work.outstandingProof) return work;
  if (completeRepairObservation(repair))
    return {
      verdict,
      applicability: 'Repair proof covers this check on the current candidate.',
      outstandingProof: null,
    };
  if (replay.coversEarlierCheck)
    return { verdict, applicability: 'The current candidate replay covers the earlier check.', outstandingProof: null };
  return outstandingReplay(work, replay, repair);
}

function completeRepairObservation(repair) {
  return repair?.status === 'passed' && !repair.nextAction;
}

function outstandingReplay(work, replay, repair) {
  const applicability = replay.command
    ? 'The current candidate replay covers part of the requested check.'
    : work.applicability;
  return { ...work, applicability, outstandingProof: repair?.nextAction ?? work.outstandingProof };
}

function qualifyReplay(replay, verdict) {
  if (replay) return { ...replay, coversEarlierCheck: scopedReplay(replay, verdict) };
}

function scopedReplay(replay, verdict) {
  if (!verdict || !replaySourceMatches(replay, verdict) || !replayableVerdict(verdict)) return false;
  return coversReplayBinding(replay, verdict.focusedTests);
}

function replaySourceMatches(replay, verdict) {
  return !replay.shared && Boolean(replay.attemptId) && replay.attemptId === verdict.attemptId;
}

function replayableVerdict(verdict) {
  return !verdict.invalidatedAt && verdict.status === 'passed' && verdict.blockStatus === 'completed';
}

function coversReplayBinding(replay, required = []) {
  return (
    coversFocusedCommands(replay.command, replay.checks) &&
    required.length > 0 &&
    required.every((check) => replay.checks.some((bound) => JSON.stringify(bound) === JSON.stringify(check)))
  );
}

function childReplay(replay, id) {
  const binding = replay?.children?.find((entry) => entry.id === id);
  if (!binding) return;
  const { candidate, command, exit, log, results, comparisonTarget } = replay;
  return { ...binding, candidate, command, exit, log, results, comparisonTarget };
}

function testedBatchCandidate(tested) {
  if (tested) return { head: tested.commit, tree: tested.tree };
}

function bossProofCandidate(root, delivery, checkout) {
  const { tested } = delivery.batchDelivery ?? {};
  return testedBatchCandidate(tested) ?? closureCandidate(root, delivery, checkout);
}

function sealedProofContributions(delivery, flow) {
  const sealed = delivery.bossContributions;
  return sealed?.length ? sealed : (flow.bossContributions ?? sealed);
}

function batchClosureProof(root, flow, checkout, delivery, record) {
  const candidate = bossProofCandidate(root, delivery, checkout);
  const receipt = exactDeliveryReceipt(root, flow, { ...delivery, ...candidate });
  return {
    ...bossClosureProof(
      root,
      receipt,
      candidate,
      sealedProofContributions(delivery, flow),
      bossCloseRecovery(flow, delivery),
      { issueId: flow.issueId, delivered: delivery.batchDelivery?.merge, repairs: closureRepairRevisions(root, flow) }
    ),
    proofRevisions: record ?? previewProofRevisions(root, receipt, { batchDelivery: delivery.batchDelivery }),
  };
}

export function groupClosureProof(root, issue, flow, checkout, acceptedHead, acceptedDelivery, options = {}) {
  const delivery = mergedDelivery(flow) ?? {};
  const proof = flow.bossBatch
    ? batchClosureProof(root, flow, checkout, delivery, options.proofRevisions)
    : issueGroupClosureProof(root, issue, flow, checkout, acceptedHead, delivery, acceptedDelivery, options);
  return applyDeliveredReplays(root, proof, flow.liveProof);
}

export function groupClosureSnapshot(root, issue, flow, checkout, acceptedHead, acceptedDelivery, options) {
  const proof = groupClosureProof(root, issue, flow, checkout, acceptedHead, acceptedDelivery, options);
  if (!proof || reviewsChildProofAtClose(issue, flow)) return { groupProof: proof };
  const { children: childProof, ...masterProof } = proof;
  return { groupProof: { ...masterProof, children: [] }, childProof };
}

function reviewsChildProofAtClose(issue, flow) {
  return flow.bossBatch || individualBossContribution(flow) || !singleRunMaster(issue);
}

function proofRepository(root, checkout) {
  return checkout && existsSync(checkout) ? checkout : root;
}

function issueGroupClosureProof(root, issue, flow, checkout, acceptedHead, delivery, acceptedDelivery, options) {
  const children = groupChildren(issue);
  const candidate = closureCandidate(root, delivery, checkout, acceptedHead);
  const receipt = exactDeliveryReceipt(root, flow, { ...delivery, ...candidate });
  const project = proofRepository(root, checkout);
  const delivered = acceptedDelivery ?? savedDeliveryIdentity(root, project, receipt, delivery.revision);
  const contributionMerge = delivery.batch && localDeliveryIdentity(project, delivery.revision);
  return closureProof(root, { issue, flow, candidate, receipt, delivered, children, contributionMerge, ...options });
}

function previewProofRevisions(root, receipt, record) {
  const read = (file) => readProofAttachment(root, file);
  const data = proofJson(read, receipt).data;
  if (!data && !record.batchReceipt) return;
  const observedCheckout = localDeliveryIdentity(root, checkoutHead(root));
  return deliveryProofRevisions(read, { observedCheckout, verificationRerun: false, ...record }, data);
}

function closureProof(
  root,
  {
    issue,
    flow,
    candidate,
    receipt,
    delivered,
    children,
    proofRevisions,
    contributionMerge,
    batchDelivery,
    bossFocusedProof,
    bossBatchEvidence,
  }
) {
  const featureProof = bossFocusedProof ?? closureFeatureProof({ root, issue, flow, candidate, receipt, delivered });
  const batchPreview = batchPreviewProof(bossBatchEvidence);
  if (![children.length, featureProof, receipt, proofRevisions, batchPreview.batchReceipt].some(Boolean)) return null;
  return {
    candidate: closureTarget(delivered, candidate),
    featureProof,
    proofRevisions:
      proofRevisions ??
      previewProofRevisions(root, receipt, {
        delivered,
        featureProof,
        contributionMerge,
        batchDelivery,
        ...batchPreview,
      }),
    ...batchProofReferences(batchDelivery, receipt, bossBatchEvidence),
    delivered,
    children: closureRequirementRows(root, {
      issue,
      flow,
      candidate,
      delivered,
      batchDelivery,
      children,
      receipt,
      bossBatchEvidence,
    }),
  };
}

function batchPreviewProof({ file, repairs, receipt = {} } = {}) {
  return { batchReceipt: file, batchRepairs: repairs, batchBrowserReplays: receipt.browserReplays };
}

function closureRequirementRows(root, { candidate, delivered, batchDelivery, ...scope }) {
  const target = childProofTarget(candidate, delivered, batchDelivery);
  if (batchDelivery) return deliveredContributionChildren(root, { ...scope, target });
  const { issue, flow, receipt, children } = scope;
  return closureChildren(root, issue, flow, target, receipt, children);
}

function childProofTarget(candidate, delivered, batchDelivery) {
  const { commit: head, tree } =
    batchDelivery && delivered?.tree
      ? delivered
      : deliveryReplayCandidate({ commit: candidate.head, tree: candidate.tree }, delivered);
  return { head, tree };
}

function batchProofReferences(batchDelivery, receipt, { file, repairs } = {}) {
  if (batchDelivery) return { deliveryReceipt: file, contributionReceipt: receipt, repairs };
}

function deliveredContributionChildren(root, { children, receipt, issue, flow, target, bossBatchEvidence = {} }) {
  const saved = contributionReceiptData(root, receipt, flow);
  const contribution = { id: issue.id, ...bossContributionProof(saved, children) };
  return evaluateDeliveredContribution(root, contribution, saved.candidate, target, bossBatchEvidence);
}

function contributionReceiptData(root, receipt, flow) {
  const saved = proofJson((file) => readProofAttachment(root, file), receipt).data ?? {};
  return { ...saved, workProof: saved.workProof ?? recoveredGroupWork(root, flow) };
}

function evaluateDeliveredContribution(root, contribution, source = {}, target, { receipt = {}, issueId }) {
  const deliveredReplayOnly = source.tree !== target.tree;
  const evaluated = bossContributionClosureProof(
    root,
    contribution,
    receipt,
    {
      ...target,
      deliveredReplayOnly,
    },
    issueId
  );
  return evaluated.children ?? [];
}

function recoveredGroupWork(root, flow) {
  return {
    groupAttempts: [...workVerdicts(root, flow).values()].map((verdict) => ({
      ...verdict,
      scope: [verdict.id],
      verdicts: [verdict],
    })),
  };
}

function closureTarget(delivered, candidate) {
  return testedBatchCandidate(delivered) ?? candidate;
}

function closureFeatureProof({ root, issue, flow, candidate, receipt, delivered }) {
  if (!delivered) return;
  const block = flow.blocks.find(({ kind }) => kind === 'close') ?? {};
  return receiptFeatureProof(root, receipt, candidate, {
    issueId: issue.id,
    flow,
    delivered,
    includeChildRequirements: !singleRunMaster(issue),
    workProof: deliveryWorkProof(
      { issue, flow, block, evidenceRoot: root },
      candidate,
      delivered.tree ?? candidate.tree
    ),
    repairs: closureRepairRevisions(root, flow),
  });
}

export async function reviewBatchContributionClosures(stores, groupProof) {
  if (groupProof?.kind !== 'boss-batch') return groupProof;
  const children = await Promise.all(
    groupProof.children.map((row) => reviewContributionClosure(stores, row, groupProof))
  );
  await markDeletedSubIssues(stores, children);
  const reviewed = { ...groupProof, children };
  return { ...reviewed, requiresProofConfirmation: outstandingChildProof(reviewed).length > 0 };
}

async function markDeletedSubIssues(stores, rows) {
  const children = rows.flatMap((row) => row.children ?? []);
  if (!children.length) return;
  const catalogs = await stores.displayCatalogs(children.map((child) => child.id));
  const deleted = new Set(catalogs.filter(({ value }) => value.state === 'deleted').map(({ value }) => value.id));
  for (const row of rows) {
    if (row.children)
      row.children = row.children.map((child) => (deleted.has(child.id) ? { ...child, deleted: true } : child));
  }
}

async function reviewContributionClosure(stores, { acceptedClosure: _previous, ...row }, groupProof) {
  if (!row.id) return row;
  const { fixedDelivery, deleted } = await stores.readIssueReport(row.id).then(savedDecision, deletedDecision);
  if (deleted) row = { ...useBatchEvidence(row, row.id, groupProof.issueId), deleted: true };
  const acceptance = matchingAcceptance(fixedDelivery, groupProof.delivered);
  return acceptance ? { ...row, acceptedClosure: acceptance } : row;
}

function useBatchEvidence(value, owner, batchId) {
  const transfer = (item) => useBatchEvidence(item, owner, batchId);
  if (Array.isArray(value)) return value.map(transfer);
  if (!(value instanceof Object)) return value;
  return transferEvidenceObject(value, owner, batchId, transfer);
}

function transferEvidenceObject(value, owner, batchId, transfer) {
  if (value.issueId === owner && value.sha256) return { ...value, issueId: batchId };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transfer(item)]));
}

function savedDecision({ location, report }) {
  if (!['closed', 'archive'].includes(location)) return {};
  return contributionAcceptance(report);
}

function contributionAcceptance(report) {
  const closure = reportMetadata(report)?.closure;
  return closure?.reason === 'fixed' ? { fixedDelivery: closure.delivered } : {};
}

function deletedDecision(error) {
  if (error.code === 'STORE_DELETED') return { deleted: true, fixedDelivery: error.fixedDelivery };
  if (error.code === 'STORE_ISSUE_MISSING') return {};
  throw error;
}

function matchingAcceptance(accepted, delivered) {
  if (['commit', 'tree'].every((key) => delivered?.[key] && accepted?.[key] === delivered[key])) return { delivered };
}

export function outstandingChildProof(groupProof) {
  return (groupProof?.children ?? [])
    .flatMap(closureProofRows)
    .map(({ id, title, requirements = [] }) => ({
      id,
      title,
      requirements: requirements.filter(({ status }) => status === 'unresolved'),
    }))
    .filter(({ requirements }) => requirements.length > 0);
}

function closureProofRows(row) {
  if (row.acceptedClosure) return [];
  return [row, ...(row.children ?? []).flatMap(closureProofRows)];
}

function closureChildren(root, issue, flow, candidate, receipt, children) {
  const replay = receiptBrowserReplay(root, receipt, candidate);
  const repair = receiptRepairBrowserProof(root, receipt, { commit: candidate.head, tree: candidate.tree });
  const repairs = new Map(
    repairChildObservations(root, repair, candidate).map(({ id, ...observation }) => [id, observation])
  );
  const work = workVerdicts(root, flow);
  const live = groupLiveProofSummary(issue, flow, candidate, root);
  const focused = focusedRepairChildren(root, flow, candidate);
  return children.map((child) =>
    childClosureProof(
      child,
      work,
      live,
      candidate,
      childReplay(replay, child.id),
      childRepair(repair, repairs.get(child.id)) ?? focusedChildRepair(child, work.get(child.id), focused.get(child.id))
    )
  );
}

function focusedChildRepair(child, verdict = {}, observation) {
  if (!observation || !replayableVerdict(verdict)) return;
  if (!needsChildBrowserProof(child, verdict, observation)) return observation;
}

function childRepair(proof, observation) {
  if (!observation) return;
  const { sourceCommit, sourceTree, environment, round, attemptId, file } = proof;
  return { ...observation, sourceCommit, sourceTree, environment, round, attemptId, file };
}
