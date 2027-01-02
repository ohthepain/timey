import { closeDecisionAttribution } from '../factory-authorization.mjs';
import { prepareClosureReview, retainClosureReviews } from './closure-review.mjs';
import { requireUnmergedIssue } from './merged-issue.mjs';
import { DeliveryStore } from '../issue-delivery-store.mjs';
import { decisionBasis, retainAcceptedResult } from './recorded-result.mjs';
import { existsSync } from 'node:fs';
import { moveStoredIssue, storedIssuePath } from './issue-report-storage.mjs';
import { issueDecisionSettings, readQueue } from './data.mjs';
import { clarificationState } from './clarify-policy.mjs';
import { savedIssueNumbers } from './issue-numbers.mjs';
import { progressBasis, progressIssue } from './next-action.mjs';
import { appendReview } from './review-result.mjs';
import { digest, requireThat } from './common.mjs';

import { strategyClosureResult } from './strategy-closure.mjs';
import { recordClosingApproval } from './closure-approval.mjs';
import {
  archiveIssueChatsOnClose,
  beginIssueCleanup,
  issueHasActiveWork,
  issueHasChats,
  recordCleanupFailure,
} from './issue-cleanup.mjs';
import { cancelIssueActionsOnClose } from './issue-action-cancellation.mjs';
import { groupChildScopes, groupChildren, requireIndependentIssue } from './issue-group.mjs';
import { afterReportWrite, registeredProjectStores } from './stores/report-access.mjs';
import { writeGitHubWorkflowField } from './github-workflow-fields.mjs';

const withoutAcceptance = {
  id: 'without-acceptance',
  label: 'Closed without acceptance',
  description: 'Leave checks and unfinished work unchanged.',
};

function closureOptions(settings) {
  return [withoutAcceptance, ...settings.closureReasons.filter((choice) => choice.id !== withoutAcceptance.id)];
}

export function issueClosurePreview(service, issue, settings = issueDecisionSettings(service.root)) {
  return {
    issueId: issue.id,
    state: clarificationState(settings, issue.state),
    basis: decisionBasis(settings, issue),
    closureReasons: closureOptions(settings),
    sharedQueue: Boolean(service.sharedIssues),
    subIssues: closureSubIssues(service.root, groupChildScopes(issue)),
  };
}

function closureSubIssues(root, children) {
  if (!children.length) return undefined;
  const numbers = savedIssueNumbers(
    root,
    children.map(({ id }) => id)
  );
  return children
    .filter(({ detach }) => !detach?.deleted)
    .map(({ id, title, detachedAt }) => ({
      id,
      title,
      number: numbers[id],
      removed: Boolean(detachedAt),
    }));
}

export function decideIssue(
  service,
  id,
  state,
  kind,
  basis,
  reason = '',
  resolution = 'fixed',
  cleanup = null,
  artifact = null,
  { deferCleanup = false, automatic = false, flowGroupClosure = false, flowReopen = false, absorbed = false } = {}
) {
  service.ownServer();
  const location = decisionLocation(service.root, id);
  let queue = location === 'open' ? readQueue(service.root) : readQueue(service.root, { location, issueId: id }),
    issue = decisionIssue(queue, id, state, absorbed);
  const groupClosure = validateGroupDecision(service.root, issue, kind, flowGroupClosure, flowReopen);
  requireThat(validDecisionBasis(queue, issue, basis), 'This issue changed. Refresh before making a decision.');
  requireThat(['close', 'reopen'].includes(kind), 'Choose Close issue or Reopen issue.');
  const role = lifecycleRole(queue, state);
  requireThat(typeof reason === 'string' && reason.length <= 4000, 'Keep the reason under 4,000 characters.');
  const { choice, dismissed } = closureChoice(queue, role, kind, resolution);
  checkDecisionApproval(issue, { absorbed, kind, choice });
  checkIdle(service, queue, issue, { kind, dismissed });
  const target = decisionTarget(queue, role, kind, dismissed);
  const action = { issues: [id] };
  const shared = acquireDecisionClaim(service.sharedIssues, issue, groupClosure, absorbed);
  const prepared = prepareDecision(service, queue, issue, action, { kind, dismissed, target, automatic }, artifact);
  return afterReportWrite(
    prepared,
    ({ queue: selectedQueue, issue: selectedIssue, accept = () => undefined, revisions }) => {
      queue = selectedQueue;
      issue = selectedIssue;
      basis = decisionBasis(queue, issue);
      const summary = decisionSummary(kind, choice, dismissed, automatic);
      const result = decisionResult(target, kind, summary, reason, automatic);
      applyClosure(result, choice, reason, target, { dismissed, automatic, revisions });
      result.accepted_result = accept(result.closure);
      const run = decisionRun(service, id, result.closure, artifact, queue.head);
      const evidence = [{ path: storedIssuePath(service.root, id, location), sha256: digest(issue.content) }];
      const destination = decisionDestination(kind, absorbed);
      const moveTo = !shared && location !== destination ? destination : null;
      if (moveTo)
        requireThat(
          !existsSync(storedIssuePath(service.root, id, moveTo)),
          'Another report already exists at the destination.'
        );
      const decision = recordDecision(service, issue, run, result, evidence, target, basis, {
        location,
        moveTo,
        flowReopen,
        artifact,
      });
      return afterReportWrite(decision, (decision) => {
        if (shared) {
          const publication = publishDecision(service.sharedIssues, issue, shared, groupClosure, destination);
          return {
            ...decision,
            publication: { status: publication.status, url: publication.url, error: publication.error },
          };
        }
        if (kind !== 'close') return decision;
        if (deferCleanup) {
          cancelIssueActionsOnClose(service, id, destination);
          return decision;
        }
        return finishIssueClosure(service, id, decision, cleanup, resolution);
      });
    }
  );
}

function lifecycleRole(queue, state) {
  return queue.lifecycle.find((entry) => entry.state === state)?.role;
}

function decisionIssue(queue, id, state, absorbed) {
  if (state !== 'needs-approval' || !absorbed) return progressIssue(queue, id, state);
  const issue = queue.issues.find((entry) => entry.id === id && entry.state === state);
  requireThat(issue, 'The proposal changed. Refresh before closing.');
  return issue;
}

function checkDecisionApproval(issue, { absorbed, kind, choice }) {
  requireThat(
    issue.state !== 'needs-approval' || (absorbed && kind === 'close' && choice.id === 'duplicate'),
    'Approve this issue before closing it.'
  );
}

function validateReopen(root, issue, flowReopen) {
  if (!flowReopen) requireUnmergedIssue(root, issue.id);
  requireIndependentIssue(root, issue.id);
  return false;
}

function validateGroupDecision(root, issue, kind, flowGroupClosure, flowReopen) {
  if (kind === 'reopen') return validateReopen(root, issue, flowReopen);
  requireIndependentIssue(root, issue.id);
  const grouped = kind === 'close' && groupChildren(issue).length > 0;
  requireThat(!grouped || flowGroupClosure, 'Use the Flow workspace to close a master with attached sub-issues.');
  return grouped;
}

function acquireDecisionClaim(shared, issue, groupClosure, absorbed) {
  if (absorbed) {
    requireThat(issue.reportLocation === 'archive', 'Confirm Archive before Duplicate closure.');
    return null;
  }
  if (groupClosure) return shared?.acquireGroupClosure(issue, 'Issue closed');
  return shared?.acquire(issue, true);
}

function publishDecision(shared, issue, context, groupClosure, destination) {
  if (groupClosure) return shared.publishGroupClosure(issue, 'Issue closed', context);
  return shared.checkpoint(
    issue.id,
    destination === 'closed' ? 'Issue closed' : 'Issue reopened',
    context,
    undefined,
    destination
  );
}

function decisionLocation(root, id) {
  if (existsSync(storedIssuePath(root, id, 'open'))) return 'open';
  if (existsSync(storedIssuePath(root, id, 'closed'))) return 'closed';
  return existsSync(storedIssuePath(root, id, 'archive')) ? 'archive' : 'open';
}

function finishIssueClosure(service, id, decision, cleanup, resolution) {
  cancelIssueActionsOnClose(service, id);
  if (!cleanup) {
    if (issueHasChats(service, id)) archiveChatsAfterClose(service, id, resolution);
    return decision;
  }
  const cleanupInput = { ...cleanup, resolution };
  runCleanupInBackground(service, id, resolution, cleanupInput);
  return { ...decision, cleanup: { status: 'running', selected: cleanupInput.selected || [] } };
}

function archiveChatsAfterClose(service, id, resolution) {
  const cleanupInput = { selected: [], resolution };
  runCleanupInBackground(service, id, resolution, cleanupInput, true);
}

function runCleanupInBackground(service, id, resolution, cleanupInput, includeChats = false) {
  service.issueCleanupTasks ||= new Map();
  if (service.issueCleanupTasks.has(id)) return;
  beginIssueCleanup(service, id, cleanupInput);
  const task = Promise.resolve()
    .then(() => archiveIssueChatsOnClose(service, id, resolution, includeChats ? null : cleanupInput))
    .catch((error) => recordCleanupFailure(service, id, cleanupInput, error))
    .finally(() => service.issueCleanupTasks.delete(id));
  service.issueCleanupTasks.set(id, task);
}

function closureChoice(queue, role, kind, resolution) {
  if (kind === 'reopen') {
    requireThat(['ready-to-close', 'closed'].includes(role), 'This issue is not at final review or closed.');
    return { choice: null, dismissed: false };
  }
  const choice = closureOptions(queue).find((entry) => entry.id === resolution && entry.id !== 'fixed-by');
  requireThat(choice, 'Choose a closure reason from the project’s current list.');
  const dismissed = choice.id !== 'fixed';
  return { choice, dismissed };
}
function prepareDecision(service, queue, issue, action, decision, suppliedArtifact) {
  if (decision.kind === 'reopen') {
    service.guard(service.root, action, 'advance', queue.head, {
      target_state: decision.target,
      ...(issue.reportLocation && { reportLocation: issue.reportLocation }),
    });
    return { queue, issue };
  }
  if (decision.dismissed) return { queue, issue };
  const artifact = suppliedArtifact || strategyClosureResult(service, issue);
  const delivery = new DeliveryStore(service.root, issue.id).read();
  requireThat(
    artifact || !delivery || delivery.state === 'verified',
    'Complete independent issue PR integration verification before accepting the fix.'
  );
  return afterReportWrite(recordClosingApproval(service, queue, issue, artifact, decision.automatic), (queue) => {
    issue = progressIssue(queue, issue.id, issue.state);
    checkClosure(service, queue, issue, action);
    return closingAcceptance(service, queue, issue, artifact);
  });
}

function closingAcceptance(service, queue, issue, artifact) {
  return {
    queue,
    issue,
    revisions: closureRevisions(artifact),
    accept: (closure) => retainAcceptedResult(service, queue, issue, artifact, closure),
  };
}

function closureRevisions(artifact) {
  const { issueCandidate: candidate, delivered } = artifact?.proofRevisions?.revisions ?? {};
  return { candidate, delivered };
}

function dismissalSummary(choice) {
  if (choice.id === withoutAcceptance.id) return withoutAcceptance.label + '.';
  return `Closed by the user: ${choice.label}. No fix or acceptance is claimed.`;
}

function decisionSummary(kind, choice, dismissed, automatic) {
  if (kind === 'reopen') return 'Reopened by the user for investigation.';
  if (dismissed) return dismissalSummary(choice);
  if (automatic) return 'Accepted and closed after Factory Merge using the saved opt-in.';
  return 'Accepted and closed by the user.';
}
function applyClosure(result, choice, reason, target, { dismissed, automatic, revisions }) {
  if (!choice) return;
  const attribution = closeDecisionAttribution(automatic ? 'auto-close-opt-in' : 'manual');
  result.closure = {
    reason: choice.id,
    label: choice.label,
    details: reason.trim(),
    at: new Date().toISOString(),
    ...attribution,
    ...revisions,
  };
  if (dismissed) applyDismissal(result, choice, reason, target);
  Object.assign(result.stage_records[0], {
    actor: attribution.actor,
    decisionSource: attribution.source,
    ...revisions,
  });
}

function applyDismissal(result, choice, reason, target) {
  result.notes =
    choice.id === withoutAcceptance.id
      ? [choice.description, reason.trim()].filter(Boolean).join(' ')
      : `${choice.description} ${reason.trim()} Closing without completing the work. Existing checks and unfinished steps remain unchanged.`;
  result.stage_records = [{ state: target, outcome: 'completed', actor: 'human', reason: result.summary }];
}
function decisionRun(service, id, closure, artifact, head) {
  return service.store.add({ id, closureSource: closure?.source }, 'decision', artifact?.revision ?? head);
}

function recordDecision(
  service,
  issue,
  run,
  result,
  evidence,
  target,
  basis,
  { location, moveTo, flowReopen, artifact }
) {
  const summary = result.summary,
    id = issue.id,
    state = issue.state;
  try {
    const current = readQueue(service.root, { location, issueId: id });
    requireThat(
      decisionBasis(
        current,
        current.issues.find((entry) => entry.id === issue.id)
      ) === basis,
      'The issue changed. Refresh before deciding.'
    );
    retainClosureReviews(service.root, issue);
    prepareClosureReview(service.root, issue, result.closure, artifact);
    const publishedMove = moveTo && registeredProjectStores(service.root);
    const preparation = flowReopen ? service.flows.prepareReopenedFlow({ issueId: id }) : undefined;
    const review = afterReportWrite(preparation, () => {
      const publish = () =>
        appendReview(service.root, issue, result, run, evidence, target, publishedMove ? { location: moveTo } : {});
      if (!issue.github_issue?.workflow || result.closure) return publish();
      return writeGitHubWorkflowField(service, issue, 'state', 'open').then(publish);
    });
    return afterReportWrite(
      review,
      () => {
        retainClosureReviews(service.root, { id, closure: result.closure });
        return afterReportWrite(
          moveTo && !publishedMove ? moveStoredIssue(service.root, id, location, moveTo) : undefined,
          () => {
            service.store.update(run, { issueId: id, issueState: state, status: 'completed', summary, result });
            if (issue.github_issue?.workflow)
              return service.flows.syncGitHubProgress(id).then(() => ({ state: target }));
            return { state: target };
          }
        );
      },
      {
        onFailure: (error) => {
          service.store.update(run, { issueId: id, issueState: state, status: 'blocked', summary: error.message });
          throw error;
        },
        onSettled: () => service.store.connected.delete(run.id),
      }
    );
  } catch (error) {
    service.store.update(run, { issueId: id, issueState: state, status: 'blocked', summary: error.message });
    service.store.connected.delete(run.id);
    throw error;
  }
}

function checkIdle(service, queue, issue, decision) {
  requireThat(!service.issueCleanupTasks?.has(issue.id), 'Wait for this issue’s Cleanup to finish.');
  requireThat(!service.lifecycleTasks.has(issue.id), 'Wait for this issue’s current work to finish before closing.');
  requireThat(!service.issueChats?.tasks?.has(issue.id), 'Wait for this issue’s active chat to finish before closing.');
  const actions = queue.actions.filter((a) => a.issues.includes(issue.id));
  requireThat(
    !actions.some((a) => ['reserved', 'setup', 'running'].includes(a.status)),
    'Wait for the current work to finish before closing this issue.'
  );
  // A finished result can stay unreviewed when the user is not accepting a fix.
  if (decision.kind === 'close' && !decision.dismissed) {
    const finished = actions.find((a) => a.status === 'completed');
    requireThat(
      !finished,
      `Finish reviewing the outstanding worker result${finished?.title ? ` “${finished.title}”` : ''} before accepting this issue as fixed.`
    );
  }
  requireThat(!issueHasActiveWork(service, issue.id), 'Wait for the current issue action to finish.');
}
function decisionTarget(queue, role, kind, dismissed) {
  requireThat(!(kind === 'close' && role === 'closed'), 'This issue is already closed.');
  const targetRole = kind === 'close' ? 'closed' : 'ready-for-repro';
  const matches = queue.lifecycle.filter((s) => s.role === targetRole);
  requireThat(matches.length === 1, 'The lifecycle needs one valid destination for this action.');
  return matches[0].state;
}
function checkClosure(service, queue, issue, action) {
  checkManualResults(issue);
  requireAcceptedChecklist(issue);
  service.guard(service.root, action, 'accept', queue.head);
  service.guard(service.root, action, 'close', queue.head);
}
function checkManualResults(issue) {
  requireThat(
    (issue.human_checks || []).every((check) => check.status === 'passed'),
    'Required manual checks need results: ' +
      (issue.human_checks || [])
        .filter((check) => check.status !== 'passed')
        .map((check) => check.title || check.question || check.id)
        .join(', ')
  );
}
function requireAcceptedChecklist(issue) {
  if (!issue.plan_verification) return;
  requireThat(
    issue.plan_verification.steps.every((step) =>
      step.criteria.every((criterion) => ['passed', 'skipped'].includes(criterion.status))
    ),
    'Outstanding implementation checks: ' +
      issue.plan_verification.steps
        .flatMap((step) => step.criteria)
        .filter((criterion) => !['passed', 'skipped'].includes(criterion.status))
        .map((criterion) => criterion.text || criterion.id)
        .join(', ')
  );
}
function validDecisionBasis(queue, issue, basis) {
  return basis === decisionBasis(queue, issue) || basis === progressBasis(queue);
}

function closingNotes(automatic) {
  const decision = automatic
    ? 'Factory closed the issue after Merge using the saved opt-in.'
    : 'The user selected Close issue on the issue page and accepted the finished result.';
  return decision + ' Original verification dates and limitations remain in the report.';
}

function decisionResult(target, kind, summary, reason, automatic) {
  const closing = kind === 'close';
  const details = closing
    ? {
        state: target,
        outcome: 'completed',
        notes: closingNotes(automatic),
      }
    : {
        state: target,
        outcome: 'reopened',
        notes: 'The user selected Reopen issue. Existing work and evidence are preserved; no worker was started.',
      };
  return {
    outcome: 'completed',
    summary,
    notes: [details.notes, reason.trim()].filter(Boolean).join(' '),
    remaining: [],
    user_decision: kind,
    stage_records: [
      {
        state: details.state,
        outcome: details.outcome,
        actor: automatic ? 'factory' : 'human',
        reason: reason.trim() || summary,
      },
    ],
  };
}

function decisionDestination(kind, absorbed) {
  if (absorbed) return 'archive';
  return kind === 'close' ? 'closed' : 'open';
}
