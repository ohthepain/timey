import { planDiscard, discardReview } from './flow-discard.mjs';
import { parse } from 'yaml';
import { enqueueBackgroundJob, startBackgroundJobs } from './background-jobs.mjs';
import { deletionContext } from './stores/deletion-context.mjs';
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
import { cleanReleasedIssueUploads } from './stores/runtime.mjs';

const deletionKind = 'project-issue-deletion';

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
    rewind: killedBossBatch ? !flow.discarded || Boolean(flow.discarding) : needsRewind(service, issue, flow),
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
  if (service.projectStores) {
    const current = await service.projectStores.readIssueReport(row.id);
    requireThat(digest(current.report) === row.reportBasis, 'The issue changed during review.');
    row.storeRevision = current.revision;
    row.homeEpoch = current.homeEpoch;
    row.storeId = current.storeId;
    if (row.location === 'archive')
      row.revision = (await service.projectStores.coordination.get('flows/' + row.id))?.revision ?? null;
  }
  if (row.location === 'archive') return row;
  await reviewEditableIssue(service, workflow, row.id, row.killedBossBatch);
  if (row.rewind) {
    const issue = workflow.selected(row.id);
    row.review = discardReview(await planDiscard(workflow, issue, workflow.read(issue)));
    requireThat(!row.review.blocked, row.review.summary);
  }
  if (row.masterId) await reviewMaster(service, workflow, row.masterId);
  const current = reviewIssue(service, workflow, entry);
  requireThat(
    rowBasis({ ...row, ...current }) === rowBasis(row),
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
  return {
    id,
    title,
    masterId,
    rewind,
    killedBossBatch,
    storeRevision: row.storeRevision,
    revision: row.revision,
    summary: row.review?.summary,
    basis: rowBasis(row),
  };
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

async function deleteIssue(service, workflow, row, options) {
  if (row.location === 'archive') {
    const { content } = checkedArchivedReport(service, row.id);
    requireThat(digest(content) === row.reportBasis, 'The archived report changed after review.');
    await deleteArchivedIssueReport(service.root, row.id, content, options);

    return 'deleted';
  }
  if (row.proposal && !row.masterId && !row.rewind) return deleteProposal(workflow, row, options);
  requireThat(
    service.sharedIssues || service.projectStores,
    'The project Issue Store is required to delete an open issue.'
  );
  const issue = workflow.selected(row.id);
  requireThat(digest(issue.content) === row.reportBasis, 'The issue report changed. Review it again before deleting.');
  if (row.killedBossBatch)
    requireThat(service.projectStores, 'The project Issue Store is required to delete a killed Boss batch.');
  const revision = row.rewind ? await rewindForDeletion(service, workflow, row, issue, options) : row.revision;
  if (service.sharedIssues && !row.killedBossBatch)
    return deletionPublication(service.sharedIssues.deleteProposal(issue));
  const purpose = row.killedBossBatch ? 'killed-boss-batch' : 'open';
  await deleteRegisteredReport(service.root, issue, purpose, revision, row.masterId, options);

  if (row.killedBossBatch) return 'deleted';
  const children = groupChildren(issue).map(({ id }) => id);
  if (children.length) await service.projectStores.refresh({ issueIds: children });
  if (row.masterId) workflow.pause(row.masterId, 'A deleted sub-issue was removed from the master.');
  return 'deleted';
}

async function rewindForDeletion(service, workflow, row, issue, options) {
  if (service.projectStores) await checkOpenDeletionBeforeRewind(service.projectStores, row, options);
  requireIdle(service, workflow, row.id);
  const flow = workflow.read(issue);
  requireThat(flow.revision === row.revision, 'This issue changed after review. Review it again before deleting.');
  await deletionContext.getStore()?.checkpoint();
  try {
    return (await workflow.rewindIssueRun(issue, flow, { deleting: true, basis: row.review?.basis })).revision;
  } catch (error) {
    error.message = 'Rewind failed before Permanent Delete. ' + error.message;
    throw error;
  }
}

async function deleteProposal(workflow, row, options) {
  const result = await workflow.action(
    {
      action: 'delete-pending-issue',
      issueId: row.id,
      title: row.title,
      reportBasis: row.reportBasis,
      revision: row.revision,
    },
    { storesReady: true, deletionOptions: options }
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

async function checkedSelectionIssue(service, workflow, entry, deleted) {
  const row = await reviewSelectionIssue(service, workflow, entry);
  const reviewed = !row.masterId && deleted.has(entry.masterId) ? { ...row, masterId: entry.masterId } : row;
  requireThat(entry.basis === rowBasis(reviewed), 'This issue changed after review. Review it again before deleting.');
  return row;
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
  { action, selected, basis, partial = false, background = false },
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
    if (action === 'preview')
      return {
        basis: reviewedBasis,
        issues: rows.map(({ id, title, review }) => ({ id, title, summary: review?.summary })),
      };
    requireThat(basis === reviewedBasis, 'The selected issues changed. Review them again before deleting.');
  }
  const reviewed = partial ? rows : rows.map((row) => ({ ...reviewedIssue(row), location: row.location }));
  if (background) return acceptDeletion(service, workflow, reviewed);
  const task = startDeletionAction(service, 'selected', 'Delete selected issues', rows);
  try {
    return { results: await applyDeletion(service, workflow, reviewed, onProgress) };
  } finally {
    service.issueStorageTasks.delete(task);
  }
}

function startDeletionAction(service, id, title, rows) {
  service.issueStorageTasks ||= new Set();
  requireThat(
    ![...service.issueStorageTasks].some(({ kind }) => kind === deletionKind),
    'A selected-issue deletion is already running.'
  );
  const task = startBackgroundAction(deletionKind, id, title, rows.map(({ id, title }) => title || id).join(', '));
  service.issueStorageTasks.add(task);
  return task;
}

function applyDeletion(service, workflow, rows, onProgress, options) {
  return deleteReviewedIssues(rows, onProgress, async (entry, deleted) => {
    const row = await checkedSelectionIssue(service, workflow, entry, deleted);
    return deleteIssue(service, workflow, row, options);
  });
}

async function acceptDeletion(service, workflow, selected) {
  const { issues, blocked } = await reviewSelection(service, workflow, selected);
  const reviewed = new Map(issues.map((row) => [row.id, row]));
  const rows = selected.flatMap((entry) => {
    const issue = reviewed.get(entry.id);
    if (!issue) return [];
    if (issue.basis === entry.basis) return [{ location: entry.location, ...issue }];
    blocked.push({ id: entry.id, reason: 'This issue changed after review. Review it again before deleting.' });
    return [];
  });
  rows.sort((a, b) => Number(Boolean(a.masterId)) - Number(Boolean(b.masterId)));
  const result = await enqueueBackgroundJob(service, {
    kind: deletionKind,
    title: 'Permanent Delete',
    rows,
    blocked,
  }).catch((error) => {
    if (error.code !== 'STORE_MIGRATING') throw error;
    return { accepted: [], blocked, reason: error.message };
  });
  if (result.accepted.length) startDeletionJobs(service, workflow);
  return result;
}

function finishItem(job, rows, index, result) {
  const now = Date.now();
  const results = [...job.results];
  if (result) results[index] = result;
  const cancelling = job.status === 'cancelling';
  if (cancelling) {
    for (let i = 0; i < rows.length; i++) results[i] ??= { status: 'kept', reason: 'Cancelled before deletion.' };
  }
  const finished = rows.every((_, i) => results[i]);
  const status = finished ? (cancelling ? 'cancelled' : 'completed') : job.status;
  return {
    ...job,
    results,
    status,
    updatedAt: now,
    phase: finished ? 'Finished' : 'Queued',
    currentId: null,
    elapsedMs: (job.elapsedMs ?? 0) + now - (job.startedAt ?? now),
    samples: (job.samples ?? 0) + 1,
    startedAt: null,
    retries: 0,
    retryAt: 0,
    error: null,
  };
}

async function cleanupItem(service, operationId, context) {
  const project = service.projectStores;
  const result = await project.resumeDelete({ operationId });
  await project.refresh({ issueIds: [result.issueId] });
  if (result.queuedUploads?.length) {
    await context.change((job) => ({ ...job, phase: 'Cleaning up S3 objects…', updatedAt: Date.now() }));
    await context.checkpoint(true);
    await cleanReleasedIssueUploads(service, result.queuedUploads);
  }
  return { status: 'deleted' };
}

async function performItem(service, workflow, entry, deleted, operationId, context) {
  const project = service.projectStores;
  const key = 'operations/' + operationId;
  const saved = await project.coordination.get(key);
  if (await needsRecovery(project, saved)) return cleanupItem(service, operationId, context);
  await context.checkpoint();
  const row = await checkedSelectionIssue(service, workflow, entry, deleted);
  await context.checkpoint();
  if (row.location === 'archive') context.archiveFlow = { key: 'flows/' + row.id, revision: row.revision };
  const options = { scoped: true, operationId, storeRevision: row.storeRevision };
  const status = await deleteIssue(service, workflow, row, options);
  if (status === 'review') return { status: 'kept', reason: 'Deletion is awaiting review.' };
  if (service.sharedIssues && !(await project.coordination.get(key))) return { status };
  return cleanupItem(service, operationId, context);
}

async function runItem(service, workflow, job, rows, index, context) {
  const entry = rows[index];
  const operationId = 'background-delete-' + job.id + '-' + index;
  const deleted = new Set(rows.filter((_, i) => job.results[i]?.status === 'deleted').map((row) => row.id));
  const project = service.projectStores;
  try {
    return await deletionContext.run(context, () =>
      performItem(service, workflow, entry, deleted, operationId, context)
    );
  } catch (error) {
    const catalog = await project.coordination.get('catalog/' + entry.id);
    if (catalog?.value.deletionOperation === operationId || error.pending) throw error;
    return itemFailure(error, job, rows, index);
  }
}

function itemFailure(error, job, rows, index) {
  if (error.code === 'JOB_INTERRUPTED') return null;
  if (error.code === 'STORE_CONFLICT' && (job.retries ?? 0) < 2) throw error;
  if (error.code === 'STORE_ISSUE_REFERENCED' && canDefer(error, job, rows, index)) return { defer: true };
  if (isTransient(error)) throw error;
  const status = error.code === 'STORE_INVALID_OPERATION' ? 'failed' : 'kept';
  return { status, reason: error.message };
}

function canDefer(error, job, rows, index) {
  if (job.deferred?.includes(index)) return false;
  const waiting = new Set(rows.filter((_, i) => !job.results[i]).map((row) => row.id));
  return error.referenceIssueIds.some((id) => waiting.has(id));
}

function isTransient(error) {
  if (!error.code) return /temporar|timed out|network|connection|outage/i.test(error.message);
  return ![
    'STORE_MIGRATING',
    'STORE_ISSUE_REFERENCED',
    'STORE_CONFLICT',
    'STORE_BUSY',
    'STORE_MERGED',
    'STORE_ISSUE_MISSING',
    'STORE_RETENTION_INDEX_REQUIRED',
    'STORE_INVALID_OPERATION',
  ].includes(error.code);
}

function nextItem(job, rows) {
  if (job.currentId) return rows.findIndex((row) => row.id === job.currentId);
  const fresh = rows.findIndex((_, i) => !job.results[i] && !job.deferred?.includes(i));
  return fresh >= 0 ? fresh : rows.findIndex((_, i) => !job.results[i]);
}

async function deletionStep(service, workflow, job, rows, context) {
  const index = nextItem(job, rows);
  if (job.status === 'cancelling' && !job.currentId) return (value) => finishItem(value, rows, index, null);
  const currentId = rows[index].id;
  const current = await context.change((value) => ({
    ...value,
    currentId,
    status: value.status === 'outage' ? 'running' : value.status,
    startedAt: value.startedAt ?? Date.now(),
    phase: value.currentId ? 'Reconciling deletion…' : 'Removing issues…',
  }));
  const result = await runItem(service, workflow, current, rows, index, context);
  if (result?.defer) return (value) => ({ ...value, currentId: null, deferred: [...(value.deferred ?? []), index] });
  if (!result) return (value) => (value.status === 'cancelling' ? finishItem(value, rows, index, null) : value);
  return (value) => finishItem(value, rows, index, result);
}

export function startDeletionJobs(service, workflow) {
  return startBackgroundJobs(service, {
    [deletionKind]: (job, rows, context) =>
      deletionStep(service, typeof workflow === 'function' ? workflow() : workflow, job, rows, context),
  });
}

async function needsRecovery(project, saved) {
  if (!saved) return false;
  if (saved.value.status !== 'retryable') return true;
  const gate = await project.coordination.get('project/migration');
  return gate?.value.operationId === saved.value.id;
}
