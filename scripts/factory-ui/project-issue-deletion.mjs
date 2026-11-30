import { parse } from 'yaml';
import { digest, requireThat } from './common.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { deleteArchivedIssueReport } from './issue-report-storage.mjs';
import { checkedArchivedReport } from './project-archive-deletion.mjs';
import { backgroundAction } from './server-action-inventory.mjs';

function reviewIssue(service, workflow, { id, location }) {
  if (location === 'archive') {
    const { content } = checkedArchivedReport(service, id);
    const header = parse(content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)[1]);
    return { id, location, title: header.title || id, reportBasis: digest(content) };
  }
  const issue = workflow.selected(id);
  requireThat(
    issue.location === 'open' && issue.state === 'needs-approval' && !issue.closed,
    'Only archived issues and proposals awaiting approval can be deleted here.'
  );
  requireThat(!issueHasActiveWork(service, id), 'Wait for this issue’s active operation to finish.');
  const flow = workflow.read(issue);
  requireThat(!flowWorkspace(service, flow), 'This issue has a workspace that needs cleanup first.');
  return { id, location, title: issue.title, reportBasis: digest(issue.content), revision: flow.revision };
}

async function deleteIssue(service, workflow, row) {
  if (row.location === 'archive') {
    const { content } = checkedArchivedReport(service, row.id);
    requireThat(digest(content) === row.reportBasis, 'The archived report changed after review.');
    await deleteArchivedIssueReport(service.root, row.id, content);
    return 'deleted';
  }
  const result = await workflow.action(
    {
      action: 'delete-pending-issue',
      issueId: row.id,
      title: row.title,
      reportBasis: row.reportBasis,
      revision: row.revision,
    },
    { storesReady: true }
  );
  const publication = result.publication;
  if (publication?.status === 'review') return 'review';
  requireThat(!publication, publication?.error || 'Factory did not confirm the deletion.');
  return 'deleted';
}

function requeueUnblockedIssues(pending, deferred, deleted) {
  for (const [row, holders] of deferred) {
    if (!holders.every((id) => deleted.has(id))) continue;
    pending.push(row);
    deferred.delete(row);
  }
}

async function deleteReviewedIssues(service, workflow, rows, onProgress) {
  const results = new Map();
  const deleted = new Set();
  const deferred = new Map();
  const pending = [...rows];
  for (const row of pending) {
    results.delete(row.id);
    onProgress({ currentId: row.id, processed: results.size, deleted: deleted.size, total: rows.length });
    try {
      const status = await deleteIssue(service, workflow, row);
      results.set(row.id, { id: row.id, status });
      if (status === 'deleted') {
        deleted.add(row.id);
        requeueUnblockedIssues(pending, deferred, deleted);
      }
    } catch (error) {
      results.set(row.id, { id: row.id, status: 'kept', reason: error.message });
      if (error.pending) break;
      if (error.code === 'STORE_ISSUE_REFERENCED' && error.referenceIssueIds?.length)
        deferred.set(row, error.referenceIssueIds);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return rows.map(
    ({ id }) =>
      results.get(id) ?? { id, status: 'kept', reason: 'Another deletion is pending. Finish it before retrying.' }
  );
}

export async function deleteProjectIssues(service, workflow, { action, selected, basis }, onProgress = () => {}) {
  service.ownServer();
  requireThat(['preview', 'delete'].includes(action), 'Choose whether to review or confirm deletion.');
  requireThat(
    Array.isArray(selected) &&
      selected.length > 0 &&
      selected.length <= 500 &&
      selected.every(
        (row) => typeof row?.id === 'string' && /^[\w-]+$/.test(row.id) && ['open', 'archive'].includes(row.location)
      ) &&
      new Set(selected.map(({ id }) => id)).size === selected.length,
    'Select between 1 and 500 distinct saved issues.'
  );
  const rows = selected.map((row) => reviewIssue(service, workflow, row));
  const reviewedBasis = digest(JSON.stringify(rows));
  if (action === 'preview') return { basis: reviewedBasis, issues: rows.map(({ id, title }) => ({ id, title })) };
  requireThat(basis === reviewedBasis, 'The selected issues changed. Review them again before deleting.');
  service.issueStorageTasks ||= new Set();
  const task = backgroundAction(
    'project-issue-deletion',
    'selected',
    'Delete selected issues',
    rows.map(({ title }) => title).join(', ')
  );
  requireThat(
    ![...service.issueStorageTasks].some(({ id }) => id === task.id),
    'A selected-issue deletion is already running.'
  );
  service.issueStorageTasks.add(task);
  try {
    return { results: await deleteReviewedIssues(service, workflow, rows, onProgress) };
  } finally {
    service.issueStorageTasks.delete(task);
  }
}
