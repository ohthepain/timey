import { basename, dirname, join } from 'node:path';
import { proofJson, readProofAttachment } from './delivery-proof-revisions.mjs';

export function recoverBossProof(root, receipt, attempts = [], { head, pr, reopenId } = {}) {
  if (!matchesDelivery(receipt, head)) return receipt;
  const read = (file) => readProofAttachment(root, file);
  const histories = attempts.map((attempt) => recoveryHistory(read, attempt, reopenId)).filter(Boolean);
  return mergeRecoveredRecords(receipt, recoveredRecords(read, receipt, histories, pr));
}

function mergeRecoveredRecords(receipt, records) {
  if (!records.length) return receipt;
  const { browser, browserReplays = [browser].filter(Boolean), bossChecks = [] } = receipt;
  return {
    ...receipt,
    browserReplays: uniqueReplays([...records.flatMap(({ browser }) => (browser ? [browser] : [])), ...browserReplays]),
    bossChecks: uniqueReplays([...records.flatMap(({ check }) => (check ? [check] : [])), ...bossChecks]),
  };
}

function matchesDelivery({ candidate = {}, delivered = {}, comparisonTarget }, head) {
  return [
    candidate.tree,
    delivered.tree === candidate.tree,
    candidate.commit === head,
    comparisonTarget,
    deliveredParentsMatch(delivered.parents, comparisonTarget, head),
  ].every(Boolean);
}

function deliveredParentsMatch(parents, target, head) {
  return !parents || JSON.stringify(parents) === JSON.stringify([target, head]);
}

function uniqueReplays(records) {
  return [
    ...new Map(
      records.map((record) => [JSON.stringify([record.candidate, record.command, record.log?.sha256]), record])
    ).values(),
  ];
}

function recoveryHistory(read, attempt, reopenId) {
  if (!recoverableAttempt(attempt, reopenId)) return;
  const { id, evidence = [] } = attempt;
  const timing = evidence.findLast(({ key }) => key === 'mergeTiming');
  const intervals = recoveryIntervals(proofJson(read, timing).data, id);
  if (intervals) return { id, timing, intervals };
}

function recoveryIntervals(data, id) {
  if (data?.attemptId === id && Array.isArray(data.intervals)) return data.intervals.filter(isTimingEvent);
}

function isTimingEvent(event) {
  return event && typeof event === 'object';
}

function recoverableAttempt({ status, invalidatedAt, reopenId }, expected) {
  return [
    !invalidatedAt,
    reopenId === expected,
    ['blocked', 'failed', 'stopped', 'completed', 'uncertain', 'interrupted'].includes(status),
  ].every(Boolean);
}

function recoveredRecords(read, { candidate, comparisonTarget }, histories, pr) {
  const lineage = confirmedPreparation(candidate, comparisonTarget, pr, histories);
  return histories.flatMap((history) => recoveredAttempt(read, history, { candidate, comparisonTarget, lineage }));
}

function recoveredAttempt(read, { id, timing, intervals }, { candidate, comparisonTarget, lineage }) {
  return intervals.flatMap((event) => {
    const { revision, tree, target, phase } = event;
    if (
      ![
        passedReplay(event),
        target === comparisonTarget,
        tree === candidate.tree,
        authorizedSource(revision, candidate.commit, lineage),
      ].every(Boolean)
    )
      return [];
    const origin = recoveryOrigin(id, timing, event, candidate, lineage);
    if (phase === 'focused-command') return [{ check: recoveredCommand(event, origin) }];
    if (phase === 'focused-replay') return [{ browser: recoveredBrowser(read, event, origin) }];
    return [];
  });
}

function passedReplay({ status, command, evidence }) {
  if (!Array.isArray(command)) return false;
  return [status === 'passed', command.length, Array.isArray(evidence)].every(Boolean);
}

function authorizedSource(revision, head, lineage = {}) {
  return Boolean(revision) && [head, lineage.prepared].includes(revision);
}

function recoveryOrigin(attemptId, timing, event, { commit: head }, lineage = {}) {
  return {
    attemptId,
    head,
    timing,
    eventId: event.id,
    ...(event.revision === lineage.prepared && { headConfirmation: lineage.timing, headEventId: lineage.eventId }),
  };
}

function confirmedPreparation({ commit, tree, parents = [] }, target, pr, histories) {
  if (parents.length !== 2) return;
  const exact = [pr, commit, tree, target];
  for (const { intervals, timing } of histories) {
    const event = intervals.find((entry) => matchesAcknowledgedHead(entry, exact));
    if (event) return { prepared: parents[1], timing, eventId: event.id };
  }
}

function matchesAcknowledgedHead(event, identity) {
  return (
    acknowledgedHead(event) &&
    JSON.stringify([event.pr, event.revision, event.tree, event.target]) === JSON.stringify(identity)
  );
}

function acknowledgedHead({ phase, status }) {
  return phase === 'pr-head-acknowledged' || (phase === 'publication' && status === 'completed');
}

function recoveredCommand({ revision, tree, target, command, evidence = [], repairAttemptId, replay }, recoveredFrom) {
  return {
    ...replay,
    candidate: { commit: revision, tree },
    comparisonTarget: target,
    command,
    exit: 0,
    ...(repairAttemptId && { repairAttemptId }),
    log: replay?.log ?? evidence[0],
    recoveredFrom,
  };
}

function recoveredBrowser(read, { revision, tree, target, command, evidence, replay = {} }, recoveredFrom) {
  const [log, original] = evidence;
  const observed = proofJson(read, original).data;
  const results = matchingResult(original, replay.results);
  return {
    ...replay,
    candidate: { head: revision, tree },
    comparisonTarget: target,
    command,
    exit: 0,
    log,
    results,
    ...recoveredBrowserDetails(replay, observed, results),
    recoveredFrom,
  };
}

function recoveredBrowserDetails(replay, observed = {}, results) {
  return {
    files: replay.files ?? recoveredFiles(observed, results),
    scenarios: observed.results,
    environment: replay.environment ?? browserEnvironment(observed),
  };
}

function matchingResult(original, replayResult = {}) {
  return original && replayResult.sha256 === original.sha256 ? replayResult : original;
}

function recoveredFiles(observed = {}, results = {}) {
  if (!Array.isArray(observed.files)) return [];
  return observed.files.map((file) => recoveredFile(file, results.path, observed.attachmentIndex));
}

function recoveredFile({ name, sha256 } = {}, path, index) {
  if (typeof name !== 'string' || basename(name) !== name || !path) return {};
  return { path: join(dirname(path), name), sha256, archived: archivedFile(index, name) };
}

function archivedFile(index, name) {
  return Boolean(index && name !== index.path);
}

function browserEnvironment({ runner } = {}) {
  return { kind: 'browser-fixture', runner };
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
