import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, readJson, writeJson } from './common.mjs';
import { parseTutorialRequirements } from './flow-group-proof.mjs';
import { requireReviewTutorial, requiresTutorial, verifiedWalkthroughs } from './review-walkthrough.mjs';

export class TutorialError extends Error {}

function reviewPath(root, { issueId, candidate, delivered, missing }) {
  const key = digest(JSON.stringify([issueId, candidate, delivered, missing.map((item) => item.id)]));
  return join(root, '.issues', 'tutorial-reviews', key);
}

function requestReview(path, scope) {
  mkdirSync(dirname(path), { recursive: true });
  const request = path + '.review.json';
  writeJson(request, scope);
  throw Error(
    'Reassess Daily tutorials from the delivered diff and existing proof in ' +
      request +
      '. Save tutorialRequirements for the listed issues in ' +
      path +
      '.json and retry without repeating Work. Give each id a verified command or null with a reason.'
  );
}

function workRows({ attempts }) {
  const rows = attempts.flatMap((attempt) => attempt.tutorialRequirements ?? []);
  return new Map(rows.filter((row) => row.command !== null || row.reason?.trim()).map((row) => [row.id, row]));
}

function reviewScope(issue, record, work, missing) {
  return {
    missing: missing.map(({ id, title }) => ({ id, title })),
    issueId: issue.id,
    candidate: record.testedIssueCandidate ?? { commit: record.head, tree: record.candidateTree },
    delivered: record.delivered,
    changedFiles: record.changedFiles,
    attempts: work.attempts,
    checks: record.featureProof?.current?.checks,
  };
}

function resolveRequirements(root, issue, record, work, recordings) {
  const { children = [] } = work;
  const subjects = children.length ? children : [issue];
  if (record.tutorialRequirements) return parseTutorialRequirements(subjects, record.tutorialRequirements);
  const saved = workRows(work);
  const missing = subjects.filter(({ id }) => !saved.has(id));
  const rows = subjects.map(({ id }) => saved.get(id)).filter(Boolean);
  if (!missing.length) return rows;
  return completeLegacyReview({ root, issue, record, work, recordings }, rows, missing);
}

function completeLegacyReview({ root, issue, record, work, recordings }, rows, missing) {
  const scope = reviewScope(issue, record, work, missing);
  const path = reviewPath(root, scope);
  if (existsSync(path + '.json')) {
    const answers = parseTutorialRequirements(missing, readJson(path + '.json').tutorialRequirements);
    return [...rows, ...answers];
  }
  if (!needsAssessment(rows, record, work)) return;
  const captured = legacyCapture(issue, work, recordings);
  if (captured) return [captured];
  requestReview(path, scope);
}

function legacyCapture({ id }, work, recordings) {
  if (work.children?.length) return;
  const screen = recordings.find((item) => !item.issueId || item.issueId === id);
  if (screen) return { id, command: screen.command };
}

function needsAssessment(rows, record, work) {
  if (rows.length) return true;
  const commands = work.attempts.flatMap((a) => a.focusedTests ?? []);
  return requiresTutorial(record.changedFiles, commands) || work.attempts.some((a) => a.tutorialRequirements?.length);
}

export function deliveryTutorials(root, issue, record, read) {
  const walkthroughs = verifiedWalkthroughs(read, record.featureProof?.current);
  if (record.bossProof) return { walkthroughs };
  const work = { attempts: [], ...record.workProof };
  try {
    const tutorialRequirements = resolveRequirements(root, issue, record, work, walkthroughs);
    requireReviewTutorial(issue, { ...work, tutorialRequirements }, record.changedFiles, walkthroughs);
    return { walkthroughs, tutorialRequirements };
  } catch (error) {
    throw new TutorialError(error.message, { cause: error });
  }
}
