import { basename, dirname, join } from 'node:path';
import { proofJson, readProofAttachment } from './delivery-proof-revisions.mjs';

export function recoverBossProof(root, receipt, attempts, { head, pr, reopenId } = {}) {
  const { candidate, delivered, comparisonTarget } = receipt;
  if (!candidate?.tree || delivered?.tree !== candidate.tree || candidate.commit !== head || !comparisonTarget)
    return receipt;
  const read = (file) => readProofAttachment(root, file);
  const records = attempts.flatMap((attempt) => recoveredAttempt(read, receipt, attempt, pr, reopenId));
  if (!records.length) return receipt;
  const { browserReplays = [], bossChecks = [] } = receipt;
  return {
    ...receipt,
    browserReplays: uniqueReplays([...records.flatMap(({ browser }) => (browser ? [browser] : [])), ...browserReplays]),
    bossChecks: uniqueReplays([...records.flatMap(({ check }) => (check ? [check] : [])), ...bossChecks]),
  };
}

function uniqueReplays(records) {
  return [
    ...new Map(
      records.map((record) => [JSON.stringify([record.candidate, record.command, record.log]), record])
    ).values(),
  ];
}

function recoveredAttempt(read, receipt, attempt, pr, reopenId) {
  const { id, evidence = [], invalidatedAt, status } = attempt;
  if (invalidatedAt || attempt.reopenId !== reopenId || !['blocked', 'failed', 'stopped', 'completed'].includes(status))
    return [];
  const timing = evidence.findLast(({ key }) => key === 'mergeTiming');
  const { data } = proofJson(read, timing);
  if (data?.attemptId !== id || !Array.isArray(data.intervals)) return [];
  const { candidate, comparisonTarget } = receipt;
  const intervals = data.intervals.filter((event) => event && typeof event === 'object');
  const prepared = confirmedPreparation(candidate, comparisonTarget, pr, intervals);
  return intervals.flatMap((event) => {
    const { revision, tree, target, phase, command } = event;
    if (
      event.status !== 'passed' ||
      !Array.isArray(command) ||
      !command.length ||
      !Array.isArray(event.evidence) ||
      target !== comparisonTarget ||
      tree !== candidate.tree ||
      (revision !== candidate.commit && revision !== prepared)
    )
      return [];
    const origin = { attemptId: id, head: candidate.commit, timing };
    if (phase === 'focused-command') return [{ check: recoveredCommand(event, origin) }];
    if (phase === 'focused-replay') return [{ browser: recoveredBrowser(read, event, origin) }];
    return [];
  });
}

function confirmedPreparation({ commit, tree, parents }, target, pr, events) {
  const published = events.some(
    (event) =>
      event.phase === 'publication' &&
      event.status === 'completed' &&
      event.pr === pr &&
      event.revision === commit &&
      event.tree === tree &&
      event.target === target
  );
  return published && parents?.length === 2 ? parents[1] : undefined;
}

function recoveredCommand({ revision, tree, target, command, evidence = [] }, recoveredFrom) {
  return {
    candidate: { commit: revision, tree },
    comparisonTarget: target,
    command,
    exit: 0,
    log: evidence[0],
    recoveredFrom,
  };
}

function recoveredBrowser(read, { revision, tree, target, command, evidence = [] }, recoveredFrom) {
  const [log, results] = evidence;
  const observed = proofJson(read, results).data;
  const declared = Array.isArray(observed?.files) ? observed.files : [];
  const files = declared.map(({ name, sha256 } = {}) =>
    typeof name === 'string' && basename(name) === name && results?.path
      ? { path: join(dirname(results.path), name), sha256 }
      : {}
  );
  return {
    candidate: { head: revision, tree },
    comparisonTarget: target,
    command,
    exit: 0,
    log,
    results,
    files,
    recoveredFrom,
  };
}

export function bossCloseRecovery(flow, delivery) {
  if (delivery?.mergeOrigin !== 'observed-merged') return;
  return {
    head: delivery.head,
    pr: delivery.pr,
    reopenId: flow.reopen?.id,
    attempts: flow.blocks.filter(({ kind }) => kind === 'merge').flatMap(({ attempts }) => attempts),
  };
}
