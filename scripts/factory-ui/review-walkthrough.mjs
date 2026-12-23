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
