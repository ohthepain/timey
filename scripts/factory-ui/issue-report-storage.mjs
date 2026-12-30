import { retainClosureReviews } from './closure-review.mjs';
import { requireUnmergedIssue } from './merged-issue.mjs';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { parse, parseDocument } from 'yaml';
import { git, requireThat } from './common.mjs';
import { sharedIssueQueueEnabled } from './shared-issue-config.mjs';
import { formatIssueReport } from './issue-report-format.mjs';
import {
  commitStoredReport,
  deleteRegisteredReport,
  moveRegisteredReport,
  registeredProjectStores,
} from './stores/report-access.mjs';

const directories = { open: '.issues', closed: '.issues/closed', archive: '.issues/archive', github: '.issues/github' };

function stat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function issueStorageDirectory(root, location) {
  requireThat(Object.hasOwn(directories, location), 'Choose a valid issue location.');
  const queue = join(root, directories.open);
  const path = join(root, directories[location]);
  for (const directory of new Set([queue, path])) {
    const details = stat(directory);
    requireThat(!details || details.isDirectory(), 'The issue storage folder must be a real directory.');
  }
  return path;
}

export function storedIssuePath(root, id, location = 'open') {
  requireThat(typeof id === 'string' && /^[\w-]+$/.test(id), 'Choose a valid saved issue ID.');
  return join(issueStorageDirectory(root, location), id + '.md');
}

export function listStoredIssues(root, location = 'open') {
  const path = issueStorageDirectory(root, location);
  if (!stat(path)) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => /^\d[\w-]*\.md$/.test(entry.name) && entry.isFile())
    .map((entry) => join(path, entry.name))
    .sort();
}

function reportFile(path) {
  const details = stat(path);
  requireThat(!details || details.isFile(), 'The issue report must be a regular file.');
  return details;
}

function sameFile(left, right) {
  return right && left.dev === right.dev && left.ino === right.ino;
}

export function moveStoredIssue(root, id, from, to, { expectedContent } = {}) {
  requireThat(from !== to, 'Choose a different issue location.');
  if (registeredProjectStores(root)) return moveRegisteredReport(root, id, from, to, expectedContent);
  const source = storedIssuePath(root, id, from);
  const destination = storedIssuePath(root, id, to);
  const lock = join(root, '.issues/factory.lock');
  mkdirSync(lock);
  try {
    const sourceFile = reportFile(source);
    const destinationFile = reportFile(destination);
    if (!sourceFile) {
      requireThat(destinationFile, 'The issue report is missing.');
      assertExpectedReport(destination, id, expectedContent);
      return destination;
    }
    assertExpectedReport(source, id, expectedContent);
    if (!destinationFile) {
      mkdirSync(dirname(destination), { recursive: true });
      linkSync(source, destination);
    } else {
      requireThat(sameFile(sourceFile, destinationFile), 'Another report already exists at the destination.');
    }
    requireThat(sameFile(sourceFile, reportFile(source)), 'The source issue changed during the move.');
    unlinkSync(source);
    return destination;
  } finally {
    rmdirSync(lock);
  }
}

export function compactReportHeader(header) {
  const start = header.search(/^accepted_result:\r?\n  revision: [a-f0-9]{40}\r?$/m);
  if (start < 0) return header;
  const body = header.slice(start + 'accepted_result:'.length);
  const next = body.search(/^[^\s]/m);
  const rest = next < 0 ? '' : body.slice(next);
  const compact = header.slice(0, start) + rest;
  return /(^|\s)\*[\w-]/m.test(compact) ? header : compact;
}

export function reportMetadata(content) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return frontmatter ? parse(frontmatter[1]) : null;
}

function assertExpectedReport(path, id, expectedContent) {
  const content = readFileSync(path, 'utf8');
  requireThat(reportMetadata(content)?.id === id, 'The report does not belong to the selected issue.');
  requireThat(expectedContent === undefined || content === expectedContent, 'The report changed before the move.');
}

export function formatArchivedIssue(root, id, expectedContent) {
  if (registeredProjectStores(root)) return moveRegisteredReport(root, id, 'archive', 'archive', expectedContent);
  const path = storedIssuePath(root, id, 'archive');
  const lock = join(root, '.issues/factory.lock');
  mkdirSync(lock);
  try {
    const details = reportFile(path);
    requireThat(details, 'The archived report is missing.');
    const content = readFileSync(path, 'utf8');
    const formatted = formatIssueReport(content);
    assertExpectedReport(path, id, content);
    requireThat(
      expectedContent === undefined || content === expectedContent || formatted === formatIssueReport(expectedContent),
      'The local archive copy needs reconciliation.'
    );
    if (formatted !== content) replaceReport(path, formatted, details.mode);
  } finally {
    rmdirSync(lock);
  }
}

function replaceReport(path, content, mode) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: mode & 0o777 });
    renameSync(temporary, path);
  } finally {
    if (stat(temporary)) unlinkSync(temporary);
  }
}

export function renameStoredIssue(root, issue, title) {
  return updateStoredIssueMetadata(root, issue, { title });
}

export function changedMetadata(issue, changes) {
  const content = issue.content;
  const header = content.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  requireThat(header, 'The issue report has no valid metadata.');
  const metadata = parseDocument(header[2]);
  requireThat(
    !metadata.errors.length && metadata.get('id') === issue.id,
    'The report does not belong to the selected issue.'
  );
  applyMetadata(metadata, changes);
  const replacement = metadata.toString().trimEnd().replaceAll('\n', header[1].slice(3));
  return formatIssueReport(header[1] + replacement + header[3] + content.slice(header[0].length));
}

export function updateStoredIssueMetadata(root, issue, changes) {
  if (registeredProjectStores(root)) {
    requireUnmergedIssue(root, issue.id);
    return commitStoredReport(root, issue, changedMetadata(issue, changes));
  }
  return updateLocalReportGroup(root, [{ issue, changes }]);
}

function updateLocalReportGroup(root, updates) {
  const lock = join(root, '.issues/factory.lock');
  mkdirSync(lock);
  const written = [];
  try {
    const reports = updates.map(({ issue, changes }) => {
      requireUnmergedIssue(root, issue.id);
      const path = storedIssuePath(root, issue.id, issue.location);
      const details = reportFile(path);
      requireThat(details, 'The issue report is missing.');
      const content = readFileSync(path, 'utf8');
      requireThat(content === issue.content, 'The issue report changed. Refresh before saving.');
      return { path, content, mode: details.mode, next: changedMetadata(issue, changes) };
    });
    for (const report of reports) {
      replaceReport(report.path, report.next, report.mode);
      written.push(report);
    }
  } catch (error) {
    for (const { path, content, mode } of written.reverse()) replaceReport(path, content, mode);
    throw error;
  } finally {
    rmdirSync(lock);
  }
}

export function updateStoredGroup(root, updates) {
  const stores = registeredProjectStores(root);
  if (!stores)
    return updateLocalReportGroup(
      root,
      updates.filter(({ changes }) => changes)
    );
  return stores.moveIssueGroup(
    updates.map(({ issue, changes, flow }) => ({
      issueId: issue.id,
      expectedContent: issue.content,
      flow,
      report: changes ? changedMetadata(issue, changes) : undefined,
    })),
    'move-group-' + randomUUID()
  );
}

export function deletePendingIssueReport(root, issue, expectedFlowRevision, options) {
  requireThat(issue.state === 'needs-approval', 'Only an issue awaiting approval can be deleted here.');
  if (registeredProjectStores(root))
    return deleteRegisteredReport(root, issue, 'proposal', expectedFlowRevision, undefined, options);
  const path = storedIssuePath(root, issue.id, 'open');
  const lock = join(root, '.issues/factory.lock');
  mkdirSync(lock);
  try {
    requireThat(reportFile(path), 'The issue report is missing.');
    assertExpectedReport(path, issue.id, issue.content);
    requireThat(issue.state === 'needs-approval', 'Only an issue awaiting approval can be deleted here.');
    unlinkSync(path);
  } finally {
    rmdirSync(lock);
  }
}

export function deleteArchivedIssueReport(root, id, expectedContent, options) {
  if (registeredProjectStores(root)) {
    requireThat(typeof expectedContent === 'string', 'The expected archived report is required.');
    retainClosureReviews(root, reportMetadata(expectedContent));
    return deleteRegisteredReport(
      root,
      { id, content: expectedContent, location: 'archive' },
      'archive',
      undefined,
      undefined,
      options
    );
  }
  const path = storedIssuePath(root, id, 'archive');
  const lock = join(root, '.issues/factory.lock');
  mkdirSync(lock);
  try {
    requireThat(reportFile(path), 'The archived issue report is missing.');
    requireThat(
      !['open', 'closed'].some((location) => stat(storedIssuePath(root, id, location))),
      'An open or closed copy of the issue exists.'
    );
    requireThat(!git(root, 'ls-files', '--cached', '--', path), 'The archived report is tracked by Git.');
    assertExpectedReport(path, id, expectedContent);
    retainClosureReviews(root, reportMetadata(readFileSync(path, 'utf8')));
    unlinkSync(path);
  } finally {
    rmdirSync(lock);
  }
}

export function configuredClosedState(root) {
  const table = readFileSync(join(root, '.issues/triage-labels.md'), 'utf8');
  const rows = table.split('\n').map((row) => row.split('|').map((cell) => cell.replaceAll('`', '').trim()));
  return rows.find((row) => row[1] === 'closed')?.[2];
}

export function migrateClosedIssues(root) {
  if (registeredProjectStores(root)) return [];
  if (sharedIssueQueueEnabled(root)) return [];
  const closed = configuredClosedState(root);
  requireThat(closed, 'Configure a closed lifecycle state before migrating reports.');
  const tracked = new Set(git(root, 'ls-files', '-z', '--', '.issues/').split('\0'));
  const moved = [];
  for (const path of listStoredIssues(root)) {
    const name = basename(path);
    if (tracked.has('.issues/' + name)) continue;
    const content = readFileSync(path, 'utf8');
    if (reportMetadata(content)?.state !== closed) continue;
    const id = name.slice(0, -3);
    moveStoredIssue(root, id, 'open', 'closed', { expectedContent: content });
    moved.push(id);
  }
  return moved;
}

function applyMetadata(metadata, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'issue_group' && value === null) metadata.delete(key);
    else metadata.set(key, value);
  }
}
