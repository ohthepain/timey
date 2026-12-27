import { acceptedReview, reviewReports } from './daily-evidence.mjs';
import { reviewGuide, validRecording, requiresTutorial, requireReviewTutorial } from './review-walkthrough.mjs';
import { flowBrowserScenarioNames } from '../browser-scenario-policy.mjs';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, readJson, requireThat, writeJson } from './common.mjs';
import { FileReadCache } from './file-read-cache.mjs';
import { savedIssueNumbers } from './issue-numbers.mjs';

const directory = (root) => join(root, '.issues/closure-review');
const entryPath = (root, id, suffix = '.json') => join(directory(root), id + suffix);
const validId = (id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const reportingCache = new FileReadCache(
  (content) => {
    const { issueId, title, issueNumber, closedAt, reason } = JSON.parse(content);
    return { issueId, title, issueNumber, closedAt, reason };
  },
  2 * 1024 * 1024,
  { maximumEntries: 4096 }
);

function recordedObservations(issue) {
  const human = (issue.human_checks ?? [])
    .filter(({ kind, status }) => kind === 'evidence' && status === 'passed')
    .map(({ result, evidence_refs }) => ({ text: result, evidence: evidence_refs }));
  const automated = (issue.plan_verification?.steps ?? [])
    .flatMap(({ criteria }) => criteria)
    .filter(({ status, evidence, human_check_id }) => status === 'passed' && evidence?.length && !human_check_id)
    .map(({ text, evidence }) => ({ text, evidence }));
  return [...human, ...automated].filter(({ text }) => typeof text === 'string' && text.trim());
}

function earlierObservations(root, issue, closure) {
  if (closure.reason === 'fixed') return [];
  const previous = issue.closure_history?.at(-1)?.review_id;
  return findReviewEntry(root, previous)?.observations;
}

function reviewObservations(root, issue, closure, artifact) {
  const observations = recordedObservations(issue).map((item) => ({
    key: digest(JSON.stringify(item)),
    text: item.text.trim(),
  }));
  const rejected = new Set(earlierObservations(root, issue, closure));
  const current = observations.filter(({ key }) => !rejected.has(key));
  const { reviewBehaviors = [] } = artifact || {};
  return {
    observations: observations.map(({ key }) => key),
    behaviors: [...new Set([...current.map(({ text }) => text), ...reviewBehaviors])],
  };
}

function isBossBatch(root, issueId) {
  const path = join(root, '.issues/flows', issueId, 'flow.json');
  return existsSync(path) && Boolean(readJson(path).bossBatch);
}

export function childWalkthroughs(root, parentReview, issueId, checks = []) {
  const commands = new Set(checks?.map((command) => JSON.stringify(command)));
  return savedScreens(root, parentReview).filter(
    (item) => item.issueId === issueId && (checks === null || commands.has(JSON.stringify(item.command)))
  );
}

export function childTutorials(root, parentReview, checks = []) {
  const parent = findReviewEntry(root, parentReview);
  const names = new Set(
    checks
      .filter((command) => command[1] === 'scripts/flow-browser.mjs')
      .flatMap((command) => command.slice(2).map((flag) => flowBrowserScenarioNames[flag]))
  );
  return parent?.tutorials?.filter((guide) => names.has(guide.name)).map(({ verdict: _verdict, ...guide }) => guide);
}

function readScreens(file) {
  try {
    const data = readJson(file);
    return Array.isArray(data) ? data.filter(validRecording) : [];
  } catch (error) {
    if ([error.name, error.code].some((key) => ['SyntaxError', 'ENOENT'].includes(key))) return [];
    throw error;
  }
}

function savedScreens(root, id) {
  if (!validId(id)) return [];
  const original = readScreens(entryPath(root, id, '.screens'));
  return original.length ? original : readScreens(entryPath(root, id, '.recovered'));
}

function ownScreens(entry, screens = []) {
  return screens.filter((item) => (item.issueId ? item.issueId === entry.issueId : !entry.masterIssueId));
}

export function reviewScreens(root, id) {
  return ownScreens(closureReviewEntry(root, id), savedScreens(root, id));
}

function saveScreens(root, id, screens, suffix = '.screens') {
  if (screens?.length) writeJson(entryPath(root, id, suffix), screens);
}

function pendingClosureReview(root, issue, closure, artifact, id) {
  const observations = reviewObservations(root, issue, closure, artifact);
  const { walkthroughs: screens = [], tutorials } = artifact || {};

  return {
    id,
    issueId: issue.id,
    title: issue.title,
    group: Boolean(issue.issue_group),
    investigation: issue.request_type === 'investigation',
    details: closure.details,
    issueNumber: reviewIssueNumber(root, issue),
    closedAt: closure.at,
    masterIssueId: closure.fixed_by ?? closure.closed_by,
    reason: closure.reason,
    reviewedAt: null,
    ...observations,
    tutorialRequirements: artifact?.tutorialRequirements,
    guide: reviewGuide(observations.behaviors, artifact, screens),
    tutorials,
  };
}

function checkRecording(issue, { tutorialRequirements = [], ...source }, screens) {
  if (issue.issue_group) return;
  const saved = tutorialRequirements.find((row) => row.id === issue.id);
  if (saved) return requireReviewTutorial(issue, { tutorialRequirements: [saved] }, [], screens);
  checkLegacyRecording(issue, source, screens);
}

function checkLegacyRecording(issue, { changedFiles, focusedTests, tutorials = [] }, screens) {
  if (!requiresTutorial(changedFiles ?? issue.delivery?.files, focusedTests)) return;
  requireThat(
    ownScreens({ issueId: issue.id }, screens).length + tutorials.length,
    'Record a tutorial for this UI change before closing.'
  );
}

export function prepareClosureReview(root, issue, closure, artifact) {
  if (!closure || isBossBatch(root, issue.id)) return;
  const id = randomUUID();
  mkdirSync(directory(root), { recursive: true });
  const source = Object(artifact);
  const { walkthroughs = [] } = source;
  const screens = walkthroughs.filter(validRecording);
  if (closure.reason === 'fixed') checkRecording(issue, source, screens);
  saveScreens(root, id, screens);
  writeJson(entryPath(root, id, '.pending'), pendingClosureReview(root, issue, closure, artifact, id));
  closure.review_id = id;
}

// The report's closure ID confirms the transition even if the runner stopped before the rename.
function confirmReview(root, issueId, id) {
  const pending = entryPath(root, id, '.pending');
  if (existsSync(pending) && readJson(pending).issueId === issueId) renameSync(pending, entryPath(root, id));
}

function reviewIssueNumber(root, issue) {
  if (issue.github_issue?.workflow) return issue.github_issue.number;
  return issue.issueNumber ?? savedIssueNumbers(root, [issue.id])[issue.id];
}

export function retainClosureReviews(root, issue = {}) {
  const { id: issueId } = issue;
  const closures = issueClosures(issue);
  const reviews = new Map(
    closures.filter(({ review_id }) => validId(review_id)).map(({ review_id, reason }) => [review_id, reason])
  );
  for (const [id, reason] of reviews) {
    confirmReview(root, issueId, id);
    if (reason === 'fixed') retainFixedReviewReason(root, issue, id);
  }
}

function retainFixedReviewReason(root, issue, id) {
  const entry = findReviewEntry(root, id);
  if (!entry || entry.issueId !== issue.id || entry.reason !== undefined) return;
  writeJson(entryPath(root, id), { ...entry, reason: 'fixed', issueNumber: reviewIssueNumber(root, issue) });
}

function findReviewEntry(root, id) {
  if (validId(id) && existsSync(entryPath(root, id))) return readJson(entryPath(root, id));
}

export function closureReviewEntry(root, id) {
  const entry = findReviewEntry(root, id);
  requireThat(entry, 'Choose a saved closure review.');
  return entry;
}

export function markClosureReviewed(root, id) {
  const entry = closureReviewEntry(root, id);
  if (!entry.reviewedAt) writeJson(entryPath(root, id), { ...entry, reviewedAt: new Date().toISOString() });
  return { reviewed: true };
}

function pendingReviews(root) {
  return readdirSync(directory(root), { withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith('.pending'))
    .map(({ name }) => readJson(join(directory(root), name)));
}

function reviewIds(root) {
  return readdirSync(directory(root))
    .filter((name) => name.endsWith('.json') && validId(name.slice(0, -5)))
    .map((name) => name.slice(0, -5));
}

export function fixedClosureReviews(root) {
  if (!existsSync(directory(root))) return [];
  return reviewIds(root)
    .map((id) => reportingCache.read(entryPath(root, id)))
    .filter(({ reason }) => reason === 'fixed');
}

function byDate(root) {
  return reviewIds(root)
    .map((id) => closureReviewEntry(root, id))
    .sort((a, b) => b.closedAt.localeCompare(a.closedAt) || b.id.localeCompare(a.id));
}

function issueClosures({ closure_history = [], closure } = {}) {
  return [closure, ...closure_history].filter(Boolean);
}

function recordedMaster(issue, id) {
  const closure = issueClosures(issue).find((item) => item.review_id === id);
  return closure?.fixed_by ?? closure?.closed_by;
}

function groupReviews(entries) {
  const masters = new Map();
  for (const entry of entries) {
    if (!entry.masterIssueId) masters.set(entry.issueId + '@' + entry.closedAt, entry.id);
  }
  const groups = Map.groupBy(entries, (entry) =>
    entry.masterIssueId ? masters.get(entry.masterIssueId + '@' + entry.closedAt) : undefined
  );
  return (groups.get(undefined) ?? []).flatMap((entry) => [
    { ...entry, group: entry.group || groups.has(entry.id) },
    ...(groups.get(entry.id) ?? []).map((child) => ({ ...child, masterReviewId: entry.id })),
  ]);
}

function reviewView({ observations: _observations, ...entry }, issue, canReopen) {
  return {
    ...entry,
    masterIssueId: entry.masterIssueId ?? recordedMaster(issue, entry.id),
    issueExists: Boolean(issue),
    canReopen: issue?.closure?.review_id === entry.id && canReopen(issue),
  };
}

function populateReview(entry, own, { checks, required }, reportUrl) {
  const { guide = {}, behaviors = [] } = entry;
  const { observations = behaviors, surfaces = [] } = guide;
  entry.guide = {
    ...guide,
    surfaces: own.map((item) => item.surface),
    observations: [...new Set([...observations, ...checks])],
  };
  entry.reportUrl = reportUrl;
  const saved = entry.tutorialRequirements?.find((row) => row.id === entry.issueId);
  entry.reviewKind = reviewKind(entry, saved ? saved.command !== null : required || surfaces.length);
}

function reviewEvidence(root, entry, original) {
  const screens = savedScreens(root, entry.id);
  if (screens.length) return { screens, checks: [], saved: true };
  return acceptedReview(root, original(entry.issueId), entry) ?? { screens, checks: [] };
}

function dailyEntries(root, entries, original, reportFor) {
  const parents = new Map();
  entries.forEach((entry) => {
    const evidence = reviewEvidence(root, entry, original);
    if (entry.group) {
      parents.set(entry.id, evidence.screens);
      return;
    }
    const source = evidence.screens.length ? evidence.screens : parents.get(entry.masterReviewId);
    const own = ownScreens(entry, source);
    if (!evidence.saved) saveScreens(root, entry.id, own, '.recovered');
    populateReview(entry, own, evidence, reportFor(entry));
  });
  return entries;
}

function reviewKind({ guide, tutorials = [], reportUrl, investigation }, required) {
  if (guide.surfaces.length + tutorials.length) return 'tutorial';
  if (reportUrl) return 'report';
  return [required, investigation].some(Boolean) ? 'missing' : 'summary';
}

function historicalDetails(entry, issue, number) {
  const { details } = issueClosures(issue).find((item) => item.review_id === entry.id) ?? {};
  entry.details ??= details;
  entry.investigation ??= issue.request_type === 'investigation';
  entry.issueNumber = number;
}

function reviewHistory(root, original) {
  const history = byDate(root);
  const numbers = savedIssueNumbers(
    root,
    history.map((item) => item.issueId)
  );
  history.forEach((entry) => {
    const issue = original(entry.issueId) ?? {};
    historicalDetails(entry, issue, entry.issueNumber ?? issue.issueNumber ?? numbers[entry.issueId]);
  });
  return history;
}

export function closureReviewDays(root, findIssue, canReopen) {
  if (!existsSync(directory(root))) return { days: [] };
  const issues = new Map();
  function original(issueId) {
    if (!issues.has(issueId)) issues.set(issueId, findIssue(issueId));
    return issues.get(issueId);
  }
  for (const { issueId } of pendingReviews(root)) retainClosureReviews(root, original(issueId));
  const history = reviewHistory(root, original);
  const reportFor = reviewReports(root);
  const groups = Map.groupBy(history, ({ closedAt }) => closedAt.slice(0, 10));
  const days = Array.from(groups, ([date, records]) => ({
    date,
    entries: dailyEntries(
      root,
      groupReviews(records.map((entry) => reviewView(entry, original(entry.issueId), canReopen))),
      original,
      reportFor
    ),
  }));
  return { days };
}

export function updateTutorial(root, id, change) {
  const entry = closureReviewEntry(root, id);
  const behavior = entry.tutorials?.find((item) => item.id === change?.behavior);
  requireThat(behavior, 'Choose a behavior on this closure.');
  if (change.verdict !== undefined) {
    requireThat(
      behavior.question && ['Clear', 'Unclear', 'Deferred'].includes(change.verdict),
      'Choose a valid verdict.'
    );
    behavior.verdict = change.verdict;
    writeJson(entryPath(root, id), entry);
    return { verdict: behavior.verdict };
  }
  return saveDesignComment(root, entry, behavior, change);
}

function saveDesignComment(root, entry, behavior, change) {
  const { id } = entry;
  requireThat(behavior.id === 'design-comment' && change.target === id, 'Select this closure’s title.');
  requireThat(typeof change.text === 'string', 'Enter comment text.');
  const text = change.text.trim();
  requireThat(text && text.length <= 4000, 'Write a comment of up to 4000 characters.');
  const saved = { target: id, text };
  (entry.designComments ??= []).push(saved);
  writeJson(entryPath(root, id), entry);
  return closureReviewEntry(root, id).designComments.at(-1);
}
