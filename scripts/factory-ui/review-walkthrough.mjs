import { z } from 'zod';
import { proofJson } from './delivery-proof-revisions.mjs';

const fraction = z.number().min(0).max(1);
const frame = z.string().regex(/^\/9j\/[A-Za-z0-9+/]+=*$/);
const step = z
  .object({
    live: z
      .object({
        name: z.string(),
        tag: z.string(),
        id: z.string(),
        page: z.string(),
        closure: z.boolean(),
        event: z.enum(['click', 'input', 'change', 'contextmenu', 'dragstart', 'keydown']),
        key: z.string().optional(),
      })
      .optional(),
    before: frame,
    after: frame,
    x: fraction,
    y: fraction,
    width: fraction.positive(),
    height: fraction.positive(),
    instruction: z.string().trim().min(1),
    expected: z.string().trim().min(1),
  })
  .refine(({ x, y, width, height }) => x + width <= 1.001 && y + height <= 1.001);
const screen = z.object({
  surface: z.enum(['Factory', 'Timey']),
  issueId: z.string().optional(),
  steps: z.array(step).min(1),
});

function recordedScreens(read, check) {
  const files = check.replay?.files?.filter((file) => /^tutorial-.*\.json$/.test(file.label)) ?? [];
  if (files.length) return files.map((file) => proofJson(read, file).data);
  return workScreens(read, check);
}

function workScreens(read, check) {
  const { workAttempt = {} } = check;
  const proof = workAttempt.file;
  if (!proof) return [];
  const recordings = proofJson(read, proof).data?.walkthroughs;
  return Array.isArray(recordings)
    ? recordings.filter((item) => JSON.stringify(item?.command) === JSON.stringify(check.command))
    : [];
}

export function verifiedWalkthroughs(read, proof) {
  if (proof?.status !== 'passed') return [];
  return (proof.checks ?? [])
    .filter((check) => check.status === 'passed')
    .flatMap((check) =>
      recordedScreens(read, check)
        .map((record) => screen.safeParse(record))
        .filter((result) => result.success)
        .map(({ data }) => ({ ...data, command: check.command }))
    );
}

export function reviewGuide(behaviors, artifact, screens) {
  const { revision, delivered, verifiedChecks = [] } = artifact || {};
  return {
    revision: delivered?.commit ?? revision,
    surfaces: screens.map((item) => item.surface),
    observations: [...behaviors, ...verifiedChecks],
  };
}

export function verifiedChecks(proof) {
  if (proof?.status !== 'passed') return [];
  return (proof.checks ?? [])
    .filter((check) => check.status === 'passed')
    .map(({ command }) => 'Passed · ' + command.join(' '));
}

export function validRecording(item) {
  return screen.safeParse(item).success;
}

function browserCommand(command) {
  return command.some((arg) => /(?:^|[-/])browser(?:[.-]|$)/.test(arg));
}

function interfaceFile(path) {
  if (/\.(?:test|spec|check)\./.test(path)) return false;
  return /^(?:scripts\/factory-ui\/.*(?:-ui\.mjs|\.(?:js|html|css))|src\/.*\.(?:tsx|css)|public\/.*\.(?:svg|png|webp))$/.test(
    path
  );
}

export function requiresTutorial(files = [], commands = []) {
  return (
    files.some(interfaceFile) ||
    (commands.some(browserCommand) &&
      files.some((file) =>
        /^(src\/(?:components|hooks|routes|state)\/|scripts\/factory-ui\/(?:discuss-recommendations|chat-recommendations|conversation-view)\.mjs$)/.test(
          file
        )
      ))
  );
}

function decisions({ attempts, tutorialRequirements }) {
  return tutorialRequirements ?? attempts.flatMap((attempt) => attempt.tutorialRequirements ?? []);
}

function childReviews(work) {
  const { children, groupAttempts = [] } = work;
  const requirements = new Map(decisions(work).map(({ id, command }) => [id, command]));
  const checks = new Map(
    groupAttempts
      .filter(({ invalidatedAt }) => !invalidatedAt)
      .flatMap(({ verdicts }) => verdicts.map((row) => [row.id, row]))
  );
  return children.map(({ id, title }) => ({
    id,
    title,
    command: requirements.get(id),
    focusedTests: checks.get(id)?.focusedTests,
  }));
}

function interfaceChange(work, files) {
  return requiresTutorial(
    files,
    work.attempts.flatMap(({ focusedTests = [] }) => focusedTests)
  );
}

function standaloneReview(work, files) {
  const saved = decisions(work).at(-1);
  if (!saved) return interfaceChange(work, files);
  return saved.command !== null || !saved.reason?.trim();
}

export function requiresReviewTutorial(work, files) {
  const { children = [] } = work;
  if (!children.length) return standaloneReview(work, files);
  const reviews = childReviews(work);
  if (reviews.some(({ command }) => Array.isArray(command))) return true;
  return reviews.some(({ command }) => command === undefined) && interfaceChange(work, files);
}

function recordedChild({ id, command, focusedTests = [] }, recordings) {
  const matches = (test) => JSON.stringify(test) === JSON.stringify(command);
  if (focusedTests.length && !focusedTests.some(matches)) return false;
  return recordings.some((item) => item.issueId === id && matches(item.command));
}

function missingChildTutorials(work, recordings) {
  const reviews = childReviews(work);
  const unknown = reviews.filter(({ command }) => command === undefined);
  if (unknown.length)
    throw Error('Specify tutorialRequirements in Work proof for ' + unknown.map(({ title }) => title).join(', ') + '.');
  return reviews
    .filter((child) => child.command !== null && !recordedChild(child, recordings))
    .map(({ title }) => title);
}

function standaloneGaps(issue, work, recordings) {
  const saved = decisions(work).at(-1);
  const own = recordings.filter((item) => !item.issueId || item.issueId === issue.id);
  const matches = saved
    ? own.some((item) => JSON.stringify(item.command) === JSON.stringify(saved.command))
    : own.length;
  return matches ? [] : [issue.title];
}

export function requireReviewTutorial(issue, work, files, recordings) {
  if (!requiresReviewTutorial(work, files)) return;
  const missing = tutorialGaps(issue, work, recordings);
  if (missing.length)
    throw Error(
      'Missing verified Daily tutorial for ' +
        missing.join(', ') +
        '. Capture the changed controls on disposable data with captureTutorial and rerun the focused check.'
    );
}

function tutorialGaps(issue, work, recordings) {
  if (work.children?.length) return missingChildTutorials(work, recordings);
  return standaloneGaps(issue, work, recordings);
}
