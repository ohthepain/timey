import { checkRetroClosure } from './retro-archive.mjs';
import { issueUrl } from './issue-numbers.mjs';
import { digest, requireThat } from './common.mjs';
import { readQueue } from './data.mjs';
import { listIssueStorage } from './issue-storage-actions.mjs';
import { deleteProjectIssues } from './project-issue-deletion.mjs';
import { checkedArchivedReport } from './project-archive-deletion.mjs';
import { issueClosurePreview } from './issue-decision.mjs';

function exactIssue(issues, reference) {
  const number = /^#(\d+)$/.exec(reference)?.[1];
  const matches = number
    ? issues.filter(({ issueNumber }) => issueNumber === Number(number))
    : issues.filter(({ id, title }) => id === reference || title.toLowerCase() === reference.toLowerCase());
  requireThat(matches.length > 0, 'No issue matches that reference. Ask for the exact issue.');
  requireThat(matches.length === 1, 'More than one open issue matches. Ask for the issue number or full ID.');
  return matches[0];
}

function requirePublished({ publication = { status: 'published' } }, operation) {
  requireThat(
    publication.status === 'published',
    publication.error || `The ${operation} awaits publication on the shared queue.`
  );
}

async function closeDiscussIssue(service, flows, { closeIssue, confirmIssueClosure }, { input, queue, issue, link }) {
  let confirmedBasis;
  for (;;) {
    const result = await attemptClose(service, flows, closeIssue, { input, queue, issue, link, confirmedBasis });
    if (!result.closureReview) return result;
    confirmedBasis = await confirmCloseReview(result.closureReview, confirmIssueClosure, confirmedBasis);
    if (confirmedBasis === false)
      return { ...link, status: 'cancelled', message: `Closure of “${issue.title}” was cancelled.` };
    requireThat(!input.absorbed, 'This archived proposal changed. Refresh before deciding.');
    queue = readQueue(service.root);
    issue = queue.issues.find(({ id }) => id === link.issueId);
    requireThat(issue, 'This issue is no longer open.');
  }
}

async function confirmCloseReview({ preview, basis }, confirm, previousBasis) {
  if (!preview) return previousBasis;
  return (await confirm(preview)) ? basis : false;
}

async function attemptClose(service, flows, closeIssue, { input, queue, issue, link, confirmedBasis }) {
  const { state, basis, closureReasons } = issueClosurePreview(service, issue, queue);
  const choice = closureReasons.find(({ id }) => id === input.resolution && id !== 'fixed-by');
  requireThat(choice, 'Choose a closure reason from the project’s current list.');
  const decision = {
    issueId: issue.id,
    kind: 'close',
    flowRevision: flows.read(issue).revision,
    state,
    basis,
    resolution: choice.id,
    reason: input.details,
    runClosureRetro: false,
  };
  const reviewProof = {
    absorbed: input.absorbed,
    current: () => {
      const currentQueue = decisionQueue(service, input);
      const currentIssue = currentQueue.issues.find(({ id }) => id === issue.id);
      return (
        currentIssue &&
        flows.read(currentIssue).revision === decision.flowRevision &&
        issueClosurePreview(service, currentIssue, currentQueue).basis === basis
      );
    },
    confirmation: (groupProof, outstanding) => {
      if (!outstanding.length && !confirmedBasis) return;
      const preview = {
        issueId: issue.id,
        issueNumber: issue.issueNumber,
        title: issue.title,
        resolution: choice.label,
        reason: input.details,
        outstanding,
      };
      const basis = digest(JSON.stringify({ decision, preview, groupProof }));
      if (basis !== confirmedBasis) return { basis, preview };
    },
  };
  const result = await closeIssue({ ...decision, closeWithUnresolvedProof: Boolean(confirmedBasis) }, reviewProof);
  if (result.closureReview) return result;
  requirePublished(result, 'closure');
  const saved = flows.selected(issue.id);
  requireThat(saved.closed && saved.closure, 'The issue closure has not been confirmed.');
  return { ...link, status: 'closed', closure: saved.closure };
}

function requestedClosure(service, flows, options, { input, queue, issue, link }) {
  if (input.absorbed) {
    if (issue.closure) return { ...link, status: 'closed', closure: issue.closure };
  } else if (issue.state === 'needs-approval')
    return {
      ...link,
      status: 'awaiting-approval',
      message: `“${issue.title}” is awaiting approval. It can be permanently deleted if you ask to delete it.`,
    };
  return closeDiscussIssue(service, flows, options, { input, queue, issue, link });
}

async function deleteArchived(service, flows, { confirmIssueDeletion }, input) {
  const { issues } = listIssueStorage(service, 'archive');
  const { id: issueId, issueNumber, title } = exactIssue(issues, input.reference.trim());
  const current = checkedArchivedReport(service, issueId);
  requireThat(
    issueId === input.issueId && digest(current.content) === input.reportBasis,
    'This archived issue changed. Refresh before deciding.'
  );
  const action = { selected: [{ id: issueId, location: 'archive' }] };
  const { basis } = await deleteProjectIssues(service, flows, { ...action, action: 'preview' });
  requireThat(
    digest(checkedArchivedReport(service, issueId).content) === input.reportBasis,
    'The archived report changed.'
  );
  if (!(await confirmIssueDeletion({ issueId, issueNumber, title })))
    return { issueId, status: 'cancelled', message: `Deletion of “${title}” was cancelled.` };
  const { results } = await deleteProjectIssues(service, flows, { ...action, action: 'delete', basis });
  requireThat(results[0].status === 'deleted', results[0].reason || 'Factory did not confirm the deletion.');
  return { issueId, title, status: 'deleted' };
}

function decisionQueue(service, input) {
  if (!input.absorbed) return readQueue(service.root);
  service.ownServer();
  checkedArchivedReport(service, input.issueId);
  const queue = readQueue(service.root, { location: 'archive' });
  const issue = exactIssue(queue.issues, input.reference.trim());
  checkRetroClosure(service, queue, issue, input);
  return queue;
}

export async function discussIssueDecision(service, flows, options, input) {
  if (input.action === 'delete-archived') return deleteArchived(service, flows, options, input);
  const queue = decisionQueue(service, input);
  const issue = exactIssue(queue.issues, input.reference.trim());
  const { id: issueId, issueNumber, title } = issue;
  const { revision, reportBasis, action } = input;
  requireThat(
    [issueId === input.issueId, digest(issue.content) === reportBasis, flows.read(issue).revision === revision].every(
      Boolean
    ),
    'This issue changed. Refresh before deciding.'
  );
  const link = { issueId, url: issueUrl(issue) };
  if (action === 'close') return requestedClosure(service, flows, options, { input, queue, issue, link });
  requireThat(issue.state === 'needs-approval', 'Only a proposal awaiting approval can be deleted from Discuss.');
  const accepted = await options.confirmIssueDeletion({ issueId, issueNumber, title });
  if (!accepted) return { ...link, status: 'cancelled', message: `Deletion of “${title}” was cancelled.` };
  const deleteInput = { action: 'delete-pending-issue', issueId, revision, title, reportBasis };
  service.serverControl?.allow('/api/flow-action', deleteInput);
  requirePublished(await flows.action(deleteInput), 'deletion');
  return { issueId, title, status: 'deleted' };
}
