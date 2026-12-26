import { z } from 'zod';
import { proofJson } from './delivery-proof-revisions.mjs';

const fraction = z.number().min(0).max(1);
const frame = z.string().regex(/^\/9j\/[A-Za-z0-9+/]+=*$/);
const step = z
  .object({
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

function interactiveChild(child, commands) {
  return (
    commands.some(browserCommand) ||
    /\b(?:UI|browser|button|dropdown|sidebar|dialog|panel|layout|click)\b/i.test(
      child.title + ' ' + child.requestedProof
    )
  );
}

function recordedChild(id, commands, recordings) {
  const keys = new Set(commands.map((command) => JSON.stringify(command)));
  return recordings.some((item) => item.issueId === id && (!keys.size || keys.has(JSON.stringify(item.command))));
}

function missingChildTutorials({ children, groupAttempts = [] }, recordings) {
  const checks = new Map(
    groupAttempts.flatMap(({ verdicts }) => verdicts.map(({ id, focusedTests }) => [id, focusedTests ?? []]))
  );
  const missing = [];
  children.forEach((child) => {
    const commands = checks.get(child.id) ?? [];
    if (interactiveChild(child, commands) && !recordedChild(child.id, commands, recordings)) missing.push(child.title);
  });
  return missing;
}

function standaloneGaps(issue, recordings) {
  return recordings.some((item) => !item.issueId || item.issueId === issue.id) ? [] : [issue.title];
}

function tutorialGaps(issue, work, recordings) {
  const { children = [] } = work;
  if (!children.length) return standaloneGaps(issue, recordings);
  const missing = missingChildTutorials(work, recordings);
  if (missing.length) return missing;
  const ids = new Set(work.children.map((child) => child.id));
  return recordings.some((item) => ids.has(item.issueId)) ? [] : [issue.title];
}

export function requireReviewTutorial(issue, work, files, recordings) {
  const commands = work.attempts.flatMap(({ focusedTests = [] }) => focusedTests);
  if (!requiresTutorial(files, commands)) return;
  const missing = tutorialGaps(issue, work, recordings);
  if (missing.length)
    throw Error(
      'Missing verified Daily tutorial for ' +
        missing.join(', ') +
        '. Capture the changed controls on disposable data with captureTutorial and rerun the focused check.'
    );
}
