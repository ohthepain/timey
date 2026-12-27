import { isDeepStrictEqual } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { readQueue } from './data.mjs';
import { requireIndependentIssue } from './issue-group.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { isInvestigation } from './investigation-records.mjs';
import { formatIssueReport } from './issue-report-format.mjs';
import { readSavedReport } from './report-document.mjs';
import { storedIssuePath } from './issue-report-storage.mjs';
import { idleRetro } from './retro-review.mjs';

function receipt(root, id) {
  return join(root, '.issues/flows', id, 'retro-archive.json');
}

function requireSource(service, queue, issue) {
  requireThat(
    issue.state === 'needs-approval' && !issue.closure && !issue.issue_group,
    'Only an independent proposal awaiting approval can use Retro Archive.'
  );
  requireIndependentIssue(service.root, issue.id);
  requireThat(
    !issueHasActiveWork(service, issue.id) &&
      !queue.actions.some((a) => a.issues.includes(issue.id) && ['reserved', 'setup', 'running'].includes(a.status)),
    'Wait for the current issue operation to finish.'
  );
  requireThat(
    queue.closureReasons.some((choice) => choice.id === 'duplicate'),
    'Configure the Duplicate closure reason first.'
  );
}

function absorbingIssue(service, targetId) {
  const queue = readQueue(service.root, { issueId: targetId });
  const target = queue.issues.find((issue) => issue.id === targetId);
  requireThat(target, 'Choose an open absorbing issue.');
  const folder = queue.issueFolders.find((entry) => entry.id === target.folderId);
  requireThat(
    ['needs-approval', 'backlog'].includes(target.state) &&
      idleRetro(service, target, folder?.name) &&
      !isInvestigation(target, service.flows.read(target)),
    'Choose an idle Retro proposal or approved backlog issue as the absorbing issue.'
  );
  return target;
}

export function authorizeRetroArchive(service, id, approval) {
  const { root } = service;
  const queue = readQueue(root, { issueId: id });
  const issue = queue.issues.find((entry) => entry.id === id);
  requireThat(
    issue && approval.absorbed === true && approval.targetId !== id,
    'Authorize full absorption into a different Retro issue.'
  );
  requireSource(service, queue, issue);
  const flow = service.flows.read(issue);
  requireThat(!isInvestigation(issue, flow), 'Use direct Archive for an Investigation.');
  requireThat(
    flow.revision === approval.revision && digest(issue.content) === approval.reportBasis,
    'This issue changed. Refresh before archiving.'
  );
  const target = absorbingIssue(service, approval.targetId);
  const authorize = prepareAuthorization(root, issue, target, approval);
  return { content: issue.content, authorize };
}
function prepareAuthorization(root, issue, target, approval) {
  const { id } = issue;
  const path = receipt(root, id);
  const record = {
    ...approval,
    issueNumber: issue.issueNumber,
    targetNumber: target.issueNumber,
    archiveBasis: digest(formatIssueReport(issue.content)),
  };
  if (existsSync(path)) {
    requireThat(
      isDeepStrictEqual(readJson(path), record),
      'The saved Retro authorization differs. Reconcile it before retrying.'
    );
    return () => {};
  }
  requireThat(
    !existsSync(storedIssuePath(root, id, 'archive')),
    'Another archive exists. Reconcile it before retrying.'
  );
  return () => {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, record);
  };
}

export function checkRetroRetry(service, approval) {
  const { issueId } = approval;
  const { content } = readSavedReport(service.root, issueId, 'archive');
  const issue = service.flows.selected(issueId);
  requireThat(issue.location === 'archive', 'Resolve the duplicate report before retrying Archive.');
  const saved = readAuthorization(service, issue, approval);
  requireThat(
    saved.targetId === approval.targetId && saved.reportBasis === approval.reportBasis,
    'The Retro archive request changed.'
  );
  if (issue.closure) {
    requireTargetLink(saved, { resolution: issue.closure.reason, details: issue.closure.details });
    return;
  }
  requireThat(
    [saved.reportBasis, saved.archiveBasis].includes(digest(content)) &&
      service.flows.read(issue).revision === saved.revision,
    'The archived proposal changed.'
  );
}

function readAuthorization(service, issue, input) {
  if (service.sharedIssues)
    requireThat(
      service.sharedIssues.storageStatus(issue.id)?.status === 'published',
      'The shared archive is still pending.'
    );
  const path = receipt(service.root, issue.id);
  requireThat(existsSync(path), 'This archive has no full absorption authorization.');
  const saved = readJson(path);
  requireThat(
    [
      saved.issueId === issue.id,
      saved.issueNumber === issue.issueNumber,
      saved.revision === input.revision,
      saved.absorbed === true,
    ].every(Boolean),
    'The authorized issue changed.'
  );
  return saved;
}
export function checkRetroClosure(service, queue, issue, input) {
  const saved = readAuthorization(service, issue, input);
  requireTargetLink(saved, input);
  if (issue.closure) {
    requireThat(
      issue.closure.reason === 'duplicate' && issue.closure.details === input.details.trim(),
      'The recorded closure differs from this request.'
    );
    return;
  }
  requireSource(service, queue, issue);
  requireThat([saved.reportBasis, saved.archiveBasis].includes(input.reportBasis), 'The authorized report changed.');
  requireThat(
    absorbingIssue(service, saved.targetId).issueNumber === saved.targetNumber,
    'The absorbing issue changed.'
  );
}

function requireTargetLink(saved, input) {
  requireThat(input.resolution === 'duplicate', 'Fully absorbed issues use the Duplicate closure reason.');
  const links = [...(input.details || '').matchAll(/(?:^|[\s(])\/\?issue=([\w-]+)(?=$|[\s).,])/g)];
  requireThat(
    links.length === 1 && [saved.targetId, String(saved.targetNumber)].includes(links[0][1]),
    'Link the authorized absorbing issue in the Duplicate details.'
  );
}
