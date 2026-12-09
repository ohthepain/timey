import { parse } from 'yaml';
import { digest, requireThat } from './common.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { deleteArchivedIssueReport } from './issue-report-storage.mjs';
import { isKilledBossBatch, requireUnmergedIssue } from './merged-issue.mjs';
import { groupChildren } from './issue-group.mjs';
import { checkedArchivedReport } from './project-archive-deletion.mjs';
import { startBackgroundAction } from './server-action-inventory.mjs';
import { stackedMaster } from './stacked-master.mjs';
import { checkOpenDeletionBeforeRewind } from './stores/deletion.mjs';
import { discardableWork } from './stores/discard-work.mjs';
import { deleteRegisteredReport } from './stores/report-access.mjs';

function reviewIssue(service, workflow, { id, location }) {
  if (location === 'archive') {
    const { content } = checkedArchivedReport(service, id);
    const header = parse(content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)[1]);
    return { id, location, title: header.title || id, reportBasis: digest(content) };
  }
  const issue = workflow.selected(id);
  requireThat(issue.location === 'open' && !issue.closed, 'Only archived or open issues can be deleted here.');
  requireIdle(service, workflow, id);
  const flow = workflow.read(issue);
  requireThat(!flow.closing, 'Finish the issue’s closure before deleting it.');
  const masterId = workflow.groups.masterId(id);
  const killedBossBatch = isKilledBossBatch(flow);
  return {
    id,
    location,
    title: issue.title,
    reportBasis: digest(issue.content),
    revision: flow.revision,
    masterId,
    proposal: issue.state === 'needs-approval',
    killedBossBatch,
    rewind: !killedBossBatch && needsRewind(service, issue, flow),
  };
}

function needsRewind(service, issue, flow) {
  return Boolean(flow.discarding || flowWorkspace(service, flow) || (stackedMaster(issue) && discardableWork(flow)));
}

function requireIdle(service, workflow, id) {
  requireThat(
    !issueHasActiveWork(service, id) && !['playing', 'waiting'].includes(workflow.autoplay?.get(id)?.mode),
    'Wait for this issue’s active operation to finish.'
  );
}

function rowBasis(row) {
  return digest(JSON.stringify(row));
}

async function reviewSelectionIssue(service, workflow, entry) {
  const row = reviewIssue(service, workflow, entry);
  if (row.location === 'archive') return row;
  await reviewEditableIssue(service, workflow, row.id, row.killedBossBatch);
  if (row.masterId) await reviewMaster(service, workflow, row.masterId);
  const current = reviewIssue(service, workflow, entry);
  requireThat(
    rowBasis(current) === rowBasis(row),
    'This issue changed during review. Review it again before deleting.'
  );
  return row;
}

async function reviewEditableIssue(service, workflow, id, killedBossBatch = false) {
  requireUnmergedIssue(service.root, id);
  workflow.groups.requireScopeStable(id);
  if (service.projectStores) await workflow.requireAvailableClaim({ issueId: id, action: 'delete-pending-issue' });
  if (!killedBossBatch) await workflow.requireEditableIssue(id);
}

async function reviewMaster(service, workflow, masterId) {
  requireThat(!service.sharedIssues, 'Detach this issue before deleting it from the shared Git queue.');
  const master = workflow.selected(masterId);
  requireThat(workflow.groups.canDetach(master), 'Wait for the master issue’s active operation to finish.');
  requireIdle(service, workflow, masterId);
  await reviewEditableIssue(service, workflow, masterId);
}

function reviewedIssue(row) {
  const { id, title, masterId, rewind, killedBossBatch } = row;
  return { id, title, masterId, rewind, killedBossBatch, basis: rowBasis(row) };
}

async function reviewSelection(service, workflow, selected) {
  const issues = [];
  const blocked = [];
  for (const entry of selected) {
    try {
      const row = await reviewSelectionIssue(service, workflow, entry);
      const masterTitle = row.masterId ? workflow.selected(row.masterId).title : undefined;
      issues.push({ ...reviewedIssue(row), masterTitle });
    } catch (error) {
      blocked.push({ id: entry.id, reason: error.message });
    }
  }
  return { issues, blocked };
}

async function deleteIssue(service, workflow, row) {
  if (row.location === 'archive') {
    const { content } = checkedArchivedReport(service, row.id);
    requireThat(digest(content) === row.reportBasis, 'The archived report changed after review.');
    await deleteArchivedIssueReport(service.root, row.id, content);
    return 'deleted';
  }
  if (row.proposal && !row.masterId && !row.rewind) return deleteProposal(workflow, row);
  requireThat(
    service.sharedIssues || service.projectStores,
    'The project Issue Store is required to delete an open issue.'
  );
  const issue = workflow.selected(row.id);
  requireThat(digest(issue.content) === row.reportBasis, 'The issue report changed. Review it again before deleting.');
  if (row.killedBossBatch) return deleteKilledBatchReport(service, issue, row.revision);
  let revision = row.revision;
  if (row.rewind) {
    if (service.projectStores) await checkOpenDeletionBeforeRewind(service.projectStores, row);
    requireIdle(service, workflow, row.id);
    const flow = workflow.read(issue);
    requireThat(flow.revision === row.revision, 'This issue changed after review. Review it again before deleting.');
    revision = (await workflow.rewindIssueRun(issue, flow, { deleting: true })).revision;
  }
  if (service.sharedIssues) return deletionPublication(service.sharedIssues.deleteProposal(issue));
  await deleteRegisteredReport(service.root, issue, 'open', revision, row.masterId);
  const children = groupChildren(issue).map(({ id }) => id);
  if (children.length) await service.projectStores.refresh({ issueIds: children });
  if (row.masterId) workflow.pause(row.masterId, 'A deleted sub-issue was removed from the master.');
  return 'deleted';
}

async function deleteKilledBatchReport(service, issue, revision) {
  requireThat(service.projectStores, 'The project Issue Store is required to delete a killed Boss batch.');
  await deleteRegisteredReport(service.root, issue, 'killed-boss-batch', revision);
  return 'deleted';
}

async function deleteProposal(workflow, row) {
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
  return deletionPublication(result.publication);
}

function deletionPublication(publication) {
  if (publication?.status === 'review') return 'review';
  requireThat(
    !publication || publication.status === 'published',
    publication?.error || 'Factory did not confirm the deletion.'
  );
  return 'deleted';
}

async function deleteSelectionIssue(service, workflow, entry, deleted) {
  const row = await reviewSelectionIssue(service, workflow, entry);
  const reviewed = !row.masterId && deleted.has(entry.masterId) ? { ...row, masterId: entry.masterId } : row;
  requireThat(entry.basis === rowBasis(reviewed), 'This issue changed after review. Review it again before deleting.');
  return deleteIssue(service, workflow, row);
}

function requeueUnblockedIssues(pending, deferred, deleted) {
  for (const [row, holders] of deferred) {
    if (!holders.every((id) => deleted.has(id))) continue;
    pending.push(row);
    deferred.delete(row);
  }
}

async function deleteReviewedIssues(rows, onProgress, apply) {
  const results = new Map();
  const deleted = new Set();
  const deferred = new Map();
  const pending = rows.toSorted((first, second) => Number(Boolean(first.masterId)) - Number(Boolean(second.masterId)));
  for (const row of pending) {
    results.delete(row.id);
    onProgress({ currentId: row.id, processed: results.size, deleted: deleted.size, total: rows.length });
    try {
      const status = await apply(row, deleted);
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

export async function deleteProjectIssues(
  service,
  workflow,
  { action, selected, basis, partial = false },
  onProgress = () => {}
) {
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
  let rows;
  if (partial) {
    if (action === 'preview') return reviewSelection(service, workflow, selected);
    requireThat(
      selected.every((row) => typeof row.basis === 'string' && /^[a-f0-9]{64}$/.test(row.basis)),
      'Review each issue before confirming deletion.'
    );
    rows = selected;
  } else {
    rows = await Promise.all(selected.map((row) => reviewSelectionIssue(service, workflow, row)));
    const reviewedBasis = digest(JSON.stringify(rows));
    if (action === 'preview') return { basis: reviewedBasis, issues: rows.map(({ id, title }) => ({ id, title })) };
    requireThat(basis === reviewedBasis, 'The selected issues changed. Review them again before deleting.');
  }
  service.issueStorageTasks ||= new Set();
  const task = startBackgroundAction(
    'project-issue-deletion',
    'selected',
    'Delete selected issues',
    rows.map(({ id, title }) => title || id).join(', ')
  );
  requireThat(
    ![...service.issueStorageTasks].some(({ id }) => id === task.id),
    'A selected-issue deletion is already running.'
  );
  service.issueStorageTasks.add(task);
  try {
    const reviewed = partial ? rows : rows.map((row) => ({ ...reviewedIssue(row), location: row.location }));
    return {
      results: await deleteReviewedIssues(reviewed, onProgress, (row, deleted) =>
        deleteSelectionIssue(service, workflow, row, deleted)
      ),
    };
  } finally {
    service.issueStorageTasks.delete(task);
  }
}
