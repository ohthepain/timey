import { acceptanceBasis, reviewFailure } from './acceptance.mjs';
import { digest, requireThat } from './common.mjs';
import { flowOwnsIssue } from './flow-ownership.mjs';
import { issueClosurePreview } from './issue-decision.mjs';
import { groupChildren, groupMaster } from './issue-group.mjs';
import { mergedDelivery } from './merged-issue.mjs';

function scope(workflow, issue, withoutAcceptance = false) {
  const children = groupChildren(issue);
  const records = children.map(({ id }) => workflow.selected(id));
  for (const child of records) {
    requireThat(
      !child.closed && (!child.membership || child.membership.issueId === issue.id),
      'The attached issue changed masters or closed. Review membership again.'
    );
  }
  return {
    children,
    signature: digest(
      JSON.stringify([
        withoutAcceptance,
        acceptanceBasis(issue, workflow.read(issue)),
        records.map((child) => [child.id, child.content, child.membership]),
      ])
    ),
  };
}

function childAssessment({ requirements = [], applicability, verdict, outstandingProof } = {}) {
  const gaps = requirements.filter((row) => row.status === 'unresolved');
  const reason = gaps.map((row) => row.check + ' ' + row.reason).join('\n') || applicability;
  return { reason, passed: [verdict?.status === 'passed', !gaps.length, !outstandingProof].every(Boolean) };
}
function childReport(masterId, child, rows) {
  const verdict = rows.find((row) => row.id === child.id);
  const { passed, reason } = childAssessment(verdict);
  return {
    issueId: child.id,
    title: child.title,
    masterId,
    verdict,
    acceptance: {
      label: passed ? 'Ready to accept' : 'Review required',
      state: passed ? 'ready' : 'review',
      reason: reason || 'No retained verdict.',
      action: 'Review with master ' + masterId,
    },
  };
}

function evidenceSources(flow, { repairReview = {} }) {
  const receipt = mergedDelivery(flow);
  const sources = [];
  if (receipt) {
    sources.push('PR #' + receipt.pr + ' · ' + receipt.revision);
    if (receipt.batchDelivery) sources.push('Final PR #' + receipt.batchDelivery.pr);
  }
  const { repair } = repairReview;
  if (repair) sources.push('Verify run ' + repair.run);
  return sources;
}

async function previewClose(workflow, issue) {
  await workflow.requireResolved(issue.id);
  const { children, signature } = scope(workflow, issue, true);
  const reports = [issue, ...children].map(({ id, title }) => ({
    issueId: id,
    title,
    withoutAcceptance: true,
    masterId: id === issue.id ? undefined : issue.id,
  }));
  return {
    current: issue,
    flow: workflow.read(issue),
    reports,
    decision: { issueId: issue.id, childIds: children.map((child) => child.id), ready: true, basis: signature },
  };
}

async function review(workflow, id, { cache, withoutAcceptance }) {
  const issue = workflow.selected(id);
  requireThat(!issue.closed && !flowOwnsIssue(workflow.service, id), 'Issue closed or busy. Refresh before reviewing.');
  if (withoutAcceptance) return previewClose(workflow, issue);
  const result = await workflow.reviewAcceptance(id, Boolean(workflow.read(issue).bossBatch), cache);
  const current = workflow.selected(id);
  const flow = workflow.read(current);
  const { children, signature } = scope(workflow, current);
  const rows = proofRows(result);
  const reports = children.map((child) => childReport(id, child, rows));
  const { acceptance } = result;
  reports.unshift({ issueId: id, title: issue.title, acceptance, sources: evidenceSources(flow, acceptance) });
  const decision = {
    issueId: id,
    childIds: children.map((c) => c.id),
    ready: acceptance.state === 'ready',
    basis: signature,
  };
  return { decision, reports, flow, current };
}

function unavailable(issueId, error, masterId) {
  return { issueId, masterId, acceptance: reviewFailure(error) };
}

export async function previewAcceptance(workflow, ids, signal, withoutAcceptance = false) {
  requireThat(Array.isArray(ids) && ids.length, 'Select issues to review.');
  const issues = workflow.issues();
  const cache = new Map(),
    reports = new Map(),
    decisions = [];
  for (const id of new Set(ids)) {
    signal?.throwIfAborted();
    if (reports.has(id)) continue;
    await addReport(workflow, id, issues, { reports, decisions, cache, withoutAcceptance });
  }
  return { reports: [...reports.values()], decisions };
}

function closureGuard(workflow, decision, { cache, withoutAcceptance }) {
  const { issueId } = decision;
  return {
    current: () => scope(workflow, workflow.selected(issueId), withoutAcceptance).signature === decision.basis,
    confirmation: (_proof, outstanding) => (!withoutAcceptance && outstanding.length ? { outstanding } : undefined),
    reviewCache: cache,
  };
}

function requireConfirmedSelection(expected, decision, reports) {
  requireThat(decision.ready, reports[0].acceptance?.reason);
  requireThat(
    expected.basis === decision.basis && JSON.stringify(expected.childIds) === JSON.stringify(decision.childIds),
    'Membership or delivery changed. Review again.'
  );
}

async function confirm(workflow, expected, options, close, runClosureRetro, signal) {
  const { issueId } = expected;
  await workflow.service.projectStores?.refresh({ issueIds: [issueId, ...expected.childIds] });
  workflow.groups.requireIndependent(issueId);
  const { decision, reports, current, flow } = await review(workflow, issueId, options);
  const { withoutAcceptance } = options;
  requireConfirmedSelection(expected, decision, reports);
  const { state, basis } = issueClosurePreview(workflow.service, current);
  const proof = closureGuard(workflow, decision, options);
  signal?.throwIfAborted();
  const result = await close(
    {
      issueId,
      state,
      basis,
      kind: 'close',
      resolution: withoutAcceptance ? 'without-acceptance' : 'fixed',
      flowRevision: flow.revision,
      runClosureRetro,
    },
    proof
  );
  requireThat(!result?.closureReview, 'Proof changed. Review Close again.');
  return { issueId, closed: true, childIds: decision.childIds, publication: result?.publication };
}

export async function closeReady(workflow, { decisions, runClosureRetro, withoutAcceptance }, close, signal) {
  requireThat(Array.isArray(decisions), 'Confirm the reviewed issues.');
  const options = { cache: new Map(), withoutAcceptance: withoutAcceptance === true },
    results = [],
    seen = new Set();
  for (const decision of decisions.filter((row) => row.ready === true)) {
    signal?.throwIfAborted();
    const { issueId } = decision;
    if (seen.has(issueId)) continue;
    seen.add(issueId);
    try {
      results.push(await confirm(workflow, decision, options, close, runClosureRetro, signal));
    } catch (error) {
      results.push({ issueId, closed: false, reason: error.message });
    }
  }
  return { results };
}

export async function approveChecks(workflow, { issueId, token }) {
  workflow.groups.requireIndependent(issueId);
  const issue = workflow.selected(issueId);
  requireThat(!issue.closed && !flowOwnsIssue(workflow.service, issueId), 'Issue closed or busy.');
  const flow = workflow.read(issue);
  const review = workflow.acceptanceReviews.get(issueId);
  requireThat(review, 'Review the missing checks again.');
  const { acceptance = {} } = review;
  requireThat(token, 'Choose a named check.');
  requireThat(acceptance.missingChecks?.token === token, 'Review the named checks before approval.');
  requireThat(
    review.current() && review.basis === acceptanceBasis(issue, flow),
    'Review the missing checks again before approving.'
  );
  await workflow.manualClosureArtifact(issueId, flow.revision, { checkApproval: token });
  return workflow.reviewAcceptance(issueId, Boolean(flow.bossBatch));
}

async function addReport(workflow, id, issues, { reports, decisions, ...options }) {
  try {
    const master = groupMaster(issues, id);
    if (master) {
      reports.set(id, unavailable(id, Error('Select master ' + master.title + ' to review this issue.'), master.id));
      return;
    }
    const entry = await review(workflow, id, options);
    decisions.push(entry.decision);
    for (const row of entry.reports) reports.set(row.issueId, row);
  } catch (error) {
    reports.set(id, unavailable(id, error));
  }
}

function proofRows(result) {
  return result.childProof ?? result.groupProof?.children ?? [];
}
