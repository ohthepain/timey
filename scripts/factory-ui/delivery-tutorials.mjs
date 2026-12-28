import { isDeepStrictEqual } from 'node:util';
import { verifyRecoveredCapture } from './invalidated-tutorial.mjs';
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

  return resolveWorkRows(root, issue, record, work, recordings, subjects);
}

function resolveWorkRows(root, issue, record, work, recordings, subjects) {
  if (work.tutorialRecovery) return recoveredDecision(root, issue, record, work);
  const saved = workRows(work);
  const missing = subjects.filter(({ id }) => !saved.has(id));
  const rows = subjects.map(({ id }) => saved.get(id)).filter(Boolean);
  if (!missing.length) return rows;
  return completeLegacyReview({ root, issue, record, work, recordings }, rows, missing);
}

export function requireRecoveryReplay({ evidenceRoot, issue }, details, { recovery }, pending) {
  if (
    !isDeepStrictEqual(
      pending.map((row) => row.command),
      [recovery.command]
    )
  )
    throw new TutorialError('Restore the other missing delivery checks before replaying the Daily tutorial.');
  const scope = reviewScope(issue, details, details.workProof, [issue]);
  const path = reviewPath(evidenceRoot, scope) + '.json';
  const saved = matchingDecision(path, [{ id: issue.id, command: recovery.command }]);
  if (saved?.replay)
    throw new TutorialError(
      'Restore the missing or altered Close tutorial replay, log and recording referenced by ' + path
    );
}

function matchingDecision(path, requirements) {
  if (!existsSync(path)) return;
  let saved;
  try {
    saved = readJson(path);
  } catch (cause) {
    throw new TutorialError('Restore the saved tutorial decision in ' + path, { cause });
  }
  if (!isDeepStrictEqual(Object(saved).tutorialRequirements, requirements))
    throw new TutorialError('Resolve the conflicting tutorial decision in ' + path);
  return saved;
}

function recoveredDecision(root, issue, record, work) {
  const { command, source } = work.tutorialRecovery;
  const check = record.featureProof.current.checks.find((row) => isDeepStrictEqual(row.command, command));
  const { replay = {}, status } = check ?? {};
  if (!isDeepStrictEqual([status, replay.tutorialSource, replay.candidate], ['passed', source, record.delivered]))
    throw Error('Restore the verified Close replay for the delivered tutorial before accepting Fixed.');
  verifyRecoveredCapture(root, issue.id, work.tutorialRecovery, replay);
  return saveDecision(root, issue, reviewScope(issue, record, work, [issue]), work.tutorialRecovery, replay);
}

function saveDecision(root, issue, scope, { command, source }, replay) {
  const path = reviewPath(root, scope) + '.json';
  const tutorialRequirements = [{ id: issue.id, command }];
  const saved = matchingDecision(path, tutorialRequirements);
  const decision = {
    issueId: issue.id,
    candidate: scope.candidate,
    delivered: scope.delivered,
    source,
    tutorialRequirements,
    replay: replay.record,
  };
  if (saved?.replay) {
    if (!isDeepStrictEqual(saved, decision))
      throw new TutorialError('Restore the matching delivery and tutorial evidence in ' + path);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, decision);
  }
  return tutorialRequirements;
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
