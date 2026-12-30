import { FileReadCache } from './file-read-cache.mjs';
import { basename } from 'node:path';
import { parse } from 'yaml';
import { compactReportHeader, listStoredIssues } from './issue-report-storage.mjs';
import { projectReportingDays, projectReportingZone } from './project-reporting-days.mjs';
import { fixedClosureReviews } from './closure-review.mjs';
import { savedIssueNumbers } from './issue-numbers.mjs';

const reportCaches = new Map();
const reportingCaches = new Map();

function reportMetadata(content, path, compact = false) {
  const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!header) throw Error('The issue report ' + basename(path) + ' needs valid metadata.');
  return parse(compact ? compactReportHeader(header) : header);
}

function cachedReports(root, caches, createCache) {
  let cache = caches.get(root);
  if (!cache) {
    cache = createCache();
    caches.set(root, cache);
    while (caches.size > 4) caches.delete(caches.keys().next().value);
  }
  const paths = ['open', 'closed', 'archive'].flatMap((location) =>
    listStoredIssues(root, location).map((path) => ({ path, location }))
  );
  cache.retain(paths.map(({ path }) => path));
  return paths.map(({ path, location }) => ({ ...cache.read(path), id: basename(path, '.md'), location }));
}

export function projectIssueRecords(root) {
  return cachedReports(
    root,
    reportCaches,
    () => new FileReadCache((content, path) => ({ ...reportMetadata(content, path), content }), 8 * 1024 * 1024)
  );
}

function reportingFields(content, path) {
  const { title, created, closure, closure_history, github_issue } = reportMetadata(content, path, true) ?? {};
  return structuredClone({
    title,
    created,
    closure,
    closure_history,
    githubNumber: github_issue?.workflow ? github_issue.number : null,
  });
}

export function projectReportingRecords(root) {
  return cachedReports(
    root,
    reportingCaches,
    () =>
      new FileReadCache(reportingFields, 8 * 1024 * 1024, {
        measure: (record) => Buffer.byteLength(JSON.stringify(record)),
        maximumEntries: 4096,
      })
  );
}

function timestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const result = new Date(value).getTime();
  return Number.isFinite(result) ? result : null;
}

function closureIdentity(entry, at) {
  return entry.review_id || JSON.stringify([at, entry.reason]);
}

function retainedHistory(history) {
  return Array.isArray(history) ? history : [];
}

function recordedClosures({ id, closure, closure_history }, end) {
  const history = retainedHistory(closure_history);
  const records = new Map();
  for (const entry of [...history, closure].filter(Boolean)) {
    const at = timestamp(entry.at) ?? -Infinity;
    if (at > end) continue;
    records.set(closureIdentity(entry, at), { id, reason: entry.reason, at });
  }
  return [...records.values()];
}

function closureCount(closures, reason) {
  return closures.filter((entry) => entry.reason === reason).length;
}

function dailyClosureStats(days, fixed, work) {
  return days.map(({ date, from, until }, index) => {
    const issues = fixed
      .filter(({ at }) => at >= from && (at < until || (index === days.length - 1 && at === until)))
      .map(({ issue }) => issue);
    const activeMs = work.reduce(
      (total, [start, end]) => total + Math.max(0, Math.min(until, end) - Math.max(from, start)),
      0
    );
    const fixedCount = issues.length;
    return { date, fixed: fixedCount, averageMinutes: fixedCount ? activeMs / (fixedCount * 60_000) : null, issues };
  });
}

function fixedClosureIssues(root, closures, records) {
  const fixed = closures.filter(({ reason }) => reason === 'fixed');
  const numbers = savedIssueNumbers(root, [...new Set(fixed.map(({ id }) => id))]);
  return fixed.map(({ id, at, title, number }) => {
    const report = records.get(id);
    const issue = {
      id,
      title: [report?.title, title, id].find(Boolean),
      number: [report?.githubNumber, number, numbers[id]].find(Number.isSafeInteger) ?? null,
      exists: Boolean(report),
    };
    return { at, issue };
  });
}

function deletedFixedClosures(root, reports, end) {
  return fixedClosureReviews(root)
    .filter(({ issueId }) => !reports.has(issueId))
    .map(({ issueId, issueNumber, title, closedAt, reason }) => ({
      id: issueId,
      title,
      number: issueNumber,
      reason,
      at: timestamp(closedAt),
    }))
    .filter(({ at }) => at !== null && at <= end);
}

function dailyReporting(fixed, reports, end, { timeZone = projectReportingZone(), workHistory = () => [] }) {
  const work = workHistory(reports, end);
  return { timeZone, days: dailyClosureStats(projectReportingDays(end, timeZone), fixed, work) };
}

export function projectHomeStats(root, now = new Date(), historySince = null, options = {}) {
  const windowEnd = new Date(now).toISOString();
  const end = timestamp(windowEnd);
  const start = end - 7 * 24 * 60 * 60 * 1000;
  const reports = projectReportingRecords(root);
  const within = (value) => {
    const time = timestamp(value);
    return time !== null && time >= start && time <= end;
  };
  const closures = reports.flatMap((report) => recordedClosures(report, end));
  const records = new Map(reports.map((report) => [report.id, report]));
  closures.push(...deletedFixedClosures(root, records, end));
  const fixed = fixedClosureIssues(root, closures, records);
  const closureTotals = {
    fixed: closureCount(closures, 'fixed'),
    duplicate: closureCount(closures, 'duplicate'),
    'wont-do': closureCount(closures, 'wont-do'),
  };
  const incompleteHistory = (timestamp(historySince) ?? Infinity) > start;
  return {
    closureTotals,
    reporting: dailyReporting(fixed, reports, end, options),
    created: new Set(reports.filter((report) => within(report.created)).map(({ id }) => id)).size,
    closed: new Set(closures.filter(({ at }) => at >= start).map(({ id }) => id)).size,
    total: new Set(reports.map(({ id }) => id)).size,
    windowStart: new Date(start).toISOString(),
    windowEnd,
    incompleteHistory,
    historyNote: incompleteHistory ? 'Older closure history may be incomplete. Known closures are shown.' : '',
  };
}
