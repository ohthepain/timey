import { z } from 'zod';
import { proofJson, readProofAttachment } from './delivery-proof-revisions.mjs';
import { mergeAttempts } from './flow-block-data.mjs';
import { mergedDelivery } from './merged-issue.mjs';

export function recoveredMergeReplays(root, issueId, flow, candidate, delivered) {
  const merge = mergedDelivery(flow);
  if (!issueId || flow.issueId !== issueId || !matchesDelivery(merge, candidate, delivered)) return [];
  return mergeAttempts(flow)
    .filter((attempt) => matchesMerge(attempt, flow.reopen?.id, merge))
    .flatMap((attempt) => attemptReplays(root, attempt, candidate));
}

function matchesDelivery(merge, { head, tree }, delivered) {
  if (!merge || !delivered) return false;
  return [
    head,
    tree,
    delivered.commit,
    delivered.tree === tree,
    merge.head === head,
    merge.revision === delivered.commit,
  ].every(Boolean);
}

function matchesMerge(attempt, reopenId, merge) {
  const { status, result = {}, mergePullRequest } = attempt;
  return [
    ['blocked', 'interrupted', 'failed', 'stopped', 'uncertain', 'completed'].includes(status),
    !attempt.invalidatedAt,
    !attempt.supersededByPR,
    attempt.reopenId === reopenId,
    !mergePullRequest || mergePullRequest.number === merge.pr,
    ['pr', 'head', 'revision'].every((key) => result?.[key] == null || result[key] === merge[key]),
  ].every(Boolean);
}

function attemptReplays(root, { id, evidence = [] }, candidate) {
  const read = (file) => readProofAttachment(root, file);
  return evidence
    .filter((file) => file.label === 'Focused Merge replay result' && belongsToAttempt(file.path, id, candidate.head))
    .flatMap((record) => {
      const { data } = proofJson(read, record);
      if (!completeReplay(data, candidate)) return [];
      const log = evidence.find((file) => file.path === record.path.replace(/\.json$/, '.log'));
      if (!matchesLog(data.log, log)) return [];
      return [{ ...data, record }];
    });
}

function belongsToAttempt(file, id, head) {
  const path = /\/flow-evidence\/([\w-]+)\/browser-([\da-f]+)\/focused-\d+\.json$/.exec(file);
  return path && path[1] === id && path[2] === head;
}

const replayResult = z.object({
  command: z.array(z.string()).min(1),
  candidate: z.object({ head: z.string(), tree: z.string() }),
  selectedCases: z.array(z.string()).max(0),
  commandExit: z.number().int(),
  exit: z.number().int(),
});

function completeReplay(data, { head, tree }) {
  if (!replayResult.safeParse(data).success) return false;
  return [data.candidate.head === head, data.candidate.tree === tree, data.exit !== 0 || data.commandExit === 0].every(
    Boolean
  );
}

function matchesLog(saved, log) {
  return log && saved?.path === log.path && saved.sha256 === log.sha256;
}
